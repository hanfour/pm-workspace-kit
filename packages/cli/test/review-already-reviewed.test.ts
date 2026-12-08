// packages/cli/test/review-already-reviewed.test.ts
//
// The skip note a trigger gets when this exact commit was already reviewed.
// Live incident 2026-08-12 (onead/finance-system#363): the note said only
// "already reviewed — push a new commit to re-review". The user HAD pushed the
// fix, it HAD been reviewed clean, and an approve offer was waiting — so the
// one sentence they got sent them off to push a commit that did not exist.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { alreadyReviewedMessage, reviewInProgressMessage, reviewOutOfTimeMessage } from "../src/gateway/slack/review-messages";

const base = {
  slug: "onead/finance-system",
  pr: 363,
  headSha: "f3117a7d79cb8c57e79308477c3086dfc4f2bb6b",
};

describe("alreadyReviewedMessage", () => {
  it("reports WHAT the prior review decided and WHERE to read it", () => {
    const text = alreadyReviewedMessage({
      ...base,
      prior: {
        status: "COMMENTED",
        blockerCount: 0,
        commentCount: 1,
        reviewUrl: "https://github.com/onead/finance-system/pull/363",
        finalizedAt: "2026-08-12T06:54:59.547Z",
      },
    });
    assert.match(text, /f3117a7/, "names the commit that was skipped");
    assert.match(text, /COMMENTED/, "carries the prior verdict");
    assert.match(text, /0 個 blocker/, "carries the blocker count");
    assert.match(text, /1 則/, "carries the comment count");
    assert.match(text, /https:\/\/github\.com\/onead\/finance-system\/pull\/363/, "links the review");
    assert.match(text, /14:54/, "states when it was reviewed, in Taipei time");
  });

  it("points a waiting approve offer at `approve` instead of telling the user to push", () => {
    const text = alreadyReviewedMessage({
      ...base,
      origin: "a",
      approveOfferPending: true,
      prior: { status: "COMMENTED", blockerCount: 0, finalizedAt: "2026-08-12T06:54:59.547Z" },
    });
    assert.match(text, /回覆 `approve`/, "the pending offer is the next step");
    assert.doesNotMatch(
      text,
      /推新 commit|push 後再發/,
      "must not send someone who wants to approve off to push a commit",
    );
  });

  // 2026-08-14 (finance-system#378): the note offered a bare `rerun`, which has
  // to re-read the thread root — the exact call that fails in a channel the bot
  // lacks `channels:history` for. The admin was handed a command this note had
  // just recommended and could not run. It now names the PR, so the command is
  // self-contained wherever it is pasted.
  it("offers an admin a self-contained `rerun` that names the PR", () => {
    const text = alreadyReviewedMessage({ ...base, isAdmin: true, prior: { status: "COMMENTED" } });
    assert.match(
      text,
      /`rerun https:\/\/github\.com\/onead\/finance-system\/pull\/363`/,
      "an admin has a way to re-review the same commit that does not depend on a thread read",
    );
  });

  it("does not offer `rerun` to a non-admin who cannot use it", () => {
    const text = alreadyReviewedMessage({ ...base, isAdmin: false, prior: { status: "COMMENTED" } });
    assert.doesNotMatch(text, /rerun/, "advice a non-admin cannot act on is a dead end");
  });

  it("still reads cleanly when the claim predates outcome recording", () => {
    const text = alreadyReviewedMessage(base);
    assert.doesNotMatch(text, /undefined|NaN/, "no placeholder leakage from a missing record");
    assert.match(text, /不重複審/, "the reason for the skip still comes through");
    assert.match(text, /push/, "and the way forward is still stated");
  });
});

describe("reviewInProgressMessage", () => {
  const input = { slug: base.slug, pr: base.pr, headSha: base.headSha };

  it("a running review says so and does not claim it was already reviewed", () => {
    const text = reviewInProgressMessage({ ...input, phase: "running" });
    assert.match(text, /正在 review/);
    assert.doesNotMatch(text, /已經 review 過|不重複審/);
  });

  it("an interrupted review tells an admin how to force it again", () => {
    const text = reviewInProgressMessage({ ...input, phase: "interrupted", isAdmin: true });
    assert.match(text, /中斷/);
    assert.match(text, /rerun https:\/\/github\.com\/onead\/finance-system\/pull\/363/);
  });

  it("an interrupted review tells a non-admin who can", () => {
    const text = reviewInProgressMessage({ ...input, phase: "interrupted", isAdmin: false });
    assert.match(text, /admin/);
    assert.doesNotMatch(text, /`rerun/);
  });

  it("an interruption too recent to rerun safely asks to wait and offers no rerun", () => {
    const text = reviewInProgressMessage({ ...input, phase: "settling", isAdmin: true });
    assert.match(text, /20 分鐘/);
    assert.doesNotMatch(text, /`rerun/);
  });
});

describe("reviewOutOfTimeMessage", () => {
  const input = { slug: "acme/api", pr: 7, url: "https://github.com/acme/api/pull/7" };

  it("says the review ran out of time, to look at the PR before running it again, and what to do next", () => {
    const text = reviewOutOfTimeMessage({ ...input, reason: "codex ran out of time after 2700s on 12000 changed lines" });
    assert.match(text, /acme\/api#7/);
    assert.match(text, /時間上限/);
    assert.match(text, /先到 PR 上確認/);
    assert.doesNotMatch(text, /沒有貼到|未貼|沒有產生/);
    assert.match(text, /拆/);
    assert.match(text, /host/);
    assert.match(text, /`retry`/);
    assert.match(text, /人工 review/);
    assert.match(text, /2700s on 12000 changed lines/);
    assert.match(text, /https:\/\/github\.com\/acme\/api\/pull\/7/);
  });

  it("never shows a secret that the reason happens to carry, and bounds its length", () => {
    const text = reviewOutOfTimeMessage({ ...input, reason: `token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 ${"x".repeat(2000)}` });
    assert.doesNotMatch(text, /ghp_abcdefghijklmnopqrstuvwxyz0123456789/);
    assert.equal(/x{300}/.test(text), false);
    assert.ok(text.length < 1000, String(text.length));
  });

  it("reads complete without a reason", () => {
    const text = reviewOutOfTimeMessage(input);
    assert.match(text, /時間上限/);
    assert.doesNotMatch(text, /undefined/);
  });
});
