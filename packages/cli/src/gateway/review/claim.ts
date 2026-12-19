/**
 * Idempotency for PR reviews. A claim file per (owner,repo,pr,headSha) ensures
 * the same head SHA is never reviewed twice (re-reactions, multiple reactors),
 * while new commits (new SHA) form a fresh claim → re-review. Every write is
 * atomic (json-store): a crash mid-write leaves the previous claim or the new
 * one, never a partial file that has lost its run id.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { gatewayDir } from "../config"; // SAME base as issue-candidate.ts (imports gatewayDir from ./config)
import { createJsonFile, isRecord, writeJsonFile } from "../json-store";
import type { ReviewPath } from "../../adapters/mra-review-protocol";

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

/**
 * How far a run got. `child-started`: a review child ran, which on the legacy
 * path may post. `posting`: PMK may have sent its own review POST.
 */
export type RunPhase = "claimed" | "child-started" | "posting";

/** What a claim knows about the run that holds it. Absent on claims from older builds. */
export interface ReviewRun {
  runId: string;
  path: ReviewPath;
  phase: RunPhase;
  ref: { owner: string; repo: string; pr: number; headSha: string };
  /** Legacy path: the ambient gh login mra posts as, when it was known. */
  poster?: string;
  claimedAt: string;
  /** When the run entered `posting`. */
  postingAt?: string;
}

interface ClaimRecord {
  key: string;
  claimedAt: string;
  ownerPid?: number;
  ownerId?: string;
  ref?: { owner: string; repo: string; pr: number; headSha: string };
  runId?: string;
  path?: ReviewPath;
  phase?: RunPhase;
  postingAt?: string;
  poster?: string;
  /**
   * The run has ended and nobody could tell whether it posted. The claim is
   * no longer running, whatever its owner pid says; the next trigger asks
   * GitHub again by run id.
   */
  unconfirmed?: boolean;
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

/** forceClaimReview archives the claim it replaces under this name. */
function archivePath(r: ReviewRef): string {
  return path.join(reviewsDir(), `${reviewClaimKey(r)}.history.${Date.now()}.${process.pid}.json`);
}

/** Matches only archivePath's suffix: a repo name may itself contain ".history.". */
const ARCHIVE_SUFFIX = /\.history\.\d+\.\d+\.json$/;

/**
 * A claim file as found on disk. `unreadable`: it exists but holds no claim,
 * such as a file left empty or half written by a build that wrote in place.
 * It names no run to ask GitHub about, so it is never released on age.
 */
function readClaim(p: string): ClaimRecord | "missing" | "unreadable" {
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? (value as unknown as ClaimRecord) : "unreadable";
  } catch {
    return "unreadable";
  }
}

function writeClaim(p: string, rec: ClaimRecord): void {
  writeJsonFile(p, rec, { mode: 0o600 });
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
    // Only a FINALIZED legacy claim counts. An unfinalized one is an orphan
    // from a crashed run, which recoverReviewClaims would have released.
    const rec = readClaim(path.join(reviewsDir(), name));
    if (typeof rec === "object" && rec.done === true) return true;
  }
  return false;
}

/** The run a new claim belongs to. */
export interface ClaimOptions {
  run?: { runId: string; path: ReviewPath; poster?: string };
}

export function claimReview(r: ReviewRef, opts: ClaimOptions = {}): boolean {
  const key = reviewClaimKey(r);
  if (hasFinalizedLegacyClaim(key)) return false;
  const ownerId = randomUUID();
  const rec: ClaimRecord = {
    key, claimedAt: nowIso(), ownerPid: process.pid, ownerId,
    ...(opts.run
      ? {
          ref: { owner: r.owner, repo: r.repo, pr: r.pr, headSha: r.headSha },
          runId: opts.run.runId, path: opts.run.path, phase: "claimed" as const,
          ...(opts.run.poster ? { poster: opts.run.poster } : {}),
        }
      : {}),
  };
  if (!createJsonFile(claimPath(r), rec, { mode: 0o600 })) return false;
  activeOwners.set(key, ownerId);
  return true;
}

/** This process's own claim, or undefined when it no longer holds it. */
function readOwnClaim(r: ReviewRef): ClaimRecord | undefined {
  const ownerId = activeOwners.get(reviewClaimKey(r));
  if (!ownerId) return undefined;
  const rec = readClaim(claimPath(r));
  return typeof rec === "object" && rec.ownerId === ownerId ? rec : undefined;
}

/**
 * Record how far this process's run got, before it takes the step. Throws
 * when the write fails: a run must not post past a phase it could not record.
 */
export function setRunPhase(r: ReviewRef, phase: RunPhase): void {
  const rec = readOwnClaim(r);
  if (!rec) throw new Error(`review claim ${reviewClaimKey(r)} is no longer held`);
  writeClaim(claimPath(r), { ...rec, phase, ...(phase === "posting" ? { postingAt: nowIso() } : {}) });
}

/** This process's run ended and GitHub could not say whether it posted. */
export function markReviewUnconfirmed(r: ReviewRef): void {
  const rec = readOwnClaim(r);
  if (!rec) return;
  writeClaim(claimPath(r), { ...rec, unconfirmed: true });
  activeOwners.delete(reviewClaimKey(r));
}

/**
 * Archive a completed claim and atomically claim the same SHA again. This
 * only checks what the file says; a claim with a run id is settled with
 * GitHub first (settleRunClaim). An unreadable claim is taken over: nothing
 * can ever settle it, and a forced claim is the admin's call.
 */
export function forceClaimReview(r: ReviewRef, opts: ClaimOptions = {}): boolean {
  const p = claimPath(r);
  const rec = readClaim(p);
  if (rec === "missing") return claimReview(r, opts);
  // An unfinalized claim normally belongs to a review that is still running and
  // must not be stolen. A claim from an older build (no run id) whose owner is
  // gone is taken over on age alone: INTERRUPTED_TAKEOVER_MIN_AGE_MS outlasts
  // its orphaned child. A claim with a run id is settled by asking GitHub
  // (settleRunClaim) and never taken over here.
  if (rec !== "unreadable" && rec.done !== true && !(!rec.runId && ownerGone(rec) && isForceable(rec, Date.now()))) return false;
  const archive = archivePath(r);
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
  writeClaim(p, updated);
}

export function finalizeReview(r: ReviewRef, info: FinalizeInfo): void {
  const rec = readOwnClaim(r);
  if (!rec) return;
  writeFinalized(claimPath(r), rec, info);
  activeOwners.delete(reviewClaimKey(r));
}

/** What GitHub says about one run, asked by its run id. */
export type RunOutcome = { kind: "found"; state: string } | { kind: "none" } | { kind: "unknown" };

/**
 * How long after a run entered `posting` an empty answer from GitHub counts.
 * The run's gateway is gone, but the review POST it sent may still be in
 * flight: 10 minutes outlasts any HTTP request that process could still have
 * open, so after it a review that is not on GitHub never will be.
 */
export const POST_SETTLE_MS = 10 * 60 * 1000;

/**
 * What an answer about a run another process held settles. `pending`: GitHub
 * holds nothing from a run that reached posting, too soon to be final; the
 * claim stays unconfirmed until `conclusiveAt`.
 */
export type Settlement = RunOutcome | { kind: "pending"; conclusiveAt: string };

/**
 * Settle the claim of a run this process does not hold, once GitHub answered
 * for it: found records the commit as reviewed, none removes the claim (for a
 * run that reached posting, only after POST_SETTLE_MS), anything else marks it
 * unconfirmed. Only the claim of that same run is touched. Returns what was
 * settled, or undefined when the claim was not that run's.
 */
export function settleRunClaim(
  r: ReviewRef, runId: string, outcome: RunOutcome, info: { reviewUrl?: string } = {}, now: number = Date.now(),
): Settlement | undefined {
  const p = claimPath(r);
  const rec = readClaim(p);
  if (typeof rec !== "object" || rec.done === true || rec.runId !== runId) return undefined;
  const settled = rec.phase === "posting" && outcome.kind === "none" ? postingSettlement(rec, now) : outcome;
  if (settled.kind === "found") writeFinalized(p, rec, { status: settled.state, reviewUrl: info.reviewUrl });
  else if (settled.kind === "none") fs.rmSync(p, { force: true });
  else if (rec.unconfirmed !== true) writeClaim(p, { ...rec, unconfirmed: true });
  return settled;
}

/** None for a run that reached posting. A claim without its posting time is never final. */
function postingSettlement(rec: ClaimRecord, now: number): Settlement {
  const postingAt = Date.parse(rec.postingAt ?? "");
  if (!Number.isFinite(postingAt)) return { kind: "unknown" };
  const conclusiveAt = postingAt + POST_SETTLE_MS;
  return now >= conclusiveAt ? { kind: "none" } : { kind: "pending", conclusiveAt: new Date(conclusiveAt).toISOString() };
}

/**
 * The outcome of a COMPLETED review of this exact commit, or undefined when
 * there is none (never reviewed, still running, or a pre-upgrade claim that
 * predates outcome recording). Callers treat undefined as "no detail to add".
 */
export function readFinalizedReview(r: ReviewRef): FinalizedReview | undefined {
  const rec = readClaim(claimPath(r));
  if (typeof rec !== "object" || rec.done !== true) return undefined;
  return {
    status: rec.status,
    reviewUrl: rec.reviewUrl,
    blockerCount: rec.blockerCount,
    commentCount: rec.commentCount,
    finalizedAt: rec.finalizedAt,
  };
}

/**
 * How long an interrupted legacy claim must sit before it is asked about or
 * taken over. Legacy mra posts by itself, and a child left running by a
 * gateway that died could still post until its own 20-minute budget ran out.
 * A protocol run has no such wait: only the gateway posts, and it is gone.
 */
export const INTERRUPTED_TAKEOVER_MIN_AGE_MS = 20 * 60 * 1000;

/**
 * Where one review of one commit stands.
 *
 * `unsettled`: a run with a run id whose outcome nobody recorded, because it
 * ended unconfirmed or its gateway died. It is `ready` once GitHub's answer
 * is final: always for a protocol run or an unconfirmed one, and for a legacy
 * run cut off by a dead gateway once INTERRUPTED_TAKEOVER_MIN_AGE_MS passed.
 *
 * `interrupted`: a claim from an older build, with no run id, whose owner is
 * gone. It becomes `forceable` on age alone.
 *
 * `unreadable`: a claim file that holds no claim. Whether its run posted can
 * never be known, so only an admin's forced rerun replaces it.
 */
export type ReviewClaimState =
  | { kind: "none" }
  | { kind: "running"; claimedAt: string }
  | { kind: "unsettled"; run: ReviewRun; ready: boolean }
  | { kind: "interrupted"; claimedAt: string; forceable: boolean }
  | { kind: "unreadable" }
  | { kind: "finalized"; prior: FinalizedReview };

export function readReviewClaimState(r: ReviewRef, now: number = Date.now()): ReviewClaimState {
  const prior = readFinalizedReview(r);
  if (prior) return { kind: "finalized", prior };
  const rec = readClaim(claimPath(r));
  if (rec === "missing") return { kind: "none" };
  if (rec === "unreadable") return { kind: "unreadable" };
  const run = runOf(rec);
  if (run) {
    if (rec.unconfirmed === true) return { kind: "unsettled", run, ready: true };
    if (!ownerGone(rec)) return { kind: "running", claimedAt: rec.claimedAt };
    return { kind: "unsettled", run, ready: run.path === "protocol" || isForceable(rec, now) };
  }
  if (!ownerGone(rec)) return { kind: "running", claimedAt: rec.claimedAt };
  return { kind: "interrupted", claimedAt: rec.claimedAt, forceable: isForceable(rec, now) };
}

function runOf(rec: ClaimRecord): ReviewRun | undefined {
  if (!rec.runId || !rec.ref || (rec.path !== "protocol" && rec.path !== "legacy")) return undefined;
  return {
    runId: rec.runId, path: rec.path, phase: rec.phase ?? "claimed", ref: rec.ref, claimedAt: rec.claimedAt,
    ...(rec.poster ? { poster: rec.poster } : {}),
    ...(rec.postingAt ? { postingAt: rec.postingAt } : {}),
  };
}

/**
 * True only when the claim names an owner process and that process is gone.
 * A claim without a pid (written by an older build) counts as live: taking it
 * over on a guess could duplicate a review that is still posting.
 */
function ownerGone(rec: ClaimRecord): boolean {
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
  if (!readOwnClaim(r)) return;
  try {
    fs.rmSync(claimPath(r), { force: true });
    activeOwners.delete(reviewClaimKey(r));
  } catch {
    /* best-effort */
  }
}

export function isReviewDone(r: ReviewRef): boolean {
  const rec = readClaim(claimPath(r));
  return typeof rec === "object" && rec.done === true;
}

/**
 * Self-heal review claims left by a gateway that crashed or restarted
 * mid-review (B): claimed, never finalized, so a re-`:cr:` would otherwise
 * report "already reviewed" or "running" forever. Run at startup. Finalized
 * claims (`done:true`) are always kept: they are the idempotency record of a
 * completed review.
 *
 * A claim with a run id is settled by asking GitHub about that run
 * (`reconcile`): found records the commit as reviewed, none releases the
 * claim (for a run that reached posting, only POST_SETTLE_MS after it began),
 * no answer marks it unconfirmed so the next trigger asks again. A
 * legacy run cut off by its gateway is asked only once older than `staleMs`,
 * which exceeds the longest a review can run, so an orphaned mra cannot post
 * after the answer. A protocol run is asked at once: only the gateway posts.
 *
 * A claim from an older build (no run id) is released on age alone, as
 * before: `staleMs`. An unreadable claim is kept whatever its age: it lost its
 * run id, so nothing can tell whether that run posted (an archived history
 * file is not a claim and keeps the age rule). Returns the number of claims
 * released. Best-effort: a file that vanishes mid-sweep is skipped, never
 * fatal.
 */
export async function recoverReviewClaims(
  staleMs: number,
  onWarn: (msg: string) => void,
  reconcile: (run: ReviewRun) => Promise<RunOutcome>,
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
    const read = readClaim(p);
    if (read === "missing") continue;
    if (read === "unreadable" && !ARCHIVE_SUFFIX.test(name)) {
      onWarn(`kept unreadable review claim ${name}: whether its run posted cannot be known — an admin \`rerun\` replaces it`);
      continue;
    }
    const record = typeof read === "object" ? read : undefined;
    if (record?.done === true) continue; // completed review — keep (idempotency record)
    const unconfirmed = record?.unconfirmed === true;
    if (!unconfirmed && record && !ownerGone(record) && record.ownerPid) continue; // another live gateway still owns it
    let ageMs: number;
    try {
      // clamp to 0 against sub-ms / future-skew, mirroring recoverIssueClaims
      ageMs = Math.max(0, Date.now() - fs.statSync(p).mtimeMs);
    } catch {
      continue; // vanished between listing and stat — skip, don't abort the sweep
    }
    const run = record ? runOf(record) : undefined;
    if (run && record) {
      if (!unconfirmed && run.path === "legacy" && ageMs < staleMs) continue;
      const outcome = await reconcile(run).catch((): RunOutcome => ({ kind: "unknown" }));
      let settled: Settlement | undefined;
      try {
        settled = settleRunClaim(run.ref, run.runId, outcome);
      } catch {
        continue; // concurrent removal / permission — skip, don't abort the sweep
      }
      if (!settled) continue;
      if (settled.kind === "found") onWarn(`review claim ${name}: its run had posted before its gateway stopped — recorded as reviewed`);
      else if (settled.kind === "pending") onWarn(`kept review claim ${name} as unconfirmed: its review POST could still land until ${settled.conclusiveAt}`);
      else if (settled.kind === "unknown") onWarn(`kept review claim ${name} as unconfirmed: GitHub could not say whether its run posted`);
      else {
        released += 1;
        onWarn(`released review claim ${name}: GitHub holds no review from its run — PR can be re-reviewed`);
      }
      continue;
    }
    if (ageMs < staleMs) continue; // too recent — an orphaned mra may still be finishing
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
