import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildStatusReport, statusCmd } from "../src/commands/gateway/ops";
import { pointLink, releasesRoot, writeReleaseInfo } from "../src/gateway/deploy/paths";
import { stopCmdImpl, type OpsDeps } from "../src/commands/gateway/ops";
import { restartCmdImpl, type RestartDeps } from "../src/commands/gateway/ops";
import { writeRunState } from "../src/gateway/run-state";
import { buildPlist } from "../src/commands/gateway/service";
import { currentEntry } from "../src/gateway/deploy/paths";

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
  const deployed = (name: string) => {
    const root = releasesRoot(tmp);
    fs.mkdirSync(path.join(root, name), { recursive: true });
    writeReleaseInfo(path.join(root, name), { ref: "main", sha: "a".repeat(40), version: "0", builtAt: "2026-12-01T00:00:00.000Z", nodeVersion: "v22" });
    pointLink(root, "current", name);
  };

  it("alive pid + fresh heartbeat with no live socket data → running, not degraded", () => {
    writeRunState({ pid: process.pid, startedAt: Date.now() - 5000, phase: "ready", supervised: null });
    heartbeatNow();
    const r = buildStatusReport(Date.now());
    assert.equal(r.level, "running");
    assert.match(r.text, /running \(socket state not visible from here\)/);
    assert.match(r.text, /phase ready/);
    assert.doesNotMatch(r.text, /degraded/);
  });

  it("--json data: phase, level, and the running and current release", () => {
    deployed("0.46.0-abcdef0");
    writeRunState({ pid: process.pid, startedAt: Date.now() - 5000, phase: "starting", supervised: "launchd", release: "0.46.0-abcdef0" });
    heartbeatNow();
    const d = buildStatusReport(Date.now()).data;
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

  const installPlist = (entry: string) => {
    const dir = path.join(tmp, "Library", "LaunchAgents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "com.pmk.gateway.plist"), buildPlist({ nodePath: "/usr/bin/node", distEntry: entry, home: tmp, workingDir: tmp }));
  };

  // activate <current> returns already-current without restarting, so it
  // cannot finish this switch. What does depends on what the LaunchAgent runs.
  it("runs another release, LaunchAgent runs current: restart is the fix", () => {
    deployed("0.46.0-abcdef0");
    installPlist(currentEntry(releasesRoot()));
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd", release: "0.45.0-1234567" });
    heartbeatNow();
    const r = buildStatusReport(Date.now());
    assert.match(r.text, /running release: 0\.45\.0-1234567/);
    const warnings = r.text.split("\n").filter((l) => l.includes("not current"));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /0\.45\.0-1234567.*current 0\.46\.0-abcdef0.*pmk gateway restart/);
    assert.doesNotMatch(r.text, /pmk gateway activate|install-service/);
  });

  for (const [name, entry] of [["another tree", "/old/tree/dist/index.js"], ["no plist", undefined]] as const) {
    it(`runs another release, LaunchAgent does not run current (${name}): migrate, not restart`, () => {
      deployed("0.46.0-abcdef0");
      if (entry !== undefined) installPlist(entry);
      writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd", release: "0.45.0-1234567" });
      heartbeatNow();
      const r = buildStatusReport(Date.now());
      assert.match(r.text, /LaunchAgent does not run releases\/current/);
      assert.match(r.text, /install-service --force/);
      assert.doesNotMatch(r.text, /pmk gateway restart|pmk gateway activate/);
    });
  }

  it("the process runs current: no warning", () => {
    deployed("0.46.0-abcdef0");
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd", release: "0.46.0-abcdef0" });
    heartbeatNow();
    const r = buildStatusReport(Date.now());
    assert.match(r.text, /running release: 0\.46\.0-abcdef0/);
    assert.doesNotMatch(r.text, /pmk gateway activate/);
  });

  it("a process that does not report its release shows as unknown", () => {
    deployed("0.46.0-abcdef0");
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd" });
    heartbeatNow();
    const r = buildStatusReport(Date.now());
    assert.equal(r.data.release.running, "unknown");
    assert.match(r.text, /not reported/);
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

describe("gateway stop", () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-stop-")); process.env.HOME = tmp; });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.env.HOME = ORIG_HOME; });

  function deps(over: Partial<OpsDeps> = {}): OpsDeps & { calls: string[][] } {
    const calls: string[][] = [];
    return { calls, execFile: (f, a) => { calls.push([f, ...a]); }, kill: () => {}, sleep: async () => {}, loaded: () => false, ...over };
  }

  it("not running, not installed → message, no launchctl/kill", async () => {
    const d = deps();
    const out = await stopCmdImpl(d);
    assert.match(out, /not running/);
    assert.equal(d.calls.length, 0);
  });

  it("loaded launchd service → launchctl bootout argv", async () => {
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd", serviceLabel: "com.pmk.gateway" });
    const d = deps();
    await stopCmdImpl(d);
    assert.deepEqual(d.calls[0], ["launchctl", "bootout", `gui/${process.getuid!()}/com.pmk.gateway`]);
  });

  it("standalone live → SIGTERM then poll to exit", async () => {
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: null });
    let alive = true;
    const d = deps({ kill: (p, sig) => { if (sig === "SIGTERM") { alive = false; } else if (!alive) throw new Error("dead"); } });
    const out = await stopCmdImpl(d);
    assert.match(out, /stopped/i);
  });
});

describe("gateway restart", () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-restart-")); process.env.HOME = tmp; });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.env.HOME = ORIG_HOME; });

  function base(over: Partial<RestartDeps> & { calls?: string[][] } = {}): RestartDeps & { calls: string[][] } {
    const calls = over.calls ?? [];
    return {
      calls,
      execFile: (f, a) => calls.push([f, ...a]),
      kill: () => {}, sleep: async () => {},
      loaded: () => false,
      spawnDetached: () => 999,
      readReady: () => undefined,
      ...over,
    } as RestartDeps & { calls: string[][] };
  }

  it("plist installed but NOT loaded → launchctl bootstrap (not kickstart)", async () => {
    fs.mkdirSync(path.join(tmp, "Library", "LaunchAgents"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "Library", "LaunchAgents", "com.pmk.gateway.plist"), "<plist/>");
    const d = base({ loaded: () => false });
    await restartCmdImpl(d);
    assert.equal(d.calls[0][1], "bootstrap");
  });

  it("loaded service → kickstart -k targets SERVICE_LABEL when no custom label", async () => {
    const d = base({ loaded: () => true });
    await restartCmdImpl(d);
    assert.deepEqual(d.calls[0].slice(1, 3), ["kickstart", "-k"]);
    assert.match(d.calls[0][3], /com\.pmk\.gateway/);
  });

  it("loaded service with custom serviceLabel → kickstart targets custom label", async () => {
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: "launchd", serviceLabel: "com.myorg.pmk" });
    const d = base({ loaded: () => true });
    await restartCmdImpl(d);
    assert.deepEqual(d.calls[0].slice(1, 3), ["kickstart", "-k"]);
    assert.match(d.calls[0][3], /com\.myorg\.pmk/);
  });

  it("standalone → detached spawn; success ONLY on phase ready", async () => {
    writeRunState({ pid: process.pid, startedAt: 1, phase: "ready", supervised: null });
    let spawned = false; let polls = 0;
    const out = await restartCmdImpl(base({
      kill: () => { throw new Error("dead"); }, // already gone after SIGTERM
      loaded: () => false,
      spawnDetached: () => { spawned = true; return 777; },
      readReady: () => (++polls >= 2 ? { pid: 777, phase: "ready" } : { pid: 777, phase: "starting" }),
    }));
    assert.equal(spawned, true);
    assert.match(out, /restarted/i);
  });

  it("standalone start never reaches ready → failure message", async () => {
    const out = await restartCmdImpl(base({
      loaded: () => false,
      spawnDetached: () => 777,
      readReady: () => ({ pid: 777, phase: "starting" }), // never ready
    }));
    assert.match(out, /may have failed/i);
  });
});
