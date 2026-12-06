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
  it("fields of the wrong type are a bad record, so status and start never throw on them", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { readRunStateFile } = await import("../src/gateway/service-control/real-deps");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-runstate-"));
    const base = { pid: 4242, startedAt: 1_000, phase: "ready", supervised: null };
    const bad = [
      { ...base, startedAt: -1e20 },
      { ...base, startedAt: 1e20 },
      { ...base, supervised: { toString: null } },
      { ...base, supervised: "systemd" },
      { ...base, serviceLabel: { toString: null } },
      { ...base, release: 7 },
    ];
    const file = path.join(dir, "runtime.json");
    for (const record of bad) {
      fs.writeFileSync(file, JSON.stringify(record));
      assert.equal(readRunStateFile(file).kind, "bad", JSON.stringify(record));
    }
    fs.writeFileSync(file, JSON.stringify({ ...base, supervised: "launchd", serviceLabel: "com.pmk.gateway", release: "0.46.3-abc" }));
    assert.equal(readRunStateFile(file).kind, "ok");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
