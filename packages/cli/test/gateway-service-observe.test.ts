import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { jobFrom, parsePsLine, procFrom, type PsResult } from "../src/gateway/service-control/observe";
import { readRunStateFile, realPs, selfStartMs } from "../src/gateway/service-control/real-deps";
import { parseLaunchctlPrint } from "../src/gateway/service-control/service-definition";
import { OTHER_PLIST, PLIST, printText } from "./helpers/fake-launchd";

describe("Job from launchctl print", () => {
  it("not listed (exit 113) is absent", () => {
    assert.deepEqual(jobFrom({ kind: "not-listed" }, PLIST), { kind: "absent" });
  });

  it("any other failure is unknown", () => {
    assert.equal(jobFrom({ kind: "failed", reason: "launchctl print exited 112" }, PLIST).kind, "unknown");
  });

  it("output without arguments or path does not parse: unknown", () => {
    assert.equal(jobFrom({ kind: "printed", text: "gui/501/com.pmk.gateway = {\n}" }, PLIST).kind, "unknown");
  });

  it("a loaded job whose program is gone says so; one that can run, or was not checked, does not", () => {
    const text = printText(PLIST, ["/gone/node", "/e", "gateway", "start"], 47334);
    const gone = jobFrom({ kind: "printed", text }, PLIST, () => false);
    assert.equal(gone.kind === "loaded" ? gone.missingProgram : "not loaded", "/gone/node");
    for (const job of [jobFrom({ kind: "printed", text }, PLIST, () => true), jobFrom({ kind: "printed", text }, PLIST)]) {
      assert.equal(job.kind === "loaded" && "missingProgram" in job, false);
    }
    // A bare command name is resolved by launchd through PATH: nothing to check here.
    const bare = jobFrom({ kind: "printed", text: printText(PLIST, ["node", "/e"], 1) }, PLIST, () => false);
    assert.equal(bare.kind === "loaded" && "missingProgram" in bare, false);
  });

  it("loaded from the installed plist is ours, with args and pid", () => {
    const job = jobFrom({ kind: "printed", text: printText(PLIST, ["/n", "/e", "gateway", "start"], 47334) }, PLIST);
    assert.deepEqual(job, { kind: "loaded", owner: "ours", path: PLIST, args: ["/n", "/e", "gateway", "start"], pid: 47334 });
  });

  it("loaded from another plist is foreign; a job with no process has no pid", () => {
    const job = jobFrom({ kind: "printed", text: printText(OTHER_PLIST, ["/n"]) }, PLIST);
    assert.equal(job.kind === "loaded" && job.owner, "foreign");
    assert.equal(job.kind === "loaded" && job.pid, undefined);
  });

  it("parseLaunchctlPrint reads the job's own pid line, not a nested one", () => {
    const text = printText(PLIST, ["/n"]).replace("\tenvironment = {", "\tendpoints = {\n\t\tpid = 9\n\t}\n\tenvironment = {");
    assert.equal(parseLaunchctlPrint(text)?.pid, undefined);
    assert.equal(parseLaunchctlPrint(printText(PLIST, ["/n"], 47334))?.pid, 47334);
  });
});

describe("Proc from runtime.json and ps", () => {
  const state = { pid: 70, startedAt: 1_000_500, phase: "ready" as const, supervised: "launchd" as const, release: "r" };
  const ps = (r: PsResult) => () => r;

  it("no runtime.json: none; unreadable: unknown", () => {
    assert.deepEqual(procFrom({ kind: "missing" }, ps({ kind: "gone" })), { kind: "none" });
    assert.equal(procFrom({ kind: "bad", reason: "is not valid JSON" }, ps({ kind: "gone" })).kind, "unknown");
  });

  it("pid not alive: none", () => {
    assert.deepEqual(procFrom({ kind: "ok", state }, ps({ kind: "gone" })), { kind: "none" });
  });

  it("alive, runs gateway start, startedAt in the second ps shows: gateway", () => {
    const p = procFrom({ kind: "ok", state }, ps({ kind: "running", startMs: 1_000_000, command: "/n /e gateway start" }));
    assert.equal(p.kind, "gateway");
    assert.equal(p.kind === "gateway" && p.release, "r");
  });

  it("alive but running another command (pid reuse): foreign, so no gateway is recorded", () => {
    assert.equal(procFrom({ kind: "ok", state }, ps({ kind: "running", startMs: 1_000_000, command: "vim" })).kind, "foreign");
  });

  it("a gateway that started at another time than recorded: unknown, never treated as no gateway", () => {
    const p = procFrom({ kind: "ok", state }, ps({ kind: "running", startMs: 1_004_000, command: "/n /e gateway start" }));
    assert.equal(p.kind, "unknown");
    assert.match(p.kind === "unknown" ? p.reason : "", /runs a gateway that started at/);
  });

  it("startedAt any time after the second ps shows (an older build stamps 20 s and more late): still that gateway", () => {
    for (const late of [0, 999, 16_000, 20_000, 3_600_000]) {
      const p = procFrom({ kind: "ok", state: { ...state, startedAt: 1_000_000 + late } }, ps({ kind: "running", startMs: 1_000_000, command: "/n /e gateway start" }));
      assert.equal(p.kind, "gateway", `startedAt ${late} ms after the ps second`);
    }
  });

  it("startedAt more than 1 s before ps's second (a record of an earlier process with this pid): unknown", () => {
    for (const off of [-1_001, -60_000]) {
      const p = procFrom({ kind: "ok", state: { ...state, startedAt: 1_000_000 + off } }, ps({ kind: "running", startMs: 1_000_000, command: "/n /e gateway start" }));
      assert.equal(p.kind, "unknown", `startedAt ${off} ms from the ps second`);
    }
  });

  it("ps cannot answer: unknown", () => {
    assert.equal(procFrom({ kind: "ok", state }, ps({ kind: "failed", reason: "timeout" })).kind, "unknown");
  });
});

describe("the real ps and runtime.json readers", () => {
  it("parses LC_ALL=C lstart as local time", () => {
    const r = parsePsLine("Sun Dec  6 10:00:05 2026     /usr/bin/node /x/index.js gateway start");
    assert.deepEqual(r, { startMs: new Date(2026, 11, 6, 10, 0, 5).getTime(), command: "/usr/bin/node /x/index.js gateway start" });
    assert.equal(parsePsLine("garbage"), undefined);
  });

  it("this process: ps start agrees with performance.timeOrigin within 2 s (what the gateway writes as startedAt)", () => {
    const r = realPs(process.pid);
    assert.equal(r.kind, "running");
    assert.ok(r.kind === "running" && Math.abs(r.startMs - selfStartMs()) < 2_000, `${JSON.stringify(r)} vs ${performance.timeOrigin}`);
  });

  it("a pid that does not exist is gone", () => {
    assert.deepEqual(realPs(99_999_999), { kind: "gone" });
  });

  it("runtime.json: missing, bad JSON, wrong shape, ok", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-runtime-read-"));
    const file = path.join(dir, "runtime.json");
    assert.deepEqual(readRunStateFile(file), { kind: "missing" });
    fs.writeFileSync(file, "{");
    assert.equal(readRunStateFile(file).kind, "bad");
    fs.writeFileSync(file, JSON.stringify({ pid: "x" }));
    assert.equal(readRunStateFile(file).kind, "bad");
    fs.writeFileSync(file, JSON.stringify({ pid: 5, startedAt: 1, phase: "ready", supervised: null }));
    assert.equal(readRunStateFile(file).kind, "ok");
  });
});
