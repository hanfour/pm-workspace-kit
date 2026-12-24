/**
 * What follows a posted review: offer approve, run the confirming review the
 * approval policy asks for first, or say why approve is withheld.
 *
 * The confirming review runs inside the primary run's bracket: it holds the
 * same claim, concurrency slot and abort signal, and reads the same checkout,
 * so a shutdown drain stops it like any other review and no second slot can
 * be refused halfway through one PR.
 */
import { randomUUID } from "node:crypto";
import type { MraReviewResult, ReviewPath, ReviewProviderMode, ReviewStrategy } from "../../adapters/mra-review-protocol";
import type { ProtocolProvider } from "../../adapters/mra";
import type { GatewayConfig, resolveReviewConfig } from "../config";
import type { PrRef } from "../review/pr-ref";
import { appendGatewayEvent } from "../events";
import { redactSecrets } from "../redact";
import { saveApprovalOffer, withdrawApprovalOffers, type SaveOfferResult } from "../review/approval";
import { effectiveMraReviewStrategy, findProtectionExemption } from "../review/policy";
import { decideApproval, type ApprovalDecision } from "../review-approval-policy";
import type { ReviewGateway } from "./review";
import type { ProviderBreaker } from "./provider-breaker";
import type { ReviewProgress } from "./review-progress";
import { postProtocolV1Review, runMraReviewWithRetry, type buildReviewMraArgs } from "./review-backend";
import {
  approvalWithheldNote, approveOfferNote, canConfirmApproveFromReview, mraFailureLogLine, reviewResultText,
} from "./review-messages";
import {
  awaitingConfirmationNote, blockedText, classifyConfirmingReview, confirmationHeadline, confirmedText,
  unfinishedText, type ConfirmOutcome,
} from "./review-confirmation";

export interface ApprovalStepDeps {
  gateway: ReviewGateway;
  breaker: ProviderBreaker;
  onLog: (m: string) => void;
  currentConfig: () => GatewayConfig;
  signal: AbortSignal;
  backoff: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The primary run's final line, on its own progress message. */
  deliver: (text: string) => Promise<void>;
  /** A new progress message in the thread; undefined when Slack refused it. */
  startProgress: (headline: string, strategy: ReviewStrategy) => Promise<ReviewProgress | undefined>;
  reply: (text: string) => Promise<void>;
}

export interface ApprovalStepInput {
  slug: string;
  owner: string;
  repo: string;
  ref: PrRef;
  head: { sha: string; baseRef: string; updatedAt?: string };
  /** The posted review; its status is GitHub's. */
  res: MraReviewResult;
  /** The provider that actually reviewed. */
  provider: ReviewProviderMode;
  reviewPath: ReviewPath;
  review: ReturnType<typeof resolveReviewConfig>;
  channelId: string;
  threadTs: string;
  actor: string;
  origin?: "cr" | "a";
  token?: string;
  /**
   * The posted review's own request. The confirming review is sent the same
   * one, so it sees the PR as the first reviewer did and never its findings.
   */
  mraArgs: ReturnType<typeof buildReviewMraArgs>;
}

export async function concludeApproval(deps: ApprovalStepDeps, input: ApprovalStepInput): Promise<void> {
  // This review replaces whatever an earlier review of the pull request
  // earned. Without this, a rerun that finds a blocker, or whose confirming
  // review does, would leave the earlier offer approvable.
  const withdrawn = withdrawApprovalOffers({ owner: input.owner, repo: input.repo, number: input.ref.number });
  if (withdrawn > 0) deps.onLog(`review ${input.slug}#${input.ref.number}: withdrew ${withdrawn} earlier approve offer(s)`);
  const approvalMethods = deps.gateway.approvalMethods?.();
  const decision = decideApproval({
    provider: input.provider,
    approvalMethods,
    allowClaudeProvider: input.review.approval.allowClaudeProvider,
  });
  // Only a review that would otherwise have been offered is confirmed: never
  // one with blockers, never with approval off, never off the protocol path.
  if (input.review.approval.enabled && decision.kind === "needs-confirmation" &&
      input.reviewPath === "protocol" && canConfirmApproveFromReview(input.res)) {
    await deps.deliver(reviewResultText(input.slug, input.ref, input.res, false, false, input.origin) +
      awaitingConfirmationNote(input.provider, decision.by));
    await confirmThenOffer(deps, input, decision.by);
    return;
  }
  await deps.deliver(offerOrWithheldText(input, decision, approvalMethods !== undefined));
}

/** The result line of a review that needs no confirmation, saving its offer when it has one. */
function offerOrWithheldText(input: ApprovalStepInput, decision: ApprovalDecision, measured: boolean): string {
  const { res, review, slug, ref } = input;
  // What the thread can actually accept, so the result line never invites an
  // `approve` reply that would be refused.
  let offer: SaveOfferResult | undefined;
  const approvalOn = review.approval.enabled && decision.kind === "approve";
  if (approvalOn && canConfirmApproveFromReview(res)) offer = saveOffer(input);
  const offerUsable = offer === undefined || (offer.saved && offer.refCount === 1);
  return reviewResultText(slug, ref, res, approvalOn && offerUsable,
    !!findProtectionExemption(review.approval, slug), input.origin) +
    (offer ? approveOfferNote(offer) : "") +
    (review.approval.enabled && !offer && (res.blockerCount ?? 0) === 0
      ? approvalWithheldNote({
          decision,
          provider: input.provider,
          measured,
          failedOver: review.providerMode === "codex",
          legacyPath: input.reviewPath === "legacy",
        })
      : "");
}

function saveOffer(input: ApprovalStepInput, confirmation?: { by: ProtocolProvider; artifactSha256: string }): SaveOfferResult {
  return saveApprovalOffer(input.channelId, input.threadTs, {
    owner: input.owner,
    repo: input.repo,
    number: input.ref.number,
    url: input.ref.url,
    headSha: input.head.sha,
    baseRef: input.head.baseRef,
    artifactSha256: input.res.artifactSha256!,
    contextVersion: input.head.updatedAt,
    provider: input.provider,
    ...(confirmation ? { confirmation } : {}),
  });
}

async function confirmThenOffer(deps: ApprovalStepDeps, input: ApprovalStepInput, by: ProtocolProvider): Promise<void> {
  const startedMs = Date.now();
  const strategy = effectiveMraReviewStrategy(input.review.strategy, by, false);
  const target = { slug: input.slug, pr: input.ref.number, url: input.ref.url };
  const progress = await deps.startProgress(confirmationHeadline(target, by), strategy);
  try {
    const before = unavailableBeforeRun(deps, input, by);
    const { outcome, res } = before
      ? { outcome: before, res: undefined }
      : await runConfirming(deps, input, by, strategy, (line) => progress?.onLine(line));
    const text = await settleOutcome(deps, input, outcome, res);
    recordConfirmation(input, outcome, Date.now() - startedMs, text.posted);
    if (progress && (await progress.finish(text.line))) return;
    await deps.reply(text.line);
  } finally {
    progress?.dispose();
  }
}

/** A confirming review that cannot start: its CLI is missing, or the breaker has moved reviews off codex. */
function unavailableBeforeRun(deps: ApprovalStepDeps, input: ApprovalStepInput, by: ProtocolProvider): ConfirmOutcome | undefined {
  if (deps.gateway.modelCliOnPath?.(by) === false) return { kind: "unfinished", by, cause: "missing-cli" };
  if (deps.breaker.choose({ providerMode: by, providerFailover: input.review.providerFailover }) !== by) {
    return { kind: "unfinished", by, cause: "provider-unavailable" };
  }
  return undefined;
}

async function runConfirming(
  deps: ApprovalStepDeps, input: ApprovalStepInput, by: ProtocolProvider, strategy: ReviewStrategy,
  onLine: (line: string) => void,
): Promise<{ outcome: ConfirmOutcome; res?: MraReviewResult }> {
  const label = `confirm ${input.slug}#${input.ref.number} by ${by}`;
  let res: MraReviewResult;
  try {
    ({ res } = await runMraReviewWithRetry(deps.gateway, { ...input.mraArgs, providerMode: by, strategy }, {
      onProgress: (line) => { deps.onLog(`mra review ${label}: ${line}`); onLine(line); },
      onLog: deps.onLog,
      backoff: deps.backoff,
      signal: deps.signal,
      label,
    }));
  } catch (err) {
    deps.onLog(`review ${label} failed with an unexpected error: ${(err as Error).message}`);
    return { outcome: { kind: "unfinished", by, cause: "mra-failed" } };
  }
  if (deps.signal.aborted) return { outcome: { kind: "unfinished", by, cause: "shutdown" } };
  if (by === "codex" && res.ok) deps.breaker.recordSuccess();
  if (by === "codex" && res.failureCode === "provider_unavailable") deps.breaker.recordFailure();
  if (!res.ok || res.incomplete) deps.onLog(`review ${label} did not finish: ${mraFailureLogLine(res)}`);
  const liveHeadSha = res.ok && !res.incomplete
    ? await deps.gateway.getPrHead({ slug: input.slug, pr: input.ref.number, token: input.token })
        .then((h) => h?.sha, (err: unknown) => {
          deps.onLog(`review ${label}: could not read the PR head: ${(err as Error).message}`);
          return undefined;
        })
    : input.head.sha;
  return { outcome: classifyConfirmingReview({ by, res, headSha: input.head.sha, liveHeadSha }), res };
}

/** Act on the outcome: save the offer, or post the blockers. Returns the result line. */
async function settleOutcome(
  deps: ApprovalStepDeps, input: ApprovalStepInput, outcome: ConfirmOutcome, res: MraReviewResult | undefined,
): Promise<{ line: string; posted?: boolean }> {
  const target = { slug: input.slug, pr: input.ref.number, url: input.ref.url };
  switch (outcome.kind) {
    case "confirmed": {
      const offer = saveOffer(input, { by: outcome.by, artifactSha256: outcome.artifactSha256 });
      const usable = offer.saved && offer.refCount === 1;
      const exempt = !!findProtectionExemption(input.review.approval, input.slug);
      return { line: confirmedText(target, outcome.by, usable, exempt) + approveOfferNote(offer) };
    }
    case "blocked": {
      const posted = await postConfirmingFindings(deps, input, outcome.by, res!);
      const post = posted ? { posted: true as const } : { posted: false as const, summary: redactSecrets(res?.summary ?? "") };
      return { line: blockedText(target, outcome.by, outcome.blockerCount, post), posted };
    }
    case "unfinished":
      return { line: unfinishedText(target, outcome.by, outcome.cause, outcome.failureCode) };
  }
}

/**
 * Post the confirming review's findings as a plain COMMENT through the same
 * path as the primary review, which re-checks policy, identity and head first.
 */
async function postConfirmingFindings(
  deps: ApprovalStepDeps, input: ApprovalStepInput, by: ProtocolProvider, res: MraReviewResult,
): Promise<boolean> {
  const summary = `Confirming review by ${by}: it found blockers, so this pull request is not approved.\n\n${res.summary ?? ""}`;
  try {
    const posting = await postProtocolV1Review(deps.gateway, {
      config: deps.currentConfig(),
      slug: input.slug,
      ref: input.ref,
      headSha: input.head.sha,
      reactorUserId: input.actor,
      res: { ...res, status: "COMMENT", summary },
      runId: randomUUID(),
    });
    if (!posting.ok) deps.onLog(`review confirm ${input.slug}#${input.ref.number}: findings not posted (${posting.reason})`);
    return posting.ok;
  } catch (err) {
    deps.onLog(`review confirm ${input.slug}#${input.ref.number}: posting the findings failed: ${(err as Error).message}`);
    return false;
  }
}

function recordConfirmation(input: ApprovalStepInput, outcome: ConfirmOutcome, durationMs: number, posted: boolean | undefined): void {
  appendGatewayEvent({
    type: "review.confirmation",
    actor: input.actor,
    repo: input.slug,
    pr: input.ref.number,
    headSha: input.head.sha,
    primary: input.provider,
    provider: outcome.by,
    outcome: outcome.kind,
    ...(outcome.kind === "unfinished" ? { cause: outcome.cause, ...(outcome.failureCode ? { failureCode: outcome.failureCode } : {}) } : {}),
    ...(outcome.kind === "blocked" ? { blockerCount: outcome.blockerCount, posted: posted === true } : {}),
    durationMs,
  });
}
