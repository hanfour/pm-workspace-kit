// How a confirming review's result is read: confirmed, blocked, or unfinished.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyConfirmingReview } from "../src/gateway/slack/review-confirmation";
import type { MraReviewResult } from "../src/adapters/mra-review-protocol";

const HEAD = "a".repeat(40);
const ARTIFACT = "c".repeat(64);
const clean = {
  ok: true, status: "COMMENT", commentCount: 0, blockerCount: 0,
  protocolVersion: "1.0" as const, artifactSha256: ARTIFACT, analyzedHeadSha: HEAD, stdout: "", stderr: "",
};
const blocking = { ...clean, status: "CHANGES_REQUESTED", blockerCount: 2, commentCount: 2 };
const read = (res: MraReviewResult, liveHeadSha: string | undefined = HEAD) =>
  classifyConfirmingReview({ by: "codex", res, headSha: HEAD, liveHeadSha });

describe("classifyConfirmingReview", () => {
  it("a clean, valid artifact on the same head confirms, carrying its sha256", () => {
    assert.deepEqual(read(clean), { kind: "confirmed", by: "codex", artifactSha256: ARTIFACT });
  });
  it("a valid artifact with blockers blocks", () => {
    const outcome = read(blocking);
    assert.equal(outcome.kind, "blocked");
    assert.equal(outcome.kind === "blocked" && outcome.blockerCount, 2);
  });
  it("an artifact bound to another commit is not used", () => {
    assert.deepEqual(read({ ...clean, analyzedHeadSha: "f".repeat(40) }), { kind: "unfinished", by: "codex", cause: "invalid-artifact" });
  });
  it("a head that moved on GitHub after the review offers nothing, clean or not", () => {
    assert.deepEqual(read(clean, "e".repeat(40)), { kind: "unfinished", by: "codex", cause: "head-moved" });
    assert.deepEqual(read(blocking, "e".repeat(40)), { kind: "unfinished", by: "codex", cause: "head-moved" });
  });
  it("a head that could not be read offers nothing", () => {
    assert.deepEqual(classifyConfirmingReview({ by: "codex", res: clean, headSha: HEAD, liveHeadSha: undefined }),
      { kind: "unfinished", by: "codex", cause: "head-unreadable" });
  });
  it("names each way the run did not finish", () => {
    const cases: Array<[MraReviewResult, string]> = [
      [{ ok: false, stdout: "", stderr: "", failureCode: "provider_unavailable" }, "provider-unavailable"],
      [{ ok: false, stdout: "", stderr: "", failureCode: "provider_unavailable", incomplete: true }, "provider-unavailable"],
      [{ ok: false, stdout: "", stderr: "", timedOut: true }, "out-of-time"],
      [{ ok: false, stdout: "", stderr: "", failureCode: "out_of_time" }, "out-of-time"],
      [{ ok: false, stdout: "", stderr: "", incomplete: true }, "incomplete"],
      [{ ok: false, stdout: "", stderr: "", failureCode: "provider_account" }, "mra-failed"],
      [{ ok: false, stdout: "", stderr: "", reason: "invalid mra protocol artifact (failed: providers)" }, "mra-failed"],
      [{ ...clean, incomplete: true }, "incomplete"],
      [{ ...clean, protocolVersion: undefined }, "invalid-artifact"],
      [{ ...clean, artifactSha256: undefined }, "invalid-artifact"],
    ];
    for (const [res, cause] of cases) {
      const outcome = read(res);
      assert.equal(outcome.kind, "unfinished", JSON.stringify(res));
      assert.equal(outcome.kind === "unfinished" && outcome.cause, cause, JSON.stringify(res));
    }
  });
  it("keeps mra's failure code on an unfinished run", () => {
    const outcome = read({ ok: false, stdout: "", stderr: "", failureCode: "provider_account" });
    assert.equal(outcome.kind === "unfinished" && outcome.failureCode, "provider_account");
  });
});
