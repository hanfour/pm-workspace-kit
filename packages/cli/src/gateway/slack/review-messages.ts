import type { PrRef } from "../review/pr-ref";
import type { FinalizedReview } from "../review/claim";
import type { SaveOfferResult } from "../review/approval";
import type { ApprovalDecision } from "../review-approval-policy";
import { mraFailureCodeMeaning, type MraFailureCode } from "../../adapters/mra-review-protocol";

/** Fields of an mra review result that shape the Slack result line. */
export interface ReviewOutcome {
  status?: string;
  commentCount?: number;
  blockerCount?: number;
  /** mra posted a neutral REVIEW_INCOMPLETE placeholder — the review never evaluated the PR. */
  incomplete?: boolean;
  /** mra's documented failure code, named in the incomplete notice. */
  failureCode?: MraFailureCode;
  protocolVersion?: "1.0";
  artifactSha256?: string;
  analyzedHeadSha?: string;
}

/**
 * mra's code when it gave a documented one; the generic guess otherwise. Never
 * mra's own words: they can quote a provider response or a credential.
 */
function incompleteCause(res: ReviewOutcome): string {
  return res.failureCode
    ? `mra 回報 REVIEW_INCOMPLETE，代碼 \`${res.failureCode}\``
    : "mra 回報 REVIEW_INCOMPLETE，可能 max-turns 截斷或 provider 呼叫失敗";
}

const codeNote = (code?: MraFailureCode): string => (code ? `（代碼 \`${code}\`）` : "");
const SEE_GATEWAY_LOG = "詳細原因記在 gateway log，可請 host 查看";

/**
 * The reply when mra ended without a review. mra's reason and stderr stay in
 * the gateway log: they can quote a provider response or a credential.
 */
export function mraFailedMessage(input: { pr: number; url: string; retried: boolean; failureCode?: MraFailureCode; mraOutdated?: boolean }): string {
  if (input.mraOutdated) {
    return `:warning: PR #${input.pr} review 沒有執行：安裝的 mra 版本不支援目前的 review 設定，請 host 升級 multi-repo-agent 後再重試：${input.url}`;
  }
  const meaning = input.failureCode ? mraFailureCodeMeaning(input.failureCode) : undefined;
  return (
    `:warning: PR #${input.pr} review 失敗${input.retried ? "（已重試）" : ""}：mra 沒有正常結束${codeNote(input.failureCode)}。` +
    `${meaning ? `${meaning}。` : ""}${SEE_GATEWAY_LOG}：${input.url}`
  );
}

/** The reply when the run threw. The exception's message stays in the gateway log. */
export function reviewErrorMessage(input: { pr: number; url: string }): string {
  return `:warning: PR #${input.pr} review 例外：處理過程中發生未預期的錯誤，${SEE_GATEWAY_LOG}：${input.url}`;
}

export function canConfirmApproveFromReview(res: ReviewOutcome): boolean {
  if (res.incomplete === true) return false;
  return res.protocolVersion === "1.0" && typeof res.artifactSha256 === "string" &&
    typeof res.analyzedHeadSha === "string" && res.blockerCount === 0 &&
    (res.status === "COMMENT" || res.status === "COMMENTED");
}

/**
 * The clause saying why a measured-rule decision withholds approve, or
 * undefined when the decision is not one of those (approve, or the name rule's
 * claude-switch-off, which keeps its own text).
 */
export function approvalRefusalReason(decision: ApprovalDecision, provider: string): string | undefined {
  if (decision.kind === "needs-confirmation") {
    return `這種審查方式（${provider}）需要先由 ${decision.by} 複核才能 approve，這個 review 沒有通過 ${decision.by} 的複核`;
  }
  if (decision.kind === "refuse" && decision.reason === "rule-unreadable") {
    return "目前讀不到 mra 回報的 approve 規則，暫時不能 approve，請稍後再試";
  }
  if (decision.kind === "refuse" && decision.reason === "not-qualified") {
    return `這種審查方式（${provider}）尚未通過量測，不能用來 approve`;
  }
  return undefined;
}

/**
 * The note under a clean review that got no approve offer. A measured-rule
 * refusal names its own reason. Otherwise only a claude review has anything to
 * say, and the switch is named only when the name rule is the one in force.
 */
export function approvalWithheldNote(args: {
  decision: ApprovalDecision;
  provider: string;
  measured: boolean;
  failedOver: boolean;
  legacyPath: boolean;
}): string {
  // A legacy-path review never had an approve to offer, whatever the rule is
  // or whether it could be read, so it keeps the text it always had.
  if (args.legacyPath) return args.provider === "claude" ? claudeNoApproveNote(args.failedOver, "legacy") : "";
  const reason = approvalRefusalReason(args.decision, args.provider);
  if (reason) return `\n這次由 ${args.provider} 審查，${reason}。`;
  if (args.provider !== "claude") return "";
  return args.measured ? "" : claudeNoApproveNote(args.failedOver, "policy");
}

/**
 * Why a clean review that ran on claude gets no approve offer. `legacy`: mra
 * posted it itself, so there is no protocol artifact for approve to rest on.
 * `policy`: it ran on the protocol path, but `review.approval.allowClaudeProvider`
 * is off. `failedOver` is true when codex was the configured provider, so the
 * note can say when approve works again.
 */
export function claudeNoApproveNote(failedOver: boolean, reason: "legacy" | "policy" = "legacy"): string {
  if (reason === "policy") {
    return failedOver
      ? "\n這次由 claude 審查（codex 目前無法使用，已自動改用），預設不用 claude 的 review 來 approve（`review.approval.allowClaudeProvider` 未開啟）；要 approve 請在 codex 恢復後重新 `:cr:`。"
      : "\n這次由 claude 審查，預設不用 claude 的 review 來 approve（`review.approval.allowClaudeProvider` 未開啟）。";
  }
  return failedOver
    ? "\n這次由 claude 審查（codex 目前無法使用，已自動改用），claude 的 review 不能用來 approve；要 approve 請在 codex 恢復後重新 `:cr:`。"
    : "\n這次由 claude 審查，claude 的 review 不能用來 approve。";
}

/**
 * Result line for a plain `:cr:` review. It never claims GitHub approval.
 *
 * `protectionExempted` is a CONFIG fact (the repo is on the exemption list),
 * not a branch fact. The `:cr:` path never probes branch protection, so this
 * line must not assert anything about dismiss-stale / require-last-push —
 * only the approve path, which probes, may do that.
 */
export function reviewResultText(
  slug: string,
  ref: PrRef,
  res: ReviewOutcome,
  approvalEnabled = true,
  protectionExempted = false,
  /**
   * Which command the user actually typed. An `:a:` with no offer yet runs a
   * review FIRST and delegates here, so without this the reply lectured the
   * user about `:cr:` not auto-approving when they had typed `:a:` — advice
   * about a command they did not use.
   */
  origin: "cr" | "a" = "cr",
): string {
  if (res.incomplete)
    return `:warning: ${slug}#${ref.number} review 未完成（${incompleteCause(res)}），未真正評估此 PR；請重試 :cr:：${ref.url}`;
  const status = res.status ?? "COMMENT";
  const count = res.commentCount ?? 0;
  if (approvalEnabled && canConfirmApproveFromReview(res)) {
    const exemptNote = protectionExempted
      ? "（此 repo 已列入 protection 豁免清單，approve 時依豁免政策處理）"
      : "";
    return `:mag: 已完成 ${slug}#${ref.number} review（GitHub action: ${status}；${count} 則）。這個結果沒有 HIGH/CRITICAL blocker，可進一步 approve（仍須通過核准前檢查），但 \`:${origin}:\` 不會主動 approve；請由 PMK admin 在此 channel thread @PMK 回覆 \`approve\` 授權（DM 可直接回覆）${exemptNote}：${ref.url}`;
  }
  return `:mag: 已完成 ${slug}#${ref.number} review（GitHub action: ${status}；${count} 則；未執行 GitHub approve）：${ref.url}`;
}

/**
 * The reply when a review used its whole time allowance. A second run of the
 * same change would most likely end the same way, so the reply names what
 * changes the outcome: a smaller change, a higher limit on the host, or a
 * human reviewer. It claims nothing about what GitHub holds, because the run
 * may have posted before its time ran out; it asks the reader to look.
 * `failureCode` is mra's code when it gave a documented one.
 */
export function reviewOutOfTimeMessage(input: { slug: string; pr: number; url: string; failureCode?: MraFailureCode }): string {
  return (
    `:hourglass: ${input.slug}#${input.pr} 的 review 在時間上限內沒有完成${codeNote(input.failureCode)}。這通常是因為這個 PR 的變更量太大。\n` +
    "重跑前請先到 PR 上確認是否已有 review。可以這樣處理：把 PR 拆小後重新發 `:cr:`；或請 host 調高 mra 的 review 時間上限後，在本 thread 回 `retry` 重跑；急件請改由人工 review。" +
    `\n${input.url}`
  );
}

/** Taipei-local `MM/DD HH:mm` — the zone everyone reading the thread is in. */
function taipeiStamp(iso?: string): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toLocaleString("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * The note posted when a trigger names a commit that was already reviewed.
 *
 * It has to answer the question the user actually has — "so what happened to my
 * push?" — because the person hitting it has almost always just pushed a fix.
 * The 2026-08-12 incident (finance-system#363) was the whole failure mode: the
 * note reported only the skip, so a user whose fix HAD been reviewed clean, and
 * for whom an approve offer was sitting in the thread, was told to go push a
 * commit. State the prior verdict, then the ONE next step that is actually open
 * to this user — the waiting offer, or `rerun` if they may force one.
 */
export function alreadyReviewedMessage(input: {
  slug: string;
  pr: number;
  headSha: string;
  /** Which command was typed; `:a:` delegates a review first, so it lands here too. */
  origin?: "cr" | "a";
  /** Outcome of the review that claimed this commit; absent for pre-upgrade claims. */
  prior?: FinalizedReview;
  /** An unconsumed, unexpired approve offer exists in this thread. */
  approveOfferPending?: boolean;
  isAdmin?: boolean;
}): string {
  const { slug, pr, headSha, prior } = input;
  const when = taipeiStamp(prior?.finalizedAt);

  const lede = when
    ? `已在 ${when} 完成 review`
    : prior
      ? "已完成 review"
      : "已經 review 過了";

  const facts = [
    prior?.status,
    typeof prior?.blockerCount === "number" ? `${prior.blockerCount} 個 blocker` : undefined,
    typeof prior?.commentCount === "number" ? `${prior.commentCount} 則建議` : undefined,
  ].filter(Boolean);
  const verdict = facts.length > 0 ? `：${facts.join("、")}` : "";
  const link = prior?.reviewUrl ? ` → ${prior.reviewUrl}` : "";

  // The next step, in the order that matters: a waiting offer beats any advice
  // to push, because the work it is waiting on is already done.
  const next = input.approveOfferPending
    ? "這個結果可以 approve — 要核准請在這個 thread 回覆 `approve`。"
    : "同一 commit 不重複審；有新的修改請 push 後再發 `:cr:`。";
  // Name the PR in the offered command. A bare `rerun` has to re-read the thread
  // root to learn which PR it means, and in a channel without `channels:history`
  // that read fails — which on 2026-08-14 left an admin holding a command this
  // very note had just told them to use. A self-contained command runs wherever
  // it is pasted.
  const adminHint = input.isAdmin
    ? `（要對同一 commit 強制重跑：回覆 \`rerun https://github.com/${slug}/pull/${pr}\`）`
    : "";

  return `:information_source: ${slug}#${pr} 這個 commit（\`${headSha.slice(0, 7)}\`）${lede}${verdict}${link}\n${next}${adminHint}`;
}

/**
 * Appended to an approvable review result when the thread cannot take an
 * `approve` reply for it, so the result never invites a reply that would be
 * refused. Empty when the offer is usable.
 */
export function approveOfferNote(offer: SaveOfferResult): string {
  if (!offer.saved) {
    return offer.reason === "approve-in-flight"
      ? "\n:information_source: 這個 thread 有一筆 approve 正在處理或等待對帳，這次的結果暫時不能在這裡 approve。"
      : "\n:information_source: 暫時無法建立 approve 授權；需要 approve 時請重新觸發 review。";
  }
  return offer.refCount > 1
    ? "\n:information_source: 這個 thread 已經 review 過多個 PR，`approve` 無法判斷對象；要 approve 請在只有這一個 PR 的 thread 重新發 `:cr:`。"
    : "";
}

/**
 * The reply when a trigger hits a commit whose review has not finished. It is
 * not "already reviewed": either a run is still going and will answer in its
 * own thread, or the run was cut off and only a forced rerun can restart it.
 */
export function reviewInProgressMessage(input: {
  slug: string;
  pr: number;
  headSha: string;
  /** `settling`: the run was cut off but its child may still post; too early to rerun. */
  phase: "running" | "settling" | "interrupted";
  isAdmin?: boolean;
}): string {
  const { slug, pr, headSha } = input;
  const subject = `${slug}#${pr} 這個 commit（\`${headSha.slice(0, 7)}\`）`;
  if (input.phase === "running") {
    return `:hourglass_flowing_sand: ${subject}正在 review 中，還沒有結果。完成後會回覆在發起的那個 thread，不需要再發一次。`;
  }
  if (input.phase === "settling") {
    return `:warning: ${subject}上一次 review 被中斷，可能還在收尾。為避免貼出兩份 review，請約 20 分鐘後再試。`;
  }
  const next = input.isAdmin
    ? `要重新開始請回覆 \`rerun https://github.com/${slug}/pull/${pr}\`。`
    : "需要 PMK admin 在這個 thread 重新觸發。";
  return `:warning: ${subject}上一次 review 被中斷，沒有產生結果。${next}`;
}

/**
 * The reply when an earlier run of this commit reached its review POST, died,
 * and GitHub does not show the review yet. The POST may still land, so the
 * answer is final only at `conclusiveAt`.
 */
export function postMayStillLandMessage(input: { slug: string; pr: number; headSha: string; conclusiveAt: string }): string {
  const subject = `${input.slug}#${input.pr} 這個 commit（\`${input.headSha.slice(0, 7)}\`）`;
  const when = taipeiStamp(input.conclusiveAt) ?? input.conclusiveAt;
  return `:warning: ${subject}上一次 review 已送出貼文請求，但 GitHub 上還看不到，請求可能還在途中。為避免貼出兩份 review，這次沒有執行；${when} 之後再試即可確定結果。`;
}

/**
 * The reply when the claim of an earlier run of this commit is unreadable. It
 * lost the run id, so no later check can say whether that run posted: only an
 * admin who looked at the PR can decide to review it again.
 */
export function priorRunUnreadableMessage(input: { slug: string; pr: number; headSha: string; isAdmin?: boolean }): string {
  const subject = `${input.slug}#${input.pr} 這個 commit（\`${input.headSha.slice(0, 7)}\`）`;
  const rerun = `\`rerun https://github.com/${input.slug}/pull/${input.pr}\``;
  const next = input.isAdmin
    ? `請先到 PR 上確認；沒有這次的 review 就回覆 ${rerun} 重新執行。`
    : `需要 PMK admin 到 PR 上確認後回覆 ${rerun} 重新執行。`;
  return `:warning: ${subject}上一次 review 的紀錄檔已損毀，無法得知它是否已貼出 review。為避免貼出兩份 review，這次沒有執行。${next}`;
}

/**
 * The reply when the bot cannot READ the thread root it needs. Distinct from
 * "this thread has no PR review": that one is a fact about the thread, this one
 * is a fact about the bot's own access, and reporting the second as the first
 * sends the user to debug their own thread.
 *
 * Live on 2026-08-14 (finance-system#378): the bot token holds `im:history` but
 * not `channels:history`, so every thread-root re-read in a CHANNEL threw
 * missing_scope. `rerun` answered "這個 thread 沒有可重跑的 PR review" about a thread
 * whose root was a valid `:a:` request, and the `:cr:` reaction path posted
 * nothing at all. Both blamed the user for a scope the bot was never granted.
 */
export function threadReadFailedMessage(input: {
  /** The Slack error, verbatim. Named so the operator can act without reading logs. */
  error: string;
  /** What the user did, so the suggested fallback matches their intent. */
  command: "rerun" | "retry" | "cr" | "a";
}): string {
  const inline = input.command === "a" ? ":a:" : ":cr:";
  const scopeHint = /missing_scope/.test(input.error)
    ? "\n這是 bot 的權限問題，不是你的操作問題：在頻道回讀 thread 需要 `channels:history`（私有頻道另需 `groups:history`），DM 不受影響。"
    : "";
  return (
    `:warning: 我讀不到這個 thread 的原始訊息（Slack 回：${input.error}），無法判斷要處理哪個 PR。\n` +
    `請改用 \`${inline} <PR 連結>\` 直接發起。${scopeHint}`
  );
}

/** Last non-empty line of `s`, with ANSI colour escapes stripped and trimmed. */
function lastNonEmptyLine(s?: string): string | undefined {
  if (!s) return undefined;
  const lines = s
    .split("\n")
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim())
    .filter(Boolean);
  return lines[lines.length - 1];
}

/**
 * One gateway log line for an mra failure: its reason, last stderr line and
 * last stdout line. Older mra review paths ran providers under
 * `set -euo pipefail` with `2>/dev/null`, so a provider failure can surface as
 * a bare `mra exited with code=1`; the last stdout line then says where it
 * died. For the operator only: it can quote a provider response or a
 * credential, so it never goes to Slack or the event log.
 */
export function mraFailureLogLine(res: { reason?: string; stderr?: string; stdout?: string }): string {
  const errTail = lastNonEmptyLine(res.stderr);
  const outTail = lastNonEmptyLine(res.stdout);
  return [
    `reason=${res.reason ?? "unknown"}`,
    errTail
      ? `stderr=${errTail}`
      : "stderr=(empty — mra likely swallowed the provider error via 2>/dev/null)",
    outTail ? `stdout(last)=${outTail}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
}
