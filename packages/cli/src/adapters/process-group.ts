import { spawn, type ChildProcess } from "node:child_process";

/**
 * How long a stopped process group gets between SIGTERM and SIGKILL. A review
 * run that is stopped by a shutdown still has to settle its claim after the
 * group is gone, and all of it must end inside the launchd drain (50 s, see
 * exitBudget in gateway/run-state.ts).
 */
export const PROCESS_GROUP_KILL_GRACE_MS = 5_000;

const stopping = new WeakSet<ChildProcess>();

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    /* the group is already gone */
  }
}

/**
 * Stop a child spawned with `detached: true` together with everything it
 * started: SIGTERM to its process group, SIGKILL to the group after the grace
 * period. A descendant that ignores SIGTERM would otherwise keep the child's
 * stdio open, so `close` would not fire, and it could still post after the
 * gateway gave up on it. Takes the ChildProcess rather than a pid so it can
 * only reach a group this process spawned. Idempotent.
 */
export function stopProcessGroup(child: ChildProcess, graceMs: number = PROCESS_GROUP_KILL_GRACE_MS): void {
  const pid = child.pid;
  if (pid === undefined || pid <= 1 || stopping.has(child)) return;
  stopping.add(child);
  signalGroup(pid, "SIGTERM");
  setTimeout(() => signalGroup(pid, "SIGKILL"), graceMs).unref();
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
    const stop = (reason: string): void => {
      stopReason ??= reason;
      stopProcessGroup(child);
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
      finish(err);
    });
    child.once("close", (code, signal) => {
      if (stopReason) return finish(new Error(`${file} ${args[0] ?? ""} ${stopReason}`));
      if (code === 0) return finish(undefined);
      const lastLine = Buffer.concat(stderr).toString("utf8").trim().split("\n").at(-1) ?? "";
      finish(new Error(`${file} ${args[0] ?? ""} exited with ${signal ?? `code ${code}`}${lastLine ? `: ${lastLine}` : ""}`));
    });
  });
}
