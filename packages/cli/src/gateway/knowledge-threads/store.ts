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
  read: Extract<ThreadRead, { kind: "read" }>;
  project: string;
  capturedBy: string;
  now: Date;
  identifierPatterns: readonly IdentifierPattern[];
}): ThreadCapture {
  const { ref, read, project } = args;
  const permalink = permalinkOf(ref.host, ref.channel, read.threadTs);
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

export type SaveOutcome = "created" | "updated" | "unchanged" | "kept-complete";

/**
 * Converges on the newest complete reading: same content keeps the first
 * capture time and moves only `checkedAt`; a partial read never replaces a
 * complete one. Written atomically.
 */
export function saveCapture(next: ThreadCapture): { outcome: SaveOutcome; file: string; previous?: ThreadCapture } {
  const file = threadCaptureFile(next.channel.id, next.threadTs);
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
}

/** Delete a capture; returns the file it removed, or undefined when there was none. */
export function deleteCapture(channel: string, threadTs: string): string | undefined {
  const file = threadCaptureFile(channel, threadTs);
  try {
    fs.unlinkSync(file);
    return file;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}
