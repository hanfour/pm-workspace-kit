import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { knowledgeRoot } from "../knowledge";
import { isRecord, readJsonFile, writeJsonFile } from "../json-store";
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

const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 25;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockIsDead(lock: string): boolean {
  try {
    const owner = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown; at?: unknown };
    if (typeof owner.pid !== "number" || typeof owner.at !== "number") throw new Error("no owner");
    return !pidAlive(owner.pid) || Date.now() - owner.at > LOCK_STALE_MS;
  } catch {
    // Unreadable or ownerless: dead only once it has sat past the stale bound.
    try {
      return Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
}

/**
 * Hold `<capture>.lock` (created with O_EXCL) for one read-compare-write of a
 * thread's files, so two processes capturing or forgetting the same thread
 * take turns. Held for milliseconds; the Slack read happens outside it.
 */
function withThreadLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (lockIsDead(lock)) {
        fs.rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`${path.basename(file, ".json")} is busy in another process (lock ${lock}); run it again`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Left by forget: a capture whose read began before this time is not saved. */
function tombstoneFile(file: string): string {
  return file.replace(/\.json$/, ".forgotten");
}

function forgottenAt(file: string): number | undefined {
  try {
    const at = (JSON.parse(fs.readFileSync(tombstoneFile(file), "utf8")) as { forgottenAt?: unknown }).forgottenAt;
    return typeof at === "string" ? Date.parse(at) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Converges on the newest complete reading: same content keeps the first
 * capture time and moves only `checkedAt`; a partial read never replaces a
 * complete one; a read that began before the thread was forgotten is
 * dropped. Written atomically under the thread's lock.
 */
export function saveCapture(
  next: ThreadCapture,
  readStartedAt: number,
): { outcome: SaveOutcome; file: string; previous?: ThreadCapture } {
  const file = threadCaptureFile(next.channel.id, next.threadTs);
  return withThreadLock(file, () => {
    const forgot = forgottenAt(file);
    if (forgot !== undefined && forgot >= readStartedAt) return { outcome: "forgotten" as const, file };
    const previous = loadCapture(next.channel.id, next.threadTs);
    if (previous && previous.status.state === "complete" && next.status.state !== "complete") {
      return { outcome: "kept-complete" as const, file, previous };
    }
    if (previous?.contentHash === next.contentHash) {
      writeJsonFile(file, { ...next, capturedAt: previous.capturedAt, capturedBy: previous.capturedBy }, { mode: 0o600 });
      return { outcome: "unchanged" as const, file, previous };
    }
    writeJsonFile(file, next, { mode: 0o600 });
    return previous ? { outcome: "updated" as const, file, previous } : { outcome: "created" as const, file };
  });
}

/**
 * Delete a capture and leave a tombstone so a capture already reading this
 * thread does not write it back. Returns the file it removed, or undefined
 * when there was none.
 */
export function forgetCapture(channel: string, threadTs: string, at: Date): string | undefined {
  const file = threadCaptureFile(channel, threadTs);
  return withThreadLock(file, () => {
    writeJsonFile(tombstoneFile(file), { forgottenAt: at.toISOString() }, { mode: 0o600 });
    try {
      fs.unlinkSync(file);
      return file;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  });
}
