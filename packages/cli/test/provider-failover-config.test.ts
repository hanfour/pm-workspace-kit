import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normaliseRawConfigForTest, resolveReviewConfig } from "../src/gateway/config";

const load = (review: unknown) => resolveReviewConfig(normaliseRawConfigForTest({ version: 1, review }).review);

describe("review.providerFailover", () => {
  it("is absent by default, so nothing changes without opting in", () => {
    assert.equal(resolveReviewConfig(undefined).providerFailover, undefined);
    assert.equal(load({}).providerFailover, undefined);
  });

  it("fills the defaults when only the target is given", () => {
    assert.deepEqual(load({ providerFailover: { to: "claude" } }).providerFailover,
      { to: "claude", afterFailures: 2, windowMinutes: 30 });
  });

  it("keeps explicit numbers", () => {
    assert.deepEqual(load({ providerFailover: { to: "claude", afterFailures: 3, windowMinutes: 10 } }).providerFailover,
      { to: "claude", afterFailures: 3, windowMinutes: 10 });
  });

  it("ignores a target other than claude", () => {
    assert.equal(load({ providerFailover: { to: "codex" } }).providerFailover, undefined);
    assert.equal(load({ providerFailover: "claude" }).providerFailover, undefined);
  });

  it("falls back to the defaults for numbers that cannot work", () => {
    assert.deepEqual(load({ providerFailover: { to: "claude", afterFailures: 0, windowMinutes: -5 } }).providerFailover,
      { to: "claude", afterFailures: 2, windowMinutes: 30 });
    assert.deepEqual(load({ providerFailover: { to: "claude", afterFailures: "3" } }).providerFailover,
      { to: "claude", afterFailures: 2, windowMinutes: 30 });
  });
});
