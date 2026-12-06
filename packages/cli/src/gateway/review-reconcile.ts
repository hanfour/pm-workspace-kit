/**
 * Asking GitHub whether a review run left a review behind that the gateway
 * never heard about: a child stopped by a shutdown, one that failed or timed
 * out after posting, a POST whose answer was lost, or a run cut off by a
 * crash. A claim is released only on a definite "none", so a retry never puts
 * a second review on the commit.
 */
import type { findMraReviewOnCommit, findReviewByRunId } from "../adapters/github";
import { strippedChildEnv } from "../adapters/mra-env";
import type { ReviewRun, RunOutcome } from "./review-claim";

/**
 * Legacy path only: how far before a run's start a review may be dated and
 * still count as the run's own. GitHub stamps `submitted_at` with its clock
 * and the run's start comes from the host's. Two minutes covers a badly
 * drifted clock and stays short enough that a review from an earlier run of
 * the same commit is not mistaken for this one.
 */
export const REVIEW_CLOCK_SKEW_MS = 2 * 60 * 1000;

/**
 * The environment a review child runs with: GH_TOKEN and GITHUB_TOKEN are
 * stripped, so legacy mra posts as the host's ambient gh account. Asking gh
 * with it names the account the child posts as.
 */
export function mraChildGhEnv(): NodeJS.ProcessEnv {
  return strippedChildEnv();
}

export interface ReconcileGithub {
  findReviewByRunId: typeof findReviewByRunId;
  findMraReviewOnCommit: typeof findMraReviewOnCommit;
}

/**
 * What GitHub holds from this run.
 *
 * Protocol path: PMK posts the review itself and marks it with the run id,
 * so the answer is exact: the PR's reviews either carry the marker or not. A
 * run that never reached `posting` sent no POST and posted nothing.
 *
 * Legacy path: mra posts, and PMK cannot mark its review. The run is matched
 * by inference instead (the account it posts as, the commit, mra's heading,
 * a time window; see findMraReviewOnCommit). Its limits: a review the same
 * account posted by hand with mra's heading inside the window counts as the
 * run's, and an unknown poster gives no answer at all. The legacy path is not
 * used in production.
 */
export async function reconcileRun(gh: ReconcileGithub, run: ReviewRun, opts: { token?: string } = {}): Promise<RunOutcome> {
  const slug = `${run.ref.owner}/${run.ref.repo}`;
  if (run.path === "protocol" && run.phase !== "posting") return { kind: "none" };
  if (run.path === "legacy" && run.phase === "claimed") return { kind: "none" };
  const { poster } = run;
  if (run.path === "legacy" && !poster) return { kind: "unknown" };
  // Via then(): a lookup that throws, even synchronously, is "no answer".
  const answer = await Promise.resolve()
    .then(() => run.path === "protocol"
      ? gh.findReviewByRunId({ slug, pr: run.ref.pr, runId: run.runId, token: opts.token })
      : gh.findMraReviewOnCommit({
          slug, pr: run.ref.pr, commitId: run.ref.headSha, actor: poster!,
          since: Date.parse(run.claimedAt) - REVIEW_CLOCK_SKEW_MS, env: mraChildGhEnv(),
        }))
    .catch(() => undefined);
  if (answer === null) return { kind: "none" };
  if (answer === undefined) return { kind: "unknown" };
  return { kind: "found", state: answer.state };
}
