import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reportMissingReviewTools } from "../src/gateway/slack/review-tools-alert";
import type { GatewayEvent } from "../src/gateway/events";

function setup(review: unknown, admins: string[], found: string[]) {
  const events: GatewayEvent[] = [];
  const dms: Array<{ ids: string[]; text: string }> = [];
  const logs: string[] = [];
  const run = () => reportMissingReviewTools({
    config: { review, admins } as never,
    alertAdmins: async (ids, text) => { dms.push({ ids, text }); },
    onLog: (m) => { logs.push(m); },
    onPath: (name) => found.includes(name),
    appendEvent: (e) => { events.push(e); },
  });
  return { run, events, dms, logs };
}

const codexWithFailover = {
  enabled: true, providerMode: "codex", providerFailover: { to: "claude", afterFailures: 1, windowMinutes: 30 },
};

describe("reportMissingReviewTools", () => {
  it("records an event and tells the admins when a CLI is missing", async () => {
    const t = setup(codexWithFailover, ["U1", "U2"], ["claude"]);
    assert.deepEqual(await t.run(), ["codex"]);
    assert.deepEqual(t.events, [{ type: "review.tools-missing", missing: ["codex"] }]);
    assert.equal(t.dms.length, 1);
    assert.deepEqual(t.dms[0].ids, ["U1", "U2"]);
    assert.match(t.dms[0].text, /codex/);
    assert.ok(t.logs.some((l) => l.includes("codex")));
  });

  it("says nothing when every CLI is found", async () => {
    const t = setup(codexWithFailover, ["U1"], ["codex", "claude"]);
    assert.deepEqual(await t.run(), []);
    assert.deepEqual(t.events, []);
    assert.deepEqual(t.dms, []);
  });

  it("does not look when review is off", async () => {
    const t = setup({ enabled: false, providerMode: "codex" }, ["U1"], []);
    assert.deepEqual(await t.run(), []);
    assert.deepEqual(t.events, []);
  });

  it("records the event with no admin to tell", async () => {
    const t = setup(codexWithFailover, [], []);
    assert.deepEqual(await t.run(), ["codex", "claude"]);
    assert.equal(t.events.length, 1);
    assert.deepEqual(t.dms, []);
  });

  it("does not stop the gateway from starting when telling the admins fails", async () => {
    const logs: string[] = [];
    const missing = await reportMissingReviewTools({
      config: { review: codexWithFailover, admins: ["U1"] } as never,
      alertAdmins: async () => { throw new Error("slack down"); },
      onLog: (m) => { logs.push(m); },
      onPath: () => false,
      appendEvent: () => {},
    });
    assert.deepEqual(missing, []);
    assert.ok(logs.some((l) => l.includes("slack down")));
  });
});
