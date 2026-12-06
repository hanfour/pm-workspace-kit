import { appendAdminLog } from "../admin-log";
import { shareableReason } from "../shareable-error";
import { loadRawGatewayConfig } from "../config";
import { configErrorAnswer, GatewayConfigError } from "../config-error";
import { problemText, resolveKnowledgeConfig, updateThreadChannels, type ThreadChannel } from "./config";
import { checkChannelReadable, whoAmI, type BotIdentity } from "./read-check";
import { readThread, type ThreadRead } from "./reader";
import { isSlackSdkError, logSlackDetail, operatorStep, type KnowledgeWebClient, type SlackFailure } from "./slack-api";
import { parseChannelOrLink, parseSlackMessageLink, type ThreadRef } from "./slack-link";
import { buildCapture, forgetCapture, hasStoredFiles, hasStoredText, saveCapture, takeTicket, type SaveResult, type Locked, type ThreadCapture, type Ticket } from "./store";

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
    logSlackDetail(`a link from ${ref.host} was refused; the bot token's workspace is`, self.workspaceHost);
    return { ok: false, step: `the link is from ${ref.host}, a different Slack workspace than the bot token; the host's console log names the token's workspace` };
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
    const step = operatorStep(check.failure, label(deps, channel));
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

function notAChannel(input: string): OpResult {
  return { ok: false, text: `\`${input}\` is not a channel id (C… or G…) or a Slack message link` };
}

/** Why a link from another workspace than the bot token's cannot name a channel here; a bare id has no link. */
function foreignLink(self: BotIdentity, link: ThreadRef | undefined): string | undefined {
  if (!link) return undefined;
  const workspace = linkWorkspace(self, link);
  return workspace.ok ? undefined : workspace.step;
}

export async function addChannel(deps: KnowledgeOpsDeps, input: string, projectInput: string): Promise<OpResult> {
  const target = parseChannelOrLink(input);
  if (!target) return notAChannel(input);
  const { channel } = target;
  const project = projectInput.trim();
  if (!project) return { ok: false, text: "give a project name for this channel" };
  const me = await whoAmI(deps.client);
  if (!me.ok) return { ok: false, text: `not added: ${operatorStep(me.failure, label(deps, channel))}` };
  const foreign = foreignLink(me.self, target.link);
  if (foreign) {
    log(deps, "channel.add", false, `${channel} ${project}`, foreign);
    return { ok: false, text: `not added: ${foreign}` };
  }
  const added = await admitChannel(deps, me.self, channel, project);
  return added.ok ? added : { ok: false, text: `not added: ${added.text}` };
}

async function removalRefusal(deps: KnowledgeOpsDeps, channel: string, link: ThreadRef | undefined): Promise<string | undefined> {
  if (!link) return undefined;
  const me = await whoAmI(deps.client);
  return me.ok ? foreignLink(me.self, link) : operatorStep(me.failure, label(deps, channel));
}

export async function removeChannel(deps: KnowledgeOpsDeps, input: string): Promise<OpResult> {
  const target = parseChannelOrLink(input);
  if (!target) return notAChannel(input);
  const { channel } = target;
  const refused = await removalRefusal(deps, channel, target.link);
  if (refused) {
    log(deps, "channel.remove", false, channel, refused);
    return { ok: false, text: `not removed: ${refused}` };
  }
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
  if (problems.length) {
    const show = deps.surface === "cli" ? "with-detail" : "position-only";
    lines.push("not used (fix in gateway.json):", ...problems.map((p) => `  ${problemText(p, show)}`));
    if (show === "position-only") {
      for (const p of problems) console.warn(`[pmk] gateway.json ${problemText(p, "with-detail")}`);
    }
  }
  return { ok: true, text: lines.join("\n") };
}

function statusOf(capture: ThreadCapture): string {
  return capture.status.state === "complete" ? "complete" : `partial (missing: ${capture.status.missing.join("; ")})`;
}

function describe(capture: ThreadCapture): string {
  return `${capture.messages.length} messages, ${statusOf(capture)}`;
}

function forgetCommandFor(deps: KnowledgeOpsDeps, link: string): string {
  return deps.surface === "slack" ? `/pmk admin knowledge forget ${link}` : `pmk knowledge forget-thread ${link}`;
}

function describeSaved(deps: KnowledgeOpsDeps, capture: ThreadCapture, saved: SaveResult): string {
  const where = `${capture.channel.id}/${capture.threadTs}`;
  switch (saved.outcome) {
    case "unchanged":
      return `unchanged ${where}: ${describe(capture)} (read again)`;
    case "forgotten":
      return `not saved ${where}: forgotten after this capture started`;
    case "superseded":
      return `not saved ${where}: a newer read is already stored${saved.previous ? ` (${describe(saved.previous)})` : ""}`;
    case "damaged":
      return `not saved ${where}: a damaged capture is stored at ${saved.file}; run \`${forgetCommandFor(deps, capture.permalink)}\` to remove it, then capture again`;
    case "kept-complete":
      return `kept ${where}: the earlier complete capture stays; this read was ${statusOf(capture)}`;
    default:
      return `captured ${where}: ${describe(capture)}`;
  }
}

/** A link to a reply names its thread only once Slack answers; that thread is then read from its parent. */
async function readLinkedThread(deps: KnowledgeOpsDeps, self: BotIdentity, channel: string, ts: string): Promise<ThreadRead> {
  const read = await readThread({ client: deps.client, sleep: deps.sleep }, channel, ts, self);
  if (read.kind !== "read" || read.threadTs === ts) return read;
  const parent = await readThread({ client: deps.client, sleep: deps.sleep }, channel, read.threadTs, self);
  if (parent.kind === "read" && parent.threadTs !== read.threadTs) {
    logSlackDetail("Slack named another thread than the one asked for", `${parent.threadTs} for ${read.threadTs}`);
    return { kind: "unavailable", failure: { kind: "unreadable" }, pages: parent.pages };
  }
  return parent;
}

async function captureOne(
  deps: KnowledgeOpsDeps,
  me: Identity,
  ticket: Ticket,
  ref: ThreadRef,
  project: string | undefined,
): Promise<{ ok: boolean; lines: string[] }> {
  const where = `${ref.channel}/${ref.threadTs ?? ref.ts}`;
  const blocked = (step: string) => ({ ok: false, lines: [`blocked ${where}: ${step}`] });
  if (!me.ok) return blocked(operatorStep(me.failure, label(deps, ref.channel)));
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
  const read = await readLinkedThread(deps, me.self, ref.channel, ref.threadTs ?? ref.ts);
  if (read.kind === "not_a_thread") return blocked("not a thread (the message has no replies)");
  if (read.kind === "unavailable") return blocked(operatorStep(read.failure, label(deps, ref.channel)));
  const stray = notInThread(ref, read);
  if (stray) return blocked(stray);
  const capture = buildCapture({
    ref,
    workspaceHost: workspace.host,
    read,
    project: entry.project,
    capturedBy: deps.actor,
    ticket,
    now: now(),
    identifierPatterns: knowledge.identifierPatterns,
  });
  const saved = saveCapture(capture);
  if (saved.kind === "held") {
    log(deps, "capture", false, `${ref.channel}/${read.threadTs}`, saved.message);
    return blocked(saved.message);
  }
  const { outcome } = saved.value;
  log(deps, "capture", true, `${ref.channel}/${read.threadTs}`, outcome);
  return { ok: outcome !== "forgotten" && outcome !== "superseded" && outcome !== "damaged", lines: [...lines, describeSaved(deps, capture, saved.value)] };
}

/**
 * What a failed save may say on Slack and in admin.log. A file error's message
 * names a path built from Slack's ts, and any other error's message is not
 * known to be safe, so both go to the host's console log and the answer
 * carries only the error code or a fixed text.
 */
function saveFailure(err: unknown): { reason: string; step: string } {
  if (err instanceof GatewayConfigError || err instanceof SyntaxError || isSlackSdkError(err)) {
    return { reason: shareableReason(err), step: "" };
  }
  console.warn(`[pmk] could not save a thread capture: ${err instanceof Error ? err.message : String(err)}`);
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code)
    ? { reason: `${code} (the host's console log names the file)`, step: "; check that ~/.pmk/knowledge is writable by this user and has free space, then run it again" }
    : { reason: "an unexpected error (the host's console log has it)", step: "" };
}

function couldNotSave(deps: KnowledgeOpsDeps, where: string, err: unknown): { ok: false; lines: string[] } {
  const { reason, step } = saveFailure(err);
  log(deps, "capture", false, where, reason);
  if (err instanceof GatewayConfigError) return { ok: false, lines: [`failed ${where}: ${configErrorAnswer(err)}`] };
  return { ok: false, lines: [`failed ${where}: could not save: ${reason}${step}`] };
}

/**
 * One line per link (plus a line for each channel added on the way). The
 * command takes one ticket before its first Slack call and every link uses
 * it, so a forget that lands anywhere after the command started wins.
 */
export async function captureLinks(
  deps: KnowledgeOpsDeps,
  inputs: readonly string[],
  project?: string,
): Promise<{ lines: string[]; failed: number }> {
  let ticket: Locked<Ticket>;
  try {
    ticket = takeTicket();
  } catch (err) {
    return { lines: inputs.flatMap((input) => couldNotSave(deps, input, err).lines), failed: inputs.length };
  }
  if (ticket.kind === "held") {
    const { message } = ticket;
    return { lines: inputs.map((input) => `blocked ${input}: ${message}`), failed: inputs.length };
  }
  const me: Identity = await whoAmI(deps.client);
  const lines: string[] = [];
  let failed = 0;
  for (const input of inputs) {
    const ref = parseSlackMessageLink(input);
    const result = ref
      ? await captureOne(deps, me, ticket.value, ref, project?.trim() || undefined)
        .catch((err: unknown) => couldNotSave(deps, `${ref.channel}/${ref.threadTs ?? ref.ts}`, err))
      : { ok: false, lines: [`blocked ${input}: not a Slack message link (${LINK_FORMAT})`] };
    if (!result.ok) failed++;
    lines.push(...result.lines);
  }
  return { lines, failed };
}

/**
 * The thread a link names. A link with thread_ts names it, and so does a bare
 * link with text stored under its ts, so a thread Slack no longer has can
 * still be forgotten. Only a bare link to a reply needs Slack to name its parent.
 * A thread_ts that differs from a message ts with files of its own names two
 * threads, and neither is forgotten.
 */
async function threadForForget(
  deps: KnowledgeOpsDeps,
  self: BotIdentity,
  ref: ThreadRef,
): Promise<{ ok: true; threadTs: string } | { ok: false; step: string }> {
  if (ref.threadTs) {
    if (ref.threadTs === ref.ts || !hasStoredFiles(ref.channel, ref.ts)) return { ok: true, threadTs: ref.threadTs };
    const step = `the link names two threads, ${ref.channel}/${ref.ts} (the linked message) and ${ref.channel}/${ref.threadTs} (its thread_ts); forget each by its own parent link`;
    return { ok: false, step };
  }
  if (hasStoredText(ref.channel, ref.ts)) return { ok: true, threadTs: ref.ts };
  const read = await readThread({ client: deps.client, sleep: deps.sleep }, ref.channel, ref.ts, self);
  if (read.kind === "unavailable") return { ok: false, step: operatorStep(read.failure, label(deps, ref.channel)) };
  return { ok: true, threadTs: read.kind === "read" ? read.threadTs : ref.ts };
}

export async function forgetLink(deps: KnowledgeOpsDeps, input: string): Promise<OpResult> {
  const ref = parseSlackMessageLink(input);
  if (!ref) return { ok: false, text: `\`${input}\` is not a Slack message link (${LINK_FORMAT})` };
  const refused = (step: string): OpResult => {
    log(deps, "forget", false, `${ref.channel}/${ref.threadTs ?? ref.ts}`, step);
    return { ok: false, text: `not forgotten: ${step}` };
  };
  const me = await whoAmI(deps.client);
  if (!me.ok) return refused(operatorStep(me.failure, label(deps, ref.channel)));
  const workspace = linkWorkspace(me.self, ref);
  if (!workspace.ok) return refused(workspace.step);
  const thread = await threadForForget(deps, me.self, ref);
  if (!thread.ok) return refused(thread.step);
  const where = `${ref.channel}/${thread.threadTs}`;
  const forgot = forgetCapture(ref.channel, thread.threadTs);
  if (forgot.kind === "held") return refused(forgot.message);
  const removed = forgot.value;
  log(deps, "forget", true, where, removed.length ? undefined : "nothing captured");
  return removed.length
    ? { ok: true, text: `forgot ${where}: deleted ${removed.join(", ")}` }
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
