import type { ServiceDeps } from "../../src/gateway/service-control/execute";
import type { PsResult, RunStateRead } from "../../src/gateway/service-control/observe";
import type { PrintResult } from "../../src/gateway/service-control/launchctl";
import type { GatewayRunState } from "../../src/gateway/service-control/run-state";

/**
 * A launchd, a process table and runtime.json on one fake clock. Every call
 * first advances the world to `now`, so time only moves through sleep() and
 * slow launchctl calls, never by counting iterations.
 */

export const PLIST = "/home/x/Library/LaunchAgents/com.pmk.gateway.plist";
export const OTHER_PLIST = "/home/other/Library/LaunchAgents/com.pmk.gateway.plist";
export const CURRENT_ENTRY = "/home/x/.pmk/releases/current/packages/cli/dist/index.js";
const NODE = "/usr/local/bin/node";
/** A process starts this long after the call that started it. */
const LAUNCH_MS = 7;

interface FakeProc {
  pid: number;
  startMs: number;
  command: string;
  supervised: "launchd" | null;
  release?: string;
  /** The startedAt it writes; later than startMs for a build that stamps late. */
  stampedAt: number;
  /** When it writes runtime.json ("starting"); Infinity: never. */
  writesAt: number;
  readyAt: number;
  exitAt: number;
}

type FakeJob =
  | { state: "absent" }
  | {
      state: "loaded";
      path: string;
      args: string[];
      pid?: number;
      /** launchd starts a process for the job at this time. */
      startAt?: number;
      /** kickstart -k: start a new process once this pid exits. */
      restartAfter?: number;
      /** bootout: the job disappears at this time (set once its process exited). */
      unloadAt?: number;
      unloading?: boolean;
    };

/** How a launchctl subcommand misbehaves. */
export type CallFault = "error" | "timeout-landed" | "timeout";

export interface FakeOptions {
  /** How long a process takes to exit after SIGTERM (launchd's ExitTimeOut caps it). */
  exitMs: number;
  /** How long launchd keeps listing a job after its process exited. */
  unloadMs: number;
  /** From process start to phase "ready"; Infinity: never ready. */
  readyMs: number;
  /** From process start to its first runtime.json write. */
  writeMs: number;
  /** launchd starts a process for the job; false: the job sits loaded with no pid (throttled). */
  jobStartsProcess: boolean;
  /** A started process takes over the pid of the one it replaced. */
  reusePid: boolean;
  /** A process that exits leaves runtime.json behind (crash) instead of removing it. */
  leavesRecord: boolean;
  /** bootout drops the job after unloadMs whether or not its process has exited. */
  unloadsBeforeExit: boolean;
  /** A process removes runtime.json when signalled, before it has exited. */
  removesRecordEarly: boolean;
  /** The release new processes report. */
  release?: string;
  /**
   * New processes stamp startedAt this long after their start, as builds
   * before the service-control commands did; they write runtime.json and
   * become ready no earlier than that.
   */
  stampLateMs: number;
  faults: Partial<Record<string, CallFault>>;
  /** print answers "failed" (timeout) at these times or always. */
  printFails: boolean;
  psFails: boolean;
  /** bootstrap keeps failing with Input/output error this long after print stopped listing the job. */
  bootstrapRefusedMs: number;
  spawnFails: boolean;
}

const DEFAULTS: FakeOptions = {
  exitMs: 3_000, unloadMs: 1_000, readyMs: 2_000, writeMs: 200,
  jobStartsProcess: true, reusePid: false, leavesRecord: false, stampLateMs: 0,
  faults: {}, printFails: false, psFails: false, bootstrapRefusedMs: 0, spawnFails: false, removesRecordEarly: false, unloadsBeforeExit: false,
};

export class FakeLaunchd {
  t = Date.UTC(2026, 11, 6, 12, 0, 0);
  readonly o: FakeOptions;
  job: FakeJob = { state: "absent" };
  procs = new Map<number, FakeProc>();
  runtime: GatewayRunState | "bad" | undefined;
  plist = true;
  readonly calls: string[][] = [];
  readonly kills: number[] = [];
  readonly spawns: number[] = [];
  readonly said: string[] = [];
  /** The next process started takes this pid (a pid the OS reused). */
  pidNext?: number;
  private nextPid = 400;
  private absentSince = -Infinity;

  constructor(o: Partial<FakeOptions> = {}) {
    this.o = { ...DEFAULTS, ...o, faults: { ...o.faults } };
  }

  // ---- setup -------------------------------------------------------------

  private newPid(replacing?: number): number {
    if (this.pidNext !== undefined) {
      const pid = this.pidNext;
      this.pidNext = undefined;
      return pid;
    }
    if (this.o.reusePid && replacing !== undefined) return replacing;
    this.nextPid += 7;
    return this.nextPid;
  }

  private startProc(supervised: "launchd" | null, at: number, replacing?: number): FakeProc {
    const stampedAt = at + this.o.stampLateMs;
    const p: FakeProc = {
      pid: this.newPid(replacing), startMs: at, stampedAt, supervised, release: this.o.release,
      command: `${NODE} ${CURRENT_ENTRY} gateway start`,
      writesAt: Math.max(at + this.o.writeMs, stampedAt), readyAt: Math.max(at + this.o.readyMs, stampedAt), exitAt: Infinity,
    };
    this.procs.set(p.pid, p);
    return p;
  }

  /** A loaded job (ours unless `path` says otherwise) running a ready process. */
  launchdRunning(o: { release?: string; path?: string; args?: string[] } = {}): FakeProc {
    const p = this.startProc("launchd", this.t - 3_600_000);
    p.release = o.release ?? this.o.release;
    this.job = { state: "loaded", path: o.path ?? PLIST, args: o.args ?? [NODE, CURRENT_ENTRY, "gateway", "start"], pid: p.pid };
    this.record(p, "ready");
    return p;
  }

  /**
   * launchd's process for our job started `agoMs` ago and has not written
   * runtime.json yet; it stamps startedAt `stampLateMs` after its start and
   * is ready 1 s after that.
   */
  launchdStarting(o: { agoMs: number; stampLateMs: number }): FakeProc {
    const p = this.startProc("launchd", this.t - o.agoMs);
    p.stampedAt = p.startMs + o.stampLateMs;
    p.writesAt = p.stampedAt;
    p.readyAt = p.stampedAt + 1_000;
    this.job = { state: "loaded", path: PLIST, args: [NODE, CURRENT_ENTRY, "gateway", "start"], pid: p.pid };
    return p;
  }

  /** launchd dropped the job a moment ago; bootstrap may still be refused (bootstrapRefusedMs). */
  justUnloaded(): void {
    this.job = { state: "absent" };
    this.absentSince = this.t;
  }

  standaloneRunning(o: { release?: string } = {}): FakeProc {
    const p = this.startProc(null, this.t - 3_600_000);
    p.release = o.release ?? this.o.release;
    this.record(p, "ready");
    return p;
  }

  /** A supervised process still exiting after launchd dropped its job. */
  launchdExiting(): FakeProc {
    const p = this.startProc("launchd", this.t - 3_600_000);
    p.exitAt = this.t + this.o.exitMs;
    this.record(p, "ready");
    return p;
  }

  record(p: FakeProc, phase: GatewayRunState["phase"]): void {
    p.writesAt = Infinity;
    this.runtime = { pid: p.pid, startedAt: p.stampedAt, phase, supervised: p.supervised, ...(p.release ? { release: p.release } : {}) };
  }

  // ---- the world advancing -------------------------------------------------

  private advance(): void {
    const job = this.job;
    for (const p of [...this.procs.values()].sort((x, y) => x.exitAt - y.exitAt)) {
      if (p.exitAt > this.t) continue;
      this.procs.delete(p.pid);
      if (this.runtime !== "bad" && this.runtime?.pid === p.pid && !this.o.leavesRecord) this.runtime = undefined;
      if (job.state === "loaded" && job.pid === p.pid) {
        job.pid = undefined;
        if (job.unloading) job.unloadAt ??= p.exitAt + this.o.unloadMs;
        else if (job.restartAfter === p.pid) job.startAt = p.exitAt + LAUNCH_MS;
      }
    }
    if (job.state === "loaded") {
      if (job.unloading && job.unloadAt !== undefined && job.unloadAt <= this.t) {
        this.job = { state: "absent" };
        this.absentSince = job.unloadAt;
      } else if (!job.unloading && job.pid === undefined && job.startAt !== undefined && job.startAt <= this.t && this.o.jobStartsProcess) {
        const p = this.startProc("launchd", job.startAt, job.restartAfter);
        job.pid = p.pid;
        job.startAt = undefined;
        job.restartAfter = undefined;
      }
    }
    for (const p of this.procs.values()) {
      const named = this.runtime !== "bad" && this.runtime?.pid === p.pid && this.runtime.startedAt === p.stampedAt;
      if (p.writesAt <= this.t && !named) {
        this.record(p, p.readyAt <= this.t ? "ready" : "starting");
      } else if (named && p.readyAt <= this.t) {
        this.record(p, "ready");
      }
    }
  }

  // ---- ServiceDeps ---------------------------------------------------------

  private slow(fault: CallFault | undefined): void {
    if (fault === "timeout" || fault === "timeout-landed") this.t += 30_000;
  }

  private launchctl(args: readonly string[]): void {
    this.advance();
    this.calls.push([...args]);
    const sub = args[0];
    const fault = this.o.faults[sub];
    if (fault === "error") throw new Error(`launchctl ${sub}: injected error`);
    if (fault === "timeout") { this.slow(fault); throw new Error(`launchctl ${sub} timed out`); }
    this.apply(args);
    if (fault === "timeout-landed") { this.slow(fault); this.advance(); throw new Error(`launchctl ${sub} timed out`); }
  }

  private apply(args: readonly string[]): void {
    const job = this.job;
    switch (args[0]) {
      case "enable":
        return;
      case "bootout":
        if (job.state === "absent") throw new Error("Boot-out failed: 3: No such process");
        job.unloading = true;
        job.startAt = undefined;
        if (job.pid !== undefined) this.term(job.pid);
        if (job.pid === undefined || this.o.unloadsBeforeExit) job.unloadAt = this.t + this.o.unloadMs;
        return;
      case "bootstrap":
        if (job.state === "loaded") {
          throw new Error(job.unloading ? "Bootstrap failed: 5: Input/output error" : "Bootstrap failed: 37: Operation already in progress");
        }
        if (this.t < this.absentSince + this.o.bootstrapRefusedMs) throw new Error("Bootstrap failed: 5: Input/output error");
        this.job = { state: "loaded", path: args[2], args: [NODE, CURRENT_ENTRY, "gateway", "start"], startAt: this.t + LAUNCH_MS };
        return;
      case "kickstart":
        if (job.state === "absent" || job.unloading) throw new Error("Could not find service");
        if (job.pid !== undefined) {
          job.restartAfter = job.pid;
          this.term(job.pid);
        } else {
          job.startAt = this.t + LAUNCH_MS;
        }
        return;
      default:
        throw new Error(`fake launchd does not know ${args[0]}`);
    }
  }

  private term(pid: number): void {
    const p = this.procs.get(pid);
    if (p) p.exitAt = Math.min(p.exitAt, this.t + this.o.exitMs);
    if (p && this.o.removesRecordEarly && this.runtime !== "bad" && this.runtime?.pid === pid) this.runtime = undefined;
  }

  deps(): ServiceDeps {
    return {
      uid: 501,
      label: "com.pmk.gateway",
      plistPath: PLIST,
      print: (): PrintResult => {
        this.advance();
        if (this.o.printFails) return { kind: "failed", reason: "launchctl print did not return within 5s" };
        const job = this.job;
        if (job.state === "absent") return { kind: "not-listed" };
        return { kind: "printed", text: printText(job.path, job.args, job.pid) };
      },
      ps: (pid): PsResult => {
        this.advance();
        if (this.o.psFails) return { kind: "failed", reason: "ps timed out" };
        const p = this.procs.get(pid);
        if (!p) return { kind: "gone" };
        return { kind: "running", startMs: Math.floor(p.startMs / 1000) * 1000, command: p.command };
      },
      readRunState: (): RunStateRead => {
        this.advance();
        if (this.runtime === "bad") return { kind: "bad", reason: "is not valid JSON" };
        return this.runtime ? { kind: "ok", state: { ...this.runtime } } : { kind: "missing" };
      },
      plistExists: () => this.plist,
      removePlist: () => { this.plist = false; },
      launchctl: (args) => this.launchctl(args),
      kill: (pid) => {
        this.advance();
        this.kills.push(pid);
        if (!this.procs.has(pid)) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        this.term(pid);
      },
      spawn: () => {
        this.advance();
        if (this.o.spawnFails) throw new Error("spawn EACCES");
        const p = this.startProc(null, this.t + LAUNCH_MS);
        this.spawns.push(p.pid);
        return p.pid;
      },
      now: () => this.t,
      sleep: async (ms) => { this.t += ms; },
      say: (line) => { this.said.push(line); },
    };
  }

  /** launchd mutations made, in order (enable excluded: it changes only the override). */
  changes(): string[] {
    return this.calls.map((c) => c[0]).filter((s) => s !== "enable");
  }
}

export function printText(path: string, args: readonly string[], pid?: number): string {
  return [
    "gui/501/com.pmk.gateway = {",
    "\tactive count = 1",
    `\tpath = ${path}`,
    `\tstate = ${pid === undefined ? "waiting" : "running"}`,
    "",
    "\tprogram = /usr/local/bin/node",
    "\targuments = {",
    ...args.map((a) => `\t\t${a}`),
    "\t}",
    "",
    ...(pid === undefined ? [] : [`\tpid = ${pid}`]),
    "\tenvironment = {",
    "\t\tPMK_SERVICE => launchd",
    "\t}",
    "\texit timeout = 60",
    "}",
  ].join("\n");
}
