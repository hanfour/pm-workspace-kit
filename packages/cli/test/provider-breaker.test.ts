import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ProviderBreaker } from "../src/gateway/slack/provider-breaker";

const MIN = 60_000;
const failover = { to: "claude" as const, afterFailures: 2, windowMinutes: 30 };

function setup() {
  let t = 1_000_000;
  const breaker = new ProviderBreaker(() => t);
  return { breaker, advance: (ms: number) => { t += ms; } };
}

describe("ProviderBreaker.choose", () => {
  it("keeps the configured provider when no failover is configured", () => {
    const { breaker } = setup();
    for (let i = 0; i < 5; i++) breaker.recordFailure();
    assert.equal(breaker.choose({ providerMode: "codex" }), "codex");
  });

  it("stays on codex below the failure threshold", () => {
    const { breaker } = setup();
    breaker.recordFailure();
    assert.equal(breaker.choose({ providerMode: "codex", providerFailover: failover }), "codex");
  });

  it("switches to claude after the threshold of consecutive failures", () => {
    const { breaker } = setup();
    breaker.recordFailure();
    breaker.recordFailure();
    assert.equal(breaker.choose({ providerMode: "codex", providerFailover: failover }), "claude");
  });

  it("a success resets the count", () => {
    const { breaker } = setup();
    breaker.recordFailure();
    breaker.recordSuccess();
    breaker.recordFailure();
    assert.equal(breaker.choose({ providerMode: "codex", providerFailover: failover }), "codex");
  });

  it("lets one codex probe through once the window has passed", () => {
    const { breaker, advance } = setup();
    breaker.recordFailure();
    breaker.recordFailure();
    advance(29 * MIN);
    assert.equal(breaker.choose({ providerMode: "codex", providerFailover: failover }), "claude");
    advance(2 * MIN);
    assert.equal(breaker.choose({ providerMode: "codex", providerFailover: failover }), "codex");
  });

  it("a failed probe opens the breaker again at once", () => {
    const { breaker, advance } = setup();
    breaker.recordFailure();
    breaker.recordFailure();
    advance(31 * MIN);
    breaker.recordFailure();
    assert.equal(breaker.choose({ providerMode: "codex", providerFailover: failover }), "claude");
  });

  it("a successful probe closes it", () => {
    const { breaker, advance } = setup();
    breaker.recordFailure();
    breaker.recordFailure();
    advance(31 * MIN);
    breaker.recordSuccess();
    assert.equal(breaker.choose({ providerMode: "codex", providerFailover: failover }), "codex");
  });

  it("never overrides a provider mode other than codex", () => {
    const { breaker } = setup();
    breaker.recordFailure();
    breaker.recordFailure();
    for (const providerMode of ["claude", "fallback", "dual"] as const) {
      assert.equal(breaker.choose({ providerMode, providerFailover: failover }), providerMode);
    }
  });
});

describe("ProviderBreaker.opensOnNextFailure", () => {
  const one = { to: "claude" as const, afterFailures: 1, windowMinutes: 30 };

  it("is true when one more codex failure reaches the threshold", () => {
    const { breaker } = setup();
    assert.equal(breaker.opensOnNextFailure({ providerMode: "codex", providerFailover: one }), true);
    assert.equal(breaker.opensOnNextFailure({ providerMode: "codex", providerFailover: failover }), false);
    breaker.recordFailure();
    assert.equal(breaker.opensOnNextFailure({ providerMode: "codex", providerFailover: failover }), true);
  });

  it("is false without a failover, or for a provider mode other than codex", () => {
    const { breaker } = setup();
    assert.equal(breaker.opensOnNextFailure({ providerMode: "codex" }), false);
    assert.equal(breaker.opensOnNextFailure({ providerMode: "claude", providerFailover: one }), false);
  });
});
