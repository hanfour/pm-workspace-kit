import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";

/**
 * How long a stopped process group gets between SIGTERM and SIGKILL. A review
 * run that is stopped by a shutdown still has to settle its claim after the
 * group is gone, and all of it must end inside the launchd drain (50 s, see
 * exitBudget in gateway/run-state.ts).
 */
export const PROCESS_GROUP_KILL_GRACE_MS = 5_000;

/** How long a group may take to vanish after SIGKILL before the stop gives up waiting. */
export const PROCESS_GROUP_KILL_WAIT_MS = 2_000;
const GROUP_POLL_MS = 50;

const stops = new WeakMap<ChildProcess, Promise<void>>();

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

async function waitForGroupExit(pgid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (groupExists(pgid)) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, GROUP_POLL_MS));
  }
  return true;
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
  const stop = (async () => {
    signalGroup(pid, "SIGTERM");
    if (await waitForGroupExit(pid, graceMs)) return;
    signalGroup(pid, "SIGKILL");
    await waitForGroupExit(pid, PROCESS_GROUP_KILL_WAIT_MS);
  })();
  stops.set(child, stop);
  return stop;
}

const LEASH_PATH = path.join(__dirname, "process-leash.cjs");
/** Longer than the leash's own stop, so the leash finishes it before the owner steps in. */
const LEASH_OWNER_GRACE_MS = PROCESS_GROUP_KILL_GRACE_MS + PROCESS_GROUP_KILL_WAIT_MS + 1_000;

/**
 * Spawn a command through process-leash.cjs: the command gets a process group
 * of its own, and the leash stops that group when this process exits in any
 * way, a crash or SIGKILL included, so the command cannot outlive the gateway
 * and post after a restart. The returned child is the leash; stop it with
 * stopLeashed. Its stdout and stderr are the command's.
 */
export function spawnLeashed(command: string, args: readonly string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }): ChildProcess {
  const child = spawn(process.execPath, [LEASH_PATH, String(PROCESS_GROUP_KILL_GRACE_MS), command, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    // stdin is the leash: never written, it reaches EOF only when this process is gone.
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  child.stdin?.on("error", () => {});
  return child;
}

/** Stop a spawnLeashed child: resolves once the command's whole group is gone. */
export function stopLeashed(child: ChildProcess): Promise<void> {
  return stopProcessGroup(child, LEASH_OWNER_GRACE_MS);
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
      child = spawn(file, [...args], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
      stopped = stopProcessGroup(child);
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
      if (stopReason) {
        const err = new Error(`${file} ${args[0] ?? ""} ${stopReason}`);
        void stopped.then(() => finish(err));
        return;
      }
      if (code === 0) return finish(undefined);
      const lastLine = Buffer.concat(stderr).toString("utf8").trim().split("\n").at(-1) ?? "";
      finish(new Error(`${file} ${args[0] ?? ""} exited with ${signal ?? `code ${code}`}${lastLine ? `: ${lastLine}` : ""}`));
    });
  });
}
