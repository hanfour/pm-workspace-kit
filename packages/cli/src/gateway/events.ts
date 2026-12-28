/**
 * Append-only structured event log for the gateway (v0.10 / #24).
 *
 * The freeform `[pmk-gw] ...` breadcrumbs printed to stdout are good
 * for live tailing but lossy and unstructured. `pmk gateway audit`
 * needs reliable counts of mra-ask outcomes, retrieval injections,
 * audience splits, and escalation lifetimes — none of which are
 * recoverable from prose log lines.
 *
 * This module mirrors `admin-log.ts` (v0.9 / #31) deliberately:
 * JSONL, best-effort writes, tolerant reader. Different file
 * (`events.log` vs `admin.log`) so admin actions stay isolated and
 * each can be rotated independently.
 *
 * Events are domain-shaped, not transport-shaped — the consumer is
 * the audit aggregator, not Prometheus. A future exporter to OTel /
 * structured logging is out of scope.
 */

import type { AudienceKey } from "@pmk/shared";
import type { MraFailureCode } from "../adapters/mra-review-protocol";
import { gatewayDir } from "./config";
import { appendJsonl, monthlyPath, readJsonl } from "./monthly-jsonl";

// Note: the gateway event log is month-partitioned via `monthlyPath` (v0.11+),
// so it no longer grows unbounded. The sibling admin.log is NOT yet partitioned;
// a single rotation helper covering it is the remaining follow-up.

/** Activity window for status/doctor "turns/30m" + recent-events queries. */
export const RECENT_ACTIVITY_WINDOW_MS = 30 * 60_000;

/**
 * `mra ask` round outcome. `retried=true` means the call succeeded or
 * failed only after the v0.7.3 retry-once kicked in. `durationMs`
 * covers the full runMraAsk window including any retry, since that is
 * what the user perceived.
 */
export interface MraAskEndEvent {
  type: "mra-ask.end";
  /** Slack user ID that triggered the round. */
  actor: string;
  repo: string;
  ok: boolean;
  retried: boolean;
  durationMs: number;
}

/**
 * One bot reply turn. Audience is captured at turn time so historical
 * audits are not invalidated by later config changes (the alternative
 * — re-resolving via `pickAudience(cfg, actor)` at audit time —
 * silently rewrites history).
 */
export interface TurnProcessedEvent {
  type: "turn.processed";
  actor: string;
  /**
   * Tightened to {@link AudienceKey} (rather than `string`) so emitter
   * sites can't slip in a typo'd tier. The reader still tolerates any
   * string (legacy events from earlier dev builds aren't rejected) —
   * only the write boundary is policed.
   */
  audience: AudienceKey;
  hadMraAsk: boolean;
  /** Number of approved knowledge atoms injected via retrieval. */
  atomsInjected: number;
  /** IDs of the atoms injected this turn (citation linkage for telemetry). */
  atomIds?: string[];
  /** Slack channel/DM the turn ran in. */
  channelId?: string;
  /** Thread anchor, if the turn ran in a thread. */
  threadTs?: string;
  /** Slack ts of the bot reply this turn produced. */
  replyTs?: string;
}

export interface EscalateTriggeredEvent {
  type: "escalate.triggered";
  channelId: string;
  threadTs: string;
  scope?: string;
}

/** The one reminder posted to the tagged people of a waiting escalation. */
export interface EscalateRemindedEvent {
  type: "escalate.reminded";
  channelId: string;
  threadTs: string;
  ageDays: number;
}

/** An escalation closed for want of an answer. `silent`: no notice was posted. */
export interface EscalateExpiredEvent {
  type: "escalate.expired";
  channelId: string;
  threadTs: string;
  scope?: string;
  ageDays: number;
  silent: boolean;
}

/** An admin closed an escalation that will not be answered. */
export interface EscalateClosedEvent {
  type: "escalate.closed";
  actor: string;
  channelId: string;
  threadTs: string;
  scope?: string;
  /** How long it had been waiting, in days. */
  ageDays: number;
}

/**
 * Emitted when an IT contributor reply lands and the absorber writes a
 * pending atom. `atomId` is omitted if absorption failed to land an
 * atom (e.g. extractor returned no candidate); the audit treats those
 * as absorbed-without-atom and surfaces the gap.
 */
export interface EscalateAbsorbedEvent {
  type: "escalate.absorbed";
  channelId: string;
  threadTs: string;
  atomId?: string;
}

/**
 * Gateway presence transitions (#44 / v0.10.x). Emitted on shutdown
 * and on the first successful Slack reconnect after a start. Lets the
 * audit detect rapid restart cycles, stacked broadcasts, and the
 * graceful-vs-crash split.
 *
 * `seq` is monotonic per gateway PROCESS (resets on each start). Pair
 * it with `at` to reconstruct cross-process ordering.
 *
 * `broadcast` is `false` when the broadcast was suppressed (e.g.,
 * graceful restart shorter than the broadcast threshold). `reason`
 * gives the human-readable why.
 */
export interface GatewayPresenceEvent {
  type: "gateway.online" | "gateway.offline";
  seq: number;
  reason: string;
  broadcast: boolean;
  /** For `gateway.online`: how long the host appears to have been offline (ms). */
  offlineDurationMs?: number;
}

/**
 * Which commit the service runs, and when that changed.
 *
 * Before releases existed the only way to tell was comparing `dist` mtime with
 * tag time. `gateway.deployed` is written after a release is activated and
 * confirmed ready; `gateway.rollback` when activation failed and the previous
 * release was restored (`reason` says why) or when the operator rolled back.
 */
export interface GatewayDeployEvent {
  type: "gateway.deployed" | "gateway.rollback";
  release: string;
  sha: string;
  ref?: string;
  previous?: string;
  /** Release selected after activation/recovery; on failure reflects current, not verified readiness. Omitted for links-only. */
  live?: string;
  reason?: string;
}

/**
 * A process-level failure the crash guard intercepted.
 *
 * `kind: "unhandledRejection"` is survived (the daemon keeps running); the
 * event exists because the guard previously only wrote a log line, leaving
 * `pmk gateway audit`, doctor, and event tailers blind to the exact failure
 * class the guard was built for — a detached review could die with no Slack
 * reply AND no auditable trace.
 *
 * `kind: "uncaughtException"` is FATAL: the handler records this event, then
 * exits non-zero so the supervisor restarts a clean process. Recording it
 * before exiting is the point — a bare crash orphans in-flight subprocesses
 * with nothing on disk explaining why.
 *
 * `reason` is a one-line description; `stack` is present for exceptions only
 * and is truncated. Neither ever carries message text or tokens.
 */
export interface GatewayRejectionEvent {
  type: "gateway.rejection";
  kind: "unhandledRejection" | "uncaughtException";
  reason: string;
  fatal: boolean;
  stack?: string;
}

/**
 * Emitted when the model returns a `prompt is too long` 400 at one of
 * the two budget walls — the first call (seed + history + retrieval)
 * or the synthesise call (mra-result fold-in). `sessionTokensBefore`
 * is the gateway's pre-call estimate so audits can correlate against
 * the model's effective limit and tune the safety margin.
 * `retrievalAtoms` is captured separately because retrieval payload is
 * the most common blow-up vector and must be visible without
 * re-deriving it from elsewhere.
 */
export interface ContextExceededEvent {
  type: "context.exceeded";
  actor: string;
  sessionTokensBefore: number;
  retrievalAtoms: number;
  phase: "first-call" | "synthesise";
}

/**
 * Emitted when the retry-after-context-exceeded path force-prunes the
 * session below the normal keep-N to make headroom. `droppedPairs`
 * counts user/assistant pairs evicted; `tokensAfter` is the post-prune
 * estimate — together they reveal whether the wall is repeatedly hit
 * on already-small histories (a sign the seed/retrieval cap is the
 * real culprit, not the rolling history).
 */
export interface ContextForcePrunedEvent {
  type: "context.force-pruned";
  actor: string;
  droppedPairs: number;
  tokensAfter: number;
}

/**
 * Emitted when seed input or mra-result payload is hard-capped before
 * being sent to the model. `originalChars`/`cappedChars` make the
 * truncation ratio inspectable so operators can see when the cap is
 * trimming meaningful content vs trailing noise.
 */
export interface MessageCappedEvent {
  type: "message.capped";
  actor: string;
  kind: "seed" | "mra-result" | "attachment";
  originalChars: number;
  cappedChars: number;
}

/**
 * A model reply was withheld because it read as host-machine instructions
 * (e.g. "edit ~/.claude/settings.json") rather than an answer to the Slack
 * user. Records WHICH markers fired and how long the original was, never the
 * text itself — the point is to keep host detail out of durable surfaces.
 * A non-zero rate means requests needing host tools are reaching free-chat
 * instead of a real handler.
 */
export interface MessageRedactedEvent {
  type: "message.redacted";
  actor: string;
  reason: "host-guidance";
  markers: string[];
  originalChars: number;
}

/**
 * Per-call token accounting (v0.12.0). Emitted once per model round so
 * audits can attribute spend to the actor and reveal cache effectiveness
 * (cache reads are billed at a fraction of input tokens). The cache
 * fields are optional because not every provider/model surfaces them —
 * absence means "not reported", not "zero".
 */
export interface TokenUsageEvent {
  type: "token.usage";
  actor: string;
  provider: "anthropic-api" | "claude-agent";
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Present only when prompt caching was active. */
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface GithubIssueCreatedEvent {
  type: "github.issue.created";
  /** Slack user id that triggered issue creation. */
  actor: string;
  /** owner/repo slug. */
  repo: string;
  /** Created issue URL. */
  url: string;
}

export interface GithubIssueFailedEvent {
  type: "github.issue.failed";
  actor: string;
  /** Optional — may fail before the slug resolves. */
  repo?: string;
  /** no-gh | token | slug | public-repo | gh-create-failed */
  reason: string;
}

export interface GithubIssueAutofixCreatedEvent {
  type: "github.issue.autofix.created";
  actor: string;
  repo: string;
  issue: number;
  url: string;
}

export interface GithubIssueAutofixFailedEvent {
  type: "github.issue.autofix.failed";
  actor: string;
  repo?: string;
  reason: string;
}

export interface ReviewTriggeredEvent {
  type: "review.triggered";
  actor: string;
  channelId: string;
  prCount: number;
  intent?: "review" | "approve";
  providerMode?: string;
  strategy?: string;
  forced?: boolean;
}

export interface ReviewPostedEvent {
  type: "review.posted";
  actor: string;
  repo: string;      // owner/repo slug
  pr: number;
  status: string;    // APPROVED | CHANGES_REQUESTED | COMMENT
  commentCount: number;
  blockerCount?: number;
  intent?: "review" | "approve";
  providerMode?: string;
  strategy?: string;
  headSha?: string;
  forced?: boolean;
  durationMs: number;
  /** Set when the review ran with history captured first; see {@link ReviewHistoryRecord}. */
  history?: ReviewHistoryRecord;
}

/**
 * How the history capture before a review went: its counts and time, or
 * `"failed"` (mra could not capture, timed out, or is too old). A failed
 * capture still reviews, with whatever history was captured earlier.
 */
export type ReviewHistoryRecord =
  | { captured: number; prs: number; stopped: "budget-requests" | "budget-seconds" | null; ms: number }
  | "failed";

/**
 * A real GitHub APPROVE published by the gateway. Distinct from
 * `review.posted` (which covers COMMENT/REQUEST_CHANGES review bodies):
 * this is the mutation that can unblock a merge, so it is audited on its
 * own. `approvalBasis` records how the branch-protection preflight was
 * satisfied for this approve.
 */
export interface ReviewApprovedEvent {
  type: "review.approved";
  actor: string;
  repo: string;      // owner/repo slug
  pr: number;
  commit: string;    // the exact head SHA that was approved
  reviewId: number;
  /** How the branch-protection preflight was satisfied for this approve. */
  approvalBasis: "protected" | "exempt" | "ungated";
  /** The waiver's recorded justification, when the basis is "exempt". */
  exemptionReason?: string;
  /** The review method the approval rests on, as the offer recorded it. */
  method?: { provider?: string; confirmedBy?: string };
}

/**
 * How a confirming review ended: the second, independent review the approval
 * policy asks for before a clean review may be approved. Counted to see how
 * often confirmation withholds an approve.
 */
export interface ReviewConfirmationEvent {
  type: "review.confirmation";
  actor: string;
  repo: string;
  pr: number;
  headSha: string;
  /** The provider of the posted review being confirmed. */
  primary: string;
  /** The confirming provider. */
  provider: string;
  outcome: "confirmed" | "blocked" | "unfinished";
  /** Why it did not finish; set when outcome is `unfinished`. */
  cause?: string;
  /** mra's documented failure code, when it gave one. */
  failureCode?: MraFailureCode;
  blockerCount?: number;
  /** Whether the blocker findings reached the PR as a comment; set when outcome is `blocked`. */
  posted?: boolean;
  durationMs: number;
}

/** The gateway started without a model CLI its review configuration needs. */
export interface ReviewToolsMissingEvent {
  type: "review.tools-missing";
  /** CLI names (`codex`, `claude`) not found on the gateway process's PATH. */
  missing: string[];
}

export interface ReviewSkippedEvent {
  type: "review.skipped";
  actor: string;
  repo: string;
  pr: number;
  reason: string;
  /**
   * A failure: one fixed text per failureClass, plus mra's failure code when
   * known. Never mra's or the model's own words; those go to the gateway log.
   */
  detail?: string;
  /** Set when the run failed; absent on a refusal such as `busy` or `shutdown`. */
  failureClass?: ReviewFailureClass;
  /** mra's failure code, only when it is one mra documents. */
  failureCode?: MraFailureCode;
  /** From the claim to the failure. Set with failureClass. */
  durationMs?: number;
  /** Whether mra was run a second time before giving up. Set with failureClass. */
  retried?: boolean;
  /** Set when a history capture ran before the review failed. */
  history?: ReviewHistoryRecord;
}

/**
 * How a claimed review run failed. `timeout`: the gateway stopped mra at its
 * own time limit. `out_of_time`: mra reported it ran out of its time. Both
 * share the skip reason `review-out-of-time`.
 */
export type ReviewFailureClass =
  | "timeout" | "out_of_time" | "incomplete" | "mra_failed" | "prepare_failed" | "post_failed" | "other";

/**
 * A trigger that started no review because this exact commit already has one.
 * Kept apart from `review.skipped` on purpose: nothing failed here, and
 * counting these as skips would make a re-click look like an outage.
 */
export interface ReviewDedupedEvent {
  type: "review.deduped";
  actor: string;
  repo: string;
  pr: number;
  headSha: string;
  /**
   * `settling`/`interrupted`: the earlier run was cut off (see review/claim).
   * `unconfirmed`: GitHub could not say whether the earlier run posted.
   */
  state: "already-reviewed" | "running" | "settling" | "interrupted" | "unconfirmed";
  forced?: boolean;
}

/**
 * Emitted after a voice-message transcription completes successfully.
 * `durationSec` is the audio length; `chunks` is the number of Whisper
 * segments produced; `ms` is the wall-clock transcription time; `estimatedUsd`
 * is the Whisper API cost estimate for budget tracking.
 */
export interface AudioTranscribedEvent {
  type: "audio.transcribed";
  actor: string;
  durationSec: number;
  chunks: number;
  ms: number;
  estimatedUsd: number;
}

/**
 * Emitted after the transcription summary is produced. `mode` records which
 * summary style was selected: `"short"` (one-liner), `"long"` (full prose),
 * or `"instructed"` (user-provided instruction).
 */
export interface AudioSummarizedEvent {
  type: "audio.summarized";
  actor: string;
  mode: "short" | "long" | "instructed";
}

/**
 * Emitted when transcription or summarization fails. `reason` is a
 * machine-readable tag (e.g. `"transcribe-failed"`, `"summarize-failed"`)
 * so audit queries can bucket failure modes without parsing prose.
 */
export interface AudioFailedEvent {
  type: "audio.failed";
  actor: string;
  reason: string;
}

export type GatewayEvent =
  | MraAskEndEvent
  | TurnProcessedEvent
  | EscalateTriggeredEvent
  | EscalateClosedEvent
  | EscalateRemindedEvent
  | EscalateExpiredEvent
  | EscalateAbsorbedEvent
  | GatewayPresenceEvent
  | GatewayDeployEvent
  | GatewayRejectionEvent
  | ContextExceededEvent
  | ContextForcePrunedEvent
  | MessageCappedEvent
  | MessageRedactedEvent
  | TokenUsageEvent
  | GithubIssueCreatedEvent
  | GithubIssueFailedEvent
  | GithubIssueAutofixCreatedEvent
  | GithubIssueAutofixFailedEvent
  | ReviewTriggeredEvent
  | ReviewPostedEvent
  | ReviewApprovedEvent
  | ReviewConfirmationEvent
  | ReviewSkippedEvent
  | ReviewToolsMissingEvent
  | ReviewDedupedEvent
  | AudioTranscribedEvent
  | AudioSummarizedEvent
  | AudioFailedEvent;

/** What lands on disk: the event plus the ISO timestamp added at append time. */
export type StoredGatewayEvent = GatewayEvent & { at: string };

/**
 * The read-side allowlist, keyed by the union so it CANNOT drift.
 *
 * This is a `Record<GatewayEvent["type"], true>`, not a bare string array:
 * omitting an arm is a compile error. That matters because a missing entry
 * fails silently and asymmetrically — `appendGatewayEvent` still writes the
 * line to disk, but `isStoredGatewayEvent` rejects it on the way back, so the
 * event vanishes from `pmk gateway audit`, doctor, and any log tailer.
 * `message.redacted` was lost that way: declared, emitted by free-chat-turn,
 * and unreadable for its whole life.
 */
const EVENT_TYPE_TABLE: Record<GatewayEvent["type"], true> = {
  "mra-ask.end": true,
  "turn.processed": true,
  "escalate.triggered": true,
  "escalate.closed": true,
  "escalate.reminded": true,
  "escalate.expired": true,
  "escalate.absorbed": true,
  "gateway.online": true,
  "gateway.offline": true,
  "gateway.deployed": true,
  "gateway.rollback": true,
  "gateway.rejection": true,
  "context.exceeded": true,
  "context.force-pruned": true,
  "message.capped": true,
  "message.redacted": true,
  "token.usage": true,
  "github.issue.created": true,
  "github.issue.failed": true,
  "github.issue.autofix.created": true,
  "github.issue.autofix.failed": true,
  "review.triggered": true,
  "review.posted": true,
  "review.approved": true,
  "review.confirmation": true,
  "review.skipped": true,
  "review.tools-missing": true,
  "review.deduped": true,
  "audio.transcribed": true,
  "audio.summarized": true,
  "audio.failed": true,
};

/** Every event type the reader accepts. Exported so tests can assert coverage. */
export const GATEWAY_EVENT_TYPES = Object.keys(
  EVENT_TYPE_TABLE,
) as ReadonlyArray<GatewayEvent["type"]>;

const VALID_TYPES: ReadonlySet<string> = new Set(GATEWAY_EVENT_TYPES);

/**
 * v0.16 (M3): events partition switches to `dryrun-events-YYYY-MM.log`
 * when `PMK_DRY_RUN=1` so a dry-run session doesn't pollute the real
 * audit log. The env var is process-local; reads from a separate CLI
 * process (e.g., `pmk gateway audit`) see the production partition
 * unless explicitly run with the env var set.
 */
function eventsPrefix(): string {
  return process.env.PMK_DRY_RUN === "1" ? "dryrun-events" : "events";
}

/**
 * Path to the current month's events partition. Exposed for tests
 * that inject synthetic / malformed lines and for operators tailing
 * the live feed (e.g., `tail -f $(pmk debug events-path)`). The
 * returned path moves on UTC month boundaries; callers that need a
 * specific month should compute it themselves via `monthlyPath`.
 */
export function gatewayEventsPath(): string {
  return monthlyPath(gatewayDir(), eventsPrefix());
}

/**
 * Append a structured event. Best-effort — failures to write don't
 * propagate, since blocking the gateway on a corrupt audit log would
 * be worse than the missing line. Mirrors {@link appendAdminLog}.
 */
export function appendGatewayEvent(event: GatewayEvent): void {
  appendJsonl(gatewayDir(), eventsPrefix(), event);
}

export interface ReadGatewayEventsOptions {
  /** Only return events with `at` >= this epoch ms. */
  sinceMs?: number;
  /** Tail to last N entries (applied after sinceMs). */
  limit?: number;
}

/**
 * Read parsed events. Returns [] on missing file, read error, or all
 * lines being malformed. Malformed lines are silently skipped so a
 * single bad write doesn't poison the audit.
 */
export function readGatewayEvents(
  opts: ReadGatewayEventsOptions = {},
): StoredGatewayEvent[] {
  const all = readJsonl(gatewayDir(), eventsPrefix(), isStoredGatewayEvent, {
    sinceMs: opts.sinceMs,
  });
  if (opts.limit !== undefined && opts.limit >= 0 && all.length > opts.limit) {
    return all.slice(all.length - opts.limit);
  }
  return all;
}

function isStoredGatewayEvent(v: unknown): v is StoredGatewayEvent {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (typeof o.at !== "string" || typeof o.type !== "string") return false;
  return VALID_TYPES.has(o.type);
}
