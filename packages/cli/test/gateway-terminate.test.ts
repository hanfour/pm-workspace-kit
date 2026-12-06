import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  TERMINATE_STEPS,
  makeTerminate,
  type TerminateDeps,
  type TerminateKind,
} from "../src/gateway/terminate";

// terminate's deadline and the exit guard below are unref'd timers. With
// nothing else holding the event loop, Node 22's runner sees it drain while a
// test still awaits them and cancels the test. This ref'd handle holds the
// loop until every test here has run.
const holdLoop = setInterval(() => {}, 1_000);
after(() => clearInterval(holdLoop));

interface Recorder {
  deps: TerminateDeps;
  calls: string[];
  logs: string[];
  /** Resolves with the exit code the first time exit is called. */
  exited: Promise<number>;
}

function record(over: Partial<TerminateDeps> = {}): Recorder {
  const calls: string[] = [];
  const logs: string[] = [];
  let onExit!: (code: number) => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Bounded, so a terminate that never exits fails the test instead of hanging it.
  const exited = new Promise<number>((res, rej) => {
    onExit = (code) => {
      clearTimeout(timer);
      res(code);
    };
    timer = setTimeout(() => rej(new Error("terminate never called exit")), 2_000);
    timer.unref();
  });
  exited.catch(() => {});
  const deps: TerminateDeps = {
    log: (m) => logs.push(m),
    closeAdmission: () => calls.push("closeAdmission"),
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
    exit: (code) => {
      calls.push(`exit:${code}`);
      onExit(code);
    },
    ...over,
  };
  return { deps, calls, logs, exited };
}

const never = <T>() => new Promise<T>(() => {});
const exits = (r: Recorder) => r.calls.filter((c) => c.startsWith("exit"));

const EXPECTED: Record<TerminateKind, string[]> = {
  signal: ["closeAdmission", "stopTimers", "markGraceful", "drainGracefully", "removeRunState", "exit:0"],
  "startup-failed": ["closeAdmission", "stopTimers", "clearHeartbeat", "removeRunState"],
  uncaught: ["closeAdmission", "stopTimers", "drainNow:uncaught", "removeRunState", "exit:1"],
  watchdog: ["closeAdmission", "stopTimers", "drainNow:watchdog", "removeRunState", "exit:1"],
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

  it("closes admission before draining, so nothing new starts during the notice wait", async () => {
    let admissionClosedAtDrain = false;
    const r = record({
      drainNow: () => {
        admissionClosedAtDrain = r.calls.includes("closeAdmission");
        return [never<void>()];
      },
    });
    await makeTerminate(r.deps, { noticeWaitMs: 5 })("watchdog", "socket watchdog gave up");
    assert.equal(admissionClosedAtDrain, true);
  });
});

describe("terminate: always ends the process", () => {
  it("uncaught exits synchronously: Node gives no safe turn of the event loop after one", () => {
    const r = record();
    void makeTerminate(r.deps)("uncaught", "uncaught exception");
    assert.deepEqual(r.calls, EXPECTED.uncaught);
  });

  for (const kind of ["uncaught", "watchdog", "signal"] as const) {
    it(`${kind}: a throwing log and stopTimers still end in exit`, async () => {
      const r = record({
        log: () => {
          throw new Error("stdout closed");
        },
        stopTimers: () => {
          throw new Error("timer boom");
        },
      });
      const done = makeTerminate(r.deps)(kind, "why");
      if (kind === "uncaught") assert.deepEqual(exits(r), ["exit:1"], "and synchronously");
      await done;
      assert.equal(await r.exited, TERMINATE_STEPS[kind].exitCode);
    });
  }

  it("a throwing drain still removes runtime.json and exits", async () => {
    const r = record({
      drainNow: () => {
        throw new Error("drain boom");
      },
    });
    await makeTerminate(r.deps)("watchdog", "socket unrecoverable");
    assert.deepEqual(r.calls.slice(-2), ["removeRunState", "exit:1"]);
  });

  it("a rejecting graceful drain still exits", async () => {
    const r = record({ drainGracefully: () => Promise.reject(new Error("stop failed")) });
    await makeTerminate(r.deps)("signal", "received SIGTERM");
    assert.deepEqual(exits(r), ["exit:0"]);
  });

  it("a graceful drain that never finishes is cut off by the deadline", async () => {
    const r = record({ drainGracefully: () => never<void>() });
    void makeTerminate(r.deps, { deadlineMs: 10 })("signal", "received SIGTERM");
    assert.equal(await r.exited, 1);
    assert.ok(r.calls.includes("removeRunState"));
    assert.ok(r.logs.some((l) => /deadline/.test(l)));
  });

  it("watchdog waits for the thread notices before it exits", async () => {
    let land!: () => void;
    const notice = new Promise<void>((res) => {
      land = res;
    });
    const r = record({ drainNow: () => [notice] });
    const done = makeTerminate(r.deps)("watchdog", "socket unrecoverable");
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(exits(r), [], "must not exit while a notice is still posting");
    land();
    await done;
    assert.equal(r.calls.at(-1), "exit:1");
  });

  it("watchdog exits anyway once the notice wait runs out", async () => {
    const r = record({ drainNow: () => [never<void>()] });
    await makeTerminate(r.deps, { noticeWaitMs: 5 })("watchdog", "socket unrecoverable");
    assert.deepEqual(exits(r), ["exit:1"]);
    assert.ok(r.logs.some((l) => /notice/.test(l)), "says the notices may not have landed");
  });
});

describe("terminate: a later exit is never blocked by an earlier one", () => {
  // The reproduced hang: SIGTERM starts a graceful drain whose socket
  // disconnect never resolves, so the 90 s queue timer never starts.
  const hangingSignal = () => record({ drainGracefully: () => never<void>() });

  it("a watchdog exit during a hung graceful drain exits 1 at once", async () => {
    const r = hangingSignal();
    const terminate = makeTerminate(r.deps);
    void terminate("signal", "received SIGTERM");
    void terminate("watchdog", "socket watchdog gave up");
    assert.deepEqual(exits(r), ["exit:1"]);
    assert.ok(r.calls.includes("drainNow:watchdog"), "children are still told to stop");
  });

  it("an uncaught exception during a hung graceful drain exits 1 at once", () => {
    const r = hangingSignal();
    const terminate = makeTerminate(r.deps);
    void terminate("signal", "received SIGTERM");
    void terminate("uncaught", "uncaught exception");
    assert.deepEqual(exits(r), ["exit:1"]);
  });

  it("a second signal is ignored, and the deadline still ends a hung drain", async () => {
    const r = hangingSignal();
    const terminate = makeTerminate(r.deps, { deadlineMs: 10 });
    void terminate("signal", "received SIGTERM");
    await terminate("signal", "received SIGINT");
    assert.deepEqual(exits(r), []);
    assert.equal(await r.exited, 1);
    assert.deepEqual(exits(r), ["exit:1"]);
  });

  it("an uncaught exception while the watchdog waits on notices exits at once", () => {
    const r = record({ drainNow: () => [never<void>()] });
    const terminate = makeTerminate(r.deps);
    void terminate("watchdog", "socket watchdog gave up");
    void terminate("uncaught", "uncaught exception");
    assert.deepEqual(exits(r), ["exit:1"]);
  });

  it("exit is called once even when several exits race", async () => {
    const r = record({ drainNow: () => [never<void>()] });
    const terminate = makeTerminate(r.deps, { noticeWaitMs: 5, deadlineMs: 20 });
    void terminate("watchdog", "socket watchdog gave up");
    void terminate("uncaught", "uncaught exception");
    await new Promise((res) => setTimeout(res, 40));
    assert.deepEqual(exits(r), ["exit:1"]);
  });
});
