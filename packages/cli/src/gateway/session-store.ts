import * as fs from "node:fs";
import * as path from "node:path";
import type { ChatMessage } from "@pmk/shared";
import { gatewayDir } from "./config";
import { isRecord, readJsonFile, writeJsonFile } from "./json-store";
import { assertSafeSegment } from "./conversation-scope";
export { assertSafeSegment } from "./conversation-scope";
import { ConversationHistoryError, recoverConversation } from "./conversation-history";

/**
 * Where Slack-user-scoped state lives.
 *
 *   ~/.pmk/gateway/slack/users/<userId>/session.json           ← main DM
 *   ~/.pmk/gateway/slack/users/<userId>/threads/<ts>/session.json
 *   ~/.pmk/gateway/slack/users/<userId>/cases/<name>.json
 *
 * Channel-scoped state mirrors that under .../channels/<channelId>/.
 *
 * Each session.json is a bounded ChatMessage prompt cache for that
 * conversation. "main" = top-level DM / channel chat (no Slack thread).
 * `threads/<ts>/` = a specific Slack thread; sessions are isolated per
 * thread so context from thread A doesn't leak into thread B.
 *
 * Cases are owned per-user; v0.7.0 doesn't implement cross-user case
 * visibility (use channel cases for that).
 */

const PLATFORM_SLACK = "slack";

/**
 * Slack-derived IDs (user/channel/thread_ts) become on-disk path
 * segments. Slack never emits path separators in these, but the values
 * originate from an external payload, so we never trust them blindly:
 * a `/`, `\`, `..`, or control char would let a crafted/forged event
 * escape `~/.pmk/gateway/`. Reject anything that isn't a flat segment.
 */

function userDir(slackUserId: string, threadTs?: string): string {
  const base = path.join(
    gatewayDir(),
    PLATFORM_SLACK,
    "users",
    assertSafeSegment(slackUserId, "userId"),
  );
  return threadTs
    ? path.join(base, "threads", assertSafeSegment(threadTs, "threadTs"))
    : base;
}

function channelDir(slackChannelId: string, threadTs?: string): string {
  const base = path.join(
    gatewayDir(),
    PLATFORM_SLACK,
    "channels",
    assertSafeSegment(slackChannelId, "channelId"),
  );
  return threadTs
    ? path.join(base, "threads", assertSafeSegment(threadTs, "threadTs"))
    : base;
}

/**
 * Channel meta lives at the channel root regardless of thread —
 * activeCase, lastActiveAt are channel-wide, not thread-scoped.
 */
function channelRootDir(slackChannelId: string): string {
  return path.join(
    gatewayDir(),
    PLATFORM_SLACK,
    "channels",
    assertSafeSegment(slackChannelId, "channelId"),
  );
}

export interface UserSession {
  userId: string;
  /** Slack handle / display name; populated when known. */
  displayName?: string;
  messages: ChatMessage[];
  /** When the user last interacted with the bot (ms epoch). */
  lastActiveAt: number;
  /** Approx token tally — for `pmk gateway stats`. */
  approxTokens: number;
  /** Number of turns. */
  turns: number;
  /** Revision of the canonical append-only history behind this prompt cache. */
  historyRevision?: number;
}

export interface ChannelMeta {
  channelId: string;
  /** Currently-active case name in this channel, if any. */
  activeCase?: string;
  lastActiveAt: number;
}

/* v0.13: the `ChannelChatSession` type + `loadChannelChatSession` /
 * `saveChannelChatSession` helpers that previously lived here are
 * gone. They modelled the channel free-chat history as a single
 * read-modify-write blob (`chat-session.json`) which raced when
 * parallel @-mentions in the same channel both loaded → mutated →
 * saved. Free-chat now uses the append-only `gateway/channel-log.ts`
 * module; on-disk files migrate automatically on first load. */

/**
 * Lenient validators for on-disk state. They check only the
 * load-bearing field (a session's `messages` array) and otherwise tolerate
 * legacy / partially-written files — the loaders back-fill the rest. This
 * deliberately never rejects a real session over a missing numeric field
 * (which would silently wipe a user's history); it only rejects genuinely
 * unusable shapes (non-object, no messages array, unparseable).
 */
const isStoredUserSession = (
  v: unknown,
): v is Partial<UserSession> & { messages: ChatMessage[] } =>
  isRecord(v) && Array.isArray(v.messages);

const isStoredChannelMeta = (v: unknown): v is Partial<ChannelMeta> =>
  isRecord(v);

/** Read + normalise a user session file. undefined when absent/corrupt. */
function readUserSessionFile(
  file: string,
  fallbackUserId: string,
): UserSession | undefined {
  const raw = readJsonFile(file, isStoredUserSession);
  if (!raw) return undefined;
  return {
    userId: typeof raw.userId === "string" ? raw.userId : fallbackUserId,
    displayName: typeof raw.displayName === "string" ? raw.displayName : undefined,
    messages: raw.messages,
    lastActiveAt: typeof raw.lastActiveAt === "number" ? raw.lastActiveAt : 0,
    approxTokens: typeof raw.approxTokens === "number" ? raw.approxTokens : 0,
    turns: typeof raw.turns === "number" ? raw.turns : 0,
    ...(typeof raw.historyRevision === "number" ? { historyRevision: raw.historyRevision } : {}),
  };
}

export function loadUserSession(
  slackUserId: string,
  threadTs?: string,
  includeCodeSources = false,
): UserSession {
  const file = path.join(userDir(slackUserId, threadTs), "session.json");
  const cached = readUserSessionFile(file, slackUserId);
  const scope = { kind: "dm", userId: slackUserId, threadTs } satisfies import("./conversation-scope").ConversationScope;
  const present = (target: string): boolean => {
    try {
      const entry = fs.lstatSync(target);
      if (!entry.isFile() || entry.isSymbolicLink()) throw new ConversationHistoryError("unreadable");
      return true;
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return false;
      throw error;
    }
  };
  const journal = path.join(userDir(slackUserId, threadTs), "messages.jsonl");
  if (!present(journal) && !present(`${journal}.established`) && !cached?.historyRevision) {
    return cached ?? { userId: slackUserId, messages: [], lastActiveAt: 0, approxTokens: 0, turns: 0 };
  }
  return { userId: slackUserId, displayName: cached?.displayName, lastActiveAt: cached?.lastActiveAt ?? 0,
    ...recoverConversation(scope, undefined, includeCodeSources) };
}

export function saveUserSession(s: UserSession, threadTs?: string): void {
  // Stamp lastActiveAt on a copy — never mutate the caller's object,
  // which may still be in use after the save returns.
  const toSave: UserSession = { ...s, lastActiveAt: Date.now() };
  writeJsonFile(
    path.join(userDir(s.userId, threadTs), "session.json"),
    toSave,
    { mode: 0o600 },
  );
}

export function loadChannelMeta(slackChannelId: string): ChannelMeta {
  const file = path.join(channelRootDir(slackChannelId), "meta.json");
  const raw = readJsonFile(file, isStoredChannelMeta);
  return {
    channelId:
      raw && typeof raw.channelId === "string" ? raw.channelId : slackChannelId,
    activeCase:
      raw && typeof raw.activeCase === "string" ? raw.activeCase : undefined,
    lastActiveAt:
      raw && typeof raw.lastActiveAt === "number" ? raw.lastActiveAt : 0,
  };
}

export function saveChannelMeta(m: ChannelMeta): void {
  // Stamp lastActiveAt on a copy — never mutate the caller's object.
  const toSave: ChannelMeta = { ...m, lastActiveAt: Date.now() };
  writeJsonFile(path.join(channelRootDir(m.channelId), "meta.json"), toSave);
}

/**
 * List Slack user IDs that have interacted within the last N hours.
 * Used to build the broadcast list for offline / online notices.
 */
export function listRecentUsers(hours: number): string[] {
  const dir = path.join(gatewayDir(), PLATFORM_SLACK, "users");
  if (!fs.existsSync(dir)) return [];
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  const out: string[] = [];
  for (const id of fs.readdirSync(dir)) {
    const s = readUserSessionFile(path.join(dir, id, "session.json"), id);
    if (s && s.lastActiveAt >= cutoff) out.push(id);
  }
  return out;
}

export function listRecentChannels(hours: number): ChannelMeta[] {
  const dir = path.join(gatewayDir(), PLATFORM_SLACK, "channels");
  if (!fs.existsSync(dir)) return [];
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  const out: ChannelMeta[] = [];
  for (const id of fs.readdirSync(dir)) {
    const raw = readJsonFile(
      path.join(dir, id, "meta.json"),
      isStoredChannelMeta,
    );
    if (raw && typeof raw.lastActiveAt === "number" && raw.lastActiveAt >= cutoff) {
      out.push({
        channelId: typeof raw.channelId === "string" ? raw.channelId : id,
        activeCase:
          typeof raw.activeCase === "string" ? raw.activeCase : undefined,
        lastActiveAt: raw.lastActiveAt,
      });
    }
  }
  return out;
}

/**
 * Aggregate stats per user for `pmk gateway stats`.
 */
export function userStats(hours: number): Array<{
  userId: string;
  displayName?: string;
  turns: number;
  approxTokens: number;
  lastActiveAt: number;
}> {
  const dir = path.join(gatewayDir(), PLATFORM_SLACK, "users");
  if (!fs.existsSync(dir)) return [];
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  const out: ReturnType<typeof userStats> = [];
  for (const id of fs.readdirSync(dir)) {
    const s = readUserSessionFile(path.join(dir, id, "session.json"), id);
    if (!s || s.lastActiveAt < cutoff) continue;
    out.push({
      userId: s.userId,
      displayName: s.displayName,
      turns: s.turns,
      approxTokens: s.approxTokens,
      lastActiveAt: s.lastActiveAt,
    });
  }
  out.sort((a, b) => b.approxTokens - a.approxTokens);
  return out;
}

/**
 * Path helpers exposed for the case adapter (DM cases per user, shared
 * cases per channel).
 */
export function userCasesDir(slackUserId: string): string {
  return path.join(userDir(slackUserId), "cases");
}

export function channelCasesDir(slackChannelId: string): string {
  return path.join(channelDir(slackChannelId), "cases");
}

/**
 * Per-thread attachments.jsonl path. Flat params (kind/id/threadTs) so
 * session-store.ts does not import the attachments/ module. Reuses
 * userDir/channelDir → assertSafeSegment applies to id and threadTs.
 */
export function attachmentLogPath(
  kind: "dm" | "channel",
  id: string,
  threadTs: string,
): string {
  const dir = kind === "dm" ? userDir(id, threadTs) : channelDir(id, threadTs);
  return path.join(dir, "attachments.jsonl");
}

/**
 * Pending-escalation marker per Slack thread. Set when pmk emits an
 * `escalate` directive; cleared after a registered contributor replies
 * and pmk absorbs the answer. Stored under
 *   ~/.pmk/gateway/slack/escalations/<channelId>__<threadTs>.json
 * (flat path keeps lookup O(1) regardless of channel).
 */
export interface ThreadEscalation {
  channelId: string;
  threadTs: string;
  question: string;
  scope?: string;
  reason?: string;
  pendingSince: number;
  /** Slack user IDs that pmk @-mentioned. */
  mentionedUserIds: string[];
  /** The user who triggered the escalation (will get the synthesised
   * follow-up answer once IT replies). Optional for back-compat with
   * markers written by older builds. */
  askerUserId?: string;
  /** When the one reminder to the tagged people was posted. */
  remindedAt?: number;
  /** On a closed escalation: a late reply from a tagged person was acknowledged. */
  lateReplyAckedAt?: number;
  /** On a closed escalation: when it closed. Records closed by older builds lack it. */
  closedAt?: number;
}

function escalationsDir(): string {
  return path.join(gatewayDir(), PLATFORM_SLACK, "escalations");
}

function escalationFile(channelId: string, threadTs: string): string {
  return path.join(
    escalationsDir(),
    `${assertSafeSegment(channelId, "channelId")}__${assertSafeSegment(threadTs, "threadTs")}.json`,
  );
}

/**
 * Validate a stored escalation marker. Requires every field a consumer
 * relies on — notably `mentionedUserIds` (an array), because
 * `maybeAbsorbReply` calls `.includes()` on it; a marker missing it
 * would crash the absorb path, so we'd rather treat it as absent.
 */
const isStoredThreadEscalation = (v: unknown): v is ThreadEscalation =>
  isRecord(v) &&
  typeof v.channelId === "string" &&
  typeof v.threadTs === "string" &&
  typeof v.question === "string" &&
  typeof v.pendingSince === "number" &&
  Array.isArray(v.mentionedUserIds);

export function loadThreadEscalation(
  channelId: string,
  threadTs: string,
): ThreadEscalation | undefined {
  return readJsonFile(
    escalationFile(channelId, threadTs),
    isStoredThreadEscalation,
  );
}

export function saveThreadEscalation(esc: ThreadEscalation): void {
  writeJsonFile(escalationFile(esc.channelId, esc.threadTs), esc);
}

/**
 * Record the day-3 reminder on a marker that is still pending and not yet
 * reminded. Returns the updated marker, or undefined when there is nothing to
 * remind (answered, claimed, closed, or reminded already).
 *
 * The caller's copy may be stale: the sweep awaits a Slack post between
 * markers, and a reply can claim one meanwhile. Writing that copy back would
 * make an answered escalation pending again. The read, check and write here
 * are synchronous, and this process is the only one that writes escalations,
 * so nothing can claim between them.
 */
export function markEscalationReminded(
  channelId: string,
  threadTs: string,
  at: number,
): ThreadEscalation | undefined {
  const current = loadThreadEscalation(channelId, threadTs);
  if (!current || current.remindedAt !== undefined) return undefined;
  const reminded = { ...current, remindedAt: at };
  saveThreadEscalation(reminded);
  return reminded;
}

export function clearThreadEscalation(
  channelId: string,
  threadTs: string,
): void {
  const file = escalationFile(channelId, threadTs);
  try {
    fs.unlinkSync(file);
  } catch {
    /* may already be gone */
  }
}

/** A claimed escalation and the file that holds it while the reply is absorbed. */
export interface EscalationClaim {
  readonly marker: ThreadEscalation;
  readonly file: string;
}

const CLAIM_SUFFIX = ".claiming";

/**
 * Atomically claim a pending-escalation marker. `fs.renameSync` is
 * atomic on POSIX, so when two tagged contributors reply to the same
 * escalated thread at once (different inflight-queue keys → genuinely
 * parallel), only ONE wins the rename — the loser gets ENOENT and bails.
 * This is what stops a duplicate atom being extracted from a single
 * escalation. Returns the claim, or undefined if there's no marker /
 * another caller already claimed it.
 *
 * The marker waits aside under a name of its own until the caller ends the
 * claim with finishEscalationClaim (the reply was absorbed) or
 * returnEscalationClaim (it was not). The name is unique per claim because a
 * thread can be escalated again while an earlier claim is still open. A
 * process killed in between leaves the file for recoverEscalationClaims.
 */
export function claimThreadEscalation(
  channelId: string,
  threadTs: string,
): EscalationClaim | undefined {
  const pending = escalationFile(channelId, threadTs);
  const file = `${pending}.${Date.now()}-${Math.random().toString(16).slice(2, 10)}${CLAIM_SUFFIX}`;
  try {
    fs.renameSync(pending, file);
  } catch {
    // ENOENT: no marker, or a sibling reply already won the rename.
    return undefined;
  }
  const marker = readJsonFile(file, isStoredThreadEscalation);
  if (!marker) {
    removeQuietly(file);
    return undefined;
  }
  return { marker, file };
}

export function finishEscalationClaim(claim: EscalationClaim): void {
  removeQuietly(claim.file);
}

/** Make a claimed escalation pending again. Returns false if it could not be. */
export function returnEscalationClaim(claim: EscalationClaim): boolean {
  return restoreClaimed(claim.file);
}

/**
 * At startup, before anything can claim: every claim file belongs to a
 * process that died mid-claim. A claim whose reply was already saved
 * (`isAbsorbed`) is dropped; otherwise the newest claim per thread becomes
 * pending again, unless the thread already has a pending escalation, which is
 * newer than any claim. Returns how many were made pending.
 */
export function recoverEscalationClaims(isAbsorbed: (esc: ThreadEscalation) => boolean): number {
  const dir = escalationsDir();
  if (!fs.existsSync(dir)) return 0;
  const claims: EscalationClaim[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(CLAIM_SUFFIX)) continue;
    const file = path.join(dir, f);
    const marker = readJsonFile(file, isStoredThreadEscalation);
    if (!marker || isAbsorbed(marker)) removeQuietly(file);
    else claims.push({ marker, file });
  }
  claims.sort((a, b) => b.marker.pendingSince - a.marker.pendingSince);
  let restored = 0;
  for (const claim of claims) {
    if (restoreClaimed(claim.file)) restored += 1;
  }
  return restored;
}

/** `<thread>.json.<nonce>.claiming` → `<thread>.json` */
function pendingFileOf(claimFile: string): string {
  const withoutSuffix = claimFile.slice(0, -CLAIM_SUFFIX.length);
  return withoutSuffix.slice(0, withoutSuffix.lastIndexOf("."));
}

/** A pending escalation already in the thread is the newer question and wins. */
function restoreClaimed(claimFile: string): boolean {
  const pending = pendingFileOf(claimFile);
  if (fs.existsSync(pending)) {
    removeQuietly(claimFile);
    return false;
  }
  try {
    fs.renameSync(claimFile, pending);
    return true;
  } catch {
    return false;
  }
}

function removeQuietly(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/**
 * Close a pending escalation nobody answered: the marker moves aside as
 * `.expired`, so the thread is no longer waiting but a late reply can still
 * be recognised and acknowledged. Atomic rename, so a reply that is being
 * absorbed at the same moment wins or loses cleanly. Returns the marker, or
 * undefined if it was no longer pending.
 *
 * Both ways an escalation closes, the day-14 sweep and an admin's close, come
 * through here, so a late reply is treated the same after either: the first
 * one from a tagged person is acknowledged and not absorbed, and anything
 * after it is ordinary conversation.
 */
export function expireThreadEscalation(channelId: string, threadTs: string): ThreadEscalation | undefined {
  const file = escalationFile(channelId, threadTs);
  const expired = `${file}.expired`;
  try {
    fs.renameSync(file, expired);
  } catch {
    return undefined;
  }
  const esc = readJsonFile(expired, isStoredThreadEscalation);
  if (!esc) return undefined;
  const closed = { ...esc, closedAt: Date.now() };
  writeJsonFile(expired, closed);
  return closed;
}

/** Long enough that a late reply to a closed escalation is still recognised. */
const CLOSED_ESCALATION_KEEP_MS = 90 * 86_400_000;

/**
 * Remove the records of escalations closed more than 90 days ago, by their
 * `closedAt`. A record closed by an older build has none; it gets `closedAt`
 * = now on first sight, so it is kept for 90 days from this start rather than
 * judged by a file time that dates from the question. Unreadable records are
 * left alone. Returns how many were removed.
 */
export function sweepClosedEscalations(now: number = Date.now()): number {
  const dir = escalationsDir();
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json.expired")) continue;
    const file = path.join(dir, f);
    const esc = readJsonFile(file, isStoredThreadEscalation);
    if (!esc) continue;
    if (typeof esc.closedAt !== "number" || !Number.isFinite(esc.closedAt)) {
      writeJsonFile(file, { ...esc, closedAt: now });
      continue;
    }
    if (now - esc.closedAt <= CLOSED_ESCALATION_KEEP_MS) continue;
    removeQuietly(file);
    removed += 1;
  }
  return removed;
}

export function loadExpiredEscalation(channelId: string, threadTs: string): ThreadEscalation | undefined {
  return readJsonFile(`${escalationFile(channelId, threadTs)}.expired`, isStoredThreadEscalation);
}

export function saveExpiredEscalation(esc: ThreadEscalation): void {
  writeJsonFile(`${escalationFile(esc.channelId, esc.threadTs)}.expired`, esc);
}

/**
 * List every escalation marker currently on disk. A marker existing
 * means the thread is still waiting for an IT reply (clearThreadEscalation
 * deletes the file the moment a reply lands and is absorbed). Used by
 * `pmk gateway audit` to count + flag stale pending escalations.
 *
 * Returns parsed markers; corrupt or non-JSON files are skipped.
 */
export function listPendingEscalations(): ThreadEscalation[] {
  const dir = escalationsDir();
  if (!fs.existsSync(dir)) return [];
  const out: ThreadEscalation[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const parsed = readJsonFile(
      path.join(dir, f),
      isStoredThreadEscalation,
    );
    if (parsed) out.push(parsed);
  }
  return out;
}
