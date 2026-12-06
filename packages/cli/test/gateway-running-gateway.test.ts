import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { runningGateway } from "../src/gateway/index";
import type { RunStateRead } from "../src/gateway/service-control/observe";

const record = (pid: number, startedAt: number): RunStateRead => ({
  kind: "ok",
  state: { pid, startedAt, phase: "ready", supervised: null },
});

/** `start` refuses and `demo run` proceeds on this; it reads the process the way stop and restart do. */
describe("runningGateway", () => {
  it("a pid now run by something other than a gateway: none, so start is not refused", () => {
    const r = runningGateway(record(4242, 1_000), () => ({ kind: "running", startMs: 1_000, command: "/bin/sleep 300" }));
    assert.deepEqual(r, { kind: "none" });
  });

  it("the gateway runtime.json recorded: its pid", () => {
    const r = runningGateway(record(4242, 21_000), () => ({ kind: "running", startMs: 1_000, command: "/n /e gateway start" }));
    assert.deepEqual(r, { kind: "gateway", pid: 4242 });
  });

  it("ps cannot answer: unknown, never none", () => {
    const r = runningGateway(record(4242, 1_000), () => ({ kind: "failed", reason: "ps timed out" }));
    assert.equal(r.kind, "unknown");
  });

  it("no runtime.json: none", () => {
    assert.deepEqual(runningGateway({ kind: "missing" }, () => assert.fail("ps is not asked")), { kind: "none" });
  });
});

describe("readRunStateFile", () => {
  it("a startedAt no Date can hold is a bad record, so status and start never throw on it", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { readRunStateFile } = await import("../src/gateway/service-control/real-deps");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-runstate-"));
    for (const startedAt of [-1e20, 1e20]) {
      const file = path.join(dir, "runtime.json");
      fs.writeFileSync(file, JSON.stringify({ pid: 4242, startedAt, phase: "ready", supervised: null }));
      assert.equal(readRunStateFile(file).kind, "bad", String(startedAt));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
