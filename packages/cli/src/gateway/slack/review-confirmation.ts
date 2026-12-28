/**
 * The confirming review: when the approval policy says a clean review needs a
 * second, independent review by another provider before it may be approved.
 * This module reads that second review's result. Pure.
 */
import type { MraFailureCode, MraReviewResult } from "../../adapters/mra-review-protocol";
import type { ProtocolProvider } from "../../adapters/mra";
import { canConfirmApproveFromReview } from "./review-messages";
import { reviewRanOutOfTime } from "./review-backend";

/** Why a confirming review gave no verdict that approve can rest on. */
export type ConfirmUnfinishedCause =
  | "provider-unavailable"
  | "missing-cli"
  | "out-of-time"
  | "incomplete"
  | "mra-failed"
  | "invalid-artifact"
  | "head-moved"
  | "head-unreadable"
  | "shutdown";

export type ConfirmOutcome =
  | { kind: "confirmed"; by: ProtocolProvider; artifactSha256: string }
  | { kind: "blocked"; by: ProtocolProvider; blockerCount: number }
  | { kind: "unfinished"; by: ProtocolProvider; cause: ConfirmUnfinishedCause; failureCode?: MraFailureCode };

type ConfirmRunResult = Pick<MraReviewResult,
  "ok" | "status" | "blockerCount" | "incomplete" | "failureCode" | "timedOut" |
  "protocolVersion" | "artifactSha256" | "analyzedHeadSha">;

function unfinished(by: ProtocolProvider, cause: ConfirmUnfinishedCause, failureCode?: MraFailureCode): ConfirmOutcome {
  return { kind: "unfinished", by, cause, ...(failureCode ? { failureCode } : {}) };
}

function failedRunCause(res: ConfirmRunResult): ConfirmUnfinishedCause {
  if (reviewRanOutOfTime(res)) return "out-of-time";
  if (res.failureCode === "provider_unavailable") return "provider-unavailable";
  return res.incomplete ? "incomplete" : "mra-failed";
}

/**
 * Read a finished confirming run. `headSha` is the commit the primary review
 * was posted for; `liveHeadSha` is the PR's head read after the confirming run
 * ended, undefined when it could not be read.
 */
export function classifyConfirmingReview(input: {
  by: ProtocolProvider;
  res: ConfirmRunResult;
  headSha: string;
  liveHeadSha: string | undefined;
}): ConfirmOutcome {
  const { by, res, headSha, liveHeadSha } = input;
  if (!res.ok || res.incomplete) return unfinished(by, failedRunCause(res), res.failureCode);
  if (res.protocolVersion !== "1.0" || typeof res.artifactSha256 !== "string" || res.analyzedHeadSha !== headSha) {
    return unfinished(by, "invalid-artifact");
  }
  if (liveHeadSha === undefined) return unfinished(by, "head-unreadable");
  if (liveHeadSha !== headSha) return unfinished(by, "head-moved");
  if (canConfirmApproveFromReview(res)) return { kind: "confirmed", by, artifactSha256: res.artifactSha256 };
  if ((res.blockerCount ?? 0) > 0) return { kind: "blocked", by, blockerCount: res.blockerCount ?? 0 };
  return unfinished(by, "invalid-artifact");
}

const UNFINISHED_CAUSE_TEXT: Record<ConfirmUnfinishedCause, (by: ProtocolProvider) => string> = {
  "provider-unavailable": (by) => `${by} 目前無法使用`,
  "missing-cli": (by) => `gateway 找不到 ${by} 的執行檔，需要 host 處理`,
  "out-of-time": () => "超過時間上限",
  incomplete: () => "mra 回報 REVIEW_INCOMPLETE",
  "mra-failed": () => "mra 沒有正常結束",
  "invalid-artifact": () => "結果檔沒有通過檢查",
  "head-moved": () => "PR 在複核期間有新的 commit",
  "head-unreadable": () => "無法向 GitHub 確認 PR 目前的 commit",
  shutdown: () => "服務重新啟動",
};

interface ConfirmTextTarget {
  slug: string;
  pr: number;
  url: string;
}

/** The note under a posted review while its confirming review runs. */
export function awaitingConfirmationNote(provider: string, by: ProtocolProvider): string {
  return `\n這次由 ${provider} 審查。這種審查方式要再由 ${by} 獨立複核同一個 commit，兩者都沒有發現 blocker 才能 approve；複核進行中，結果會另外回報。`;
}

/** The headline of the confirming review's progress message. */
export function confirmationHeadline(t: ConfirmTextTarget, by: ProtocolProvider): string {
  return `:mag: ${by} 複核 ${t.slug}#${t.pr}`;
}

/**
 * The result line of a confirmed review. `offerUsable`: the thread can accept
 * `approve` for it; otherwise the offer note that follows says why not.
 */
export function confirmedText(t: ConfirmTextTarget, by: ProtocolProvider, offerUsable: boolean, protectionExempted: boolean): string {
  const lede = `:white_check_mark: ${by} 複核 ${t.slug}#${t.pr} 也沒有發現 blocker，這個 review 已經過 ${by} 複核。`;
  if (!offerUsable) return lede;
  const exemptNote = protectionExempted ? "（此 repo 已列入 protection 豁免清單，approve 時依豁免政策處理）" : "";
  return `${lede}可進一步 approve（仍須通過核准前檢查）；請由 PMK admin 在此 channel thread @PMK 回覆 \`approve\` 授權（DM 可直接回覆）${exemptNote}：${t.url}`;
}

const MAX_SUMMARY_CHARS = 500;

/** The result line when the confirming review found blockers. */
export function blockedText(t: ConfirmTextTarget, by: ProtocolProvider, blockerCount: number, post: { posted: true } | { posted: false; summary: string }): string {
  const lede = `:no_entry: ${by} 複核 ${t.slug}#${t.pr} 發現 ${blockerCount} 個 blocker，複核方不同意 approve，這次不提供 approve。`;
  if (post.posted) return `${lede}複核的發現已用留言貼到 PR（不是 request changes）：${t.url}`;
  const summary = post.summary.length > MAX_SUMMARY_CHARS ? `${post.summary.slice(0, MAX_SUMMARY_CHARS)}…` : post.summary;
  return `${lede}複核的發現沒能貼到 PR，摘要如下：\n${summary}`;
}

/** The result line when the confirming review gave no verdict. The posted review stands. */
export function unfinishedText(t: ConfirmTextTarget, by: ProtocolProvider, cause: ConfirmUnfinishedCause, failureCode?: MraFailureCode): string {
  const code = failureCode ? `，代碼 \`${failureCode}\`` : "";
  const retry = cause === "head-moved"
    ? "請對新的 commit 重新發 `:cr:`。"
    : `同一個 commit 不會自動再審：要重試複核，請 PMK admin 回覆 \`rerun https://github.com/${t.slug}/pull/${t.pr}\`（會重跑整個 review），或 push 新的 commit 後再發 \`:cr:\`。`;
  return `:warning: ${by} 複核 ${t.slug}#${t.pr} 沒有完成（${UNFINISHED_CAUSE_TEXT[cause](by)}${code}），這次不提供 approve。原本的 review 已貼出，不受影響。${retry}`;
}
