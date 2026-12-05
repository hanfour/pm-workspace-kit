import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  TERMINATE_STEPS,
  makeTerminate,
  type TerminateDeps,
  type TerminateKind,
} from "../src/gateway/terminate";

interface Recorder {
  deps: TerminateDeps;
  calls: string[];
  logs: string[];
}

function record(over: Partial<TerminateDeps> = {}): Recorder {
  const calls: string[] = [];
  const logs: string[] = [];
  const deps: TerminateDeps = {
    log: (m) => logs.push(m),
    stopTimers: () => calls.push("stopTimers"),
    markGracefulShutdown: () => calls.push("markGraceful"),
    clearHeartbeat: () => calls.push("clearHeartbeat"),
    drainGracefully: async () => {
      calls.push("drainGracefully");
    },
    drainNow: (kind) => {
      calls.push(`drainNow:${kind}`);
      return [];
    },
    removeRunState: () => calls.push("removeRunState"),
    exit: (code) => calls.push(`exit:${code}`),
    ...over,
  };
  return { deps, calls, logs };
}

const EXPECTED: Record<TerminateKind, string[]> = {
  signal: ["stopTimers", "markGraceful", "drainGracefully", "removeRunState", "exit:0"],
  "startup-failed": ["stopTimers", "clearHeartbeat", "removeRunState"],
  uncaught: ["stopTimers", "drainNow:uncaught", "removeRunState", "exit:1"],
  watchdog: ["stopTimers", "drainNow:watchdog", "removeRunState", "exit:1"],
};

describe("terminate: the steps each exit runs", () => {
  for (const kind of Object.keys(EXPECTED) as TerminateKind[]) {
    it(`${kind}: ${EXPECTED[kind].join(" → ")}`, async () => {
      const r = record();
      await makeTerminate(r.deps)(kind, "why");
      assert.deepEqual(r.calls, EXPECTED[kind]);
    });
  }

  it("the table covers every kind", () => {
    assert.deepEqual(Object.keys(TERMINATE_STEPS).sort(), Object.keys(EXPECTED).sort());
  });

  it("a signal logs the same line it always did", async () => {
    const r = record();
    await makeTerminate(r.deps)("signal", "received SIGTERM");
    assert.deepEqual(r.logs, ["received SIGTERM, shutting down…"]);
  });

  it("uncaught exits synchronously: Node gives no safe turn of the event loop after one", () => {
    const r = record();
    void makeTerminate(r.deps)("uncaught", "uncaught exception");
    assert.deepEqual(r.calls, EXPECTED.uncaught);
  });

  it("watchdog waits for the thread notices before it exits", async () => {
    let land!: () => void;
    const notice = new Promise<void>((res) => {
      land = res;
    });
    const r = record({ drainNow: () => [notice] });
    const done = makeTerminate(r.deps)("watchdog", "socket unrecoverable");
    await new Promise((res) => setImmediate(res));
    assert.equal(r.calls.includes("exit:1"), false, "must not exit while a notice is still posting");
    land();
    await done;
    assert.equal(r.calls.at(-1), "exit:1");
  });

  it("watchdog exits anyway once the notice wait runs out", async () => {
    const r = record({ drainNow: () => [new Promise<void>(() => {})] });
    await makeTerminate(r.deps, { noticeWaitMs: 5 })("watchdog", "socket unrecoverable");
    assert.equal(r.calls.at(-1), "exit:1");
    assert.ok(r.logs.some((l) => /notice/.test(l)), "says the notices may not have landed");
  });

  it("a throwing drain still removes runtime.json and exits", async () => {
    const r = record({
      drainNow: () => {
        throw new Error("drain boom");
      },
    });
    await makeTerminate(r.deps)("watchdog", "socket unrecoverable");
    assert.deepEqual(r.calls.slice(-2), ["removeRunState", "exit:1"]);
  });

  it("a second signal during the drain is ignored", async () => {
    let finish!: () => void;
    const r = record({
      drainGracefully: () =>
        new Promise<void>((res) => {
          finish = res;
        }),
    });
    const terminate = makeTerminate(r.deps);
    const first = terminate("signal", "received SIGTERM");
    await terminate("signal", "received SIGINT");
    finish();
    await first;
    assert.deepEqual(r.calls.filter((c) => c.startsWith("exit")), ["exit:0"]);
    assert.equal(r.logs.length, 1);
  });

  it("an uncaught exception during a graceful drain still exits at once", async () => {
    const r = record({ drainGracefully: () => new Promise<void>(() => {}) });
    const terminate = makeTerminate(r.deps);
    void terminate("signal", "received SIGTERM");
    void terminate("uncaught", "uncaught exception");
    assert.equal(r.calls.at(-1), "exit:1");
  });
});
