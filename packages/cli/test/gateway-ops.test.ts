import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildStatusReport, statusCmd } from "../src/commands/gateway/ops";
import { pointLink, releasesRoot, writeReleaseInfo } from "../src/gateway/deploy/paths";
import { writeRunState } from "../src/gateway/service-control/run-state";
import { appendGatewayEvent, type GatewayEvent } from "../src/gateway/events";
import type { PsResult } from "../src/gateway/service-control/observe";

// Never point HOME back at the operator's home. Test files run in separate
// processes, so restoring buys nothing — and it opens a window that has
// already caused an outage: a cancelled test's abandoned continuation resumes
// AFTER afterEach, sees the real HOME, and writes to the live ~/.pmk. On
// 2026-08-04 that overwrote the gateway config with test fixtures and took
// the bot down. ORIG_HOME is a throwaway directory, never the real one.
const ORIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = ORIG_HOME;
describe("gateway status (persisted)", () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-ops-")); process.env.HOME = tmp; });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.env.HOME = ORIG_HOME; });

  it("an unreadable gateway.json is reported, not thrown", () => {
    fs.mkdirSync(path.join(tmp, ".pmk"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".pmk", "gateway.json"), "{ not json");
    const r = buildStatusReport(Date.now());
    assert.match(r.text, /mra workspace: \(config unreadable/);
    assert.equal(r.data.mraWorkspace, null);
  });

  it("an offline event whose reason is not a string is skipped, not thrown", () => {
    appendGatewayEvent({ type: "gateway.offline", reason: { toString: null } } as unknown as GatewayEvent);
    const r = buildStatusReport(Date.now());
    assert.match(r.text, /last offline reason: —/);
  });

  it("dead pid → 🔴 down; never executes a {cmd} secret", () => {
    const sentinel = path.join(tmp, "RAN");
    fs.mkdirSync(path.join(tmp, ".pmk"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".pmk", "gateway.json"), JSON.stringify({
      version: 1, admins: [], blocklist: [],
      audience: { default: "biz", users: {}, channels: {} },
      escalation: { default: [], repos: {} },
      slack: { appToken: { cmd: `touch ${sentinel}` }, botToken: "xoxb-x" },
    }));
    writeRunState({ pid: 2_000_000_000, startedAt: 1, phase: "ready", supervised: null });
    const r = buildStatusReport(Date.now());
    assert.equal(r.level, "down");
    assert.equal(fs.existsSync(sentinel), false, "status must NOT run the {cmd} secret");
  });

  const heartbeatNow = () => {
    fs.mkdirSync(path.join(tmp, ".pmk", "gateway"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".pmk", "gateway", "heartbeat"), String(Date.now()));
  };
  // ps as it shows a gateway that started at `startMs`.
  const gatewayAt = (startMs: number) => (): PsResult => ({ kind: "running", startMs, command: "node /opt/pmk/index.js gateway start" });
  const deployed = (name: string) => {
    const root = releasesRoot(tmp);
    fs.mkdirSync(path.join(root, name), { recursive: true });
    writeReleaseInfo(path.join(root, name), { ref: "main", sha: "a".repeat(40), version: "0", builtAt: "2026-12-01T00:00:00.000Z", nodeVersion: "v22" });
    pointLink(root, "current", name);
  };

  it("alive pid + fresh heartbeat with no live socket data → running, not degraded", () => {
    writeRunState({ pid: process.pid, startedAt: Date.now() - 5000, phase: "ready", supervised: null });
    heartbeatNow();
    const r = buildStatusReport(Date.now(), gatewayAt(Date.now() - 5000));
    assert.equal(r.level, "running");
    assert.match(r.text, /running \(socket state not visible from here\)/);
    assert.match(r.text, /phase ready/);
    assert.doesNotMatch(r.text, /degraded/);
  });

  it("--json data: phase, level, and the running and current release", () => {
    deployed("0.46.0-abcdef0");
    writeRunState({ pid: process.pid, startedAt: Date.now() - 5000, phase: "starting", supervised: "launchd", release: "0.46.0-abcdef0" });
    heartbeatNow();
    const d = buildStatusReport(Date.now(), gatewayAt(Date.now() - 5000)).data;
    assert.equal(d.level, "running");
    assert.equal(d.phase, "starting");
    assert.deepEqual(d.release, { running: "0.46.0-abcdef0", current: "0.46.0-abcdef0" });
    assert.equal(d.pid, process.pid);
    assert.equal(d.supervised, "launchd");
    assert.equal(typeof d.heartbeatAgeSeconds, "number");
    assert.equal(typeof d.uptimeSeconds, "number");
    assert.equal(d.turnsLast30m, 0);
    assert.equal(d.lastOfflineReason, null);
    assert.equal(d.mraWorkspace, null);
  });

  it("a dead process has no phase and no running release", () => {
    deployed("0.46.0-abcdef0");
    writeRunState({ pid: 2_000_000_000, startedAt: 1, phase: "ready", supervised: null, release: "0.46.0-abcdef0" });
    const d = buildStatusReport(Date.now()).data;
    assert.equal(d.level, "down");
    assert.equal(d.phase, null);
    assert.equal(d.pid, null);
    assert.equal(d.uptimeSeconds, null);
    assert.deepEqual(d.release, { running: null, current: "0.46.0-abcdef0" });
  });

  // Which fix applies depends on what launchd will start (the plist on disk,
  // the definition it loaded, a standalone process). doctor checks those;
  // status states the mismatch and sends the operator there.
  it("the process runs another release than current: both are shown, and doctor is named", () => {
    deployed("0.46.0-abcdef0");
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd", release: "0.45.0-1234567" });
    heartbeatNow();
    const r = buildStatusReport(Date.now(), gatewayAt(0));
    assert.match(r.text, /running release: 0\.45\.0-1234567/);
    const warnings = r.text.split("\n").filter((l) => l.includes("not current"));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /0\.45\.0-1234567.*current 0\.46\.0-abcdef0.*pmk gateway doctor/);
    assert.doesNotMatch(r.text, /pmk gateway (activate|restart)|install-service/);
  });

  it("the process runs current: no warning", () => {
    deployed("0.46.0-abcdef0");
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd", release: "0.46.0-abcdef0" });
    heartbeatNow();
    const r = buildStatusReport(Date.now(), gatewayAt(0));
    assert.match(r.text, /running release: 0\.46\.0-abcdef0/);
    assert.doesNotMatch(r.text, /pmk gateway activate/);
  });

  it("a process that does not report its release shows as unknown", () => {
    deployed("0.46.0-abcdef0");
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd" });
    heartbeatNow();
    const r = buildStatusReport(Date.now(), gatewayAt(0));
    assert.equal(r.data.release.running, "unknown");
    assert.match(r.text, /not reported/);
  });

  // The test runner is alive at process.pid but is not a gateway: the pid
  // runtime.json names was reused, so a signal-0 check alone reads it as running.
  it("runtime.json's pid now runs another process → down, and the record is called stale", () => {
    writeRunState({ pid: process.pid, startedAt: Date.now() - 5000, phase: "ready", supervised: "launchd", release: "0.46.0-abcdef0" });
    heartbeatNow();
    const r = buildStatusReport(Date.now());
    assert.equal(r.level, "down");
    assert.doesNotMatch(r.text, /🟢/);
    assert.match(r.text, new RegExp(`runtime\\.json is stale.*pid ${process.pid}`));
    assert.equal(r.data.pid, null);
    assert.equal(r.data.phase, null);
    assert.equal(r.data.uptimeSeconds, null);
    assert.equal(r.data.release.running, null);
  });

  // Builds before the service-control commands stamp startedAt after loading
  // config and secrets, 20 s and more after the process started.
  it("a gateway that stamped startedAt late still reads as running", () => {
    const now = Date.now();
    writeRunState({ pid: 4242, startedAt: now - 40_000, phase: "ready", supervised: "launchd" });
    heartbeatNow();
    const r = buildStatusReport(now, gatewayAt(now - 65_000));
    assert.equal(r.level, "running");
    assert.equal(r.data.pid, 4242);
    assert.match(r.text, /yes \(pid 4242, phase ready\)/);
  });

  it("a gateway that cannot be confirmed is never shown as running, and says why", () => {
    writeRunState({ pid: 4242, startedAt: Date.now() - 5000, phase: "ready", supervised: null });
    heartbeatNow();
    const r = buildStatusReport(Date.now(), () => ({ kind: "failed", reason: "ps timed out" }));
    assert.equal(r.level, "degraded");
    assert.doesNotMatch(r.text, /🟢/);
    assert.match(r.text, /cannot confirm.*ps timed out/);
    assert.equal(r.data.pid, null);
  });

  it("status leaves the exit code alone even when the gateway is down (the release smoke test runs it)", () => {
    writeRunState({ pid: 2_000_000_000, startedAt: 1, phase: "ready", supervised: null });
    const before = process.exitCode;
    const out: string[] = [];
    statusCmd(["--json"], (l) => out.push(l));
    assert.equal(process.exitCode, before);
    assert.equal(JSON.parse(out.join("\n")).level, "down");
    const text: string[] = [];
    statusCmd([], (l) => text.push(l));
    assert.equal(process.exitCode, before);
    assert.match(text.join("\n"), /down/);
  });
});
