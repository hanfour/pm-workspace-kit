import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { consumeApprovalOffer, consumeApprovalReservation, listPendingApprovalReconciliations, markApprovalPendingReconcile, markApprovalPosting, recoverApprovalReservations, peekApprovalOffer, releaseApprovalReservation, reserveApprovalOffer, resolveApprovalReconciliation, saveApprovalOffer, sweepApprovalOffers } from "../src/gateway/review-approval";

// Never point HOME back at the operator's home. Test files run in separate
// processes, so restoring buys nothing — and it opens a window that has
// already caused an outage: a cancelled test's abandoned continuation resumes
// AFTER afterEach, sees the real HOME, and writes to the live ~/.pmk. On
// 2026-08-04 that overwrote the gateway config with test fixtures and took the
// bot down. ORIG_HOME is a throwaway directory, never the real one.
const ORIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = ORIG_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-review-offer-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = ORIG_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("review approval offers", () => {
  it("persists refs and consumes the offer exactly once", () => {
    const ref = { owner: "o", repo: "r", number: 3, url: "https://github.com/o/r/pull/3", headSha: "abc", baseRef: "main", artifactSha256: "digest" };
    saveApprovalOffer("C1", "1.1", ref);
    assert.deepEqual(consumeApprovalOffer("C1", "1.1"), [ref]);
    assert.equal(consumeApprovalOffer("C1", "1.1"), undefined);
  });

  it("peeks a pending offer without spending it", () => {
    const ref = { owner: "o", repo: "r", number: 3, url: "https://github.com/o/r/pull/3", headSha: "abc", baseRef: "main", artifactSha256: "digest" };
    saveApprovalOffer("C1", "1.1", ref);
    assert.deepEqual(peekApprovalOffer("C1", "1.1"), [ref]);
    assert.deepEqual(
      consumeApprovalOffer("C1", "1.1"),
      [ref],
      "peeking must leave the offer claimable — it only decides what to say",
    );
  });

  it("does not report an expired offer as pending", () => {
    saveApprovalOffer("C1", "1.1", { owner: "o", repo: "r", number: 3, url: "u", headSha: "abc", baseRef: "main", artifactSha256: "digest" }, -1);
    assert.equal(peekApprovalOffer("C1", "1.1"), undefined);
  });

  it("does not report an offer that an approve already reserved", () => {
    saveApprovalOffer("C1", "1.1", { owner: "o", repo: "r", number: 3, url: "u", headSha: "abc", baseRef: "main", artifactSha256: "digest" });
    assert.ok(reserveApprovalOffer("C1", "1.1"));
    assert.equal(
      peekApprovalOffer("C1", "1.1"),
      undefined,
      "an approve in flight must not be advertised as an offer to reply to",
    );
  });

  it("rejects an expired offer", () => {
    saveApprovalOffer("C1", "1.1", { owner: "o", repo: "r", number: 3, url: "u", headSha: "abc", baseRef: "main", artifactSha256: "digest" }, -1);
    assert.equal(consumeApprovalOffer("C1", "1.1"), undefined);
  });

  it("releases a reservation after preflight failure and consumes only after publish", () => {
    const ref = { owner: "o", repo: "r", number: 3, url: "u", headSha: "abc", baseRef: "main", artifactSha256: "digest" };
    saveApprovalOffer("C1", "1.1", ref);
    const first = reserveApprovalOffer("C1", "1.1");
    assert.ok(first);
    assert.equal(reserveApprovalOffer("C1", "1.1"), undefined);
    releaseApprovalReservation(first);
    const second = reserveApprovalOffer("C1", "1.1");
    assert.ok(second);
    consumeApprovalReservation(second);
    assert.equal(reserveApprovalOffer("C1", "1.1"), undefined);
  });
  it("sweeps expired available offers into terminal state", () => {
    saveApprovalOffer("C1", "1.1", { owner: "o", repo: "r", number: 3, url: "u", headSha: "abc", baseRef: "main", artifactSha256: "digest" }, -1);
    assert.equal(sweepApprovalOffers(), 1);
    assert.equal(reserveApprovalOffer("C1", "1.1"), undefined);
  });
  it("does not overwrite a newer available offer when releasing an old reservation", () => {
    const oldRef = { owner: "o", repo: "r", number: 3, url: "old", headSha: "old", baseRef: "main", artifactSha256: "old" };
    const newRef = { ...oldRef, url: "new", headSha: "new", artifactSha256: "new" };
    saveApprovalOffer("C1", "1.1", oldRef);
    const reservation = reserveApprovalOffer("C1", "1.1");
    assert.ok(reservation);
    const available = reservation.reservedPath.split(".reserved.")[0]!;
    fs.writeFileSync(available, JSON.stringify({
      channelId: "C1", threadTs: "1.1", createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(), refs: [newRef],
    }), { mode: 0o600 });
    releaseApprovalReservation(reservation);
    assert.deepEqual(consumeApprovalOffer("C1", "1.1"), [newRef]);
  });
  it("recovers a confirmed-absent pending publication exactly once", () => {
    const ref = { owner: "o", repo: "r", number: 3, url: "u", headSha: "a".repeat(40), baseRef: "main", artifactSha256: "b".repeat(64) };
    saveApprovalOffer("C1", "1.1", ref);
    const reservation = reserveApprovalOffer("C1", "1.1");
    assert.ok(reservation);
    markApprovalPendingReconcile(reservation);
    const [pending] = listPendingApprovalReconciliations("C1", "1.1");
    assert.ok(pending);
    resolveApprovalReconciliation(pending, "absent");
    assert.deepEqual(consumeApprovalOffer("C1", "1.1"), [ref]);
  });
});

describe("approval offer lifecycle across approves, PRs and crashes", () => {
  const ref = (number: number, headSha: string) =>
    ({ owner: "o", repo: "r", number, url: `u/${number}`, headSha, baseRef: "main", artifactSha256: "digest" });
  const offerFiles = () => fs.readdirSync(path.join(tmp, ".pmk", "gateway", "review-approval-offers"));

  it("a finished approve does not block the offer for the next commit in the same thread", () => {
    saveApprovalOffer("C1", "1.1", ref(3, "sha1"));
    consumeApprovalReservation(markApprovalPosting(reserveApprovalOffer("C1", "1.1")!));
    assert.deepEqual(saveApprovalOffer("C1", "1.1", ref(3, "sha2")), { saved: true, refCount: 1 });
    assert.equal(peekApprovalOffer("C1", "1.1")?.[0]?.headSha, "sha2");
  });

  it("an approve in flight still blocks a new offer, and says why", () => {
    saveApprovalOffer("C1", "1.1", ref(3, "sha1"));
    reserveApprovalOffer("C1", "1.1");
    assert.deepEqual(saveApprovalOffer("C1", "1.1", ref(3, "sha2")), { saved: false, reason: "approve-in-flight" });
  });

  it("an approve awaiting reconciliation still blocks a new offer", () => {
    saveApprovalOffer("C1", "1.1", ref(3, "sha1"));
    markApprovalPendingReconcile(markApprovalPosting(reserveApprovalOffer("C1", "1.1")!));
    assert.deepEqual(saveApprovalOffer("C1", "1.1", ref(3, "sha2")), { saved: false, reason: "approve-in-flight" });
  });

  it("reports how many PRs the thread's offer now covers", () => {
    assert.deepEqual(saveApprovalOffer("C1", "1.1", ref(3, "a")), { saved: true, refCount: 1 });
    assert.deepEqual(saveApprovalOffer("C1", "1.1", ref(4, "b")), { saved: true, refCount: 2 });
  });

  it("recovery returns a reservation that never reached the POST to the available offer", () => {
    saveApprovalOffer("C1", "1.1", ref(3, "sha1"));
    reserveApprovalOffer("C1", "1.1"); // process dies here, before posting
    assert.equal(recoverApprovalReservations(), 1);
    assert.equal(peekApprovalOffer("C1", "1.1")?.[0]?.headSha, "sha1");
    assert.equal(listPendingApprovalReconciliations("C1", "1.1").length, 0);
  });

  it("recovery sends a reservation that had started posting to reconciliation", () => {
    saveApprovalOffer("C1", "1.1", ref(3, "sha1"));
    markApprovalPosting(reserveApprovalOffer("C1", "1.1")!); // process dies mid-POST
    assert.equal(recoverApprovalReservations(), 1);
    assert.equal(peekApprovalOffer("C1", "1.1"), undefined);
    assert.equal(listPendingApprovalReconciliations("C1", "1.1").length, 1);
  });

  it("recovery treats a pre-upgrade bare reservation as possibly posted", () => {
    saveApprovalOffer("C1", "1.1", ref(3, "sha1"));
    const res = reserveApprovalOffer("C1", "1.1")!;
    const legacy = res.reservedPath.replace(/\.reserved\.v2\./, ".reserved.");
    fs.renameSync(res.reservedPath, legacy);
    assert.equal(recoverApprovalReservations(), 1);
    assert.equal(peekApprovalOffer("C1", "1.1"), undefined);
    assert.equal(listPendingApprovalReconciliations("C1", "1.1").length, 1);
  });

  it("recovery leaves finished and available offers alone", () => {
    saveApprovalOffer("C1", "1.1", ref(3, "sha1"));
    consumeApprovalReservation(markApprovalPosting(reserveApprovalOffer("C1", "1.1")!));
    saveApprovalOffer("C2", "2.2", ref(4, "sha2"));
    const before = offerFiles().sort();
    assert.equal(recoverApprovalReservations(), 0);
    assert.deepEqual(offerFiles().sort(), before);
  });
});
