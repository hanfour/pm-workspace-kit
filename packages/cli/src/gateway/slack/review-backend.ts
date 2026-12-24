/**
 * The review *backend* seam extracted from ReviewRunner.runOne: building the
 * mra review argv, invoking it with the transient-failure / REVIEW_INCOMPLETE
 * retry policy, and — for protocol-v1 (codex) results — re-validating live policy
 * and posting the GitHub review. These are the provider-facing steps; the
 * runner keeps the claim lifecycle, progress bar, and Slack replies.
 *
 * Everything the runner would reach via `this` (gateway, backoff, live
 * config) is passed in explicitly, so these functions are testable in isolation
 * and free of the runner's state.
 */
import {
  type MraReviewResult,
  type ReviewStrategy,
  type ReviewProviderMode,
  type ReviewPath,
  runMraReview as runMraReviewImpl,
} from "../../adapters/mra";
import type { ReviewGateway } from "./review";
import type { ReviewHistoryRecord } from "../events";
import { mraFailureLogLine } from "./review-messages";
import {
  resolveReviewConfig,
  resolveReviewGhToken,
  resolveGithubToken,
  type GatewayConfig,
} from "../config";
import type { PrRef } from "../review/pr-ref";
import { redactSecrets } from "../redact";
import { ghRequestRefused, reviewRunMarker, type PrDiscussionItem } from "../../adapters/github";
import { FINDING_LABEL_LEGEND, formatFindingBody } from "../../adapters/mra-review-protocol";

/** Backoff before a single transient-failure retry of the mra review call. */
export const MRA_RETRY_BACKOFF_MS = 4000;

/**
 * Backoff when mra reports `provider_unavailable` (codex out of its own retries
 * on a 429 or 5xx). 4s is shorter than a rate-limit window, so the second
 * attempt failed the same way on 12/21-12/22 (7 of 7 runs).
 */
export const MRA_PROVIDER_BACKOFF_MS = 60_000;

/** Argument shape of the mra review adapter, kept in sync via its own type. */
type MraReviewArgs = Parameters<typeof runMraReviewImpl>[0];

/** Build the mra review argv object for a single PR. Pure. */
export function buildReviewMraArgs(params: {
  reviewWorkspace: string;
  project: string;
  pr: number;
  strategy: ReviewStrategy;
  providerMode?: ReviewProviderMode;
  /** Who posts; the run claimed for this path and must not fall back to the other. */
  path: ReviewPath;
  head: { sha: string; baseSha?: string; title?: string; body?: string; updatedAt?: string };
  baseRef: string;
  signal: AbortSignal;
  /**
   * The PR's existing discussion. mra's analysis stage holds no GitHub
   * credential by design, so a reply refuting an earlier finding can only reach
   * it through the request. Omitted → the review behaves exactly as before.
   */
  discussion?: readonly PrDiscussionItem[];
  /** Review with the history of the changed lines (`review.history`). */
  history?: boolean;
}): MraReviewArgs {
  return {
    workspace: params.reviewWorkspace,
    project: params.project,
    pr: params.pr,
    strategy: params.strategy,
    cwd: params.reviewWorkspace,
    providerMode: params.providerMode,
    path: params.path,
    expectedHeadSha: params.head.sha,
    baseRef: params.baseRef,
    baseSha: params.head.baseSha,
    prContext: {
      title: params.head.title,
      body: params.head.body,
      updatedAt: params.head.updatedAt,
      ...(params.discussion && params.discussion.length > 0 ? { discussion: params.discussion } : {}),
    },
    signal: params.signal, // shutdown aborts → stop the review child's process group
    history: params.history,
  };
}

/**
 * Capture the history of the lines a review changes, before the review reads
 * it. Never fails the review and never reaches Slack: how it went is one line
 * in the gateway log and the record for the review's event.
 */
export async function captureReviewHistory(
  gateway: Pick<ReviewGateway, "runMraWhyCapture">,
  args: Parameters<ReviewGateway["runMraWhyCapture"]>[0],
  label: string,
  onLog: (msg: string) => void,
): Promise<ReviewHistoryRecord> {
  const res = await gateway.runMraWhyCapture(args).catch((err: unknown) => ({
    ok: false as const, reason: `capture threw: ${(err as Error)?.message ?? String(err)}`, ms: 0,
  }));
  if (!res.ok) {
    onLog(`review history: capture for ${label} failed after ${res.ms}ms (${redactSecrets(res.reason)}); reviewing with history captured earlier`);
    return "failed";
  }
  onLog(`review history: capture for ${label} took ${res.ms}ms: captured=${res.captured} prs=${res.prs} stopped=${res.stopped ?? "no"}`);
  return { captured: res.captured, prs: res.prs, stopped: res.stopped, ms: res.ms };
}

/**
 * True when a review ended because its time ran out: the gateway stopped the
 * run at its own limit, or mra reports that the run used its whole allowance.
 * Never decided from `reason`: an mra failure that quotes a provider request
 * timing out is an ordinary failure, retried like any other.
 */
export function reviewRanOutOfTime(res: Pick<MraReviewResult, "ok" | "timedOut" | "failureCode">): boolean {
  return !res.ok && (res.timedOut === true || res.failureCode === "out_of_time");
}

/**
 * Invoke the mra review, retrying once on a transient failure (res.ok=false,
 * e.g. provider overload surfacing as `exited with code=1`) OR a REVIEW_INCOMPLETE
 * (mra EXITs 0 but posts a neutral placeholder). Both routinely recover on re-run.
 * The retry is skipped when the signal is aborted (shutdown drain — not transient).
 */
export async function runMraReviewWithRetry(
  gateway: Pick<ReviewGateway, "runMraReview">,
  mraArgs: MraReviewArgs,
  opts: {
    onProgress: (line: string) => void;
    onLog: (m: string) => void;
    backoff: (ms: number, signal: AbortSignal) => Promise<void>;
    signal: AbortSignal;
    /** Called right before the second attempt starts, so a throw from it still counts as retried. */
    onRetry?: () => void;
    /** `${verb} ${slug}#${pr}` — used in the retry log line. */
    label: string;
    /**
     * Asked right before the second attempt. A child that failed may have
     * posted first; false (GitHub holds a review, or could not say) skips the
     * retry so it cannot post a second one.
     */
    mayRetry?: () => Promise<boolean>;
    /**
     * True when a `provider_unavailable` failure makes the caller run the
     * review again on another provider. The same provider is then not tried a
     * second time: it would end the same way, after its own wait.
     */
    anotherProviderTakesOver?: boolean;
  },
): Promise<{ res: MraReviewResult; retried: boolean }> {
  let res = await gateway.runMraReview(mraArgs, { onProgress: opts.onProgress });
  let retried = false;
  // A timeout already cost the full review budget; a second attempt at the same
  // PR would double the wait for the same likely outcome (mra-ask skips its
  // retry on a timeout for the same reason).
  // mra can say outright that a second run would end the same way (diff over
  // the input limit, unusable provider account).
  const hopeless = reviewRanOutOfTime(res) || res.retryable === false;
  const handedOver = !res.ok && res.failureCode === "provider_unavailable" && opts.anotherProviderTakesOver === true;
  if (handedOver && !opts.signal.aborted) {
    opts.onLog(`mra ${opts.label} 不重試：${mraFailureLogLine(res)}；改由另一個 provider 重跑`);
    return { res, retried };
  }
  if ((!res.ok || res.incomplete) && !hopeless && !opts.signal.aborted) {
    const why = res.incomplete
      ? "回報 REVIEW_INCOMPLETE"
      : `失敗 — ${mraFailureLogLine(res)}`;
    const backoffMs = res.failureCode === "provider_unavailable" ? MRA_PROVIDER_BACKOFF_MS : MRA_RETRY_BACKOFF_MS;
    opts.onLog(
      `mra ${opts.label} 第一次${why}，${backoffMs / 1000}s 後重試一次`,
    );
    await opts.backoff(backoffMs, opts.signal);
    if (!opts.signal.aborted && opts.mayRetry && !(await opts.mayRetry())) {
      opts.onLog(`mra ${opts.label} 不重試：GitHub 上可能已有這次的 review，或無法確認`);
    } else if (!opts.signal.aborted) {
      retried = true;
      opts.onRetry?.();
      res = await gateway.runMraReview(mraArgs, { onProgress: opts.onProgress });
    }
  }
  return { res, retried };
}

type Finding = NonNullable<MraReviewResult["findings"]>[number];
const MAX_UNPLACED_LISTED = 20;
const MAX_UNPLACED_BODY_CHARS = 600;

/**
 * Split findings into those GitHub will accept as inline comments and those it
 * will not. GitHub rejects the WHOLE review when a single comment points at a
 * line outside the diff, which would throw away a finished analysis. A finding
 * that cannot be placed is kept as text in the review body instead.
 *
 * Without hunks (the diff could not be read) every finding stays inline, which
 * is the behaviour from before this check existed.
 */
export function placeFindings(
  findings: Finding[],
  hunks: Array<{ file: string; start: number; end: number }> | undefined,
): { inline: Finding[]; bodyAppendix: string } {
  if (!hunks) return { inline: findings, bodyAppendix: "" };
  const inDiff = (f: Finding) => hunks.some((h) => h.file === f.path && f.line >= h.start && f.line <= h.end);
  const inline = findings.filter(inDiff);
  const unplaced = findings.filter((f) => !inDiff(f));
  if (unplaced.length === 0) return { inline, bodyAppendix: "" };
  const listed = unplaced.slice(0, MAX_UNPLACED_LISTED).map((f) =>
    `- \`${f.path}:${f.line}\` ${formatFindingBody({ severity: f.severity, body: f.body.slice(0, MAX_UNPLACED_BODY_CHARS) })}`);
  const more = unplaced.length > listed.length ? [`- …and ${unplaced.length - listed.length} more`] : [];
  return {
    inline,
    bodyAppendix: `\n\nFindings on lines outside the diff (GitHub cannot attach these to the code):\n${[...listed, ...more].join("\n")}`,
  };
}

/** Skip verdict from {@link postProtocolV1Review} — carries the runner's skip args. */
export type ProtocolV1PostResult =
  /** `recovered`: our POST call failed, but GitHub turned out to hold the review. */
  | { ok: true; status: string; recovered?: true }
  /**
   * `post-unconfirmed`: our POST call failed and GitHub could not say whether
   * it holds the review. The claim must not be released: a retry could post a
   * second one.
   */
  | { ok: false; reason: string; message: string };

/**
 * Protocol-v1 (codex) path: re-validate live policy at post time (it may have
 * been revoked, or the head moved, during the analysis window) and, if still
 * valid, POST the GitHub review. Returns the posted GitHub state on success, or
 * an { ok: false } skip verdict the runner routes through its own skip().
 */
export async function postProtocolV1Review(
  gateway: Pick<ReviewGateway, "getAuthUser" | "getPrHead" | "createPullRequestReview" | "findReviewByRunId" | "getPrDiffHunks">,
  params: {
    config: GatewayConfig; // live snapshot at post time
    slug: string;
    ref: PrRef;
    headSha: string;
    reactorUserId: string;
    res: MraReviewResult;
    /** Carried in the review body as a hidden marker, so GitHub can say whether this run posted. */
    runId: string;
    /** Called right before the POST; a throw stops it. */
    beforePost?: () => void;
    /** Called when GitHub refused the POST outright, so it cannot land later. */
    postRefused?: () => void;
  },
): Promise<ProtocolV1PostResult> {
  const { config, slug, ref, headSha, reactorUserId, res, runId, beforePost, postRefused } = params;
  const liveReview = resolveReviewConfig(config.review);
  if (!liveReview.enabled || config.blocklist.includes(reactorUserId)) {
    return { ok: false, reason: "policy-revoked", message: ":no_entry: review policy 在分析期間已撤銷，未貼 GitHub review。" };
  }
  if (liveReview.repoAllowlist && !liveReview.repoAllowlist.includes(slug)) {
    return { ok: false, reason: "policy-revoked", message: ":no_entry: repository 已不在 review allowlist，未貼 GitHub review。" };
  }
  const liveToken = resolveReviewGhToken(config.review) ?? resolveGithubToken(config.github);
  const liveActor = await gateway.getAuthUser({ token: liveToken });
  if (!liveActor || (liveReview.expectedGhUser && liveActor !== liveReview.expectedGhUser)) {
    return { ok: false, reason: "gh-actor-revoked", message: ":no_entry: GitHub review identity 在分析期間已改變，未貼 review。" };
  }
  const liveHead = await gateway.getPrHead({ slug, pr: ref.number, token: liveToken });
  if (!liveHead || liveHead.sha !== headSha) {
    return { ok: false, reason: "review-head-changed", message: `:warning: PR #${ref.number} 在分析期間已有新 commit；未貼過期 review。` };
  }
  const findings = res.findings ?? [];
  const legend = findings.length > 0 ? `\n\n${FINDING_LABEL_LEGEND}` : "";
  const placed = placeFindings(
    findings,
    // Via then(): a lookup that throws, even synchronously, must degrade to
    // "unknown" and never stop the post.
    await Promise.resolve()
      .then(() => gateway.getPrDiffHunks({ slug, pr: ref.number, token: liveToken }))
      .catch(() => undefined),
  );
  beforePost?.();
  try {
    const postedReview = await gateway.createPullRequestReview({
      slug,
      pr: ref.number,
      commitId: headSha,
      token: liveToken,
      event: res.status === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : "COMMENT",
      body: `${res.summary ?? "MRA review completed"}${placed.bodyAppendix}${legend}\n\nMRA artifact: ${res.artifactSha256}\n\n${reviewRunMarker(runId)}`,
      comments: placed.inline,
    });
    return { ok: true, status: postedReview.state };
  } catch (err) {
    // GitHub answered with a refusal: nothing was posted and nothing can land
    // later, so the run is no longer "posting" and its claim may be released.
    if (ghRequestRefused(err)) {
      postRefused?.();
      throw err;
    }
    // A failure on our side (typically the 30 s timeout) does not mean GitHub
    // refused the review. Reporting it as failed would release the claim, and
    // the retry would put a second review on the PR. Ask GitHub; only a
    // positive answer changes the outcome, anything else keeps the failure.
    const existing = await Promise.resolve()
      .then(() => gateway.findReviewByRunId({ slug, pr: ref.number, runId, token: liveToken }))
      .catch(() => undefined);
    if (existing) return { ok: true, status: existing.state, recovered: true };
    if (existing === undefined) {
      return {
        ok: false,
        reason: "post-unconfirmed",
        message: `:warning: PR #${ref.number} 的 review 送出時出錯（${redactSecrets((err as Error).message ?? String(err))}），也無法向 GitHub 確認是否已貼出。為避免重複，這個 commit 暫時不重跑；請到 PR 上確認。`,
      };
    }
    throw err;
  }
}
