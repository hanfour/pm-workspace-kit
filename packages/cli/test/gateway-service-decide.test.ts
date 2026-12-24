import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import {
  decideInstallLoad,
  decideRestart,
  decideStop,
  decideUninstall,
} from "../src/gateway/service-control/decide";
import type { GatewayProc, Job, Observation, Plist, Proc } from "../src/gateway/service-control/observe";

const GW: GatewayProc = { kind: "gateway", pid: 70, startedAt: 1_000, psStartMs: 1_000, phase: "ready", supervised: "launchd" };

const JOBS: Record<string, Job> = {
  absent: { kind: "absent" },
  "loaded ours": { kind: "loaded", owner: "ours", path: "/p", args: ["node", "e"], pid: 70 },
  "loaded ours, no pid": { kind: "loaded", owner: "ours", path: "/p", args: ["node", "e"] },
  // The 2026-12-23 outage: launchd still held a definition naming a node that
  // had been removed. The running gateway was fine until a restart killed it.
  "loaded ours, program gone": { kind: "loaded", owner: "ours", path: "/p", args: ["/gone/node", "e"], pid: 70, missingProgram: "/gone/node" },
  "loaded ours, program gone, no pid": { kind: "loaded", owner: "ours", path: "/p", args: ["/gone/node", "e"], missingProgram: "/gone/node" },
  "loaded foreign": { kind: "loaded", owner: "foreign", path: "/other", args: ["node", "e"], pid: 90 },
  unknown: { kind: "unknown", reason: "print timed out" },
};
const PROCS: Record<string, Proc> = {
  none: { kind: "none" },
  "gateway launchd": GW,
  "gateway standalone": { ...GW, supervised: null },
  foreign: { kind: "foreign", pid: 70 },
  unknown: { kind: "unknown", reason: "is not valid JSON" },
};
const PLISTS: Plist[] = ["ours", "none"];

const combos: { name: string; o: Observation }[] = [];
for (const [j, job] of Object.entries(JOBS)) {
  for (const [p, proc] of Object.entries(PROCS)) {
    for (const plist of PLISTS) combos.push({ name: `Job ${j} × Proc ${p} × Plist ${plist}`, o: { job, proc, plist } });
  }
}

const loaded = (o: Observation) => o.job.kind === "loaded";
const foreignJob = (o: Observation) => o.job.kind === "loaded" && o.job.owner === "foreign";
const gw = (o: Observation) => (o.proc.kind === "gateway" ? o.proc : undefined);

/** The spec's tables, row by row, top to bottom; the first match decides. */
const SPEC = {
  stop(o: Observation): string {
    if (o.job.kind === "unknown") return "refuse unknown";
    if (foreignJob(o)) return "refuse foreign-job";
    if (loaded(o)) return "bootout";
    if (o.proc.kind === "unknown") return "refuse unknown";
    if (gw(o)?.supervised === "launchd") return "report stopping";
    if (gw(o)) return "sigterm";
    return "report not-running";
  },
  restart(o: Observation): string {
    if (o.job.kind === "unknown") return "refuse unknown";
    if (foreignJob(o)) return "refuse foreign-job";
    if (o.job.kind === "loaded" && o.job.missingProgram !== undefined) return "refuse stale-definition";
    if (o.job.kind === "loaded" && (o.job.pid !== undefined || o.proc.kind === "none" || o.proc.kind === "foreign")) return "kickstart";
    if (loaded(o) && gw(o)?.supervised === null) return "refuse standalone-running";
    if (loaded(o)) return "refuse unknown";
    if (o.proc.kind === "unknown") return "refuse unknown";
    if (gw(o)?.supervised === "launchd") return "refuse stopping";
    if (o.plist === "ours" && gw(o)) return "refuse standalone-running";
    if (o.plist === "ours") return "bootstrap";
    if (gw(o)) return "replace";
    return "spawn";
  },
  install(o: Observation): string {
    if (o.job.kind === "unknown") return "none job-unknown 1";
    if (loaded(o) && !foreignJob(o)) return "none loaded-ours 0";
    if (foreignJob(o)) return "none loaded-foreign 1";
    if (gw(o)) return "none gateway-runs 1";
    if (o.proc.kind === "unknown") return "none proc-unknown 1";
    return "bootstrap";
  },
  uninstall(o: Observation): string {
    if (o.job.kind === "unknown") return "refuse unknown";
    if (foreignJob(o)) return "delete foreign";
    if (loaded(o)) return "bootout-then-delete";
    return "delete";
  },
};

function show(a: { kind: string; outcome?: string; why?: string; exitCode?: number; foreignJob?: string }): string {
  if (a.kind === "refuse" || a.kind === "report") return `${a.kind} ${a.outcome}`;
  if (a.kind === "none") return `none ${a.why} ${a.exitCode}`;
  if (a.kind === "delete") return a.foreignJob ? "delete foreign" : "delete";
  return a.kind;
}

/** What an action does to the world. */
interface Effects {
  launchd: string[];
  signals: number[];
  spawns: number;
}

const EFFECTS: Record<string, (a: { proc?: GatewayProc }) => Effects> = {
  refuse: () => ({ launchd: [], signals: [], spawns: 0 }),
  report: () => ({ launchd: [], signals: [], spawns: 0 }),
  none: () => ({ launchd: [], signals: [], spawns: 0 }),
  delete: () => ({ launchd: [], signals: [], spawns: 0 }),
  bootout: () => ({ launchd: ["bootout"], signals: [], spawns: 0 }),
  "bootout-then-delete": () => ({ launchd: ["bootout"], signals: [], spawns: 0 }),
  kickstart: () => ({ launchd: ["kickstart"], signals: [], spawns: 0 }),
  bootstrap: () => ({ launchd: ["bootstrap"], signals: [], spawns: 0 }),
  sigterm: (a) => ({ launchd: [], signals: [a.proc!.pid], spawns: 0 }),
  replace: (a) => ({ launchd: [], signals: [a.proc!.pid], spawns: 1 }),
  spawn: () => ({ launchd: [], signals: [], spawns: 1 }),
};

const COMMANDS = {
  stop: decideStop,
  restart: decideRestart,
  install: decideInstallLoad,
  uninstall: decideUninstall,
} as const;

for (const [command, decide] of Object.entries(COMMANDS)) {
  describe(`${command}: every Job × Proc × Plist against the spec table`, () => {
    for (const { name, o } of combos) {
      it(name, () => {
        const a = decide(o);
        assert.equal(show(a), SPEC[command as keyof typeof SPEC](o));
      });
    }
  });

  describe(`${command}: the guarantees hold for every combination`, () => {
    for (const { name, o } of combos) {
      it(name, () => {
        const a = decide(o) as { kind: string; proc?: GatewayProc };
        const e = EFFECTS[a.kind](a);
        assert.ok(e.launchd.length <= 1, "at most one launchd change");
        if (e.spawns > 0) {
          assert.equal(o.job.kind, "absent", "spawn only with Job absent");
          assert.equal(o.plist, "none", "spawn only with Plist none");
          if (o.proc.kind === "gateway") assert.deepEqual(e.signals, [o.proc.pid], "the old gateway is stopped before a spawn");
        }
        if (e.launchd.includes("bootstrap")) {
          assert.ok(o.proc.kind === "none" || o.proc.kind === "foreign", "bootstrap only with Proc none");
        }
        if (o.job.kind === "unknown" || foreignJob(o)) {
          assert.deepEqual(e, { launchd: [], signals: [], spawns: 0 }, "never act on an unknown or foreign job");
        }
        if (o.proc.kind === "unknown") {
          assert.equal(e.signals.length + e.spawns, 0, "never signal or start beside an unknown process");
          assert.ok(!e.launchd.includes("bootstrap"), "never bootstrap beside an unknown process");
        }
        if (e.launchd.includes("kickstart") && o.job.kind === "loaded" && o.job.pid === undefined) {
          // launchd starts a process for a job without one: only safe when no other gateway is recorded.
          assert.ok(o.proc.kind === "none" || o.proc.kind === "foreign", "kickstart a pid-less job only with no other gateway");
        }
        for (const pid of e.signals) {
          assert.ok(o.proc.kind === "gateway" && o.proc.pid === pid, "only a confirmed gateway pid is signalled");
        }
      });
    }
  });
}
