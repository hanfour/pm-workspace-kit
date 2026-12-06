import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { knowledgeRoot } from "../knowledge";
import { isRecord, readJsonFile, writeJsonFile } from "../json-store";
import { createOwnedLock, holderGone, readLock, releaseOwnedLock, type Holder } from "../owned-lock";
import type { PsResult } from "../service-control/observe";
import { realPs, selfStartMs } from "../service-control/real-deps";
import { isThreadChannelId, type IdentifierPattern } from "./config";
import { extractMentions, type Mention } from "./mentions";
import type { CapturedMessage, PageStatus, ReadStatus, ThreadRead } from "./reader";
import { isSlackTs, permalinkOf, type ThreadRef } from "./slack-link";

export const THREAD_CAPTURE_SCHEMA = 1 as const;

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
  status: ReadStatus;
  pages: PageStatus[];
  messages: CapturedMessage[];
  mentions: Mention[];
  /** Hash of everything but the times and the actor: equal hash, same content. */
  contentHash: string;
}

export function threadsRoot(): string {
  return path.join(knowledgeRoot(), "threads");
}

export function threadCaptureFile(channel: string, threadTs: string): string {
  if (!isThreadChannelId(channel) || !isSlackTs(threadTs)) {
    throw new Error(`not a channel id and thread ts: ${channel} ${threadTs}`);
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
    status: read.status,
    pages: read.pages,
    messages: read.messages,
    mentions,
    contentHash,
  };
}

function isCapture(v: unknown): v is ThreadCapture {
  return isRecord(v) && v.schema === THREAD_CAPTURE_SCHEMA && typeof v.contentHash === "string" &&
    isRecord(v.status) && typeof v.capturedAt === "string";
}

export function loadCapture(channel: string, threadTs: string): ThreadCapture | undefined {
  return readJsonFile(threadCaptureFile(channel, threadTs), isCapture);
}

export type SaveOutcome = "created" | "updated" | "unchanged" | "kept-complete" | "forgotten";

export interface SaveResult {
  outcome: SaveOutcome;
  file: string;
  previous?: ThreadCapture;
}

/** Who this process is when it takes a thread's lock, and how to see whether another holder still runs. */
export interface ThreadLockDeps {
  self: Holder;
  ps: (pid: number) => PsResult;
}

export type ThreadLocked<T> = { kind: "ran"; value: T } | { kind: "held"; message: string };

const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 25;

function realThreadLockDeps(): ThreadLockDeps {
  return { self: { pid: process.pid, startMs: selfStartMs() }, ps: realPs };
}

/** Why the lock cannot be taken now, or undefined while its holder may still release it. */
function deadOrOrphaned(lock: string, thread: string, ps: ThreadLockDeps["ps"]): string | undefined {
  const found = readLock(lock);
  if (found.kind === "missing") return undefined;
  const gone = found.kind === "held" ? holderGone(ps, found.holder) : "it names no holder";
  if (!gone) return undefined;
  return `a previous capture of ${thread} stopped while holding ${lock} (${gone}); remove it if no pmk knowledge command runs, then run this again`;
}

/**
 * Hold `<capture>.lock` for one read-compare-write of a thread's files, so two
 * processes capturing or forgetting the same thread take turns. Held for
 * milliseconds; the Slack read happens outside it. A lock is never taken over:
 * one whose holder is gone blocks this thread until the operator removes it.
 */
function withThreadLock<T>(file: string, d: ThreadLockDeps, fn: () => T): ThreadLocked<T> {
  const lock = `${file}.lock`;
  const thread = `${path.basename(path.dirname(file))}/${path.basename(file, ".json")}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let first = true; !createOwnedLock(lock, d.self); first = false) {
    const timedOut = Date.now() >= deadline;
    if (first || timedOut) {
      const dead = deadOrOrphaned(lock, thread, d.ps);
      if (dead) return { kind: "held", message: dead };
    }
    if (timedOut) {
      return { kind: "held", message: `${thread} is being captured or forgotten by another pmk knowledge command; run this again when it finishes` };
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
  }
  try {
    return { kind: "ran", value: fn() };
  } finally {
    releaseOwnedLock(lock, d.self);
  }
}

/**
 * How many times the thread was forgotten. Changed only under the thread's
 * lock; a capture saves only if it is unchanged since its read began.
 */
function generationFile(file: string): string {
  return file.replace(/\.json$/, ".generation");
}

function generationAt(file: string): number {
  const at = generationFile(file);
  let text: string;
  try {
    text = fs.readFileSync(at, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  let value: unknown;
  try {
    value = (JSON.parse(text) as { generation?: unknown }).generation;
  } catch {
    value = undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${at} is damaged; remove it if no pmk knowledge command runs, then forget this thread again`);
  }
  return value;
}

/** Read before a capture reads Slack; pass it to saveCapture. */
export function captureGeneration(channel: string, threadTs: string): number {
  return generationAt(threadCaptureFile(channel, threadTs));
}

/**
 * Converges on the newest complete reading: same content keeps the first
 * capture time and moves only `checkedAt`; a partial read never replaces a
 * complete one; a read that began before the thread was forgotten
 * (`generation` no longer current) is dropped. Written atomically under the
 * thread's lock.
 */
export function saveCapture(
  next: ThreadCapture,
  generation: number,
  lock: ThreadLockDeps = realThreadLockDeps(),
): ThreadLocked<SaveResult> {
  const file = threadCaptureFile(next.channel.id, next.threadTs);
  return withThreadLock(file, lock, (): SaveResult => {
    if (generationAt(file) !== generation) return { outcome: "forgotten", file };
    const previous = loadCapture(next.channel.id, next.threadTs);
    if (previous && previous.status.state === "complete" && next.status.state !== "complete") {
      return { outcome: "kept-complete", file, previous };
    }
    if (previous?.contentHash === next.contentHash) {
      writeJsonFile(file, { ...next, capturedAt: previous.capturedAt, capturedBy: previous.capturedBy }, { mode: 0o600 });
      return { outcome: "unchanged", file, previous };
    }
    writeJsonFile(file, next, { mode: 0o600 });
    return previous ? { outcome: "updated", file, previous } : { outcome: "created", file };
  });
}

/**
 * Advance the thread's generation, so a capture already reading it does not
 * write it back, then delete the capture. The value is the file it removed,
 * or undefined when there was none.
 */
export function forgetCapture(
  channel: string,
  threadTs: string,
  lock: ThreadLockDeps = realThreadLockDeps(),
): ThreadLocked<string | undefined> {
  const file = threadCaptureFile(channel, threadTs);
  return withThreadLock(file, lock, () => {
    writeJsonFile(generationFile(file), { generation: generationAt(file) + 1 }, { mode: 0o600 });
    try {
      fs.unlinkSync(file);
      return file;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  });
}
