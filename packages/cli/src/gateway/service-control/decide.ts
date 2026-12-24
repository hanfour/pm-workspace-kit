import type { GatewayProc, Observation } from "./observe";

/**
 * One pure function per command: the spec's table, checked top to bottom.
 * Every action changes launchd at most once.
 */

export type Refusal = "unknown" | "foreign-job";

export type StopAction =
  | { kind: "refuse"; outcome: Refusal }
  | { kind: "report"; outcome: "stopping" | "not-running" }
  | { kind: "bootout" }
  | { kind: "sigterm"; proc: GatewayProc };

export type RestartAction =
  | { kind: "refuse"; outcome: Refusal | "stopping" | "standalone-running" | "stale-definition" }
  | { kind: "kickstart" }
  | { kind: "bootstrap" }
  /** SIGTERM the standalone process, wait for it to exit, only then spawn. */
  | { kind: "replace"; proc: GatewayProc }
  | { kind: "spawn" };

export type InstallLoadAction =
  | { kind: "none"; why: "job-unknown" | "loaded-ours" | "loaded-foreign" | "gateway-runs" | "proc-unknown"; exitCode: 0 | 1 }
  /** enable (override only, starts nothing), then bootstrap once. */
  | { kind: "bootstrap" };

export type UninstallAction =
  | { kind: "refuse"; outcome: "unknown" }
  | { kind: "delete"; foreignJob?: string }
  | { kind: "bootout-then-delete" };

/**
 * Rows shared by stop and restart: an unknown or foreign job refuses first.
 * Proc is read only where a decision depends on it, so a job launchd runs is
 * still stopped or restarted when runtime.json cannot be verified.
 */
function refusal(o: Observation): Refusal | undefined {
  if (o.job.kind === "unknown") return "unknown";
  if (o.job.kind === "loaded" && o.job.owner === "foreign") return "foreign-job";
  return undefined;
}

/** Proc.foreign is Proc.none for every decision. */
function gateway(o: Observation): GatewayProc | undefined {
  return o.proc.kind === "gateway" ? o.proc : undefined;
}

export function decideStop(o: Observation): StopAction {
  const refused = refusal(o);
  if (refused) return { kind: "refuse", outcome: refused };
  if (o.job.kind === "loaded") return { kind: "bootout" };
  if (o.proc.kind === "unknown") return { kind: "refuse", outcome: "unknown" };
  const proc = gateway(o);
  if (proc?.supervised === "launchd") return { kind: "report", outcome: "stopping" };
  if (proc) return { kind: "sigterm", proc };
  return { kind: "report", outcome: "not-running" };
}

export function decideRestart(o: Observation): RestartAction {
  const refused = refusal(o);
  if (refused) return { kind: "refuse", outcome: refused };
  if (o.job.kind === "loaded") {
    // kickstart -k would stop the running gateway and start a program that is
    // not there. Refused whether or not a process runs: nothing could start.
    if (o.job.missingProgram !== undefined) return { kind: "refuse", outcome: "stale-definition" };
    // kickstart -k replaces launchd's own process. For a job with none (after
    // crashes, or throttled) it starts one, which is safe only when no other
    // gateway is recorded.
    if (o.job.pid !== undefined || o.proc.kind === "none" || o.proc.kind === "foreign") return { kind: "kickstart" };
    return { kind: "refuse", outcome: o.proc.kind === "gateway" && o.proc.supervised === null ? "standalone-running" : "unknown" };
  }
  if (o.proc.kind === "unknown") return { kind: "refuse", outcome: "unknown" };
  const proc = gateway(o);
  if (proc?.supervised === "launchd") return { kind: "refuse", outcome: "stopping" };
  if (o.plist === "ours") return proc ? { kind: "refuse", outcome: "standalone-running" } : { kind: "bootstrap" };
  return proc ? { kind: "replace", proc } : { kind: "spawn" };
}

/** Decided after the plist is written. */
export function decideInstallLoad(o: Observation): InstallLoadAction {
  if (o.job.kind === "unknown") return { kind: "none", why: "job-unknown", exitCode: 1 };
  if (o.job.kind === "loaded") {
    return o.job.owner === "ours"
      ? { kind: "none", why: "loaded-ours", exitCode: 0 }
      : { kind: "none", why: "loaded-foreign", exitCode: 1 };
  }
  if (o.proc.kind === "gateway") return { kind: "none", why: "gateway-runs", exitCode: 1 };
  if (o.proc.kind === "unknown") return { kind: "none", why: "proc-unknown", exitCode: 1 };
  return { kind: "bootstrap" };
}

export function decideUninstall(o: Observation): UninstallAction {
  if (o.job.kind === "unknown") return { kind: "refuse", outcome: "unknown" };
  if (o.job.kind === "loaded") {
    return o.job.owner === "foreign" ? { kind: "delete", foreignJob: o.job.path } : { kind: "bootout-then-delete" };
  }
  return { kind: "delete" };
}
