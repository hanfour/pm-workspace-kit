import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import {
  LAUNCHD_READY_WAIT_MS,
  SPAWN_READY_WAIT_MS,
  STANDALONE_EXIT_WAIT_MS,
  UNLOAD_WAIT_MS,
  loadService,
  restartService,
  stopService,
  uninstallService,
} from "../src/gateway/service-control/execute";
import { FakeLaunchd, OTHER_PLIST, PLIST } from "./helpers/fake-launchd";

const text = (r: { lines: string[] }) => r.lines.join("\n");

/** Deps whose second `launchctl print` (the re-read right before a launchd change) first runs `meanwhile`. */
function changesBeforeTheCall(w: FakeLaunchd, meanwhile: () => void) {
  const deps = w.deps();
  const print = deps.print;
  let n = 0;
  deps.print = () => {
    n += 1;
    if (n === 2) meanwhile();
    return print();
  };
  return deps;
}

describe("stop", () => {
  it("Job loaded, ours: one bootout, waits until the job is gone and the process exited: stopped (0)", async () => {
    const w = new FakeLaunchd({ exitMs: 20_000, unloadMs: 2_000 });
    const p = w.launchdRunning();
    const start = w.t;
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopped");
    assert.equal(r.exitCode, 0);
    assert.deepEqual(w.changes(), ["bootout"]);
    assert.equal(w.procs.has(p.pid), false);
    assert.equal(w.job.state, "absent");
    assert.ok(w.t - start >= 22_000 && w.t - start < UNLOAD_WAIT_MS);
  });

  it("runtime.json removed while the process still drains: waits for the process observed before the bootout", async () => {
    const w = new FakeLaunchd({ exitMs: 30_000, removesRecordEarly: true, unloadsBeforeExit: true });
    const p = w.launchdRunning();
    const start = w.t;
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopped");
    assert.equal(w.procs.has(p.pid), false);
    assert.ok(w.t - start >= 30_000);
  });

  it("runtime.json missing while launchd lists a pid: waits until that pid no longer runs the gateway", async () => {
    const w = new FakeLaunchd({ exitMs: 20_000, unloadsBeforeExit: true });
    const p = w.launchdRunning();
    w.runtime = undefined;
    const start = w.t;
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopped");
    assert.equal(w.procs.has(p.pid), false);
    assert.ok(w.t - start >= 20_000);
  });

  it("runtime.json missing and launchd's process never exits: stopping (1), naming its pid", async () => {
    const w = new FakeLaunchd({ exitMs: 200_000, unloadsBeforeExit: true });
    const p = w.launchdRunning();
    w.runtime = undefined;
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopping");
    assert.match(text(r), new RegExp(`pid ${p.pid}`));
  });

  it("launchd restarted the job between the first look and the re-read, runtime.json missing: waits for the restarted pid too", async () => {
    const w = new FakeLaunchd({ exitMs: 20_000, unloadsBeforeExit: true, writeMs: Infinity });
    const first = w.launchdRunning();
    w.runtime = undefined;
    let second: number | undefined;
    const deps = changesBeforeTheCall(w, () => {
      w.procs.delete(first.pid);
      second = w.launchdStarting({ agoMs: 0, stampLateMs: Infinity }).pid;
    });
    const start = w.t;
    const r = await stopService(deps);
    assert.notEqual(second, undefined);
    assert.equal(r.outcome, "stopped");
    assert.equal(w.procs.has(second ?? -1), false, "stopped only after the restarted process exited");
    assert.ok(w.t - start >= 20_000);
  });

  it("a job loaded with no pid (throttled) unloads: stopped", async () => {
    const w = new FakeLaunchd({ jobStartsProcess: false });
    w.launchdRunning();
    w.procs.clear();
    w.runtime = undefined;
    w.job = { state: "loaded", path: w.deps().plistPath, args: ["node", "e"] };
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopped");
  });

  it("not both true at the deadline: stopping (1), measured on the clock", async () => {
    const w = new FakeLaunchd({ exitMs: 200_000 });
    w.launchdRunning();
    const start = w.t;
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopping");
    assert.equal(r.exitCode, 1);
    assert.equal(w.t - start, UNLOAD_WAIT_MS);
    assert.match(text(r), /pmk gateway status/);
    assert.deepEqual(w.changes(), ["bootout"]);
  });

  it("bootout failed and launchd still lists the job: failed (1), nothing else done", async () => {
    const w = new FakeLaunchd({ faults: { bootout: "error" } });
    w.launchdRunning();
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "failed");
    assert.equal(r.exitCode, 1);
    assert.deepEqual(w.changes(), ["bootout"]);
    assert.match(text(r), /injected error/);
  });

  it("bootout timed out but landed: the observation decides, stopped", async () => {
    const w = new FakeLaunchd({ faults: { bootout: "timeout-landed" } });
    w.launchdRunning();
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopped");
    assert.deepEqual(w.changes(), ["bootout"]);
  });

  it("Job gone but a standalone gateway still runs: standalone-running (1)", async () => {
    const w = new FakeLaunchd({ jobStartsProcess: false });
    w.launchdRunning();
    w.procs.clear();
    w.job = { state: "loaded", path: w.deps().plistPath, args: ["node", "e"] };
    const s = w.standaloneRunning();
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "standalone-running");
    assert.equal(r.exitCode, 1);
    assert.match(text(r), new RegExp(`pid ${s.pid}`));
    assert.deepEqual(w.kills, []);
  });

  it("Job absent, a launchd gateway still exiting: stopping (1), nothing changed", async () => {
    const w = new FakeLaunchd();
    w.launchdExiting();
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopping");
    assert.deepEqual(w.calls, []);
    assert.deepEqual(w.kills, []);
  });

  it("standalone: SIGTERM once, waits for the exit: stopped (0)", async () => {
    const w = new FakeLaunchd({ exitMs: 90_000 });
    const p = w.standaloneRunning();
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "stopped");
    assert.deepEqual(w.kills, [p.pid]);
    assert.deepEqual(w.calls, []);
  });

  it("standalone that does not exit within 95 s: still-running (1)", async () => {
    const w = new FakeLaunchd({ exitMs: Infinity });
    w.standaloneRunning();
    const start = w.t;
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "still-running");
    assert.equal(r.exitCode, 1);
    assert.equal(w.t - start, STANDALONE_EXIT_WAIT_MS);
  });

  it("nothing runs: not-running (0)", async () => {
    const r = await stopService(new FakeLaunchd().deps());
    assert.equal(r.outcome, "not-running");
    assert.equal(r.exitCode, 0);
  });

  it("a reused pid (another program now holds it) is never signalled: not-running", async () => {
    const w = new FakeLaunchd();
    const p = w.standaloneRunning();
    p.command = "/usr/bin/vim notes.txt";
    const r = await stopService(w.deps());
    assert.equal(r.outcome, "not-running");
    assert.deepEqual(w.kills, []);
  });

  it("refuses without acting: Job unknown, Job foreign, Proc unknown", async () => {
    const unknown = new FakeLaunchd({ printFails: true });
    unknown.launchdRunning();
    const foreign = new FakeLaunchd();
    foreign.launchdRunning({ path: OTHER_PLIST });
    const badRecord = new FakeLaunchd();
    badRecord.runtime = "bad";
    for (const [w, outcome] of [[unknown, "unknown"], [foreign, "foreign-job"], [badRecord, "unknown"]] as const) {
      const r = await stopService(w.deps());
      assert.equal(r.outcome, outcome);
      assert.equal(r.exitCode, 1);
      assert.deepEqual(w.calls, []);
      assert.deepEqual(w.kills, []);
      assert.match(text(r), /nothing was changed/);
    }
  });
});

describe("restart", () => {
  it("the loaded definition starts a program that is gone: refused, the running gateway is left alone (1)", async () => {
    const w = new FakeLaunchd({ release: "0.47.0-aaaaaaa" });
    w.launchdRunning();
    const r = await restartService({ ...w.deps(), canRun: () => false });
    assert.equal(r.outcome, "stale-definition");
    assert.equal(r.exitCode, 1);
    assert.deepEqual(w.changes(), []);
    assert.match(text(r), /Nothing was changed/);
    assert.match(text(r), /reload the LaunchAgent/);
    assert.match(text(r), /launchctl bootout[\s\S]*launchctl bootstrap/);
  });

  it("Job loaded, ours: one kickstart -k; a different process reports ready: restarted (0)", async () => {
    const w = new FakeLaunchd({ release: "0.47.0-aaaaaaa" });
    const old = w.launchdRunning();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "restarted");
    assert.equal(r.exitCode, 0);
    assert.deepEqual(w.changes(), ["kickstart"]);
    assert.notEqual(r.ready?.pid, old.pid);
    assert.equal(r.ready?.release, "0.47.0-aaaaaaa");
  });

  it("a full 60 s drain plus startup still counts (ready 85 s after the kick)", async () => {
    const w = new FakeLaunchd({ exitMs: 60_000, readyMs: 25_000 });
    w.launchdRunning();
    const start = w.t;
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "restarted");
    assert.ok(w.t - start >= 85_000 && w.t - start <= LAUNCHD_READY_WAIT_MS);
  });

  it("kickstart errored: still waits; the old process still running and ready is said: not-ready (1)", async () => {
    const w = new FakeLaunchd({ faults: { kickstart: "error" } });
    const old = w.launchdRunning();
    const start = w.t;
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "not-ready");
    assert.equal(r.exitCode, 1);
    assert.equal(w.t - start, LAUNCHD_READY_WAIT_MS);
    assert.match(text(r), new RegExp(`old process \\(pid ${old.pid}\\) is still running and ready`));
  });

  it("kickstart timed out but landed: the wait finds the new process: restarted", async () => {
    const w = new FakeLaunchd({ faults: { kickstart: "timeout-landed" } });
    w.launchdRunning();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "restarted");
    assert.match(text(r), /reported an error/);
  });

  it("the new process never reports ready: not-ready, and the old process has exited", async () => {
    const w = new FakeLaunchd({ readyMs: Infinity });
    w.launchdRunning();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "not-ready");
    assert.match(text(r), /has exited/);
  });

  it("launchd lists the job but runs no process: not-ready", async () => {
    const w = new FakeLaunchd({ jobStartsProcess: false });
    w.launchdRunning();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "not-ready");
  });

  it("a stale ready record from the earlier process, its pid reused, is not readiness", async () => {
    const w = new FakeLaunchd({ reusePid: true, leavesRecord: true, writeMs: Infinity });
    const old = w.launchdRunning();
    const r = await restartService(w.deps());
    assert.equal(w.job.state === "loaded" ? w.job.pid : undefined, old.pid, "the new process has the old pid");
    assert.equal(w.runtime !== "bad" && w.runtime?.phase, "ready");
    assert.equal(r.outcome, "not-ready");
  });

  it("a ready process that started earlier in the same second as the kickstart, which did nothing, is not readiness", async () => {
    const w = new FakeLaunchd({ faults: { kickstart: "error" } });
    w.t += 500;
    const old = w.launchdRunning();
    old.startMs = old.stampedAt = w.t - 300;
    w.record(old, "ready");
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "not-ready");
    assert.match(text(r), new RegExp(`old process \\(pid ${old.pid}\\) is still running and ready`));
  });

  it("a kickstart that did nothing, while launchd's process (started 5 s before) stamps startedAt 12 s late and then reports ready: not-ready", async () => {
    const w = new FakeLaunchd({ faults: { kickstart: "error" } });
    const old = w.launchdStarting({ agoMs: 5_000, stampLateMs: 12_000 });
    const r = await restartService(w.deps());
    assert.equal(w.runtime !== "bad" && w.runtime?.phase, "ready");
    assert.equal(w.runtime !== "bad" && w.runtime?.pid, old.pid);
    assert.equal(r.outcome, "not-ready");
  });

  it("the new process is a build that stamps startedAt 20 s late: restarted once it reports ready", async () => {
    const w = new FakeLaunchd({ stampLateMs: 20_000, readyMs: 22_000 });
    const old = w.launchdRunning();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "restarted");
    assert.notEqual(r.ready?.pid, old.pid);
  });

  it("a ready record left by a dead process whose pid the new process reuses is not readiness until the new process writes its own", async () => {
    const w = new FakeLaunchd({ stampLateMs: 20_000, readyMs: 25_000 });
    const dead = w.launchdRunning();
    w.procs.delete(dead.pid);
    w.job = { state: "loaded", path: PLIST, args: ["node", "e"] };
    w.pidNext = dead.pid;
    const start = w.t;
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "restarted");
    assert.equal(r.ready?.pid, dead.pid);
    assert.ok((r.ready?.startedAt ?? 0) > dead.startMs, "the record is the new process's");
    assert.ok(w.t - start >= 25_000, "not before the new process wrote its own record");
  });

  it("Job absent, launchd still unloading the gateway: stopping (1), nothing changed", async () => {
    const w = new FakeLaunchd();
    w.launchdExiting();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "stopping");
    assert.deepEqual(w.calls, []);
    assert.deepEqual(w.spawns, []);
  });

  it("Job absent, Plist ours, a standalone gateway runs: standalone-running (1), no second bot", async () => {
    const w = new FakeLaunchd();
    w.standaloneRunning();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "standalone-running");
    assert.deepEqual(w.calls, []);
    assert.deepEqual(w.kills, []);
    assert.deepEqual(w.spawns, []);
  });

  it("Job absent, Plist ours, nothing runs: one bootstrap, waits for ready: restarted", async () => {
    const w = new FakeLaunchd();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "restarted");
    assert.deepEqual(w.changes(), ["bootstrap"]);
    assert.equal(r.ready?.supervised, "launchd");
  });

  it("bootstrap refused while launchd still unloads, Job still absent: failed (1), one call", async () => {
    const w = new FakeLaunchd({ bootstrapRefusedMs: 5_000 });
    w.justUnloaded();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "failed");
    assert.equal(r.exitCode, 1);
    assert.deepEqual(w.changes(), ["bootstrap"]);
    assert.match(text(r), /Input\/output error/);
    assert.match(text(r), /pmk gateway restart/);
  });

  it("bootstrap timed out without landing: failed", async () => {
    const w = new FakeLaunchd({ faults: { bootstrap: "timeout" } });
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "failed");
  });

  it("bootstrap reported an error but launchd lists the job: the wait continues: restarted", async () => {
    const w = new FakeLaunchd({ faults: { bootstrap: "timeout-landed" } });
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "restarted");
    assert.deepEqual(w.changes(), ["bootstrap"]);
  });

  it("bootstrapped but never ready: not-ready", async () => {
    const w = new FakeLaunchd({ readyMs: Infinity });
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "not-ready");
  });

  it("Job absent, Plist none, standalone: says how to restart if interrupted, SIGTERM, waits, only then spawns", async () => {
    const w = new FakeLaunchd({ exitMs: 90_000 });
    w.plist = false;
    const old = w.standaloneRunning();
    let killedAtSay = -1;
    const deps = w.deps();
    const say = deps.say;
    deps.say = (l) => { killedAtSay = w.kills.length; say(l); };
    let aliveAtSpawn: boolean | undefined;
    const spawn = deps.spawn;
    deps.spawn = () => { aliveAtSpawn = w.procs.has(old.pid); return spawn(); };
    const r = await restartService(deps);
    assert.equal(r.outcome, "restarted");
    assert.equal(killedAtSay, 0, "the interrupt hint is printed before SIGTERM");
    assert.match(w.said.join("\n"), /pmk gateway start/);
    assert.deepEqual(w.kills, [old.pid]);
    assert.equal(aliveAtSpawn, false, "spawned only after the old process was gone");
    assert.equal(w.spawns.length, 1);
    assert.equal(r.ready?.pid, w.spawns[0]);
    assert.deepEqual(w.calls, []);
  });

  it("standalone that does not exit: still-running (1), nothing spawned", async () => {
    const w = new FakeLaunchd({ exitMs: Infinity });
    w.plist = false;
    w.standaloneRunning();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "still-running");
    assert.deepEqual(w.spawns, []);
  });

  it("Job absent, Plist none, nothing runs: spawn, wait: restarted", async () => {
    const w = new FakeLaunchd();
    w.plist = false;
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "restarted");
    assert.equal(w.spawns.length, 1);
  });

  it("spawned process not ready within 30 s: not-ready", async () => {
    const w = new FakeLaunchd({ readyMs: 31_000 });
    w.plist = false;
    const start = w.t;
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "not-ready");
    assert.equal(w.t - start, SPAWN_READY_WAIT_MS);
  });

  it("spawn fails: not-ready with the error", async () => {
    const w = new FakeLaunchd({ spawnFails: true });
    w.plist = false;
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "not-ready");
    assert.match(text(r), /EACCES/);
  });

  it("refuses without acting: Job unknown, Job foreign, Proc unknown", async () => {
    const unknown = new FakeLaunchd({ printFails: true });
    const foreign = new FakeLaunchd();
    foreign.launchdRunning({ path: OTHER_PLIST });
    const badRecord = new FakeLaunchd();
    badRecord.runtime = "bad";
    for (const [w, outcome] of [[unknown, "unknown"], [foreign, "foreign-job"], [badRecord, "unknown"]] as const) {
      const r = await restartService(w.deps());
      assert.equal(r.outcome, outcome);
      assert.deepEqual(w.calls, []);
      assert.deepEqual(w.spawns, []);
    }
  });

  it("ps cannot answer: the process counts as unknown and nothing is done", async () => {
    const w = new FakeLaunchd({ psFails: true });
    w.plist = false;
    w.standaloneRunning();
    const r = await restartService(w.deps());
    assert.equal(r.outcome, "unknown");
    assert.deepEqual(w.kills, []);
    assert.deepEqual(w.spawns, []);
  });
});

describe("install-service --load (after the plist is written)", () => {
  it("absent, nothing runs: enable, then one bootstrap; loaded only from observation (0)", async () => {
    const w = new FakeLaunchd();
    const r = await loadService(w.deps());
    assert.equal(r.outcome, "loaded");
    assert.equal(r.exitCode, 0);
    assert.deepEqual(w.calls.map((c) => c[0]), ["enable", "bootstrap"]);
    assert.match(text(r), /pmk gateway status/);
  });

  it("bootstrap failed and Job still absent: written (1) with the hint", async () => {
    const w = new FakeLaunchd({ bootstrapRefusedMs: 5_000 });
    w.justUnloaded();
    const r = await loadService(w.deps());
    assert.equal(r.outcome, "written");
    assert.equal(r.exitCode, 1);
    assert.match(text(r), /pmk gateway restart/);
  });

  it("bootstrap reported an error but the job is listed: loaded", async () => {
    const w = new FakeLaunchd({ faults: { bootstrap: "timeout-landed" } });
    const r = await loadService(w.deps());
    assert.equal(r.outcome, "loaded");
  });

  const rows: [string, (w: FakeLaunchd) => void, 0 | 1, RegExp][] = [
    ["Job unknown: reload steps", (w) => { w.o.printFails = true; }, 1, /wait until `launchctl print/],
    ["loaded, ours: reload steps", (w) => { w.launchdRunning(); }, 0, /wait until `launchctl print/],
    ["loaded, foreign: no reload steps", (w) => { w.launchdRunning({ path: OTHER_PLIST }); }, 1, /another plist holds the label/],
    ["absent, a gateway runs: how to stop it", (w) => { w.standaloneRunning(); }, 1, /pmk gateway stop/],
    ["absent, a launchd gateway still exiting", (w) => { w.launchdExiting(); }, 1, /pmk gateway stop/],
    ["absent, Proc unknown", (w) => { w.runtime = "bad"; }, 1, /could not tell whether a gateway runs/],
  ];
  for (const [name, setup, code, said] of rows) {
    it(`${name}: written (${code}), launchd untouched`, async () => {
      const w = new FakeLaunchd();
      setup(w);
      const r = await loadService(w.deps());
      assert.equal(r.outcome, "written");
      assert.equal(r.exitCode, code);
      assert.deepEqual(w.calls, []);
      assert.match(text(r), said);
      if (name.includes("foreign")) assert.doesNotMatch(text(r), /bootout/);
    });
  }
});

describe("the job changed between the decision and the launchd call: changed (1), launchd untouched", () => {
  it("stop: the job is now loaded from another plist", async () => {
    const w = new FakeLaunchd();
    w.launchdRunning();
    const r = await stopService(changesBeforeTheCall(w, () => { w.job = { state: "loaded", path: OTHER_PLIST, args: ["node", "e"] }; }));
    assert.equal(r.outcome, "changed");
    assert.equal(r.exitCode, 1);
    assert.deepEqual(w.calls, []);
    assert.match(text(r), new RegExp(`loaded from ${OTHER_PLIST.replace(/\//g, "\\/")}`));
    assert.match(text(r), /nothing was changed/);
  });

  it("restart, kickstart: the job is no longer loaded", async () => {
    const w = new FakeLaunchd();
    w.launchdRunning();
    const r = await restartService(changesBeforeTheCall(w, () => { w.job = { state: "absent" }; }));
    assert.equal(r.outcome, "changed");
    assert.deepEqual(w.calls, []);
    assert.match(text(r), /not loaded/);
  });

  it("restart, bootstrap: the job is now loaded", async () => {
    const w = new FakeLaunchd();
    const r = await restartService(changesBeforeTheCall(w, () => { w.job = { state: "loaded", path: PLIST, args: ["node", "e"], pid: 999 }; }));
    assert.equal(r.outcome, "changed");
    assert.deepEqual(w.calls, []);
    assert.match(text(r), /pid 999/);
  });

  it("install --load: the job was loaded after enable, before bootstrap", async () => {
    const w = new FakeLaunchd();
    const r = await loadService(changesBeforeTheCall(w, () => { w.job = { state: "loaded", path: PLIST, args: ["node", "e"] }; }));
    assert.equal(r.outcome, "changed");
    assert.equal(r.exitCode, 1);
    assert.deepEqual(w.calls.map((c) => c[0]), ["enable"]);
  });

  it("uninstall: the job's print can no longer be read; the plist is kept", async () => {
    const w = new FakeLaunchd();
    w.launchdRunning();
    const r = await uninstallService(changesBeforeTheCall(w, () => { w.o.printFails = true; }));
    assert.equal(r.outcome, "changed");
    assert.deepEqual(w.calls, []);
    assert.equal(w.plist, true);
  });
});

describe("install-service --uninstall", () => {
  it("Job unknown: refuses, the plist stays", async () => {
    const w = new FakeLaunchd({ printFails: true });
    const r = await uninstallService(w.deps());
    assert.equal(r.outcome, "unknown");
    assert.equal(r.exitCode, 1);
    assert.equal(w.plist, true);
    assert.deepEqual(w.calls, []);
  });

  it("Job loaded, foreign: deletes only our plist, names the job left loaded (0)", async () => {
    const w = new FakeLaunchd();
    w.launchdRunning({ path: OTHER_PLIST });
    const r = await uninstallService(w.deps());
    assert.equal(r.outcome, "uninstalled");
    assert.equal(r.exitCode, 0);
    assert.equal(w.plist, false);
    assert.deepEqual(w.calls, []);
    assert.match(text(r), new RegExp(OTHER_PLIST.replace(/\//g, "\\/")));
  });

  it("Job loaded, ours: one bootout, waits, deletes: uninstalled (0)", async () => {
    const w = new FakeLaunchd();
    w.launchdRunning();
    const r = await uninstallService(w.deps());
    assert.equal(r.outcome, "uninstalled");
    assert.deepEqual(w.changes(), ["bootout"]);
    assert.equal(w.plist, false);
    assert.equal(w.procs.size, 0);
  });

  it("runtime.json missing while launchd lists a pid: uninstalled only after that process exited", async () => {
    const w = new FakeLaunchd({ exitMs: 20_000, unloadsBeforeExit: true });
    const p = w.launchdRunning();
    w.runtime = undefined;
    const r = await uninstallService(w.deps());
    assert.equal(r.outcome, "uninstalled");
    assert.equal(w.procs.has(p.pid), false);
  });

  it("not both at the deadline: plist deleted, stopping (1)", async () => {
    const w = new FakeLaunchd({ exitMs: 200_000 });
    w.launchdRunning();
    const r = await uninstallService(w.deps());
    assert.equal(r.outcome, "stopping");
    assert.equal(r.exitCode, 1);
    assert.equal(w.plist, false);
  });

  it("a standalone gateway still runs: plist deleted, standalone-running (1)", async () => {
    const w = new FakeLaunchd({ jobStartsProcess: false });
    w.job = { state: "loaded", path: w.deps().plistPath, args: ["node", "e"] };
    w.standaloneRunning();
    const r = await uninstallService(w.deps());
    assert.equal(r.outcome, "standalone-running");
    assert.equal(w.plist, false);
  });

  it("bootout failed, launchd still lists the job: failed (1), the plist is kept", async () => {
    const w = new FakeLaunchd({ faults: { bootout: "error" } });
    w.launchdRunning();
    const r = await uninstallService(w.deps());
    assert.equal(r.outcome, "failed");
    assert.equal(w.plist, true);
  });

  it("Job absent: deletes the plist (0)", async () => {
    const w = new FakeLaunchd();
    const r = await uninstallService(w.deps());
    assert.equal(r.outcome, "uninstalled");
    assert.equal(w.plist, false);
    assert.deepEqual(w.calls, []);
  });
});
