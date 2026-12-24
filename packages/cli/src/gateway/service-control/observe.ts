import type { PrintResult } from "./launchctl";
import { parseLaunchctlPrint } from "./service-definition";
import type { GatewayRunState } from "./run-state";

/** What launchd reports for the label. `owner` compares the loaded path with the installed plist path. */
export type Job =
  | { kind: "absent" }
  | {
      kind: "loaded"; owner: "ours" | "foreign"; path: string; args: readonly string[]; pid?: number;
      /**
       * The program launchd would start, when it is an absolute path that can
       * no longer be run. launchd keeps the definition it loaded, so a plist
       * rewritten since, or a runtime removed since, leaves a job whose running
       * process is fine and whose next start cannot happen.
       */
      missingProgram?: string;
    }
  | { kind: "unknown"; reason: string };

/** The gateway process runtime.json names, checked against `ps`. */
export type Proc =
  | { kind: "none" }
  | {
      kind: "gateway";
      pid: number;
      startedAt: number;
      /** Start time `ps` reports (whole seconds). */
      psStartMs: number;
      phase: GatewayRunState["phase"];
      supervised: "launchd" | null;
      release?: string;
    }
  /** runtime.json's pid now runs something other than a gateway: no gateway is recorded. */
  | { kind: "foreign"; pid: number }
  | { kind: "unknown"; reason: string };

export type Plist = "ours" | "none";

export interface Observation {
  job: Job;
  proc: Proc;
  plist: Plist;
}

export type GatewayProc = Extract<Proc, { kind: "gateway" }>;

/** `ps -o lstart=,command= -p <pid>` for one pid. */
export type PsResult =
  | { kind: "gone" }
  | { kind: "running"; startMs: number; command: string }
  | { kind: "failed"; reason: string };

/** runtime.json as found on disk. */
export type RunStateRead =
  | { kind: "missing" }
  | { kind: "ok"; state: GatewayRunState }
  | { kind: "bad"; reason: string };

export interface ObserveDeps {
  plistPath: string;
  print: () => PrintResult;
  ps: (pid: number) => PsResult;
  readRunState: () => RunStateRead;
  plistExists: () => boolean;
  /** Whether a file at this absolute path can be executed. Without it the loaded program is not checked. */
  canRun?: (file: string) => boolean;
}

/** ps reports a start floored to the second; a clock may round the other way by up to this much. */
const EARLY_MS = 1_000;

/**
 * A start a process recorded about itself (ms) was recorded by the process
 * `ps` now shows at that pid. Any earlier process with the same pid exited
 * before this one started, so it recorded a start earlier than this one's
 * (less ps's 1 s floor). A late stamp (builds before the service-control
 * commands stamp after loading config and secrets, 20 s and more) only makes
 * the recorded start larger, so there is no upper bound.
 */
export function recordedBy(psStartMs: number, recordedMs: number): boolean {
  return recordedMs >= psStartMs - EARLY_MS;
}

export function jobFrom(print: PrintResult, plistPath: string, canRun?: (file: string) => boolean): Job {
  if (print.kind === "not-listed") return { kind: "absent" };
  if (print.kind === "failed") return { kind: "unknown", reason: print.reason };
  const def = parseLaunchctlPrint(print.text);
  if (!def || def.path === undefined) return { kind: "unknown", reason: "launchctl print output did not parse" };
  // launchd resolves a bare name through PATH; only an absolute path can be checked here.
  const program = def.programArguments[0];
  const missing = canRun !== undefined && program?.startsWith("/") && !canRun(program);
  return {
    kind: "loaded",
    owner: def.path === plistPath ? "ours" : "foreign",
    path: def.path,
    args: def.programArguments,
    ...(def.pid === undefined ? {} : { pid: def.pid }),
    ...(missing ? { missingProgram: program } : {}),
  };
}

const GATEWAY_START = /(?:^|\s)gateway start(?:\s|$)/;

export function procFrom(read: RunStateRead, ps: (pid: number) => PsResult): Proc {
  if (read.kind === "missing") return { kind: "none" };
  if (read.kind === "bad") return { kind: "unknown", reason: read.reason };
  const s = read.state;
  const seen = ps(s.pid);
  if (seen.kind === "gone") return { kind: "none" };
  if (seen.kind === "failed") return { kind: "unknown", reason: `ps could not check pid ${s.pid}: ${seen.reason}` };
  if (!GATEWAY_START.test(seen.command)) return { kind: "foreign", pid: s.pid };
  if (!recordedBy(seen.startMs, s.startedAt)) {
    // A gateway that started after the process that wrote runtime.json (pid
    // reuse by another gateway). Not signalled, and nothing starts beside it.
    return {
      kind: "unknown",
      reason: `pid ${s.pid} runs a gateway that started at ${new Date(seen.startMs).toISOString()}, after runtime.json's ${new Date(s.startedAt).toISOString()}`,
    };
  }
  return {
    kind: "gateway",
    pid: s.pid,
    startedAt: s.startedAt,
    psStartMs: seen.startMs,
    phase: s.phase,
    supervised: s.supervised === "launchd" ? "launchd" : null,
    ...(typeof s.release === "string" ? { release: s.release } : {}),
  };
}

export function observeJob(d: ObserveDeps): Job {
  return jobFrom(d.print(), d.plistPath, d.canRun);
}

export function observe(d: ObserveDeps): Observation {
  return { job: observeJob(d), proc: procFrom(d.readRunState(), d.ps), plist: d.plistExists() ? "ours" : "none" };
}

/** The process `p` names is still the one that was observed (pid reuse is a different process). */
export function stillRuns(d: Pick<ObserveDeps, "ps">, p: GatewayProc): boolean {
  const seen = d.ps(p.pid);
  if (seen.kind === "gone") return false;
  // ps could not answer: the process is not confirmed gone.
  if (seen.kind === "failed") return true;
  return seen.startMs === p.psStartMs && GATEWAY_START.test(seen.command);
}

/** `pid` may still run a gateway: ps shows `gateway start` there, or cannot answer. */
export function mayRunGateway(d: Pick<ObserveDeps, "ps">, pid: number): boolean {
  const seen = d.ps(pid);
  if (seen.kind === "gone") return false;
  if (seen.kind === "failed") return true;
  return GATEWAY_START.test(seen.command);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LSTART = /^\s*\w{3} (\w{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4}) +(.*)$/;

/** One line of `LC_ALL=C ps -o lstart=,command=`; lstart is local time. */
export function parsePsLine(line: string): { startMs: number; command: string } | undefined {
  const m = LSTART.exec(line.replace(/\n$/, ""));
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]);
  if (month < 0) return undefined;
  const startMs = new Date(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
  return { startMs, command: m[7] };
}
