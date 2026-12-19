import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";

/**
 * How long a stopped process group gets between SIGTERM and SIGKILL. A review
 * run that is stopped by a shutdown still has to settle its claim after the
 * group is gone, and all of it must end inside the launchd drain (50 s, see
 * exitBudget in gateway/service-control/run-state.ts).
 */
export const PROCESS_GROUP_KILL_GRACE_MS = 5_000;

/** How long a group may take to vanish after SIGKILL before the stop gives up waiting. */
export const PROCESS_GROUP_KILL_WAIT_MS = 2_000;
const GROUP_POLL_MS = 50;

const stops = new WeakMap<ChildProcess, Promise<void>>();
/** For each leash, the pid (= process group) of the command it started, once reported. */
const leashedCommands = new WeakMap<ChildProcess, Promise<number | undefined>>();

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    /* the group is already gone */
  }
}

/** EPERM still means a member exists; only ESRCH says the group is empty. */
function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForGroupsExit(pgids: readonly number[], ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (pgids.some(groupExists)) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, GROUP_POLL_MS));
  }
  return true;
}

/** SIGTERM to every group, SIGKILL after the grace period; resolves once all are gone or the wait ran out. */
async function stopGroups(pgids: readonly number[], graceMs: number): Promise<void> {
  for (const pgid of pgids) signalGroup(pgid, "SIGTERM");
  if (await waitForGroupsExit(pgids, graceMs)) return;
  for (const pgid of pgids) signalGroup(pgid, "SIGKILL");
  await waitForGroupsExit(pgids, PROCESS_GROUP_KILL_WAIT_MS);
}

/**
 * Stop a child spawned with `detached: true` together with everything it
 * started: SIGTERM to its process group, SIGKILL to the group after the grace
 * period. Resolves once the group is gone, or PROCESS_GROUP_KILL_WAIT_MS after
 * the SIGKILL, so a caller that releases a claim after it cannot let a
 * descendant post afterwards: one that ignores SIGTERM and holds no pipe is
 * invisible to `close`. Takes the ChildProcess rather than a pid so it can
 * only reach a group this process spawned. Idempotent: every call gets the
 * first call's promise.
 */
export function stopProcessGroup(child: ChildProcess, graceMs: number = PROCESS_GROUP_KILL_GRACE_MS): Promise<void> {
  const running = stops.get(child);
  if (running) return running;
  const pid = child.pid;
  if (pid === undefined || pid <= 1) return Promise.resolve();
  const stop = stopGroups([pid], graceMs);
  stops.set(child, stop);
  return stop;
}

const LEASH_PATH = path.join(__dirname, "process-leash.cjs");

/** The pid the leash writes on fd 3 before anything else; undefined when it closes the pipe without one. */
function readReportedPid(child: ChildProcess): Promise<number | undefined> {
  const report = child.stdio[3] as NodeJS.ReadableStream | null | undefined;
  if (!report) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let text = "";
    const done = (): void => {
      const pid = Number(text.split("\n")[0]);
      resolve(Number.isInteger(pid) && pid > 1 ? pid : undefined);
    };
    report.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (text.includes("\n")) done();
    });
    report.on("end", done);
    report.on("close", done);
    report.on("error", done);
  });
}

/**
 * Spawn a command through process-leash.cjs: the command gets a process group
 * of its own, and the leash stops that group when this process exits in any
 * way, a crash or SIGKILL included, so the command cannot outlive the gateway
 * and post after a restart. With `deadlineMs`, the leash also stops the group
 * once that much time has passed, whether or not this process is still able
 * to. The returned child is the leash; stop it with stopLeashed. Its stdout
 * and stderr are the command's.
 */
export function spawnLeashed(
  command: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; deadlineMs?: number },
): ChildProcess {
  const deadline = String(opts.deadlineMs ?? 0);
  const child = spawn(process.execPath, [LEASH_PATH, String(PROCESS_GROUP_KILL_GRACE_MS), deadline, command, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    // stdin is the leash: never written, it reaches EOF only when this process
    // is gone. fd 3 carries the command's pid back.
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    detached: true,
  });
  child.stdin?.on("error", () => {});
  leashedCommands.set(child, readReportedPid(child));
  return child;
}

/**
 * Stop a spawnLeashed child: the leash's group and the command's group
 * together, so the command stops even when the leash has died. Resolves once
 * both are gone. Idempotent, like stopProcessGroup.
 */
export function stopLeashed(child: ChildProcess): Promise<void> {
  const running = stops.get(child);
  if (running) return running;
  const leash = child.pid;
  if (leash === undefined || leash <= 1) return Promise.resolve();
  const stop = (async () => {
    // The leash writes the pid before anything else and a dead leash closes
    // the pipe, so this waits only on a leash still starting; bounded anyway.
    const command = await Promise.race([
      leashedCommands.get(child),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), PROCESS_GROUP_KILL_GRACE_MS).unref()),
    ]);
    await stopGroups(command ? [leash, command] : [leash], PROCESS_GROUP_KILL_GRACE_MS);
  })();
  stops.set(child, stop);
  return stop;
}

export interface GroupExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Stops the group when it fires; the call then rejects. */
  signal?: AbortSignal;
  /** Stops the group after this long; the call then rejects. */
  timeoutMs: number;
  /** Stops the group when stdout grows past this; the call then rejects. */
  maxBuffer?: number;
  /**
   * Run the command under the leash (spawnLeashed) with `timeoutMs` as its
   * deadline: the command cannot outlive this process, and the deadline holds
   * even when this process is stuck.
   */
  leashed?: boolean;
}

/** Fields named like execFile's, so a caller reading those reads these the same way. */
export interface GroupExecError extends Error {
  code?: number;
  signal?: NodeJS.Signals;
  /** This side stopped the command: a timeout, an abort or an oversized stdout. */
  killed: boolean;
  stderr: string;
}

function groupExecError(message: string, fields: Omit<GroupExecError, "name" | "message">): GroupExecError {
  return Object.assign(new Error(message), fields);
}

/**
 * Run a command in its own process group and resolve with its stdout. Unlike
 * execFileSync it never blocks the event loop, and unlike execFile an abort
 * or timeout reaches every process the command started, so the call settles
 * even when a descendant holds the pipes. Rejects on a non-zero exit, a
 * signal, a timeout, an abort or an oversized stdout.
 */
export function execInGroup(file: string, args: readonly string[], opts: GroupExecOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error(`${file} aborted before it started`));
      return;
    }
    let child: ChildProcess;
    try {
      child = opts.leashed
        ? spawnLeashed(file, args, { cwd: opts.cwd, env: opts.env, deadlineMs: opts.timeoutMs })
        : spawn(file, [...args], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (err) {
      reject(err as Error);
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stopReason: string | undefined;
    let stopped: Promise<void> = Promise.resolve();
    const stop = (reason: string): void => {
      stopReason ??= reason;
      stopped = opts.leashed ? stopLeashed(child) : stopProcessGroup(child);
    };
    const onAbort = (): void => stop("aborted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => stop(`timed out after ${opts.timeoutMs} ms`), opts.timeoutMs);
    const maxBuffer = opts.maxBuffer ?? 64 * 1024 * 1024;
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) stop(`stdout exceeded ${maxBuffer} bytes`);
      else stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const finish = (err: Error | undefined): void => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(Buffer.concat(stdout).toString("utf8"));
    };
    child.once("error", (err) => {
      stop("spawn error");
      void stopped.then(() => finish(err));
    });
    child.once("close", (code, signal) => {
      const stderrText = Buffer.concat(stderr).toString("utf8");
      const fields = { code: code ?? undefined, signal: signal ?? undefined, stderr: stderrText };
      if (stopReason) {
        const err = groupExecError(`${file} ${args[0] ?? ""} ${stopReason}`, { ...fields, killed: true });
        void stopped.then(() => finish(err));
        return;
      }
      if (code === 0) return finish(undefined);
      const lastLine = stderrText.trim().split("\n").at(-1) ?? "";
      finish(groupExecError(`${file} ${args[0] ?? ""} exited with ${signal ?? `code ${code}`}${lastLine ? `: ${lastLine}` : ""}`, { ...fields, killed: false }));
    });
  });
}
