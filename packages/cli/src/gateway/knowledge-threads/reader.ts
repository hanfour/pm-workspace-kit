import { createHash } from "node:crypto";
import {
  classifySlackError,
  describeFailure,
  logSlackDetail,
  UNREADABLE_TEXT,
  type KnowledgeWebClient,
  type SlackFailure,
  type SlackMessage,
} from "./slack-api";

export type MessageOrigin = "human" | "bot" | "gateway";

export interface CapturedMessage {
  ts: string;
  user?: string;
  botId?: string;
  subtype?: string;
  origin: MessageOrigin;
  text: string;
  editedTs?: string;
  /** Names and types only; contents are never fetched. */
  files: Array<{ name: string; filetype: string; read: false }>;
  sha256: string;
}

export type ReadStatus = { state: "complete" } | { state: "partial"; missing: string[] };

export interface PageStatus {
  page: number;
  ok: boolean;
  messages: number;
  retries: number;
  error?: string;
}

export type ThreadRead =
  | { kind: "read"; threadTs: string; status: ReadStatus; pages: PageStatus[]; messages: CapturedMessage[] }
  | { kind: "not_a_thread" }
  | { kind: "unavailable"; failure: SlackFailure; pages: PageStatus[] };

/** The gateway's own identity, so its messages are never taken for a person's. */
export interface SelfIdentity {
  userId?: string;
  botId?: string;
}

export interface ReaderDeps {
  client: KnowledgeWebClient;
  sleep?: (ms: number) => Promise<void>;
}

const PAGE_LIMIT = 200;
const MAX_PAGES = 100;
const MAX_RETRIES = 3;
/** Total Retry-After waiting one thread may spend; past it the read is partial. */
export const RATE_LIMIT_BUDGET_SEC = 300;

const SLACK_TS = /^\d{1,12}\.\d{1,8}$/;

const isTs = (value: unknown): value is string => typeof value === "string" && SLACK_TS.test(value);

/** Every message of a page has a Slack ts and, when it has one, a Slack thread_ts; otherwise none is used. */
function readMessages(messages: SlackMessage[]): ReadMessage[] | undefined {
  const bad = messages.find((m) => !isTs(m.ts) || (m.thread_ts !== undefined && !isTs(m.thread_ts)));
  if (!bad) return messages as ReadMessage[];
  logSlackDetail(`${UNREADABLE_TEXT} (a message ts or thread_ts)`, JSON.stringify({ ts: bad.ts, thread_ts: bad.thread_ts }));
  return undefined;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function originOf(m: SlackMessage, self: SelfIdentity): MessageOrigin {
  if ((self.userId && m.user === self.userId) || (self.botId && m.bot_id === self.botId)) return "gateway";
  if (m.bot_id || m.app_id || m.bot_profile || m.subtype === "bot_message") return "bot";
  return "human";
}

function toCaptured(m: SlackMessage & { ts: string }, self: SelfIdentity): CapturedMessage {
  const files = (m.files ?? []).map((f) => ({
    name: f.name ?? f.title ?? "(unnamed)",
    filetype: f.filetype ?? "unknown",
    read: false as const,
  }));
  const text = m.text ?? "";
  const editedTs = m.edited?.ts;
  const sha256 = createHash("sha256")
    .update(JSON.stringify([m.ts, m.user ?? null, m.bot_id ?? null, m.subtype ?? null, text, editedTs ?? null, files]))
    .digest("hex");
  return {
    ts: m.ts,
    ...(m.user ? { user: m.user } : {}),
    ...(m.bot_id ? { botId: m.bot_id } : {}),
    ...(m.subtype ? { subtype: m.subtype } : {}),
    origin: originOf(m, self),
    text,
    ...(editedTs ? { editedTs } : {}),
    files,
    sha256,
  };
}

type ReadMessage = SlackMessage & { ts: string };

type PageResult =
  | { ok: true; messages: ReadMessage[]; nextCursor?: string; hasMore: boolean; retries: number; waitedMs: number }
  | { ok: false; failure: SlackFailure; retries: number; waitedMs: number; overBudget: boolean };

async function fetchPage(
  deps: ReaderDeps,
  channel: string,
  ts: string,
  cursor: string | undefined,
  budgetMs: number,
): Promise<PageResult> {
  const sleep = deps.sleep ?? defaultSleep;
  let waitedMs = 0;
  for (let retries = 0; ; retries++) {
    try {
      const res = await deps.client.conversations.replies({
        channel,
        ts,
        limit: PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      const messages = readMessages(res.messages ?? []);
      if (!messages) return { ok: false, failure: { kind: "unreadable" }, retries, waitedMs, overBudget: false };
      const next = res.response_metadata?.next_cursor;
      return { ok: true, messages, ...(next ? { nextCursor: next } : {}), hasMore: res.has_more === true, retries, waitedMs };
    } catch (err) {
      const failure = classifySlackError(err);
      if (failure.kind !== "rate_limited" || retries >= MAX_RETRIES) return { ok: false, failure, retries, waitedMs, overBudget: false };
      const wait = Math.max(failure.retryAfterSec, 1) * 1000;
      if (waitedMs + wait > budgetMs) return { ok: false, failure, retries, waitedMs, overBudget: true };
      await sleep(wait);
      waitedMs += wait;
    }
  }
}

/** A reply_count is used only as a whole number, since the status quotes it. */
function replyCountOf(m: ReadMessage | undefined): number | undefined {
  const count: unknown = m?.reply_count;
  return Number.isSafeInteger(count) && (count as number) >= 0 ? (count as number) : undefined;
}

/** The ts of the thread a first page belongs to, or undefined when it is no thread. */
function threadOf(first: ReadMessage | undefined, requested: string): string | undefined {
  if (!first) return undefined;
  if (first.thread_ts) return first.thread_ts;
  return (replyCountOf(first) ?? 0) > 0 ? requested : undefined;
}

/**
 * Read every reply Slack shows for a thread, page by page. "complete" means
 * every page Slack offered at this moment was read; it says nothing about
 * messages deleted earlier.
 */
export async function readThread(
  deps: ReaderDeps,
  channel: string,
  ts: string,
  self: SelfIdentity,
): Promise<ThreadRead> {
  let threadTs = ts;
  const pages: PageStatus[] = [];
  const byTs = new Map<string, CapturedMessage>();
  let cursor: string | undefined;
  let missing: string[] = [];
  let replyCount: number | undefined;
  let waitedMs = 0;
  for (let page = 1; ; page++) {
    const result = await fetchPage(deps, channel, threadTs, cursor, RATE_LIMIT_BUDGET_SEC * 1000 - waitedMs);
    waitedMs += result.waitedMs;
    if (!result.ok) {
      pages.push({ page, ok: false, messages: 0, retries: result.retries, error: describeFailure(result.failure) });
      if (page === 1) return { kind: "unavailable", failure: result.failure, pages };
      const last = [...byTs.keys()].pop();
      const why = result.overBudget ? ` past the ${RATE_LIMIT_BUDGET_SEC} s wait budget for this thread` : "";
      missing = [`replies after ${last} (page ${page}): ${describeFailure(result.failure)}${why}`];
      break;
    }
    if (page === 1) {
      const parent = threadOf(result.messages[0], threadTs);
      if (!parent) return { kind: "not_a_thread" };
      if (parent !== threadTs && threadTs === ts) {
        threadTs = parent;
        page = 0;
        continue;
      }
      replyCount = replyCountOf(result.messages[0]);
    }
    pages.push({ page, ok: true, messages: result.messages.length, retries: result.retries });
    for (const m of result.messages) {
      if (!byTs.has(m.ts)) byTs.set(m.ts, toCaptured(m, self));
    }
    cursor = result.nextCursor;
    if (!cursor) {
      if (result.hasMore) {
        missing = [`replies after ${[...byTs.keys()].pop()}: Slack said more replies exist but gave no cursor`];
      }
      break;
    }
    if (page >= MAX_PAGES) {
      missing = [`replies after page ${page}: stopped at the ${MAX_PAGES}-page limit`];
      break;
    }
  }
  // Slack ts strings share one fixed width, so text order is time order; as
  // numbers they exceed double precision.
  const messages = [...byTs.values()].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const repliesRead = messages.filter((m) => m.ts !== threadTs).length;
  if (missing.length === 0 && replyCount !== undefined && repliesRead < replyCount) {
    missing = [`${replyCount - repliesRead} of ${replyCount} replies the parent counts were not returned`];
  }
  return {
    kind: "read",
    threadTs,
    status: missing.length ? { state: "partial", missing } : { state: "complete" },
    pages,
    messages,
  };
}
