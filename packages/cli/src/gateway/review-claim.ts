/**
 * Idempotency for PR reviews. A claim file per (owner,repo,pr,headSha) ensures
 * the same head SHA is never reviewed twice (re-reactions, multiple reactors),
 * while new commits (new SHA) form a fresh claim → re-review. Atomic create via
 * wx flag. Mirrors the storage discipline of issue-candidate.ts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { gatewayDir } from "./config"; // SAME base as issue-candidate.ts (imports gatewayDir from ./config)

export interface ReviewRef {
  owner: string;
  repo: string;
  pr: number;
  headSha: string;
  /**
   * The PR's `updated_at` at trigger time. Carried for callers that record it,
   * but DELIBERATELY NOT part of the claim key — see {@link reviewClaimKey}.
   */
  contextVersion?: string;
}

interface ClaimRecord {
  key: string;
  claimedAt: string;
  ownerPid?: number;
  ownerId?: string;
  /**
   * The commit, unsanitized, and the gh login a review child posts as: what
   * a later process needs to ask GitHub whether an interrupted run posted.
   * Absent on claims written by older builds.
   */
  ref?: { owner: string; repo: string; pr: number; headSha: string };
  poster?: string;
  done?: boolean;
  status?: string;
  reviewUrl?: string;
  blockerCount?: number;
  commentCount?: number;
  finalizedAt?: string;
}

/**
 * What a finished review decided. Read back when a LATER trigger hits the same
 * commit: the skip note can then say what was decided and where to read it,
 * instead of only "already reviewed" — which reads as "your push was ignored"
 * to someone who just pushed a fix.
 */
export interface FinalizedReview {
  status?: string;
  reviewUrl?: string;
  blockerCount?: number;
  commentCount?: number;
  finalizedAt?: string;
}

const activeOwners = new Map<string, string>();

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * The identity of one review: (owner, repo, pr, headSha).
 *
 * `contextVersion` (the PR's `updated_at`) is deliberately EXCLUDED. Including
 * it silently defeated the whole mechanism: the gateway's own review post bumps
 * `updated_at`, as does any teammate comment, so the next trigger computed a
 * different key, the `wx` create succeeded, and the same commit was reviewed
 * again. Seen live 9 times, with the verdict flipping between
 * CHANGES_REQUESTED and 0-blocker on byte-identical code — and since a
 * 0-blocker result is what opens the approve offer, a blocked PR could become
 * approvable without a single line changing.
 *
 * The approve path reached the same conclusion independently (see the
 * freshness-pin comment in slack/review.ts: pin headSha + baseRef, never
 * updatedAt); the claim key simply never followed.
 */
export function reviewClaimKey(r: ReviewRef): string {
  return [sanitize(r.owner), sanitize(r.repo), String(r.pr), sanitize(r.headSha)].join("__");
}

function reviewsDir(): string {
  const dir = path.join(gatewayDir(), "reviews");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function claimPath(r: ReviewRef): string {
  return path.join(reviewsDir(), `${reviewClaimKey(r)}.json`);
}

/**
 * A sanitized ISO instant, i.e. the shape a legacy `contextVersion` segment
 * takes on disk (`2026-07-13T08_42_44Z`). Matching the SHAPE rather than any
 * `key__…` suffix matters: older versions also wrote approve claims as the
 * review key plus `__approve`, and those files are still on disk, so a loose
 * prefix match would let one of them block a review claim.
 */
const LEGACY_CONTEXT_SUFFIX = /^\d{4}-\d{2}-\d{2}T[\d_]+Z$/;

/**
 * True when a pre-upgrade claim for this same review was already finalized.
 *
 * Claims written while `contextVersion` was part of the key carry it as a
 * trailing segment. Dropping it from the key would otherwise orphan every one
 * of them, so the first trigger after upgrading would re-review an
 * already-reviewed commit — reproducing, once per PR, the very bug the change
 * removes. Recognised on read; nothing on disk is rewritten.
 */
function hasFinalizedLegacyClaim(key: string): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(reviewsDir());
  } catch {
    return false;
  }
  for (const name of names) {
    if (!name.endsWith(".json") || !name.startsWith(`${key}__`)) continue;
    const suffix = name.slice(key.length + 2, -".json".length);
    if (!LEGACY_CONTEXT_SUFFIX.test(suffix)) continue;
    try {
      const rec = JSON.parse(
        fs.readFileSync(path.join(reviewsDir(), name), "utf8"),
      ) as ClaimRecord;
      // Only a FINALIZED legacy claim counts. An unfinalized one is an orphan
      // from a crashed run, which recoverReviewClaims would have released.
      if (rec.done === true) return true;
    } catch {
      /* unreadable — treat as absent rather than blocking a fresh review */
    }
  }
  return false;
}

/** What a claim records about the run that will hold it. */
export interface ClaimOptions {
  /** The gh login the review child posts as, when known. */
  poster?: string;
}

export function claimReview(r: ReviewRef, opts: ClaimOptions = {}): boolean {
  const key = reviewClaimKey(r);
  if (hasFinalizedLegacyClaim(key)) return false;
  const ownerId = randomUUID();
  const rec: ClaimRecord = {
    key, claimedAt: nowIso(), ownerPid: process.pid, ownerId,
    ref: { owner: r.owner, repo: r.repo, pr: r.pr, headSha: r.headSha },
    ...(opts.poster ? { poster: opts.poster } : {}),
  };
  try {
    fs.writeFileSync(claimPath(r), JSON.stringify(rec), { flag: "wx", mode: 0o600 });
    activeOwners.set(key, ownerId);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/**
 * Archive a completed claim and atomically claim the same SHA again. The
 * caller asks GitHub first when the claim is interrupted (see
 * finalizeInterruptedReview): this only checks what the file says.
 */
export function forceClaimReview(r: ReviewRef, opts: ClaimOptions = {}): boolean {
  const p = claimPath(r);
  let rec: ClaimRecord;
  try {
    rec = JSON.parse(fs.readFileSync(p, "utf8")) as ClaimRecord;
  } catch {
    return claimReview(r, opts);
  }
  // An unfinalized claim normally belongs to a review that is still running and
  // must not be stolen. One whose owner process is gone is an interrupted run:
  // nothing will ever finalize it, and the startup sweep only releases it at
  // the next restart, so without this a forced rerun stays locked out. It still
  // waits out INTERRUPTED_TAKEOVER_MIN_AGE_MS so the orphaned child cannot post
  // a second review alongside the rerun.
  if (rec.done !== true && !(isInterrupted(rec) && isForceable(rec, Date.now()))) return false;
  const archive = path.join(
    reviewsDir(),
    `${reviewClaimKey(r)}.history.${Date.now()}.${process.pid}.json`,
  );
  try {
    fs.renameSync(p, archive);
  } catch {
    return false;
  }
  if (claimReview(r, opts)) return true;
  try { fs.renameSync(archive, p); } catch { /* best-effort restore */ }
  return false;
}

type FinalizeInfo = {
  reviewUrl?: string;
  status?: string;
  blockerCount?: number;
  commentCount?: number;
};

function writeFinalized(p: string, rec: ClaimRecord, info: FinalizeInfo): void {
  const updated: ClaimRecord = {
    ...rec,
    done: true,
    status: info.status,
    reviewUrl: info.reviewUrl,
    blockerCount: info.blockerCount,
    commentCount: info.commentCount,
    finalizedAt: nowIso(),
  };
  fs.writeFileSync(p, JSON.stringify(updated), { mode: 0o600 });
}

export function finalizeReview(r: ReviewRef, info: FinalizeInfo): void {
  const p = claimPath(r);
  const key = reviewClaimKey(r);
  const ownerId = activeOwners.get(key);
  if (!ownerId) return;
  let rec: ClaimRecord;
  try {
    rec = JSON.parse(fs.readFileSync(p, "utf8")) as ClaimRecord;
  } catch {
    return;
  }
  if (rec.ownerId !== ownerId) return;
  writeFinalized(p, rec, info);
  activeOwners.delete(key);
}

/**
 * Record an interrupted run's claim as reviewed, once GitHub showed the
 * review it posted before its gateway died. Only the claim that was read
 * (same `claimedAt`) and only while its owner is still gone. Returns whether
 * it wrote.
 */
export function finalizeInterruptedReview(r: ReviewRef, claimedAt: string, info: FinalizeInfo): boolean {
  const p = claimPath(r);
  let rec: ClaimRecord;
  try {
    rec = JSON.parse(fs.readFileSync(p, "utf8")) as ClaimRecord;
  } catch {
    return false;
  }
  if (rec.claimedAt !== claimedAt || !isInterrupted(rec)) return false;
  writeFinalized(p, rec, info);
  return true;
}

/**
 * The outcome of a COMPLETED review of this exact commit, or undefined when
 * there is none (never reviewed, still running, or a pre-upgrade claim that
 * predates outcome recording). Callers treat undefined as "no detail to add".
 */
export function readFinalizedReview(r: ReviewRef): FinalizedReview | undefined {
  let rec: ClaimRecord;
  try {
    rec = JSON.parse(fs.readFileSync(claimPath(r), "utf8")) as ClaimRecord;
  } catch {
    return undefined;
  }
  if (rec.done !== true) return undefined;
  return {
    status: rec.status,
    reviewUrl: rec.reviewUrl,
    blockerCount: rec.blockerCount,
    commentCount: rec.commentCount,
    finalizedAt: rec.finalizedAt,
  };
}

/**
 * How long an interrupted claim must sit before a forced rerun may take it
 * over. A review child started by a build without process-leash was not
 * killed with the gateway: after a hard kill it was reparented and could
 * still post to GitHub until its own 20-minute budget ran out. With the leash
 * it stops within seconds of the gateway; the wait is kept for children from
 * older builds, and a takeover also asks GitHub first (see the runner).
 */
export const INTERRUPTED_TAKEOVER_MIN_AGE_MS = 20 * 60 * 1000;

/**
 * Where one review of one commit stands. `interrupted` means the owner process
 * is gone; it becomes `forceable` once the orphaned child can no longer post.
 */
export type ReviewClaimState =
  | { kind: "none" }
  | { kind: "running"; claimedAt: string }
  | { kind: "interrupted"; claimedAt: string; forceable: boolean; poster?: string }
  | { kind: "finalized"; prior: FinalizedReview };

export function readReviewClaimState(r: ReviewRef, now: number = Date.now()): ReviewClaimState {
  const prior = readFinalizedReview(r);
  if (prior) return { kind: "finalized", prior };
  let rec: ClaimRecord;
  try {
    rec = JSON.parse(fs.readFileSync(claimPath(r), "utf8")) as ClaimRecord;
  } catch {
    return { kind: "none" };
  }
  if (!isInterrupted(rec)) return { kind: "running", claimedAt: rec.claimedAt };
  return {
    kind: "interrupted", claimedAt: rec.claimedAt, forceable: isForceable(rec, now),
    ...(rec.poster ? { poster: rec.poster } : {}),
  };
}

/**
 * True only when the claim names an owner process and that process is gone.
 * A claim without a pid (written by an older build) counts as live: taking it
 * over on a guess could duplicate a review that is still posting.
 */
function isInterrupted(rec: ClaimRecord): boolean {
  if (rec.done === true) return false;
  if (!rec.ownerPid || rec.ownerPid <= 0) return false;
  try {
    process.kill(rec.ownerPid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** An unreadable claim time counts as too young: refuse rather than guess. */
function isForceable(rec: ClaimRecord, now: number): boolean {
  const claimedAt = Date.parse(rec.claimedAt);
  return Number.isFinite(claimedAt) && now - claimedAt >= INTERRUPTED_TAKEOVER_MIN_AGE_MS;
}

export function releaseReview(r: ReviewRef): void {
  const key = reviewClaimKey(r);
  const ownerId = activeOwners.get(key);
  if (!ownerId) return;
  try {
    const rec = JSON.parse(fs.readFileSync(claimPath(r), "utf8")) as ClaimRecord;
    if (rec.ownerId !== ownerId) return;
    fs.rmSync(claimPath(r), { force: true });
    activeOwners.delete(key);
  } catch {
    /* best-effort */
  }
}

export function isReviewDone(r: ReviewRef): boolean {
  try {
    const rec = JSON.parse(fs.readFileSync(claimPath(r), "utf8")) as ClaimRecord;
    return rec.done === true;
  } catch {
    return false;
  }
}

/** An orphaned claim's run, as the startup sweep asks GitHub about it. */
export interface OrphanedRun {
  ref: { owner: string; repo: string; pr: number; headSha: string };
  /** The login its review child posted as; absent when the run never learned it. */
  poster?: string;
  claimedAt: string;
}

/** `null`: GitHub holds no review from the run. `undefined`: no answer. */
export type OrphanReviewLookup = (run: OrphanedRun) => Promise<{ state: string } | null | undefined>;

/**
 * Self-heal orphaned review claims (B). A claim that was created but never
 * finalized (`done !== true`) is the signature of a gateway that
 * crashed/restarted mid-review: the awaiting process died, finalizeReview
 * never ran, and the lingering claim would otherwise make a re-`:cr:` falsely
 * report "already reviewed" instead of re-reviewing.
 *
 * Run at startup, when ALL non-finalized claims belong to a now-dead previous
 * instance. We still gate on `staleMs` — it MUST exceed the longest a real
 * review can run (on-demand PKB build + debate) so an orphaned mra that is
 * still finishing (and may yet post to GitHub) isn't released out from under
 * it, which would risk a duplicate review. Finalized claims (`done:true`) are
 * always kept — they are the idempotency record of a completed review.
 *
 * Before releasing, it asks GitHub (`findReview`) whether the run posted
 * before it was cut off: a review found there finalizes the claim, no answer
 * keeps it for the next startup. A claim written by an older build records
 * neither the commit nor the poster and is released on age alone, as before.
 *
 * Returns the number of claims released. Best-effort: unreadable files are
 * treated as orphaned; a file that vanishes mid-sweep is skipped, never fatal.
 */
export async function recoverReviewClaims(
  staleMs: number,
  onWarn: (msg: string) => void,
  findReview: OrphanReviewLookup,
): Promise<number> {
  let dir: string;
  try {
    dir = reviewsDir();
  } catch {
    return 0;
  }
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0; // no reviews dir yet — nothing to recover
  }
  let released = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    let record: ClaimRecord | undefined;
    try {
      record = JSON.parse(fs.readFileSync(p, "utf8")) as ClaimRecord;
    } catch {
      record = undefined; // unreadable / malformed — treat as a non-finalized orphan
    }
    if (record?.done === true) continue; // completed review — keep (idempotency record)
    if (record?.ownerPid && record.ownerPid > 0) {
      try {
        process.kill(record.ownerPid, 0);
        continue; // another live gateway still owns this review
      } catch { /* owner exited; age gate below still applies */ }
    }
    let ageMs: number;
    try {
      // clamp to 0 against sub-ms / future-skew, mirroring recoverIssueClaims
      ageMs = Math.max(0, Date.now() - fs.statSync(p).mtimeMs);
    } catch {
      continue; // vanished between listing and stat — skip, don't abort the sweep
    }
    if (ageMs < staleMs) continue; // too recent — an orphaned mra may still be finishing
    if (record?.ref) {
      const found = await findReview({ ref: record.ref, poster: record.poster, claimedAt: record.claimedAt })
        .catch(() => undefined);
      if (found === undefined) {
        onWarn(`kept orphaned review claim ${name}: could not tell whether its run posted`);
        continue;
      }
      if (found) {
        try {
          writeFinalized(p, record, { status: found.state });
          onWarn(`orphaned review claim ${name} had posted before its gateway stopped — recorded as reviewed`);
        } catch {
          /* concurrent removal / permission — skip, don't abort the sweep */
        }
        continue;
      }
    }
    try {
      fs.rmSync(p, { force: true });
      released += 1;
      onWarn(
        `recovered orphaned review claim ${name} (unfinalized after ${Math.round(ageMs / 1000)}s) — PR can be re-reviewed`,
      );
    } catch {
      /* concurrent removal / permission — skip, don't abort the sweep */
    }
  }
  return released;
}

function nowIso(): string {
  return new Date().toISOString();
}
