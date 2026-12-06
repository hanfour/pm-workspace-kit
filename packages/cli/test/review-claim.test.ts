import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";

// gatewayDir() resolves under os.homedir(); existing gateway-storage tests
// isolate by overriding HOME (NOT PMK_HOME — that env var is not honored).
// Never point HOME back at the operator's home. Test files run in separate
// processes, so restoring buys nothing — and it opens a window that has
// already caused an outage: a cancelled test's abandoned continuation resumes
// AFTER afterEach, sees the real HOME, and writes to the live ~/.pmk. On
// 2026-08-04 that overwrote the gateway config with test fixtures and took
// the bot down. ORIG_HOME is a throwaway directory, never the real one.
const ORIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = ORIG_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-review-claim-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = ORIG_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("review-claim", () => {
  const r = { owner: "o", repo: "rr", pr: 5, headSha: "abc123" };

  it("first claim wins, second loses (idempotent)", async () => {
    const { claimReview } = await import("../src/gateway/review-claim");
    assert.equal(claimReview(r), true);
    assert.equal(claimReview(r), false);
  });

  it("finalize marks done; isReviewDone true", async () => {
    const { claimReview, finalizeReview, isReviewDone } = await import("../src/gateway/review-claim");
    claimReview(r);
    finalizeReview(r, { status: "COMMENT", reviewUrl: "https://x" });
    assert.equal(isReviewDone(r), true);
  });

  it("finalize records the outcome so a later trigger can report what was decided", async () => {
    const { claimReview, finalizeReview, readFinalizedReview } = await import("../src/gateway/review-claim");
    claimReview(r);
    finalizeReview(r, {
      status: "COMMENTED",
      reviewUrl: "https://github.com/o/rr/pull/5",
      blockerCount: 0,
      commentCount: 1,
    });
    const prior = readFinalizedReview(r);
    assert.equal(prior?.status, "COMMENTED");
    assert.equal(prior?.reviewUrl, "https://github.com/o/rr/pull/5");
    assert.equal(prior?.blockerCount, 0);
    assert.equal(prior?.commentCount, 1);
    assert.ok(
      prior?.finalizedAt && !Number.isNaN(Date.parse(prior.finalizedAt)),
      "finalizedAt must be a parsable instant — the note says WHEN the commit was reviewed",
    );
  });

  it("a claim that is still running has no outcome to report", async () => {
    const { claimReview, readFinalizedReview } = await import("../src/gateway/review-claim");
    claimReview(r);
    assert.equal(
      readFinalizedReview(r),
      undefined,
      "an in-flight claim must not read back as a finished review",
    );
  });

  it("release allows a fresh claim", async () => {
    const { claimReview, releaseReview } = await import("../src/gateway/review-claim");
    claimReview(r);
    releaseReview(r);
    assert.equal(claimReview(r), true);
  });

  it("different headSha is a separate claim (new commits → re-review)", async () => {
    const { claimReview } = await import("../src/gateway/review-claim");
    claimReview(r);
    assert.equal(claimReview({ ...r, headSha: "def456" }), true);
  });

  // The whole point of the claim is "this exact commit is never reviewed
  // twice". Folding the PR's updatedAt into the key defeated that, because the
  // bot's OWN review post bumps updatedAt — as does any teammate comment. The
  // next trigger then computed a different key, the wx create succeeded, and
  // the same commit was reviewed again. Observed live 9 times, with the verdict
  // flipping between CHANGES_REQUESTED and 0-blocker on identical code; a
  // 0-blocker result is what opens the approve offer, so a blocked PR could
  // become approvable with no code change. review.ts already refuses to pin
  // freshness on updatedAt for exactly this reason — the claim never followed.
  it("ignores PR activity: same SHA stays claimed after updatedAt moves", async () => {
    const { claimReview } = await import("../src/gateway/review-claim");
    assert.equal(claimReview({ ...r, contextVersion: "2026-07-13T08:42:44Z" }), true);
    assert.equal(
      claimReview({ ...r, contextVersion: "2026-07-14T01:20:08Z" }),
      false,
      "a bumped updatedAt must not open a second claim on the same commit",
    );
  });

  it("claim key is independent of contextVersion", async () => {
    const { reviewClaimKey } = await import("../src/gateway/review-claim");
    assert.equal(
      reviewClaimKey({ ...r, contextVersion: "2026-07-13T08:42:44Z" }),
      reviewClaimKey({ ...r, contextVersion: "2026-08-01T09:01:12Z" }),
    );
    assert.equal(reviewClaimKey({ ...r, contextVersion: "x" }), reviewClaimKey(r));
  });

  it("still separates SHAs", async () => {
    const { reviewClaimKey } = await import("../src/gateway/review-claim");
    assert.notEqual(reviewClaimKey({ ...r, headSha: "def456" }), reviewClaimKey(r));
  });

  // Claims written before contextVersion left the key carry it as a trailing
  // segment. Shortening the key would otherwise orphan every one of them, so
  // the first trigger after upgrading would re-review an already-reviewed
  // commit -- reproducing the exact bug this change removes, once per PR.
  // Recognised on read rather than renamed on disk: production state is not
  // worth rewriting for a compatibility window.
  describe("legacy keys (contextVersion suffix)", () => {
    const claimsDir = () => path.join(tmp, ".pmk", "gateway", "reviews");
    const writeLegacy = (name: string, done: boolean) => {
      fs.mkdirSync(claimsDir(), { recursive: true });
      fs.writeFileSync(
        path.join(claimsDir(), `${name}.json`),
        JSON.stringify({ key: name, claimedAt: new Date().toISOString(), done }),
      );
    };

    it("a finalized legacy claim still blocks a re-review", async () => {
      const { claimReview, reviewClaimKey } = await import("../src/gateway/review-claim");
      writeLegacy(`${reviewClaimKey(r)}__2026-07-13T08_42_44Z`, true);
      assert.equal(claimReview(r), false);
    });

    it("an UNfinalized legacy claim does not block (it was an orphan)", async () => {
      const { claimReview, reviewClaimKey } = await import("../src/gateway/review-claim");
      writeLegacy(`${reviewClaimKey(r)}__2026-07-13T08_42_44Z`, false);
      assert.equal(claimReview(r), true);
    });

    // Older versions wrote approve claims as the review key plus "__approve".
    // Those files are still on disk, and a naive prefix match would let one
    // block an unrelated review claim.
    it("an approve claim left by an older version does not masquerade as a legacy review claim", async () => {
      const { claimReview, reviewClaimKey } = await import("../src/gateway/review-claim");
      writeLegacy(`${reviewClaimKey(r)}__approve`, true);
      assert.equal(claimReview(r), true, "the review claim must be unaffected");
    });
  });

  it("forceClaimReview archives a finalized claim and reclaims the same SHA", async () => {
    const { claimReview, finalizeReview, forceClaimReview } = await import("../src/gateway/review-claim");
    claimReview(r);
    finalizeReview(r, { status: "COMMENT" });
    assert.equal(forceClaimReview(r), true);
    assert.equal(forceClaimReview(r), false, "an active forced claim cannot be stolen");
    const files = fs.readdirSync(path.join(tmp, ".pmk", "gateway", "reviews"));
    assert.ok(files.some((name) => name.includes(".history.")), "prior finalized claim history is retained");
  });
});

describe("review claim state", () => {
  const r = { owner: "o", repo: "rr", pr: 7, headSha: "sha7" };
  const HOUR = 60 * 60 * 1000;
  /** Rewrite the claim as if its owner process died `ageMs` ago. */
  const orphan = async (ageMs: number): Promise<void> => {
    const { reviewClaimKey } = await import("../src/gateway/review-claim");
    const p = path.join(tmp, ".pmk", "gateway", "reviews", `${reviewClaimKey(r)}.json`);
    const record = JSON.parse(fs.readFileSync(p, "utf8"));
    fs.writeFileSync(p, JSON.stringify({
      ...record, ownerPid: 999_999_999, claimedAt: new Date(Date.now() - ageMs).toISOString(),
    }));
  };

  it("never claimed", async () => {
    const { readReviewClaimState } = await import("../src/gateway/review-claim");
    assert.deepEqual(readReviewClaimState(r), { kind: "none" });
  });

  it("a claim held by a live process is running", async () => {
    const { claimReview, readReviewClaimState } = await import("../src/gateway/review-claim");
    claimReview(r);
    assert.equal(readReviewClaimState(r).kind, "running");
  });

  it("a claim whose owner is gone is interrupted; forceable only after the child's budget", async () => {
    const { claimReview, readReviewClaimState } = await import("../src/gateway/review-claim");
    claimReview(r);
    await orphan(60 * 1000);
    assert.deepEqual(
      { ...readReviewClaimState(r), claimedAt: undefined },
      { kind: "interrupted", forceable: false, claimedAt: undefined },
    );
    await orphan(HOUR);
    const old = readReviewClaimState(r);
    assert.equal(old.kind === "interrupted" && old.forceable, true);
  });

  it("a finalized claim reports what was decided", async () => {
    const { claimReview, finalizeReview, readReviewClaimState } = await import("../src/gateway/review-claim");
    claimReview(r);
    finalizeReview(r, { status: "COMMENT", blockerCount: 0 });
    const done = readReviewClaimState(r);
    assert.equal(done.kind === "finalized" && done.prior.status, "COMMENT");
  });

  it("forceClaimReview: refuses a live owner and a fresh interruption, takes over an old one", async () => {
    const { claimReview, forceClaimReview, readReviewClaimState } = await import("../src/gateway/review-claim");
    claimReview(r);
    assert.equal(forceClaimReview(r), false, "a live owner keeps its claim");
    await orphan(60 * 1000);
    assert.equal(forceClaimReview(r), false, "the orphaned child may still post");
    await orphan(HOUR);
    assert.equal(forceClaimReview(r), true, "an old interruption can be forced again");
    assert.equal(readReviewClaimState(r).kind, "running");
  });
});

describe("recoverReviewClaims (B self-heal)", () => {
  const r = { owner: "o", repo: "rr", pr: 9, headSha: "sha9" };
  const claimFilePath = async (): Promise<string> => {
    const { reviewClaimKey } = await import("../src/gateway/review-claim");
    return path.join(tmp, ".pmk", "gateway", "reviews", `${reviewClaimKey(r)}.json`);
  };
  const ageFile = (p: string, ms: number): void => {
    const t = new Date(Date.now() - ms);
    fs.utimesSync(p, t, t);
  };

  it("releases a stale non-finalized claim → PR can be re-claimed", async () => {
    const { claimReview, recoverReviewClaims } = await import("../src/gateway/review-claim");
    claimReview(r);
    const claimPath = await claimFilePath();
    const record = JSON.parse(fs.readFileSync(claimPath, "utf8"));
    fs.writeFileSync(claimPath, JSON.stringify({ ...record, ownerPid: 999_999_999 }));
    ageFile(claimPath, 60 * 60 * 1000); // 1h old (orphaned mid-review)
    const warns: string[] = [];
    const n = await recoverReviewClaims(10 * 60 * 1000, (m) => warns.push(m), async () => ({ kind: "none" as const })); // 10m window
    assert.equal(n, 1);
    assert.match(warns[0], /recovered orphaned review claim/);
    assert.equal(claimReview(r), true); // released → a fresh claim now succeeds
  });

  it("keeps a FINALIZED claim even when old (idempotency preserved)", async () => {
    const { claimReview, finalizeReview, recoverReviewClaims, isReviewDone } = await import(
      "../src/gateway/review-claim"
    );
    claimReview(r);
    finalizeReview(r, { status: "APPROVED" });
    ageFile(await claimFilePath(), 60 * 60 * 1000);
    assert.equal(await recoverReviewClaims(10 * 60 * 1000, () => {}, async () => ({ kind: "none" as const })), 0);
    assert.equal(isReviewDone(r), true);
  });

  it("keeps a RECENT non-finalized claim (orphaned mra may still be finishing)", async () => {
    const { claimReview, recoverReviewClaims } = await import("../src/gateway/review-claim");
    claimReview(r); // mtime ~ now
    assert.equal(await recoverReviewClaims(45 * 60 * 1000, () => {}, async () => ({ kind: "none" as const })), 0); // 45m window
    assert.equal(claimReview(r), false); // still claimed
  });

  it("keeps a stale claim while its owner process is still alive", async () => {
    const { claimReview, recoverReviewClaims } = await import("../src/gateway/review-claim");
    claimReview(r);
    ageFile(await claimFilePath(), 60 * 60 * 1000);
    assert.equal(await recoverReviewClaims(1000, () => {}, async () => ({ kind: "none" as const })), 0);
  });

  it("returns 0 safely when no claims exist", async () => {
    const { recoverReviewClaims } = await import("../src/gateway/review-claim");
    assert.equal(await recoverReviewClaims(1000, () => {}, async () => ({ kind: "none" as const })), 0);
  });

  const orphanedHourAgo = async (): Promise<void> => {
    const claimPath = await claimFilePath();
    const record = JSON.parse(fs.readFileSync(claimPath, "utf8"));
    fs.writeFileSync(claimPath, JSON.stringify({ ...record, ownerPid: 999_999_999 }));
    ageFile(claimPath, 60 * 60 * 1000);
  };

  const RUN = { runId: "0b6f3c1e-2d4a-4e8b-9c7d-1a2b3c4d5e6f", path: "legacy" as const, poster: "host-user" };

  // Released, the claim would let the next trigger review the commit again.
  it("records a stale orphan whose run had posted as reviewed instead of releasing it", async () => {
    const { claimReview, recoverReviewClaims, readReviewClaimState } = await import("../src/gateway/review-claim");
    claimReview(r, { run: RUN });
    await orphanedHourAgo();
    const asked: unknown[] = [];
    const n = await recoverReviewClaims(10 * 60 * 1000, () => {}, async (run) => {
      asked.push({ ref: run.ref, runId: run.runId, poster: run.poster });
      return { kind: "found", state: "CHANGES_REQUESTED" };
    });
    assert.equal(n, 0);
    assert.deepEqual(asked, [{ ref: { owner: "o", repo: "rr", pr: 9, headSha: "sha9" }, runId: RUN.runId, poster: "host-user" }]);
    const state = readReviewClaimState(r);
    assert.equal(state.kind === "finalized" && state.prior.status, "CHANGES_REQUESTED");
  });

  it("marks a stale orphan unconfirmed when GitHub cannot say whether its run posted", async () => {
    const { claimReview, recoverReviewClaims, readReviewClaimState } = await import("../src/gateway/review-claim");
    claimReview(r, { run: RUN });
    await orphanedHourAgo();
    assert.equal(await recoverReviewClaims(10 * 60 * 1000, () => {}, async () => ({ kind: "unknown" })), 0);
    assert.equal(claimReview(r), false, "still claimed");
    const state = readReviewClaimState(r);
    assert.equal(state.kind === "unsettled" && state.ready, true, "the next trigger asks again");
  });

  // Only the gateway posts on the protocol path, and it is gone: nothing can
  // post after the answer, so there is no age to wait out.
  it("asks about a protocol orphan at once, and releases it on a definite none", async () => {
    const { claimReview, recoverReviewClaims } = await import("../src/gateway/review-claim");
    claimReview(r, { run: { runId: RUN.runId, path: "protocol" } });
    const claimPath = await claimFilePath();
    const record = JSON.parse(fs.readFileSync(claimPath, "utf8"));
    fs.writeFileSync(claimPath, JSON.stringify({ ...record, ownerPid: 999_999_999 }));
    let asked = 0;
    const n = await recoverReviewClaims(45 * 60 * 1000, () => {}, async () => { asked += 1; return { kind: "none" }; });
    assert.equal(asked, 1);
    assert.equal(n, 1);
    assert.equal(claimReview(r), true);
  });

  // Claims written before run ids existed keep the age rule and are never
  // asked about: they record nothing GitHub could be asked with.
  it("releases a claim without a run id on age alone, without asking GitHub", async () => {
    const { claimReview, recoverReviewClaims } = await import("../src/gateway/review-claim");
    claimReview(r);
    await orphanedHourAgo();
    let asked = 0;
    assert.equal(await recoverReviewClaims(10 * 60 * 1000, () => {}, async () => { asked += 1; return { kind: "unknown" }; }), 1);
    assert.equal(asked, 0);
  });
});
