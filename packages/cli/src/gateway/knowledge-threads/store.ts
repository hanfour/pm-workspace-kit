import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { knowledgeRoot } from "../knowledge/atoms";
import { isRecord, writeJsonFile } from "../json-store";
import { createOwnedLock, holderGone, readLock, releaseOwnedLock, type Holder } from "../owned-lock";
import type { PsResult } from "../service-control/observe";
import { realPs, selfStartMs } from "../service-control/real-deps";
import { isThreadChannelId, type IdentifierPattern } from "./config";
import { extractMentions, type Mention } from "./mentions";
import type { CapturedMessage, PageStatus, ReadStatus, ThreadRead } from "./reader";
import { isSlackTs, permalinkOf, type ThreadRef } from "./slack-link";

export const THREAD_CAPTURE_SCHEMA = 1 as const;

/**
 * A place in the store's one order of capture and forget commands. Taken from
 * a single counter under a store-wide lock, so a larger ticket always belongs
 * to a command that took it later. No clock decides this order.
 */
export type Ticket = number & { readonly __ticket: unique symbol };

export interface ThreadCapture {
  schema: typeof THREAD_CAPTURE_SCHEMA;
  channel: { id: string };
  threadTs: string;
  /** From the channel allowlist only; never inferred from the text. */
  project: string;
  permalink: string;
  capturedAt: string;
  checkedAt: string;
  capturedBy: string;
  /** The ticket the capture command took before it read Slack. */
  ticket: Ticket;
  status: ReadStatus;
  pages: PageStatus[];
  messages: CapturedMessage[];
  mentions: Mention[];
  /** Hash of everything but the times, the actor and the ticket: equal hash, same content. */
  contentHash: string;
}

export function threadsRoot(): string {
  return path.join(knowledgeRoot(), "threads");
}

export function threadCaptureFile(channel: string, threadTs: string): string {
  if (!isThreadChannelId(channel) || !isSlackTs(threadTs)) {
    throw new Error("a capture file is named by a channel id and a Slack ts, and this is neither");
  }
  return path.join(threadsRoot(), channel, `${threadTs}.json`);
}

export function buildCapture(args: {
  ref: ThreadRef;
  /** From auth.test, never from the link. */
  workspaceHost: string;
  read: Extract<ThreadRead, { kind: "read" }>;
  project: string;
  capturedBy: string;
  ticket: Ticket;
  now: Date;
  identifierPatterns: readonly IdentifierPattern[];
}): ThreadCapture {
  const { ref, read, project } = args;
  const permalink = permalinkOf(args.workspaceHost, ref.channel, read.threadTs);
  const mentions = extractMentions(read.messages, args.identifierPatterns, project);
  const contentHash = createHash("sha256")
    .update(JSON.stringify([project, permalink, read.status, read.messages.map((m) => m.sha256), mentions]))
    .digest("hex");
  const at = args.now.toISOString();
  return {
    schema: THREAD_CAPTURE_SCHEMA,
    channel: { id: ref.channel },
    threadTs: read.threadTs,
    project,
    permalink,
    capturedAt: at,
    checkedAt: at,
    capturedBy: args.capturedBy,
    ticket: args.ticket,
    status: read.status,
    pages: read.pages,
    messages: read.messages,
    mentions,
    contentHash,
  };
}

/** Builds before tickets wrote the same schema without one. */
type StoredCapture = Omit<ThreadCapture, "ticket"> & { ticket?: Ticket };

const isString = (v: unknown): v is string => typeof v === "string";

function isListOf<T>(v: unknown, each: (item: unknown) => item is T): v is T[] {
  return Array.isArray(v) && v.every(each);
}

function isReadStatus(v: unknown): v is ReadStatus {
  return isRecord(v) && (v.state === "complete" || (v.state === "partial" && isListOf(v.missing, isString)));
}

function isCapturedMessage(v: unknown): v is CapturedMessage {
  return isRecord(v) && isString(v.ts) && isString(v.text) && isString(v.sha256) && Array.isArray(v.files);
}

function isPageStatus(v: unknown): v is PageStatus {
  return isRecord(v) && typeof v.page === "number" && typeof v.ok === "boolean";
}

function isMention(v: unknown): v is Mention {
  return isRecord(v) && isString(v.kind);
}

/** Every field a reader of the capture touches; anything else counts as damaged. */
function isStoredCapture(v: unknown): v is StoredCapture {
  return isRecord(v) && v.schema === THREAD_CAPTURE_SCHEMA &&
    isRecord(v.channel) && isString(v.channel.id) &&
    [v.threadTs, v.project, v.permalink, v.capturedAt, v.checkedAt, v.capturedBy, v.contentHash].every(isString) &&
    (v.ticket === undefined || isTicketValue(v.ticket)) &&
    isReadStatus(v.status) && isListOf(v.pages, isPageStatus) &&
    isListOf(v.messages, isCapturedMessage) && isListOf(v.mentions, isMention);
}

/**
 * What is stored for a thread. A damaged file has an unknown ticket and
 * completeness, so no capture saves over it: only a forget removes it. It is
 * never copied, so the thread's text never gains a second name a forget could miss.
 */
type Stored = { kind: "none" } | { kind: "damaged" } | { kind: "capture"; capture: ThreadCapture };

function readStored(file: string): Stored {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") return { kind: "none" };
    throw Object.assign(new Error(`${message} ${file}`), { code, path: file });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "damaged" };
  }
  if (!isStoredCapture(value)) return { kind: "damaged" };
  // A capture without a ticket counts as ticket 0: older than any ticketed read.
  return { kind: "capture", capture: { ...value, ticket: value.ticket ?? (0 as Ticket) } };
}

/**
 * - `forgotten`: the thread was forgotten after this capture took its ticket.
 * - `superseded`: a capture with a later ticket is already stored.
 * - `kept-complete`: this read was partial and a complete one is stored.
 * - `damaged`: the stored file is not a readable capture; a forget must remove it first.
 */
export type SaveOutcome = "created" | "updated" | "unchanged" | "kept-complete" | "forgotten" | "superseded" | "damaged";

export interface SaveResult {
  outcome: SaveOutcome;
  file: string;
  previous?: ThreadCapture;
}

/** Who this process is when it takes a store lock, and how to see whether another holder still runs. */
export interface LockDeps {
  self: Holder;
  ps: (pid: number) => PsResult;
}

export type Locked<T> = { kind: "ran"; value: T } | { kind: "held"; message: string };

const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 25;

function realLockDeps(): LockDeps {
  return { self: { pid: process.pid, startMs: selfStartMs() }, ps: realPs };
}

/** How a lock's answers name what it guards. */
interface LockSubject {
  /** Who stopped while holding it, e.g. "a previous capture of C…/…". */
  stopped: string;
  /** Why it is busy now. */
  busy: string;
}

/** Why the lock cannot be taken now, or undefined while its holder may still release it. */
function deadOrOrphaned(lock: string, subject: LockSubject, ps: LockDeps["ps"]): string | undefined {
  const found = readLock(lock);
  if (found.kind === "missing") return undefined;
  const gone = found.kind === "held" ? holderGone(ps, found.holder) : "it names no holder";
  if (!gone) return undefined;
  return `${subject.stopped} stopped while holding ${lock} (${gone}); remove it if no pmk knowledge command runs, then run this again`;
}

/**
 * Hold `lock` for one read-compare-write, so processes take turns. Held for
 * milliseconds; Slack reads happen outside it. A lock is never taken over:
 * one whose holder is gone blocks until the operator removes it.
 */
function withLock<T>(lock: string, subject: LockSubject, d: LockDeps, fn: () => Locked<T>): Locked<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let first = true; !createOwnedLock(lock, d.self); first = false) {
    const timedOut = Date.now() >= deadline;
    if (first || timedOut) {
      const dead = deadOrOrphaned(lock, subject, d.ps);
      if (dead) return { kind: "held", message: dead };
    }
    if (timedOut) return { kind: "held", message: `${subject.busy}; run this again when it finishes` };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
  }
  try {
    return fn();
  } finally {
    releaseOwnedLock(lock, d.self);
  }
}

function withThreadLock<T>(file: string, d: LockDeps, fn: () => Locked<T>): Locked<T> {
  const thread = `${path.basename(path.dirname(file))}/${path.basename(file, ".json")}`;
  return withLock(`${file}.lock`, {
    stopped: `a previous capture of ${thread}`,
    busy: `${thread} is being captured or forgotten by another pmk knowledge command`,
  }, d, fn);
}

function isTicketValue(v: unknown): v is Ticket {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** The number `key` holds in `file`, 0 when the file does not exist; a damaged file stops the command. */
function readCounter(file: string, key: string, fix: string): Ticket {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0 as Ticket;
    throw err;
  }
  let value: unknown;
  try {
    value = (JSON.parse(text) as Record<string, unknown>)?.[key];
  } catch {
    value = undefined;
  }
  if (!isTicketValue(value)) throw new Error(`${file} is damaged; ${fix}`);
  return value;
}

export function ticketFile(): string {
  return path.join(threadsRoot(), "tickets.json");
}

/**
 * The next ticket. Every capture takes one before it reads Slack; every
 * forget takes one under the thread's lock.
 */
export function takeTicket(d: LockDeps = realLockDeps()): Locked<Ticket> {
  const file = ticketFile();
  return withLock(`${file}.lock`, {
    stopped: "a previous pmk knowledge command",
    busy: "another pmk knowledge command is taking a ticket",
  }, d, () => {
    const last = readCounter(file, "last", "it must hold the last ticket handed out; stop every pmk knowledge command and restore it from a backup");
    const next = (last + 1) as Ticket;
    writeJsonFile(file, { last: next }, { mode: 0o600 });
    return { kind: "ran", value: next };
  });
}

function forgottenFile(file: string): string {
  return file.replace(/\.json$/, ".forgotten");
}

/** Written by forget in builds before tickets; its presence means the thread was forgotten. */
function legacyGenerationFile(file: string): string {
  return file.replace(/\.json$/, ".generation");
}

function forgetUnderLock(file: string, d: LockDeps): Locked<Ticket> {
  const ticket = takeTicket(d);
  if (ticket.kind === "held") return ticket;
  writeJsonFile(forgottenFile(file), { forgottenAt: ticket.value }, { mode: 0o600 });
  fs.rmSync(legacyGenerationFile(file), { force: true });
  return ticket;
}

/** The ticket of the thread's last forget, 0 if never; a forget from before tickets counts as one now. */
function forgottenAt(file: string, d: LockDeps): Locked<Ticket> {
  if (fs.existsSync(legacyGenerationFile(file))) return forgetUnderLock(file, d);
  const at = readCounter(forgottenFile(file), "forgottenAt", "remove it if no pmk knowledge command runs, then forget this thread again");
  return { kind: "ran", value: at };
}

/**
 * Converges on the read with the latest ticket: a capture is dropped when the
 * thread was forgotten after its ticket, a capture with a later ticket is
 * stored, or the stored file is damaged; a partial read never replaces a complete one; same content keeps
 * the first capture time and moves only `checkedAt`. Written atomically under
 * the thread's lock.
 */
export function saveCapture(next: ThreadCapture, lock: LockDeps = realLockDeps()): Locked<SaveResult> {
  const file = threadCaptureFile(next.channel.id, next.threadTs);
  return withThreadLock(file, lock, (): Locked<SaveResult> => {
    const forgot = forgottenAt(file, lock);
    if (forgot.kind === "held") return forgot;
    const done = (r: SaveResult): Locked<SaveResult> => ({ kind: "ran", value: r });
    if (forgot.value > next.ticket) return done({ outcome: "forgotten", file });
    const stored = readStored(file);
    if (stored.kind === "damaged") return done({ outcome: "damaged", file });
    const previous = stored.kind === "capture" ? stored.capture : undefined;
    if (previous && previous.ticket > next.ticket) return done({ outcome: "superseded", file, previous });
    if (previous && previous.status.state === "complete" && next.status.state !== "complete") {
      return done({ outcome: "kept-complete", file, previous });
    }
    if (previous?.contentHash === next.contentHash) {
      writeJsonFile(file, { ...next, capturedAt: previous.capturedAt, capturedBy: previous.capturedBy }, { mode: 0o600 });
      return done({ outcome: "unchanged", file, previous });
    }
    writeJsonFile(file, next, { mode: 0o600 });
    return done(previous ? { outcome: "updated", file, previous } : { outcome: "created", file });
  });
}

/**
 * The capture file and every other copy of its text: a `.corrupt-*` copy an
 * earlier build's read set aside, or the temp file of a write that stopped
 * before its rename.
 */
function copiesOf(file: string): string[] {
  const base = path.basename(file);
  let names: string[];
  try {
    names = fs.readdirSync(path.dirname(file));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names
    .filter((n) => n === base || n.startsWith(`${base}.corrupt-`) || n.startsWith(`.${base}.tmp.`))
    .map((n) => path.join(path.dirname(file), n));
}

/** Whether any file holding text of this thread is on disk, damaged or not. */
export function hasStoredText(channel: string, threadTs: string): boolean {
  return copiesOf(threadCaptureFile(channel, threadTs)).length > 0;
}

/** Whether anything of this thread is on disk: its text in any copy, or the record that it was forgotten. */
export function hasStoredFiles(channel: string, threadTs: string): boolean {
  const file = threadCaptureFile(channel, threadTs);
  return hasStoredText(channel, threadTs) || fs.existsSync(forgottenFile(file)) || fs.existsSync(legacyGenerationFile(file));
}

/**
 * Record the forget at a new ticket, so no capture that took its ticket
 * earlier writes the thread back, then delete the capture and every copy of
 * it. The value is the files it removed.
 */
export function forgetCapture(
  channel: string,
  threadTs: string,
  lock: LockDeps = realLockDeps(),
): Locked<string[]> {
  const file = threadCaptureFile(channel, threadTs);
  return withThreadLock(file, lock, (): Locked<string[]> => {
    const forgot = forgetUnderLock(file, lock);
    if (forgot.kind === "held") return forgot;
    const removed = copiesOf(file);
    for (const copy of removed) fs.rmSync(copy, { force: true });
    return { kind: "ran", value: removed };
  });
}
