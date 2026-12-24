import { SERVICE_EXIT_TIMEOUT_S, STANDALONE_STOP_WAIT_S } from "./run-state";
import { reloadSteps } from "./launchctl";
import {
  decideInstallLoad,
  decideRestart,
  decideStop,
  decideUninstall,
  type Refusal,
} from "./decide";
import { mayRunGateway, observe, observeJob, stillRuns, type GatewayProc, type Job, type Observation, type ObserveDeps } from "./observe";

export interface ServiceDeps extends ObserveDeps {
  uid: number;
  label: string;
  /** A launchctl subcommand that changes launchd. Throws on a non-zero exit or its 30 s timeout. */
  launchctl: (args: readonly string[]) => void;
  kill: (pid: number, signal: "SIGTERM") => void;
  /** Starts `gateway start` detached; returns the child pid. */
  spawn: () => number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Prints a line before the command finishes. */
  say: (line: string) => void;
  /** Deletes the plist; a missing file is not an error. */
  removePlist: () => void;
}

const S = 1_000;
const POLL_MS = S;
/** launchd unloads within ExitTimeOut after bootout. */
export const UNLOAD_WAIT_MS = (SERVICE_EXIT_TIMEOUT_S + 10) * S;
/** The old process may drain for the whole ExitTimeOut before the new one starts. */
export const LAUNCHD_READY_WAIT_MS = (SERVICE_EXIT_TIMEOUT_S + 30) * S;
export const STANDALONE_EXIT_WAIT_MS = STANDALONE_STOP_WAIT_S * S;
export const SPAWN_READY_WAIT_MS = 30 * S;

export interface Result<O extends string> {
  outcome: O;
  exitCode: 0 | 1;
  lines: string[];
}

/** The job was no longer what the decision assumed when its launchd call was due; nothing was changed. */
export type Changed = "changed";
export type StopOutcome =
  | "stopped" | "stopping" | "failed" | "standalone-running" | "still-running" | "not-running" | Changed | Refusal;
export type RestartOutcome =
  | "restarted" | "not-ready" | "failed" | "still-running" | "stopping" | "standalone-running" | "stale-definition" | Changed | Refusal;
export type InstallLoadOutcome = "loaded" | "written" | Changed;
export type UninstallOutcome = "uninstalled" | "stopping" | "standalone-running" | "failed" | "unknown" | Changed;

export interface RestartResult extends Result<RestartOutcome> {
  /** The process that reported ready, for `restarted`. */
  ready?: GatewayProc;
}

const SUCCESS: ReadonlySet<string> = new Set(["stopped", "not-running", "restarted", "loaded", "uninstalled"]);

function result<O extends string>(outcome: O, lines: string[], exitCode?: 0 | 1): Result<O> {
  return { outcome, exitCode: exitCode ?? (SUCCESS.has(outcome) ? 0 : 1), lines };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.split("\n").filter(Boolean).join(" ") : String(error);
}

/** Runs one launchctl change; returns the error text instead of throwing. */
function change(d: ServiceDeps, args: readonly string[]): string | undefined {
  try {
    d.launchctl(args);
    return undefined;
  } catch (error) {
    return errorText(error);
  }
}

function describeJob(job: Job): string {
  switch (job.kind) {
    case "absent": return "not loaded";
    case "unknown": return `unreadable (${job.reason})`;
    case "loaded": return `loaded from ${job.path}${job.pid === undefined ? " with no process" : ` (pid ${job.pid})`}`;
  }
}

type Recheck = { kind: "go"; job: Job } | { kind: "changed"; lines: string[] };

/**
 * Re-reads the job right before a launchd change. `changed` when it is no
 * longer what the decision assumed (our job loaded, or no job); otherwise the
 * job read, whose pid is the one launchd lists right before the change.
 */
function recheck(d: ServiceDeps, expect: "ours" | "absent", call: string, done = "nothing was changed"): Recheck {
  const job = observeJob(d);
  if (expect === "absent" ? job.kind === "absent" : job.kind === "loaded" && job.owner === "ours") return { kind: "go", job };
  return {
    kind: "changed",
    lines: [
      `launchd's ${d.label} changed before \`launchctl ${call}\`: it is now ${describeJob(job)}; ${done}.`,
      "Something else changed the service meanwhile. Check `pmk gateway status`, then run the command again.",
    ],
  };
}

const jobPid = (job: Job) => (job.kind === "loaded" ? job.pid : undefined);

/** Polls `check` on d.now() until it returns a value or the deadline passes. */
async function waitFor<T>(d: ServiceDeps, deadline: number, check: () => T | undefined): Promise<T | undefined> {
  for (;;) {
    const r = check();
    if (r !== undefined) return r;
    const left = deadline - d.now();
    if (left <= 0) return undefined;
    await d.sleep(Math.min(POLL_MS, left));
  }
}

const target = (d: ServiceDeps) => `gui/${d.uid}/${d.label}`;
const seconds = (ms: number) => `${Math.round(ms / S)} s`;
const pidOf = (p: GatewayProc) => `pid ${p.pid}`;

function refusalLines(d: ServiceDeps, o: Observation, outcome: Refusal): string[] {
  if (o.job.kind === "unknown") {
    return [
      `could not read launchd's state for ${d.label} (${o.job.reason}); nothing was changed.`,
      `Check \`launchctl print ${target(d)}\`, then run the command again.`,
    ];
  }
  if (outcome === "foreign-job" && o.job.kind === "loaded") {
    return [
      `launchd has ${d.label} loaded from ${o.job.path}, not from ${d.plistPath}; nothing was changed.`,
      "That job belongs to another install (another HOME, a test, a second checkout). Stop it from there.",
    ];
  }
  const reason = o.proc.kind === "unknown" ? o.proc.reason : "unreadable";
  return [
    `could not tell whether a gateway runs: runtime.json ${reason}; nothing was changed.`,
    "Check `pmk gateway status` and ~/.pmk/logs/gateway.err.log, then run the command again.",
  ];
}

/**
 * The process that reports ready because of a launchd action: launchd lists
 * a pid other than `before`, the one it listed right before the action (any
 * pid when it listed none). startedAt cannot tell before from after: builds
 * before the service-control commands stamp it 20 s and more late.
 */
function launchdReady(o: Observation, before: number | undefined): GatewayProc | undefined {
  const pid = jobPid(o.job);
  if (o.job.kind !== "loaded" || o.job.owner !== "ours" || pid === undefined || pid === before) return undefined;
  return readyAs(o, pid);
}

/** Proc.gateway already means runtime.json was written by the process now running its pid. */
function readyAs(o: Observation, pid: number): GatewayProc | undefined {
  const p = o.proc;
  return p.kind === "gateway" && p.pid === pid && p.phase === "ready" ? p : undefined;
}

type Unloaded = "stopped" | "stopping" | "failed" | "standalone-running" | Changed;

/**
 * bootout once, then wait until launchd no longer lists the job, the gateway
 * observed before the bootout has exited, and no pid launchd listed for the
 * job in any observation of this command still runs a gateway (launchd may
 * restart the job meanwhile, and runtime.json may be missing while it drains).
 */
async function bootoutAndWait(d: ServiceDeps, before: Observation): Promise<{ outcome: Unloaded; lines: string[] }> {
  const p0 = before.proc.kind === "gateway" ? before.proc : undefined;
  const listed = new Set<number>();
  const note = (job: Job) => {
    const pid = jobPid(job);
    if (pid !== undefined) listed.add(pid);
  };
  note(before.job);
  const checked = recheck(d, "ours", "bootout");
  if (checked.kind === "changed") return { outcome: "changed", lines: checked.lines };
  note(checked.job);
  const failed = change(d, ["bootout", target(d)]);
  if (failed !== undefined) {
    const job = observeJob(d);
    note(job);
    if (job.kind === "loaded") {
      return {
        outcome: "failed",
        lines: [`launchctl bootout ${target(d)} failed (${failed}) and launchd still lists the job; nothing else was changed.`],
      };
    }
  }
  const deadline = d.now() + UNLOAD_WAIT_MS;
  let last = before;
  let draining: number[] = [];
  const done = await waitFor<Unloaded>(d, deadline, () => {
    const o = observe(d);
    last = o;
    note(o.job);
    if (o.job.kind !== "absent") return undefined;
    if (o.proc.kind === "gateway" && o.proc.supervised === null) return "standalone-running";
    if (o.proc.kind === "gateway" || o.proc.kind === "unknown") return undefined;
    if (p0 && stillRuns(d, p0)) return undefined;
    draining = [...listed].filter((pid) => mayRunGateway(d, pid));
    return draining.length > 0 ? undefined : "stopped";
  });
  if (done === "stopped") return { outcome: done, lines: [`stopped: launchd no longer lists ${d.label} and no gateway runs.`] };
  if (done === "standalone-running" && last.proc.kind === "gateway") {
    return {
      outcome: done,
      lines: [
        `launchd no longer lists ${d.label}, but a standalone gateway still runs (${pidOf(last.proc)}).`,
        "Stop it with `pmk gateway stop`.",
      ],
    };
  }
  const waiting = last.job.kind !== "absent"
    ? `launchd still lists ${d.label}`
    : `the gateway (${p0 ? pidOf(p0) : draining.length > 0 ? `pid ${draining.join(", ")}` : "unknown pid"}) has not exited`;
  return {
    outcome: "stopping",
    lines: [
      `bootout was sent, but after ${seconds(UNLOAD_WAIT_MS)} ${waiting}.`,
      "Run `pmk gateway status` until it shows no process; do not start the gateway before then.",
    ],
  };
}

async function sigtermAndWait(d: ServiceDeps, p: GatewayProc): Promise<boolean> {
  try {
    d.kill(p.pid, "SIGTERM");
  } catch {
    // Gone already, or not signalable: the wait below decides from observation.
  }
  const exited = await waitFor(d, d.now() + STANDALONE_EXIT_WAIT_MS, () => (stillRuns(d, p) ? undefined : true));
  return exited === true;
}

function stillRunningLines(p: GatewayProc): string[] {
  return [
    `the gateway (${pidOf(p)}) is still running ${seconds(STANDALONE_EXIT_WAIT_MS)} after SIGTERM; nothing else was done.`,
    "See ~/.pmk/logs/gateway.err.log; run the command again once it has exited.",
  ];
}

export async function stopService(d: ServiceDeps): Promise<Result<StopOutcome>> {
  const o = observe(d);
  const a = decideStop(o);
  switch (a.kind) {
    case "refuse":
      return result(a.outcome, refusalLines(d, o, a.outcome));
    case "report":
      return a.outcome === "not-running"
        ? result(a.outcome, ["gateway is not running; nothing was changed."])
        : result(a.outcome, [
            `launchd no longer lists ${d.label}, but the gateway it ran is still exiting.`,
            "Run `pmk gateway status` until it shows no process.",
          ]);
    case "bootout": {
      const r = await bootoutAndWait(d, o);
      return result(r.outcome, r.lines);
    }
    case "sigterm":
      return (await sigtermAndWait(d, a.proc))
        ? result("stopped", [`stopped the standalone gateway (${pidOf(a.proc)}).`])
        : result("still-running", stillRunningLines(a.proc));
  }
}

function notReadyLines(d: ServiceDeps, waited: number, old: GatewayProc | undefined): string[] {
  const first = `no new gateway reported ready within ${seconds(waited)}.`;
  if (!old) return [first, "See ~/.pmk/logs/gateway.err.log and `pmk gateway status`."];
  const now = observe(d).proc;
  const runs = stillRuns(d, old);
  const state = !runs
    ? `The old process (${pidOf(old)}) has exited.`
    : now.kind === "gateway" && now.pid === old.pid && now.phase === "ready"
      ? `The old process (${pidOf(old)}) is still running and ready.`
      : `The old process (${pidOf(old)}) is still running but not ready.`;
  return [first, state, "See ~/.pmk/logs/gateway.err.log and `pmk gateway status`."];
}

/** `since`: when the action began; `before`: the pid launchd listed right before it. */
async function awaitLaunchdReady(
  d: ServiceDeps, since: number, before: number | undefined, old: GatewayProc | undefined, prefix: string[],
): Promise<RestartResult> {
  const ready = await waitFor(d, since + LAUNCHD_READY_WAIT_MS, () => launchdReady(observe(d), before));
  if (ready) {
    return { ...result("restarted", [...prefix, `restarted: launchd runs the gateway (${pidOf(ready)}), ready.`]), ready };
  }
  return result("not-ready", [...prefix, ...notReadyLines(d, LAUNCHD_READY_WAIT_MS, old)]);
}

async function spawnAndAwait(d: ServiceDeps, prefix: string[]): Promise<RestartResult> {
  const since = d.now();
  let child: number;
  try {
    child = d.spawn();
  } catch (error) {
    return result("not-ready", [...prefix, `could not start the gateway: ${errorText(error)}`]);
  }
  const ready = await waitFor(d, since + SPAWN_READY_WAIT_MS, () => readyAs(observe(d), child));
  if (ready) return { ...result("restarted", [...prefix, `restarted: standalone gateway (${pidOf(ready)}), ready.`]), ready };
  return result("not-ready", [
    ...prefix,
    `started a gateway (pid ${child}), but it did not report ready within ${seconds(SPAWN_READY_WAIT_MS)}.`,
    "See ~/.pmk/logs/gateway.err.log and `pmk gateway status`.",
  ]);
}

export async function restartService(d: ServiceDeps): Promise<RestartResult> {
  const o = observe(d);
  const a = decideRestart(o);
  const old = o.proc.kind === "gateway" ? o.proc : undefined;
  switch (a.kind) {
    case "refuse":
      if (a.outcome === "stopping") {
        return result(a.outcome, [
          `launchd no longer lists ${d.label}, but the gateway it ran (${old ? pidOf(old) : "unknown pid"}) is still exiting; nothing was changed.`,
          "Run `pmk gateway status` until it shows no process, then `pmk gateway restart`.",
        ]);
      }
      if (a.outcome === "standalone-running") {
        return result(a.outcome, [
          `a standalone gateway runs (${old ? pidOf(old) : "unknown pid"}) and the LaunchAgent is not loaded; starting launchd beside it would run two bots. Nothing was changed.`,
          "Stop it with `pmk gateway stop`, then run `pmk gateway restart` to start the LaunchAgent.",
        ]);
      }
      if (a.outcome === "stale-definition") {
        const program = o.job.kind === "loaded" ? o.job.missingProgram : undefined;
        return result(a.outcome, [
          `the definition launchd has loaded for ${d.label} starts ${program}, which is not there or cannot be run; a restart would stop the running gateway and nothing could start. Nothing was changed.`,
          "If the plist names the same program, first run `pmk gateway install-service --force` with the node you want. Then reload the LaunchAgent (this stops, then starts the gateway):",
          ...reloadSteps(d.uid, d.plistPath, d.label).map((l) => `  ${l}`),
        ]);
      }
      return result(a.outcome, refusalLines(d, o, a.outcome));
    case "kickstart": {
      const checked = recheck(d, "ours", "kickstart");
      if (checked.kind === "changed") return result("changed", checked.lines);
      const since = d.now();
      const failed = change(d, ["kickstart", "-k", target(d)]);
      const prefix = failed === undefined ? [] : [`launchctl kickstart reported an error (${failed}); waiting for the gateway anyway.`];
      return awaitLaunchdReady(d, since, jobPid(checked.job), old, prefix);
    }
    case "bootstrap": {
      const checked = recheck(d, "absent", "bootstrap");
      if (checked.kind === "changed") return result("changed", checked.lines);
      const since = d.now();
      const failed = change(d, ["bootstrap", `gui/${d.uid}`, d.plistPath]);
      if (failed !== undefined && observeJob(d).kind === "absent") {
        return result("failed", [
          `launchctl bootstrap failed (${failed}) and launchd does not list ${d.label}; the gateway is not running.`,
          "If it says Input/output error, the job was still unloading: run `pmk gateway restart` again.",
        ]);
      }
      const prefix = failed === undefined ? [] : [`launchctl bootstrap reported an error (${failed}), but launchd lists the job; waiting for it.`];
      return awaitLaunchdReady(d, since, undefined, undefined, prefix);
    }
    case "replace": {
      d.say("stopping the standalone gateway; if this is interrupted, start it with `pmk gateway start`.");
      if (!(await sigtermAndWait(d, a.proc))) return result("still-running", stillRunningLines(a.proc));
      return spawnAndAwait(d, [`the old gateway (${pidOf(a.proc)}) exited.`]);
    }
    case "spawn":
      return spawnAndAwait(d, []);
  }
}

function reloadLines(d: ServiceDeps): string[] {
  return [
    "restart and activate use kickstart, which keeps the definition launchd loaded. To run this plist, reload the LaunchAgent (this stops, then starts the gateway):",
    ...reloadSteps(d.uid, d.plistPath, d.label).map((l) => `  ${l}`),
  ];
}

/** Runs after the plist is written. Does not wait for readiness. */
export async function loadService(d: ServiceDeps): Promise<Result<InstallLoadOutcome>> {
  const o = observe(d);
  const a = decideInstallLoad(o);
  if (a.kind === "none") {
    switch (a.why) {
      case "job-unknown":
        return result("written", [`could not tell whether ${d.label} is loaded (${o.job.kind === "unknown" ? o.job.reason : ""}).`, ...reloadLines(d)], 1);
      case "loaded-ours":
        return result("written", [`${d.label} is already loaded; launchd keeps running the definition it loaded before.`, ...reloadLines(d)], 0);
      case "loaded-foreign":
        return result("written", [
          `launchd has ${d.label} loaded from ${o.job.kind === "loaded" ? o.job.path : "another plist"}; another plist holds the label, so this one was not loaded.`,
        ], 1);
      case "gateway-runs":
        return result("written", [
          `a gateway already runs (${o.proc.kind === "gateway" ? pidOf(o.proc) : "unknown pid"}); the LaunchAgent was not loaded, so two bots do not run.`,
          "Stop it with `pmk gateway stop`, then run `pmk gateway restart` to start the LaunchAgent.",
        ], 1);
      case "proc-unknown":
        return result("written", [
          `could not tell whether a gateway runs (runtime.json ${o.proc.kind === "unknown" ? o.proc.reason : "unreadable"}); the LaunchAgent was not loaded.`,
          "Check `pmk gateway status`, then run `pmk gateway restart` to start the LaunchAgent.",
        ], 1);
    }
  }
  const lines: string[] = [];
  const enableFailed = change(d, ["enable", target(d)]);
  if (enableFailed !== undefined) lines.push(`launchctl enable failed (${enableFailed}).`);
  const checked = recheck(d, "absent", "bootstrap", "it was not bootstrapped (enable, which starts nothing, had run)");
  if (checked.kind === "changed") return result("changed", [...lines, ...checked.lines]);
  const failed = change(d, ["bootstrap", `gui/${d.uid}`, d.plistPath]);
  if (failed !== undefined) lines.push(`launchctl bootstrap reported an error (${failed}).`);
  const job: Job = observeJob(d);
  if (job.kind === "loaded" && job.owner === "ours") {
    return result("loaded", [...lines, `loaded ${d.label}. \`pmk gateway status\` shows when the gateway is ready.`]);
  }
  return result("written", [
    ...lines,
    `launchd does not list ${d.label}; the plist is written but not loaded.`,
    "Run `pmk gateway restart` to start it (if it says Input/output error, the job was still unloading: run it again).",
  ], 1);
}

export async function uninstallService(d: ServiceDeps): Promise<Result<UninstallOutcome>> {
  const o = observe(d);
  const a = decideUninstall(o);
  switch (a.kind) {
    case "refuse":
      return result(a.outcome, refusalLines(d, o, "unknown"));
    case "delete":
      d.removePlist();
      return result("uninstalled", [
        `removed ${d.plistPath}.`,
        ...(a.foreignJob ? [`launchd still has ${d.label} loaded from ${a.foreignJob}; that job belongs to another install and was left loaded.`] : []),
      ]);
    case "bootout-then-delete": {
      const r = await bootoutAndWait(d, o);
      if (r.outcome === "failed" || r.outcome === "changed") return result(r.outcome, [...r.lines, `${d.plistPath} was kept.`]);
      d.removePlist();
      const removed = `removed ${d.plistPath}.`;
      return r.outcome === "stopped"
        ? result("uninstalled", [...r.lines, removed])
        : result(r.outcome, [...r.lines, removed]);
    }
  }
}
