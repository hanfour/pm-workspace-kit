import { appendAdminLog } from "../admin-log";
import { loadRawGatewayConfig } from "../config";
import { resolveKnowledgeConfig, updateThreadChannels, type ThreadChannel } from "./config";
import { checkChannelReadable, whoAmI, type BotIdentity } from "./read-check";
import { readThread, type ThreadRead } from "./reader";
import { operatorStep, type KnowledgeWebClient, type SlackFailure } from "./slack-api";
import { parseChannelOrLink, parseSlackMessageLink, type ThreadRef } from "./slack-link";
import { buildCapture, captureGeneration, forgetCapture, loadCapture, saveCapture, type SaveOutcome, type ThreadCapture } from "./store";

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

/** The bot token's workspace host when the link belongs to it; otherwise why not. */
function linkWorkspace(self: BotIdentity, ref: ThreadRef): { ok: true; host: string } | { ok: false; step: string } {
  if (!self.workspaceHost) return { ok: false, step: "Slack did not say which workspace the bot token belongs to; run `pmk gateway doctor`" };
  if (ref.host !== self.workspaceHost) {
    return { ok: false, step: `the link is from ${ref.host}, but the bot token belongs to ${self.workspaceHost}` };
  }
  return { ok: true, host: self.workspaceHost };
}

/** A link naming a thread_ts must point at a message of that thread. */
function notInThread(ref: ThreadRef, read: Extract<ThreadRead, { kind: "read" }>): string | undefined {
  if (!ref.threadTs || read.messages.some((m) => m.ts === ref.ts)) return undefined;
  const partly = read.status.state === "partial" ? " (in the part Slack returned)" : "";
  return `the linked message ${ref.ts} is not a reply in thread ${read.threadTs}${partly}; copy the link again from Slack`;
}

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

function describeSaved(capture: ThreadCapture, outcome: SaveOutcome): string {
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

/**
 * Read a thread with the generation it had before the read began. A link to
 * a reply only names its thread once Slack answers, so that thread is read
 * again from its own generation.
 */
async function readFromGeneration(
  deps: KnowledgeOpsDeps,
  self: BotIdentity,
  channel: string,
  ts: string,
  linked = true,
): Promise<{ read: ThreadRead; generation: number }> {
  const generation = captureGeneration(channel, ts);
  const read = await readThread({ client: deps.client, sleep: deps.sleep }, channel, ts, self);
  if (read.kind !== "read" || read.threadTs === ts) return { read, generation };
  if (!linked) throw new Error(`Slack named thread ${read.threadTs} when asked for thread ${ts}; run it again`);
  return readFromGeneration(deps, self, channel, read.threadTs, false);
}

async function captureOne(deps: KnowledgeOpsDeps, me: Identity, ref: ThreadRef, project: string | undefined): Promise<{ ok: boolean; lines: string[] }> {
  const where = `${ref.channel}/${ref.threadTs ?? ref.ts}`;
  const blocked = (step: string) => ({ ok: false, lines: [`blocked ${where}: ${step}`] });
  if (!me.ok) return blocked(operatorStep(me.failure, label(deps, ref.channel), "pmk"));
  const workspace = linkWorkspace(me.self, ref);
  if (!workspace.ok) return blocked(workspace.step);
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
  const { read, generation } = await readFromGeneration(deps, me.self, ref.channel, ref.threadTs ?? ref.ts);
  if (read.kind === "not_a_thread") return blocked("not a thread (the message has no replies)");
  if (read.kind === "unavailable") return blocked(operatorStep(read.failure, label(deps, ref.channel), me.self.name));
  const stray = notInThread(ref, read);
  if (stray) return blocked(stray);
  const capture = buildCapture({
    ref,
    workspaceHost: workspace.host,
    read,
    project: entry.project,
    capturedBy: deps.actor,
    now: now(),
    identifierPatterns: knowledge.identifierPatterns,
  });
  const saved = saveCapture(capture, generation);
  if (saved.kind === "held") {
    log(deps, "capture", false, `${ref.channel}/${read.threadTs}`, saved.message);
    return blocked(saved.message);
  }
  const { outcome } = saved.value;
  log(deps, "capture", true, `${ref.channel}/${read.threadTs}`, outcome);
  return { ok: outcome !== "forgotten", lines: [...lines, describeSaved(capture, outcome)] };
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
      ? await captureOne(deps, me, ref, project?.trim() || undefined).catch((err: unknown) => {
        const where = `${ref.channel}/${ref.threadTs ?? ref.ts}`;
        const reason = (err as Error).message ?? String(err);
        log(deps, "capture", false, where, reason);
        const step = typeof (err as NodeJS.ErrnoException).code === "string"
          ? "; check that path, and that ~/.pmk/knowledge is writable by this user and has free space, then run it again"
          : "";
        return { ok: false, lines: [`failed ${where}: could not save: ${reason}${step}`] };
      })
      : { ok: false, lines: [`blocked ${input}: not a Slack message link (${LINK_FORMAT})`] };
    if (!result.ok) failed++;
    lines.push(...result.lines);
  }
  return { lines, failed };
}

/**
 * The thread a link names, checked the way capture checks it: a capture on
 * disk that holds the linked message settles it; otherwise Slack does.
 */
async function threadForForget(
  deps: KnowledgeOpsDeps,
  self: BotIdentity,
  ref: ThreadRef,
): Promise<{ ok: true; threadTs: string } | { ok: false; step: string }> {
  const candidate = ref.threadTs ?? ref.ts;
  const local = loadCapture(ref.channel, candidate);
  if (local && (!ref.threadTs || local.messages.some((m) => m.ts === ref.ts))) return { ok: true, threadTs: candidate };
  const read = await readThread({ client: deps.client, sleep: deps.sleep }, ref.channel, candidate, self);
  if (read.kind === "unavailable") return { ok: false, step: operatorStep(read.failure, label(deps, ref.channel), self.name) };
  if (read.kind === "not_a_thread") {
    return ref.threadTs
      ? { ok: false, step: `the linked message ${ref.ts} is not a reply in thread ${ref.threadTs}; copy the link again from Slack` }
      : { ok: true, threadTs: ref.ts };
  }
  const stray = notInThread(ref, read);
  return stray ? { ok: false, step: stray } : { ok: true, threadTs: read.threadTs };
}

export async function forgetLink(deps: KnowledgeOpsDeps, input: string): Promise<OpResult> {
  const ref = parseSlackMessageLink(input);
  if (!ref) return { ok: false, text: `\`${input}\` is not a Slack message link (${LINK_FORMAT})` };
  const refused = (step: string): OpResult => {
    log(deps, "forget", false, `${ref.channel}/${ref.threadTs ?? ref.ts}`, step);
    return { ok: false, text: `not forgotten: ${step}` };
  };
  const me = await whoAmI(deps.client);
  if (!me.ok) return refused(operatorStep(me.failure, label(deps, ref.channel), "pmk"));
  const workspace = linkWorkspace(me.self, ref);
  if (!workspace.ok) return refused(workspace.step);
  const thread = await threadForForget(deps, me.self, ref);
  if (!thread.ok) return refused(thread.step);
  const where = `${ref.channel}/${thread.threadTs}`;
  const forgot = forgetCapture(ref.channel, thread.threadTs);
  if (forgot.kind === "held") return refused(forgot.message);
  const removed = forgot.value;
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
