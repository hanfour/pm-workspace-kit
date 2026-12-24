/**
 * `mra ask`: one question to one repository, with a bounded capture, a
 * timeout and a retry for failures that look transient. Split from
 * adapters/mra.ts, which re-exports everything here.
 */

import { spawn } from "node:child_process";
import { findMraBinary } from "./mra-locate";
import { strippedChildEnv } from "./mra-env";

/**
 * Soft cap on captured mra stdout. Matches the old execFile maxBuffer
 * default (10 MiB). When exceeded, the child is SIGTERM'd and the
 * result returns ok=false with a reason mentioning the cap. Defence
 * in depth: mra runs are KB-scale in practice, but switching to
 * chunks + cap removes both the O(n²) string-concat risk and the
 * unbounded-memory risk in one lift.
 */
export const MAX_MRA_STDOUT_BYTES = 10 * 1024 * 1024;

export interface MraAskResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  reason?: string;
  /** How many subprocess attempts were made (1 = no retry). */
  attempts: number;
}

/**
 * Heuristic for "this looks transient enough to retry once". Live
 * dogfood (2026-04-28) saw `mra ask` return `Command failed: <argv>`
 * with **empty stderr** while a manual retry succeeded — the kind of
 * non-deterministic flake worth one retry. Excluded:
 *
 *   - timeouts (the next try will likely also time out)
 *   - explicit stderr (mra clearly reported a problem; not transient)
 *   - binary-not-found (won't suddenly appear)
 */
function looksTransient(result: MraAskResult): boolean {
  if (!result.reason) return false;
  if (result.reason.includes("not found on PATH")) return false;
  if (result.reason.includes("timed out")) return false;
  if (result.reason.includes("stdout exceeded")) return false;
  if (result.stderr.trim().length > 0) return false;
  return true;
}

interface RunMraAskOpts {
  /** Max retries on transient failures (default 1 = at most one extra try). */
  maxRetries?: number;
  /** Optional progress callback fired before each retry. */
  onRetry?: (attempt: number, prevResult: MraAskResult) => void;
  /**
   * Optional per-line stdout callback (v0.10 / #22). Fired for each
   * non-empty line as soon as it crosses the newline boundary —
   * caller is responsible for any throttling. Not fired for stderr.
   * `\r` is stripped; partial trailing lines (no terminating newline)
   * are not surfaced via this callback but DO appear in
   * {@link MraAskResult.stdout}. Errors thrown by the callback are
   * swallowed so a sink failure can't tear down the subprocess read.
   */
  onProgress?: (line: string) => void;
}

/**
 * Run `mra ask <repo> "<question>"` as a subprocess. Used by the
 * gateway when the LLM emits an `mra-ask` directive — pmk delegates
 * the deep code-search round to mra and feeds the answer back into
 * the next LLM turn.
 *
 * The mra binary is resolved via findMraBinary() so users with a
 * shell-function alias still work (PATH won't see those, but the fs
 * fallback list does).
 *
 * Timeout defaults to 120s — `mra ask` involves an embedded LLM call
 * over the repo, which routinely takes 30–60s.
 *
 * Retries: on a transient-looking failure (see {@link looksTransient}),
 * this function silently retries once. The returned `attempts` field
 * lets callers see whether a retry happened.
 */
export async function runMraAsk(
  args: {
    repo: string;
    question: string;
    cwd: string;
    timeoutMs?: number;
  },
  opts: RunMraAskOpts = {},
): Promise<MraAskResult> {
  const binary = findMraBinary();
  if (!binary) {
    return {
      ok: false,
      stdout: "",
      stderr: "",
      reason: "`mra` binary not found on PATH",
      attempts: 1,
    };
  }
  return runMraAskWithBinary(binary, args, opts);
}

/**
 * Inner half of {@link runMraAsk} that takes an explicit binary path.
 * Exposed for testing — production callers should use runMraAsk so
 * the PATH probe and fallback list run the same way for everyone.
 */
export async function runMraAskWithBinary(
  binary: string,
  args: {
    repo: string;
    question: string;
    cwd: string;
    timeoutMs?: number;
  },
  opts: RunMraAskOpts = {},
): Promise<MraAskResult> {
  const maxRetries = opts.maxRetries ?? 1;
  // 300s default — bumped from 120s in v0.7.5. Live dogfood (2026-04-28)
  // showed a complex multi-clause CJK question took 160s of mra-internal
  // LLM time, so the v0.7.0 cap of 120s was killing legitimate queries
  // mid-flight. 300s gives ~2× headroom for the worst we've observed.
  const timeoutMs = args.timeoutMs ?? 300_000;
  let last: MraAskResult | undefined;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const result = await runMraAskOnce(binary, args, timeoutMs, opts);
    if (result.ok || !looksTransient(result) || attempt > maxRetries) {
      return { ...result, attempts: attempt };
    }
    last = result;
    opts.onRetry?.(attempt, result);
  }
  // Unreachable in practice but appeases the type checker.
  return { ...(last as MraAskResult), attempts: maxRetries + 1 };
}

/**
 * One subprocess invocation. Switched from `execFile` (buffered) to
 * `spawn` in v0.10 (#22) so callers can subscribe to a per-line
 * progress callback without losing the buffered stdout/stderr they
 * already depended on. Behaviour preservation:
 *
 *   - full stdout / stderr concatenated and returned
 *   - timeout via SIGTERM kill (matches execFile.killSignal default)
 *   - timeout-vs-error classification via {@link isTimeoutKill}
 *   - 'error' event resolves as a non-ok result with the error message
 *
 * Stdout is line-buffered: we accumulate chunks until we see `\n`,
 * then deliver complete lines (with `\r` stripped) to onProgress.
 * The trailing partial line at process exit is part of `result.stdout`
 * but is not surfaced via onProgress — most mra runs end with a
 * newline anyway, and a partial-line "progress" update is rarely
 * meaningful UX.
 */
function runMraAskOnce(
  binary: string,
  args: { repo: string; question: string; cwd: string },
  timeoutMs: number,
  opts: RunMraAskOpts,
): Promise<MraAskResult> {
  return new Promise<MraAskResult>((resolve) => {
    // Declared before settle so the catch block below can call settle
    // without tripping a TDZ ReferenceError when spawn throws
    // synchronously (e.g. NUL byte in binary path). clearTimeout
    // tolerates undefined per the Node API.
    let timeoutHandle: NodeJS.Timeout | undefined;
    let settled = false;
    const settle = (r: MraAskResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      resolve(r);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binary, ["ask", args.repo, args.question], {
        cwd: args.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        // The question is LLM-generated from untrusted chat and mra runs agents
        // over the repo, so strip secrets from the child env (mra self-auths via
        // its claude CLI). Same guard the review path already relies on.
        env: strippedChildEnv(),
      });
    } catch (err) {
      settle({
        ok: false,
        stdout: "",
        stderr: "",
        reason: (err as Error).message,
        attempts: 1,
      });
      return;
    }

    // Chunks instead of string += to avoid O(n²) concat on large
    // outputs and to keep accumulation O(1) per data event.
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let stdoutBytes = 0;
    let lineBuf = "";
    let timedOut = false;
    let stdoutOverflowed = false;

    timeoutHandle = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (!stdoutOverflowed) {
        stdoutChunks.push(chunk);
        stdoutBytes += Buffer.byteLength(chunk, "utf8");
        if (stdoutBytes > MAX_MRA_STDOUT_BYTES) {
          stdoutOverflowed = true;
          try {
            child.kill("SIGTERM");
          } catch {
            /* already gone */
          }
        }
      }
      // Progress streaming continues regardless: by the time we set
      // the flag we already kicked SIGTERM, but the child may still
      // emit a few more lines before it actually dies. Surface those
      // to the caller — only the accumulator is capped.
      lineBuf += chunk;
      let idx: number;
      while ((idx = lineBuf.indexOf("\n")) >= 0) {
        const raw = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 1);
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.length === 0) continue;
        try {
          opts.onProgress?.(line);
        } catch {
          /* sink failures must not tear down stdout reading */
        }
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      settle({
        ok: false,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
        reason: err.message,
        attempts: 1,
      });
    });

    child.on("close", (code, signal) => {
      const stdout = stdoutChunks.join("");
      const stderr = stderrChunks.join("");
      const ok = !timedOut && !stdoutOverflowed && code === 0;
      if (ok) {
        settle({ ok: true, stdout, stderr, attempts: 1 });
        return;
      }
      let reason: string;
      if (stdoutOverflowed) {
        reason = `mra ask stdout exceeded ${MAX_MRA_STDOUT_BYTES} bytes`;
      } else if (timedOut) {
        reason = `mra ask timed out after ${timeoutMs}ms`;
      } else {
        const lastStderrLine = stderr.trim().split("\n").pop();
        reason = `mra ask exited with code=${code ?? "null"}${
          signal ? ` signal=${signal}` : ""
        }${stderr.trim() ? `: ${lastStderrLine}` : ""}`;
      }
      settle({ ok: false, stdout, stderr, reason, attempts: 1 });
    });
  });
}
