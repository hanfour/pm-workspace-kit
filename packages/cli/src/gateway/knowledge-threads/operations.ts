import { appendAdminLog } from "../admin-log";
import { loadRawGatewayConfig } from "../config";
import { resolveKnowledgeConfig, updateThreadChannels, type ThreadChannel } from "./config";
import { checkChannelReadable, whoAmI, type BotIdentity } from "./read-check";
import { readThread } from "./reader";
import { operatorStep, type KnowledgeWebClient, type SlackFailure } from "./slack-api";
import { parseChannelOrLink, parseSlackMessageLink, type ThreadRef } from "./slack-link";
import { buildCapture, forgetCapture, saveCapture, type ThreadCapture } from "./store";

/**
 * The knowledge admin commands, shared by `pmk knowledge …` and
 * `/pmk admin knowledge …`. Each returns the text to show; the surface only
 * decides how channels and follow-up commands are written.
 */
export type Surface = "cli" | "slack";

export interface KnowledgeOpsDeps {
  client: KnowledgeWebClient;
  surface: Surface;
  /** Slack user id, or `cli:<user>`; recorded as capturedBy and in admin.log. */
  actor: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface OpResult {
  ok: boolean;
  text: string;
}

const LINK_FORMAT = "https://<workspace>.slack.com/archives/<channel>/p<ts>";

function label(deps: KnowledgeOpsDeps, channel: string): string {
  return deps.surface === "slack" ? `<#${channel}>` : channel;
}

function addCommandFor(deps: KnowledgeOpsDeps, channel: string): string {
  return deps.surface === "slack"
    ? `${label(deps, channel)} is not on the allowlist: invite the bot there and type \`/pmk admin knowledge channel <project>\` in it`
    : `channel ${channel} is not on the allowlist: run \`pmk knowledge channel add ${channel} --project <project>\``;
}

function log(deps: KnowledgeOpsDeps, action: string, ok: boolean, args: string, reason?: string): void {
  appendAdminLog({ actor: deps.actor, origin: deps.surface, action: `knowledge.${action}`, args, ok, ...(reason ? { reason } : {}) });
}

/** Read per use, so a change from either surface applies without a restart. */
function currentKnowledge() {
  return resolveKnowledgeConfig(loadRawGatewayConfig().knowledge);
}

type Identity = { ok: true; self: BotIdentity } | { ok: false; failure: SlackFailure };

async function admitChannel(deps: KnowledgeOpsDeps, self: BotIdentity, channel: string, project: string): Promise<OpResult> {
  const check = await checkChannelReadable(deps.client, channel);
  if (!check.ok) {
    const step = operatorStep(check.failure, label(deps, channel), self.name);
    log(deps, "channel.add", false, `${channel} ${project}`, step);
    return { ok: false, text: step };
  }
  let previous: ThreadChannel | undefined;
  updateThreadChannels((current) => {
    previous = current.find((c) => c.channel === channel);
    return previous
      ? current.map((c) => (c.channel === channel ? { channel, project } : c))
      : [...current, { channel, project }];
  });
  log(deps, "channel.add", true, `${channel} ${project}`);
  const shown = label(deps, channel);
  if (previous?.project === project) return { ok: true, text: `${shown} is already on the allowlist (project ${project})` };
  if (previous) return { ok: true, text: `${shown} now belongs to project ${project} (was ${previous.project})` };
  return { ok: true, text: `added ${shown} (project ${project}); the bot can read its threads` };
}

export async function addChannel(deps: KnowledgeOpsDeps, input: string, projectInput: string): Promise<OpResult> {
  const channel = parseChannelOrLink(input);
  if (!channel) return { ok: false, text: `\`${input}\` is not a channel id (C… or G…) or a Slack message link` };
  const project = projectInput.trim();
  if (!project) return { ok: false, text: "give a project name for this channel" };
  const me = await whoAmI(deps.client);
  if (!me.ok) return { ok: false, text: `not added: ${operatorStep(me.failure, label(deps, channel), "pmk")}` };
  const added = await admitChannel(deps, me.self, channel, project);
  return added.ok ? added : { ok: false, text: `not added: ${added.text}` };
}

export function removeChannel(deps: KnowledgeOpsDeps, input: string): OpResult {
  const channel = parseChannelOrLink(input);
  if (!channel) return { ok: false, text: `\`${input}\` is not a channel id (C… or G…) or a Slack message link` };
  let found = false;
  updateThreadChannels((current) => {
    found = current.some((c) => c.channel === channel);
    return current.filter((c) => c.channel !== channel);
  });
  log(deps, "channel.remove", true, channel, found ? undefined : "not listed");
  const shown = label(deps, channel);
  return found
    ? { ok: true, text: `removed ${shown} from the allowlist; its captures stay until you forget them` }
    : { ok: true, text: `${shown} is not on the allowlist; nothing to do` };
}

export function listChannels(deps: KnowledgeOpsDeps): OpResult {
  const { threadChannels, problems } = currentKnowledge();
  const lines = threadChannels.length
    ? [`knowledge thread channels (${threadChannels.length}):`, ...threadChannels.map((c) => `  ${label(deps, c.channel)}  project ${c.project}`)]
    : ["no knowledge thread channels yet"];
  if (problems.length) lines.push("not used (fix in gateway.json):", ...problems.map((p) => `  ${p}`));
  return { ok: true, text: lines.join("\n") };
}

function describeSaved(capture: ThreadCapture, outcome: ReturnType<typeof saveCapture>["outcome"]): string {
  const where = `${capture.channel.id}/${capture.threadTs}`;
  const count = `${capture.messages.length} messages`;
  const status = capture.status.state === "complete" ? "complete" : `partial (missing: ${capture.status.missing.join("; ")})`;
  switch (outcome) {
    case "unchanged":
      return `unchanged ${where}: ${count}, ${status} (read again)`;
    case "forgotten":
      return `not saved ${where}: forgotten while it was being read`;
    case "kept-complete":
      return `kept ${where}: the earlier complete capture stays; this read was ${status}`;
    default:
      return `captured ${where}: ${count}, ${status}`;
  }
}

async function captureOne(deps: KnowledgeOpsDeps, me: Identity, ref: ThreadRef, project: string | undefined): Promise<{ ok: boolean; lines: string[] }> {
  const where = `${ref.channel}/${ref.threadTs ?? ref.ts}`;
  const blocked = (step: string) => ({ ok: false, lines: [`blocked ${where}: ${step}`] });
  if (!me.ok) return blocked(operatorStep(me.failure, label(deps, ref.channel), "pmk"));
  const knowledge = currentKnowledge();
  const lines: string[] = [];
  let entry = knowledge.threadChannels.find((c) => c.channel === ref.channel);
  if (!entry) {
    if (!project) return blocked(addCommandFor(deps, ref.channel));
    const added = await admitChannel(deps, me.self, ref.channel, project);
    if (!added.ok) return blocked(added.text);
    lines.push(added.text);
    entry = { channel: ref.channel, project };
  }
  const now = deps.now ?? (() => new Date());
  const readStartedAt = Date.now();
  const read = await readThread({ client: deps.client, sleep: deps.sleep }, ref.channel, ref.threadTs ?? ref.ts, me.self);
  if (read.kind === "not_a_thread") return blocked("not a thread (the message has no replies)");
  if (read.kind === "unavailable") return blocked(operatorStep(read.failure, label(deps, ref.channel), me.self.name));
  const capture = buildCapture({
    ref,
    read,
    project: entry.project,
    capturedBy: deps.actor,
    now: now(),
    identifierPatterns: knowledge.identifierPatterns,
  });
  const saved = saveCapture(capture, readStartedAt);
  log(deps, "capture", true, `${ref.channel}/${read.threadTs}`, saved.outcome);
  return { ok: saved.outcome !== "forgotten", lines: [...lines, describeSaved(capture, saved.outcome)] };
}

/** One line per link (plus a line for each channel added on the way). */
export async function captureLinks(
  deps: KnowledgeOpsDeps,
  inputs: readonly string[],
  project?: string,
): Promise<{ lines: string[]; failed: number }> {
  const me: Identity = await whoAmI(deps.client);
  const lines: string[] = [];
  let failed = 0;
  for (const input of inputs) {
    const ref = parseSlackMessageLink(input);
    const result = ref
      ? await captureOne(deps, me, ref, project?.trim() || undefined)
      : { ok: false, lines: [`blocked ${input}: not a Slack message link (${LINK_FORMAT})`] };
    if (!result.ok) failed++;
    lines.push(...result.lines);
  }
  return { lines, failed };
}

export function forgetLink(deps: KnowledgeOpsDeps, input: string): OpResult {
  const ref = parseSlackMessageLink(input);
  if (!ref) return { ok: false, text: `\`${input}\` is not a Slack message link (${LINK_FORMAT})` };
  const threadTs = ref.threadTs ?? ref.ts;
  const where = `${ref.channel}/${threadTs}`;
  const removed = forgetCapture(ref.channel, threadTs, new Date());
  log(deps, "forget", true, where, removed ? undefined : "nothing captured");
  return removed
    ? { ok: true, text: `forgot ${where}: deleted ${removed}` }
    : { ok: true, text: `nothing captured for ${where}` };
}

/** A links file: one link per line; blank lines and `#` comments are skipped. */
export function parseLinkFile(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s#.*$/, "").trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.split(/\s+/)[0]);
}
