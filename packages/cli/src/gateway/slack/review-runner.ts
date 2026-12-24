/**
 * Runs one PR review to completion, tracks it while in flight, and drains it
 * on shutdown.
 *
 * runOne is an acquire → work → release bracket: claim, in-flight
 * registration, progress bar, and the run's own workspace directory, which it
 * creates and removes. A run never works in a directory another run made. Its
 * correctness protocol is that every early exit passes through the `finally`,
 * which reads `posted` to decide whether the claim survives as an idempotency
 * record or is released for retry (once the run could have posted, only after
 * GitHub says it holds nothing from this run; see settleOwnClaim). That is why
 * the bracket is NOT split — it moved whole, and the state it owns
 * (`inFlight`) moved with it.
 */
import { ProviderBreaker } from "./provider-breaker";
import { randomUUID } from "node:crypto";
import { markPriorReviewComments } from "../../adapters/github";
import type { WebClient } from "@slack/web-api";
import type { GatewayConfig, resolveReviewConfig } from "../config";
import { appendGatewayEvent, type ReviewDedupedEvent, type ReviewFailureClass, type ReviewHistoryRecord, type ReviewSkippedEvent } from "../events";
import type { MraFailureCode } from "../../adapters/mra-review-protocol";
import type { PrRef } from "../review/pr-ref";
import { redactSecrets } from "../redact";
import {
  claimReview, forceClaimReview, finalizeReview, markReviewUnconfirmed, readFinalizedReview, readReviewClaimState,
  releaseReview, setRunPhase, settleRunClaim, type ReviewRef, type ReviewRun, type RunOutcome, type RunPhase,
} from "../review/claim";
import { peekApprovalOffer, saveApprovalOffer, type SaveOfferResult } from "../review/approval";
import { isAdmin } from "../config";
import { effectiveMraReviewStrategy, findProtectionExemption } from "../review/policy";
import { decideApproval } from "../review-approval-policy";
import type { ReviewGateway } from "./review";
import { admissionRefusal, admissionRefusalMessage, type AdmissionRequest } from "./review-admission";
import { resolveReviewTarget } from "./review-target";
import {
  alreadyReviewedMessage,
  approveOfferNote,
  approvalWithheldNote,
  reviewInProgressMessage,
  postMayStillLandMessage,
  priorRunUnreadableMessage,
  canConfirmApproveFromReview,
  reviewResultText,
  reviewOutOfTimeMessage,
  mraFailureLogLine,
  mraFailedMessage,
  reviewErrorMessage,
} from "./review-messages";
import {
  buildReviewMraArgs,
  captureReviewHistory,
  runMraReviewWithRetry,
  postProtocolV1Review,
  reviewRanOutOfTime,
} from "./review-backend";
import { ReviewProgress } from "./review-progress";
import { newReviewRunDir, pkbNeedsBuild, removeReviewRunDir } from "../review/workspace";
import { mraChildGhEnv, reconcileRun } from "../review/reconcile";

const SHUTDOWN_INTERRUPTED_TEXT =
  ":warning: 這個 PR review 因服務重新啟動中斷，上線後在本 thread 回 `retry` 即可重跑。";
/**
 * The skip reason and the fixed event detail of each way a claimed run fails.
 * The detail never quotes mra, the model or an exception: those can carry a
 * provider response or a credential, and go to the gateway log instead.
 */
const REVIEW_FAILURES: Record<ReviewFailureClass, { reason: string; detail: string }> = {
  timeout: { reason: "review-out-of-time", detail: "the gateway stopped mra at its time limit" },
  out_of_time: { reason: "review-out-of-time", detail: "mra ran out of its time limit" },
  incomplete: { reason: "review-incomplete", detail: "mra finished without a usable verdict" },
  mra_failed: { reason: "mra-failed", detail: "mra exited without a review" },
  prepare_failed: { reason: "prepare-failed", detail: "the review checkout could not be prepared" },
  post_failed: { reason: "post-unconfirmed", detail: "the GitHub post failed and could not be confirmed" },
  other: { reason: "error", detail: "unexpected error" },
};

type FailureFields = Pick<ReviewSkippedEvent, "detail" | "failureClass" | "failureCode" | "durationMs" | "retried">;

export interface ReviewRunnerDeps {
  gateway: ReviewGateway;
  web: WebClient;
  onLog: (m: string) => void;
  /** Injectable sleep for the retry backoff; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * MUST stay a function. runOne re-reads live config at post time to
   * re-validate policy before the GitHub POST; a snapshot would let a revoked
   * policy through.
   */
  currentConfig: () => GatewayConfig;
  reply: (ch: string, threadTs: string, text: string) => Promise<void>;
}

/** A review currently running detached — tracked so shutdown can drain it (A). */
interface InFlightReview {
  claimRef: ReviewRef;
  controller: AbortController;
  label: string;
  url: string;
  /** Where to post the "interrupted by restart" notice on shutdown (B). */
  channelId: string;
  threadTs: string;
  actorUserId: string;
  projectKey: string;
  /** How the run's history capture went, once it has run. */
  history: () => ReviewHistoryRecord | undefined;
}

interface WaitingTrigger {
  key: string;
  channelId: string;
  threadTs: string;
  label: string;
  url: string;
  request: AdmissionRequest;
}
/** Beyond this many waiting threads a refusal simply stays a refusal. */
const MAX_WAITING = 50;

export class ReviewRunner {
  /** Threads refused for lack of a slot, to be told when one frees up. */
  private waiting: WaitingTrigger[] = [];
  /** Reviews running right now (detached). Drained on shutdown (A). */
  private readonly inFlight = new Set<InFlightReview>();
  /** Each claimed run, settled once its finally has run (child closed, claim released or finalized). */
  private readonly runs = new Set<Promise<void>>();
  private readonly providerBreaker = new ProviderBreaker();
  /** Set when the gateway starts to exit: no new review may claim from then on. */
  private admissionClosed = false;

  constructor(private readonly deps: ReviewRunnerDeps) {}

  /** Refuse every review that has not claimed yet. Idempotent. */
  closeAdmission(): void {
    this.admissionClosed = true;
  }

  /** Resolves once every claimed run has finished its finally. */
  async whenRunsSettle(): Promise<void> {
    await Promise.allSettled([...this.runs]);
  }

  /**
   * A (graceful drain): on gateway shutdown, close admission and abort every
   * in-flight review, which stops its mra child's process group so nothing it
   * started runs on as an orphan. The claim is NOT released here: until the
   * group is gone a descendant can still post, and a released claim would
   * let the next gateway start a second review of the same commit. The run's
   * own finally settles it after the child has closed, releasing it only when
   * GitHub holds no review from this run; if the process exits first, the
   * claim keeps its run id and the next gateway asks GitHub by it. Returns one
   * thread notice per drained review, still posting, so an exit can wait.
   */
  drainOnShutdown(log: (msg: string) => void): Promise<void>[] {
    this.closeAdmission();
    const entries = [...this.inFlight];
    const notices: Promise<void>[] = [];
    for (const e of entries) {
      try {
        e.controller.abort();
      } catch {
        /* best-effort */
      }
      const history = e.history();
      log(`review: interrupted ${e.label} by shutdown — mra told to stop; claim released once it exits`);
      // Recorded here, synchronously: the run's own failure path may never get
      // to execute before the process exits.
      appendGatewayEvent({
        type: "review.skipped",
        actor: e.actorUserId,
        repo: `${e.claimRef.owner}/${e.claimRef.repo}`,
        pr: e.claimRef.pr,
        reason: "shutdown",
        ...(history === undefined ? {} : { history }),
      });
      // B: tell the thread its review was cut short + how to re-run. reply() is
      // best-effort (swallows its own errors), so a notice never rejects.
      notices.push(this.deps.reply(e.channelId, e.threadTs, SHUTDOWN_INTERRUPTED_TEXT));
    }
    this.inFlight.clear();
    this.waiting = [];
    return notices;
  }

  /**
   * Tell threads that were refused for lack of a slot that one is free now.
   * A nudge, not a queue: the review starts only when the person asks again, so
   * nothing is promised that a restart could silently drop.
   */
  private announceFreeSlots(): void {
    const stillWaiting: WaitingTrigger[] = [];
    for (const w of this.waiting) {
      if (admissionRefusal(this.inFlight, w.request)) {
        stillWaiting.push(w);
        continue;
      }
      // Names the PR and asks for the original command again: a bare `retry`
      // has to read the thread root back, which fails in a channel the bot
      // cannot read history in.
      void this.deps.reply(w.channelId, w.threadTs, `:white_check_mark: 現在可以開始 review ${w.label} 了，請再發送一次原本的指令：${w.url}`);
    }
    this.waiting = stillWaiting;
  }

  /** What GitHub holds from this run, asked by its run id. */
  private reconcile(run: ReviewRun, token: string | undefined): Promise<RunOutcome> {
    return reconcileRun(this.deps.gateway, run, { token });
  }

  /**
   * Settle this run's own claim when it did not see its review posted. By the
   * time this runs the child's process group is gone, so GitHub's answer is
   * final: found finalizes the claim, so a retry is told it was reviewed; none
   * releases it; no answer marks it unconfirmed, so the next trigger asks
   * again instead of reading it as still running. A POST that failed on our
   * side may still land, so none after posting is not final either: the claim
   * stays unconfirmed and the next trigger waits out POST_SETTLE_MS.
   */
  private async settleOwnClaim(claimRef: ReviewRef, run: ReviewRun, ctx: { slug: string; url: string; token?: string }): Promise<void> {
    const outcome = await this.reconcile(run, ctx.token);
    const label = `${ctx.slug}#${claimRef.pr}@${claimRef.headSha.slice(0, 8)}`;
    if (outcome.kind === "none" && run.phase === "posting") {
      this.deps.onLog(`review: ${label} is not on GitHub yet, but its POST could still land — claim marked unconfirmed`);
      markReviewUnconfirmed(claimRef);
    } else if (outcome.kind === "none") {
      releaseReview(claimRef);
    } else if (outcome.kind === "found") {
      this.deps.onLog(`review: ${label} is on GitHub although the run did not see it posted — claim kept as reviewed`);
      finalizeReview(claimRef, { status: outcome.state, reviewUrl: ctx.url });
    } else {
      this.deps.onLog(`review: could not tell whether ${label} was posted — claim marked unconfirmed`);
      markReviewUnconfirmed(claimRef);
    }
  }

  /**
   * A claim whose run ended unconfirmed or whose gateway died: ask GitHub by
   * the claim's run id before anything else touches the commit. `clear`: no
   * such claim, or GitHub holds nothing from it and it was released.
   * `reviewed`: the run posted, and its claim now says so. `unknown`: GitHub
   * could not answer, so nothing may run. `pending`: GitHub holds nothing yet
   * from a run that reached posting, and its POST could still land until
   * `conclusiveAt`. `wait`: a legacy run cut off too recently; its orphaned
   * child could still post. `unreadable`: the claim lost its run id, so no
   * answer can ever come.
   */
  private async settlePriorRun(claimRef: ReviewRef, ctx: { url: string; token?: string }): Promise<PriorRun> {
    const state = readReviewClaimState(claimRef);
    if (state.kind === "unreadable") return { kind: "unreadable" };
    if (state.kind !== "unsettled") return { kind: "clear" };
    if (!state.ready) return { kind: "wait" };
    const outcome = await this.reconcile(state.run, ctx.token);
    const settled = settleRunClaim(claimRef, state.run.runId, outcome, { reviewUrl: ctx.url }) ?? outcome;
    switch (settled.kind) {
      case "found":
        this.deps.onLog(`review: ${claimRef.owner}/${claimRef.repo}#${claimRef.pr}@${claimRef.headSha.slice(0, 8)} had been posted by an earlier run — recorded as reviewed`);
        return { kind: "reviewed" };
      case "none":
        return { kind: "clear" };
      case "pending":
        return settled;
      case "unknown":
        return { kind: "unknown" };
    }
  }

  /** Wait before a single retry, unless the run was aborted (shutdown drain). */
  private async backoff(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const sleep = this.deps.sleep ?? ((m: number) => new Promise<void>((r) => setTimeout(r, m)));
    await sleep(ms);
  }

  /** Like reply() but returns the posted message ts (for in-place progress edits). */
  private async replyWithTs(channel: string, threadTs: string, text: string): Promise<string | undefined> {
    try {
      const res = (await this.deps.web.chat.postMessage({ channel, thread_ts: threadTs, text })) as { ts?: string };
      return res.ts;
    } catch (err) {
      this.deps.onLog(`review: reply failed: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * The per-PR review pipeline: project/slug/head resolution, public/allowlist
   * guard, idempotent claim, in-flight registration for the shutdown drain,
   * one-time PKB build, isolated clone prep, gh-actor identity verify, analysis,
   * post, teardown. `:a:` runs this same review (`origin: "a"`); the approval
   * itself is ApproveFlow's and never passes through here.
   */
  async runOne(
    ref: PrRef,
    ctx: {
      channelId: string;
      threadTs: string;
      reactorUserId: string;
      /** The operator's mra workspace. The run's own checkout lives elsewhere. */
      workspace: string;
      review: ReturnType<typeof resolveReviewConfig>;
      token?: string;
      forceRerun?: boolean;
      /** Which command the user typed; only affects wording. */
      origin?: "cr" | "a";
      /** Set on the one automatic rerun after the PR moved mid-analysis. */
      headChangeRerun?: boolean;
      /** Set on the one automatic rerun on the failover provider; a second one is never started. */
      failoverRerun?: boolean;
    },
  ): Promise<void> {
    const { gateway, onLog } = this.deps;
    // The configured review strategy for the selected provider; mra is
    // responsible for rejecting unsupported provider+strategy pairs explicitly.
    // The progress-bar pacing MUST match the strategy actually run.
    // The provider is chosen before anything is claimed: the review path
    // (protocol or legacy) and who posts follow from it and cannot change
    // mid-run. A failed-over run is not counted against codex either way.
    const providerMode = this.providerBreaker.choose(ctx.review);
    const tracksCodex = providerMode === "codex";
    if (providerMode !== ctx.review.providerMode) {
      onLog(`review ${ref.owner}/${ref.repo}#${ref.number}: codex keeps failing, running on ${providerMode} (providerFailover)`);
    }
    const strategy = effectiveMraReviewStrategy(ctx.review.strategy, providerMode, false);
    const slugDisplay = `${ref.owner}/${ref.repo}`;

    let progress: ReviewProgress | undefined = undefined;
    let rerunForNewHead = false;
    // Created up front so `skip` can tell a shutdown abort from a real failure.
    const controller = new AbortController();

    // The final line of this run. If the progress message cannot be edited
    // (deleted, or Slack refused), post it fresh so the result is not lost
    // behind a frozen bar.
    const deliver = async (text: string): Promise<void> => {
      if (progress && (await progress.finish(text))) return;
      await this.deps.reply(ctx.channelId, ctx.threadTs, text);
    };

    // How the history capture went, once it has run; recorded on this run's event.
    let history: ReviewHistoryRecord | undefined;

    const skip = async (reason: string, msg: string, failure?: FailureFields): Promise<void> => {
      if (controller.signal.aborted) {
        // drainOnShutdown already recorded this run and told the thread how to
        // retry. The abort then surfaces here as a failed mra run; reporting it
        // again would add a second event and a "失敗" line under that notice.
        if (progress) await progress.finish(SHUTDOWN_INTERRUPTED_TEXT);
        return;
      }
      appendGatewayEvent({
        type: "review.skipped",
        actor: ctx.reactorUserId,
        repo: slugDisplay,
        pr: ref.number,
        reason,
        ...failure,
        ...(history === undefined ? {} : { history }),
      });
      await deliver(msg);
    };

    // Every pre-claim guard (workspace, slug, head, allowlist, visibility) lives in resolveReviewTarget. Refusals never reach
    // a claim, so a rejected PR does not burn one.
    const target = await resolveReviewTarget(ref, ctx, gateway);
    if (!target.ok) {
      await skip(target.reason, target.message);
      return;
    }
    const { project, slug, head } = target;
    const reviewPath = gateway.resolveReviewPath(providerMode);
    // The account the review will be posted as. Protocol: PMK posts with the
    // pinned token. Legacy: mra posts as the host's ambient account, with
    // GH_TOKEN stripped. Read before the claim, like the target: the
    // admission check and the claim below must stay in one synchronous run.
    const poster = reviewPath === "protocol"
      ? await gateway.getAuthUser({ token: ctx.token })
      : await gateway.getAuthUser({ env: mraChildGhEnv() });

    const slugParts = slug.split("/");
    const [slugOwner, slugRepo] =
      slugParts.length === 2
        ? slugParts
        : [ref.owner, ref.repo];
    // No contextVersion: the claim identifies the COMMIT, and head.updatedAt
    // moves on any PR activity — including the review this run is about to
    // post. Keying on it re-opened the same commit for review (see
    // reviewClaimKey).
    const claimRef = {
      owner: slugOwner,
      repo: slugRepo,
      pr: ref.number,
      headSha: head.sha,
    };
    const projectKey = `${slugOwner}/${slugRepo}`;
    const prior = await this.settlePriorRun(claimRef, { url: ref.url, token: ctx.token });
    const blocked = priorRunBlocksMessage(prior, {
      slug, pr: ref.number, headSha: head.sha,
      forceRerun: ctx.forceRerun === true, isAdmin: isAdmin(this.deps.currentConfig(), ctx.reactorUserId),
    });
    if (blocked) {
      recordDedupedAs(ctx, slug, ref.number, head.sha, "unconfirmed");
      await this.deps.reply(ctx.channelId, ctx.threadTs, blocked);
      return;
    }
    // A forced rerun asked for after "no result": that run did post, so report it instead.
    const forceRerun = ctx.forceRerun === true && prior.kind !== "reviewed";
    // Which of the three limits fired is decided in review-admission, so the
    // reply can name it instead of listing all three joined by "或".
    const refusal = admissionRefusal(this.inFlight, {
      actorUserId: ctx.reactorUserId,
      projectKey,
      maxConcurrent: ctx.review.maxConcurrent,
      maxConcurrentPerUser: ctx.review.maxConcurrentPerUser,
      channelId: ctx.channelId,
    });
    if (refusal) {
      const waitingKey = `${ctx.channelId}:${ctx.threadTs}`;
      const alreadyWaiting = this.waiting.some((w) => w.key === waitingKey);
      const canWait = alreadyWaiting || this.waiting.length < MAX_WAITING;
      if (canWait && !alreadyWaiting) {
        this.waiting.push({
          key: waitingKey,
          channelId: ctx.channelId,
          threadTs: ctx.threadTs,
          label: `${slug}#${ref.number}`,
          url: ref.url,
          request: {
            actorUserId: ctx.reactorUserId,
            projectKey,
            maxConcurrent: ctx.review.maxConcurrent,
            maxConcurrentPerUser: ctx.review.maxConcurrentPerUser,
            channelId: ctx.channelId,
          },
        });
      }
      await skip("busy", admissionRefusalMessage(refusal) + (canWait ? "\n有空位時會在這裡通知你。" : ""));
      return;
    }
    const recordDeduped = (state: ReviewDedupedEvent["state"]): void =>
      recordDedupedAs({ ...ctx, forceRerun }, slug, ref.number, head.sha, state);
    // Checked in the same synchronous run as the claim and the inFlight
    // registration below, so a drain either sees this review or refuses it.
    if (this.admissionClosed) {
      await skip("shutdown", ":warning: 服務正在重新啟動，這個 review 沒有開始；上線後在本 thread 回 `retry` 即可。");
      return;
    }
    const runId = randomUUID();
    // No later than the claim's own time, so a legacy lookup window covers the run.
    const runClaimedAt = new Date().toISOString();
    const runStartedMs = Date.now();
    let retried = false;
    // Set when this failure opened the breaker: the person's next trigger would
    // run on the failover provider anyway, so the gateway starts it itself.
    let rerunOnFailover = false;
    const fail = (failureClass: ReviewFailureClass, msg: string, failureCode?: MraFailureCode): Promise<void> => {
      const { reason, detail } = REVIEW_FAILURES[failureClass];
      if (tracksCodex && failureCode === "provider_unavailable") {
        this.providerBreaker.recordFailure();
        const next = this.providerBreaker.choose(ctx.review);
        if (!ctx.failoverRerun && next !== providerMode) {
          rerunOnFailover = true;
          msg = `:warning: ${slug}#${ref.number} 的 review 因 codex 目前無法使用而未完成，已自動改用 ${next} 重跑，不用再貼一次連結。`;
        }
      }
      return skip(reason, msg, {
        detail: failureCode ? `${detail} (${failureCode})` : detail,
        failureClass,
        ...(failureCode ? { failureCode } : {}),
        durationMs: Date.now() - runStartedMs,
        retried,
      });
    };
    const claimOpts = { run: { runId, path: reviewPath, ...(poster ? { poster } : {}) } };
    const claimed = forceRerun ? forceClaimReview(claimRef, claimOpts) : claimReview(claimRef, claimOpts);
    if (!claimed) {
      const claimState = readReviewClaimState(claimRef);
      if (claimState.kind === "running" || claimState.kind === "interrupted" || claimState.kind === "unsettled") {
        const phase =
          claimState.kind === "running" ? "running"
          : claimState.kind === "interrupted" && claimState.forceable ? "interrupted"
          : "settling";
        onLog(`review: ${phase} ${slug}#${ref.number}@${head.sha.slice(0, 8)}`);
        recordDeduped(phase);
        await this.deps.reply(
          ctx.channelId,
          ctx.threadTs,
          reviewInProgressMessage({
            slug,
            pr: ref.number,
            headSha: head.sha,
            phase,
            isAdmin: isAdmin(this.deps.currentConfig(), ctx.reactorUserId),
          }),
        );
        return;
      }
      // Idempotency: this exact commit was already reviewed. Don't re-review
      // (avoids duplicate posts) — but DON'T be silent: the user got the "收到"
      // ack, so tell them why no result follows. (Benign; no review.skipped
      // event so it doesn't read as a failure.)
      onLog(`review: already done ${slug}#${ref.number}@${head.sha.slice(0, 8)}`);
      recordDeduped("already-reviewed");
      // An offer for THIS commit means the work the user is re-triggering is
      // not just done, it is waiting on one word from them. Match on headSha:
      // an offer left over from an earlier commit is not a way forward for this
      // one, and pointing at it would authorize the wrong code.
      const offerPending = (peekApprovalOffer(ctx.channelId, ctx.threadTs) ?? []).some(
        (o) =>
          o.owner === slugOwner && o.repo === slugRepo &&
          o.number === ref.number && o.headSha === head.sha,
      );
      await this.deps.reply(
        ctx.channelId,
        ctx.threadTs,
        alreadyReviewedMessage({
          slug,
          pr: ref.number,
          headSha: head.sha,
          origin: ctx.origin,
          prior: readFinalizedReview(claimRef),
          approveOfferPending: offerPending,
          isAdmin: isAdmin(this.deps.currentConfig(), ctx.reactorUserId),
        }),
      );
      return;
    }

    // A: register this review so a shutdown can abort it (stop the mra
    // child's process group) and release its claim, instead of orphaning it.
    const inflight: InFlightReview = {
      claimRef,
      controller,
      label: `${slug}#${ref.number}`,
      url: ref.url,
      channelId: ctx.channelId,
      threadTs: ctx.threadTs,
      actorUserId: ctx.reactorUserId,
      projectKey,
      history: () => history,
    };
    this.inFlight.add(inflight);
    // How far the run got, recorded in the claim before each step it names.
    let phase: RunPhase = "claimed";
    const advance = (next: RunPhase): void => {
      phase = next;
      setRunPhase(claimRef, next);
    };
    const thisRun = (): ReviewRun => ({
      runId, path: reviewPath, phase, ref: claimRef, claimedAt: runClaimedAt,
      ...(poster ? { poster } : {}),
    });
    let settleRun!: () => void;
    const run = new Promise<void>((r) => (settleRun = r));
    this.runs.add(run);

    const headline = `:mag: review ${slug}#${ref.number}`;
    const progressTs = await this.replyWithTs(
      ctx.channelId, ctx.threadTs,
      `${headline}\n▱▱▱▱▱ 5%\n目前:準備工作區`,
    );
    progress = progressTs
      ? new ReviewProgress({
          web: this.deps.web, channel: ctx.channelId, ts: progressTs,
          strategy, headline, onLog: this.deps.onLog,
        })
      : undefined;

    let posted = false;
    // This run's private workspace. Only a path until the metadata is copied
    // in below; the finally removes whatever exists there by then.
    const reviewWorkspace = newReviewRunDir();
    try {
      // Ensure a fresh PKB on the main clone BEFORE prepareReviewClone copies it
      // into the review checkout. Without a PKB the review agents grep the whole
      // codebase, hit --max-turns, and the review comes back REVIEW_INCOMPLETE.
      // Best-effort: if the build fails we still review (the max-turns safety net
      // + the honest verdict cover it). One-time ~few-min cost the first time a
      // repo is reviewed (or after it goes stale).
      const mainClone = `${ctx.workspace}/${project}`;
      const pkb = providerMode === "claude"
        ? await gateway.readMraPkbStatus({ project, cwd: ctx.workspace, token: ctx.token })
        : undefined;
      if (pkbNeedsBuild(pkb)) {
        onLog(`pkb: ${project} PKB ${pkb!.state}（${pkb!.reason}）— 先建再 review`);
        const built = await gateway.runMraAnalyze(
          { project, cwd: ctx.workspace, token: ctx.token, signal: controller.signal },
          { onProgress: (line) => onLog(`mra analyze ${project}: ${line}`) },
        );
        if (!built.ok) {
          onLog(`pkb: build 未完成(${built.reason ?? "unknown"})— 仍繼續 review`);
        }
      }

      gateway.ensureReviewWorkspaceMeta(ctx.workspace, reviewWorkspace);
      const prep = await gateway.prepareReviewClone({
        mainClone,
        reviewWorkspace,
        project,
        slug,
        pr: ref.number,
        expectedHeadSha: head.sha,
        baseRef: head.baseRef,
        ghToken: ctx.token, // pin git clone/fetch auth (stable vs active gh)
        signal: controller.signal,
      });
      if (!prep.ok) {
        await fail(
          "prepare_failed",
          `:warning: PR #${ref.number} 準備失敗（${redactSecrets(prep.reason)}），略過`,
        );
        return;
      }

      // The account the review will be posted as, read above for this path.
      const actor = poster;
      if (ctx.review.expectedGhUser && actor !== ctx.review.expectedGhUser) {
        await skip(
          "gh-actor",
          `:no_entry: gh 身分為 \`${actor ?? "unknown"}\`，非預期帳號，未貼 review（避免身分混淆）`,
        );
        return;
      }

      // A reply that refutes an earlier finding lives on GitHub, and mra's
      // analysis stage runs with no credential by design — so it is fetched
      // here and carried in the request. `actor` is the account the review
      // posts as, which is what separates our own prior findings from
      // everybody else's comments: mra reviews under a human's token, so
      // authorship alone identifies nothing.
      // Best-effort, like every other part of this: a review that cannot read
      // the discussion still runs, it just runs without the benefit. Failing
      // here would trade a missing rebuttal for no review at all.
      const discussion = await gateway
        .listPrDiscussion({ slug, pr: ref.number, token: ctx.token })
        .then((items) => markPriorReviewComments(items, actor ?? undefined))
        .catch(() => []);

      // The protocol review reads history offline, so it is captured first,
      // online, under its own time bound. A legacy review looks it up itself.
      if (ctx.review.history && reviewPath === "protocol") {
        progress?.enter("history");
        history = await captureReviewHistory(gateway, {
          project,
          cwd: reviewWorkspace,
          headSha: head.sha,
          baseRef: prep.baseRef,
          token: ctx.token,
          signal: controller.signal,
        }, `${slug}#${ref.number}`, onLog);
        progress?.enter("prepare");
      }

      const t0 = Date.now();
      const mraArgs = buildReviewMraArgs({
        reviewWorkspace,
        project,
        pr: ref.number,
        strategy,
        providerMode,
        path: reviewPath,
        head,
        baseRef: prep.baseRef,
        signal: controller.signal,
        discussion,
        history: ctx.review.history,
      });
      const onProgress = (line: string) => {
        onLog(`mra review ${slug}#${ref.number}: ${line}`);
        progress?.onLine(line);
      };
      // Invoke the backend with the transient-failure / REVIEW_INCOMPLETE retry
      // policy; res.status may be reassigned below on the protocol-v1 path.
      advance("child-started");
      const attempt = await runMraReviewWithRetry(gateway, mraArgs, {
        onProgress,
        onLog,
        backoff: (ms, signal) => this.backoff(ms, signal),
        signal: controller.signal,
        label: `review ${slug}#${ref.number}`,
        // A failed child may have posted before it failed; a second one would post again.
        mayRetry: async () => (await this.reconcile(thisRun(), ctx.token)).kind === "none",
        anotherProviderTakesOver: tracksCodex && !ctx.failoverRerun && this.providerBreaker.opensOnNextFailure(ctx.review),
        onRetry: () => { retried = true; },
      });
      const { res } = attempt;
      retried = attempt.retried;
      // Incomplete is checked first: the adapter reports it with ok=false, so the
      // failure branch below would otherwise swallow it and tell the user the run
      // crashed when it only needs a retry. A run that ran out of time is not
      // one of those, even when mra had already written a partial result: the
      // same run would end the same way, so it gets the out-of-time answer below.
      if (res.incomplete && !reviewRanOutOfTime(res)) {
        // Still REVIEW_INCOMPLETE after the retry: mra only posted a neutral
        // placeholder, so the PR was never actually evaluated. Do NOT finalize the
        // per-commit claim (that would reject a same-commit retry as "already
        // reviewed" and make the "請重試" advice a dead end) — route through skip so
        // the finally releases the claim, and report honestly.
        onLog(`mra review ${slug}#${ref.number} REVIEW_INCOMPLETE${retried ? "（重試後仍）" : ""} — 釋放 claim 供重試: ${mraFailureLogLine(res)}`);
        await fail("incomplete", reviewResultText(slug, ref, res), res.failureCode);
        return;
      }
      if (!res.ok) {
        onLog(`mra review ${slug}#${ref.number} FAILED${retried ? " (after retry)" : ""}: ${mraFailureLogLine(res)}`);
        const { failureCode } = res;
        if (reviewRanOutOfTime(res)) {
          await fail(res.timedOut ? "timeout" : "out_of_time",
            reviewOutOfTimeMessage({ slug, pr: ref.number, url: ref.url, failureCode }), failureCode);
        } else {
          await fail("mra_failed", mraFailedMessage({ pr: ref.number, url: ref.url, retried, failureCode, mraOutdated: res.mraOutdated }), failureCode);
        }
        return;
      }

      if (res.protocolVersion === "1.0") {
        // Re-validate live policy + head at post time, then POST the GitHub review.
        const posting = await postProtocolV1Review(gateway, {
          config: this.deps.currentConfig(),
          slug,
          ref,
          headSha: head.sha,
          reactorUserId: ctx.reactorUserId,
          res,
          runId,
          beforePost: () => advance("posting"),
          postRefused: () => advance("child-started"),
        });
        if (!posting.ok) {
          // The PR moved while it was being analysed. The person asked for a
          // review of the PR, not of that commit, so review the new head once.
          // Only once: a branch under active pushing must not be chased.
          const rerun = posting.reason === "review-head-changed" && !ctx.headChangeRerun;
          if (rerun) rerunForNewHead = true;
          if (posting.reason === "post-unconfirmed") {
            await fail("post_failed", posting.message);
            return;
          }
          await skip(posting.reason, rerun
            ? `:arrows_counterclockwise: PR #${ref.number} 在分析期間有新的 commit，改為 review 最新的 commit。`
            : posting.message);
          return;
        }
        if (posting.recovered) {
          onLog(`review: POST for ${slug}#${ref.number} failed locally but GitHub already holds the review — treating as posted`);
        }
        res.status = posting.status;
      }

      posted = true;
      if (tracksCodex) this.providerBreaker.recordSuccess();
      // Recorded before any local bookkeeping: whatever fails below, the post
      // itself is a fact and belongs in the log.
      appendGatewayEvent({
        type: "review.posted",
        actor: ctx.reactorUserId,
        repo: slug,
        pr: ref.number,
        status: res.status ?? "COMMENT",
        commentCount: res.commentCount ?? 0,
        blockerCount: res.blockerCount,
        intent: "review",
        providerMode,
        strategy,
        headSha: head.sha,
        forced: forceRerun,
        durationMs: Date.now() - t0,
        ...(history === undefined ? {} : { history }),
      });
      // Record the verdict, not just "done": a later trigger on this same commit
      // has to be able to say WHAT was decided, or its skip note reads as "your
      // push was ignored" to the person who just pushed the fix.
      finalizeReview(claimRef, {
        status: res.status,
        reviewUrl: ref.url,
        blockerCount: res.blockerCount,
        commentCount: res.commentCount,
      });
      // What the thread can actually accept, so the result line below never
      // invites an `approve` reply that would be refused.
      let offer: SaveOfferResult | undefined;
      // Whether this review's way of reviewing may be approved is the approval
      // policy's call: mra's measured methods when it reports them, otherwise the
      // provider-name rule (a claude review only with allowClaudeProvider).
      const approvalMethods = gateway.approvalMethods?.();
      const decision = decideApproval({
        provider: providerMode,
        approvalMethods,
        allowClaudeProvider: ctx.review.approval.allowClaudeProvider,
      });
      const approvalOn = ctx.review.approval.enabled && decision.kind === "approve";
      if (approvalOn && canConfirmApproveFromReview(res)) {
        offer = saveApprovalOffer(ctx.channelId, ctx.threadTs, {
          owner: slugOwner,
          repo: slugRepo,
          number: ref.number,
          url: ref.url,
          headSha: head.sha,
          baseRef: head.baseRef,
          artifactSha256: res.artifactSha256!,
          contextVersion: head.updatedAt,
          provider: providerMode,
        });
      }
      const offerUsable = offer === undefined || (offer.saved && offer.refCount === 1);
      const resultText =
        reviewResultText(slug, ref, res, approvalOn && offerUsable,
          !!findProtectionExemption(ctx.review.approval, slug), ctx.origin) +
        (offer ? approveOfferNote(offer) : "") +
        (ctx.review.approval.enabled && !offer && (res.blockerCount ?? 0) === 0
          ? approvalWithheldNote({
              decision,
              provider: providerMode,
              measured: approvalMethods !== undefined,
              failedOver: ctx.review.providerMode === "codex",
              legacyPath: reviewPath === "legacy",
            })
          : "");
      await deliver(resultText);
    } catch (err) {
      if (posted) {
        // The review is on GitHub. What failed is our own bookkeeping after it,
        // so this is not a failed review and must not invite a retry that
        // would post a second one.
        onLog(`review: ${slug}#${ref.number} posted, but follow-up failed: ${(err as Error).message}`);
        await deliver(
          `:warning: ${slug}#${ref.number} 的 review 已貼到 GitHub：${ref.url}\nPMK 在後續記錄時出錯（${redactSecrets((err as Error).message ?? String(err))}），這個 thread 可能無法直接 approve。`,
        );
        return;
      }
      onLog(`review: ${slug}#${ref.number} failed with an unexpected error: ${(err as Error).message}`);
      await fail("other", reviewErrorMessage({ pr: ref.number, url: ref.url }));
    } finally {
      progress?.dispose();
      this.inFlight.delete(inflight);
      if (!posted) {
        try {
          await this.settleOwnClaim(claimRef, thisRun(), { slug, url: ref.url, token: ctx.token });
        } catch (err) {
          // The claim stays as it is; a run must still settle so an exit is not kept waiting.
          onLog(`review: could not settle the claim of ${slug}#${ref.number}: ${(err as Error).message}`);
        }
      }
      this.runs.delete(run);
      settleRun();
      try {
        removeReviewRunDir(reviewWorkspace);
      } catch (err) {
        // Not fatal to the review; the startup sweep removes what is left.
        onLog(`review: could not remove ${reviewWorkspace}: ${(err as Error).message}`);
      }
      // Neither during a shutdown: there is no slot to offer and no time to run.
      if (!controller.signal.aborted) {
        if (rerunForNewHead) {
          // A run of its own: its own claim, slot and workspace. Detached, so
          // a failure before its own error handling has nowhere else to go.
          void this.runOne(ref, { ...ctx, headChangeRerun: true, forceRerun: false }).catch((err) =>
            onLog(`review: rerun of ${slug}#${ref.number} for the new commit failed: ${(err as Error).message}`),
          );
        } else if (rerunOnFailover) {
          // Same shape as the rerun above: its own claim, slot and workspace,
          // and the provider is picked again before the claim.
          void this.runOne(ref, { ...ctx, failoverRerun: true, forceRerun: false }).catch((err) =>
            onLog(`review: failover rerun of ${slug}#${ref.number} failed: ${(err as Error).message}`),
          );
        } else this.announceFreeSlots();
      }
    }
  }
}

type PriorRun =
  | { kind: "clear" | "reviewed" | "unknown" | "wait" | "unreadable" }
  | { kind: "pending"; conclusiveAt: string };

/** Why an earlier run of this commit keeps this trigger from running, or undefined when it does not. */
function priorRunBlocksMessage(
  prior: PriorRun,
  input: { slug: string; pr: number; headSha: string; forceRerun: boolean; isAdmin: boolean },
): string | undefined {
  switch (prior.kind) {
    case "unknown":
      return `:warning: 無法向 GitHub 確認 ${input.slug}#${input.pr} 上一次的 review 是否已貼出。為避免貼出兩份 review，這次沒有執行，請稍後再試。`;
    case "pending":
      return postMayStillLandMessage({ ...input, conclusiveAt: prior.conclusiveAt });
    case "unreadable":
      return input.forceRerun ? undefined : priorRunUnreadableMessage(input);
    default:
      return undefined;
  }
}

function recordDedupedAs(
  ctx: { reactorUserId: string; forceRerun?: boolean },
  slug: string, pr: number, headSha: string, state: ReviewDedupedEvent["state"],
): void {
  appendGatewayEvent({
    type: "review.deduped",
    actor: ctx.reactorUserId,
    repo: slug,
    pr,
    headSha,
    state,
    ...(ctx.forceRerun ? { forced: true } : {}),
  });
}
