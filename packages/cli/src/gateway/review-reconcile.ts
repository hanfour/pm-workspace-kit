/**
 * Asking GitHub whether a review run left a review behind that the gateway
 * never heard about: a child stopped by a shutdown, one that failed or timed
 * out after posting, or a run cut off by a crash. A claim is released only on
 * a definite "none", so a retry never puts a second review on the commit.
 */
import type { findMraReviewOnCommit } from "../adapters/github";
import { strippedChildEnv } from "../adapters/mra-env";

/**
 * How far before a run's start a review may be dated and still count as the
 * run's own. GitHub stamps `submitted_at` with its clock and the run's start
 * comes from the host's. An NTP-synced host is within a second; two minutes
 * covers a badly drifted clock and stays short enough that a review from an
 * earlier run of the same commit (whose claim was finalized, so this run is a
 * forced rerun) is not mistaken for this one.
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

/** A review child that ran for this commit, and who it would have posted as. */
export interface MraRun {
  slug: string;
  pr: number;
  headSha: string;
  /** The ambient gh login, read with mraChildGhEnv when the run started. Unknown → no answer. */
  poster: string | undefined;
  /** When the run claimed the commit (epoch ms). */
  startedAt: number;
}

/** `null`: GitHub answered and holds none. `undefined`: no answer. */
export type GithubReviewAnswer = { reviewId: number; state: string } | null | undefined;

export async function findMraRunReview(
  lookup: typeof findMraReviewOnCommit,
  run: MraRun,
): Promise<GithubReviewAnswer> {
  const { poster } = run;
  if (!poster) return undefined;
  // Via then(): a lookup that throws, even synchronously, is "no answer".
  return Promise.resolve()
    .then(() => lookup({
      slug: run.slug,
      pr: run.pr,
      commitId: run.headSha,
      actor: poster,
      since: run.startedAt - REVIEW_CLOCK_SKEW_MS,
      env: mraChildGhEnv(),
    }))
    .catch(() => undefined);
}
