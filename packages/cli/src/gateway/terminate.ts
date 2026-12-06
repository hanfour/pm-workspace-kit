/**
 * Every way the gateway process ends, and what each one does on the way out.
 *
 * The four exits used to clean up by hand at their own call sites, and each
 * forgot something different. The table below is the one place that decides;
 * the call sites only name their kind.
 *
 * Two guarantees come before any cleanup. Every kind but startup-failed ends
 * in exit, even when a step throws or hangs. And no step may make a second
 * review possible: the drain stops detached children but never releases their
 * claims; a review run releases its own claim once its child has closed.
 *
 * The event that explains an exit is recorded by its caller, before it calls
 * here: the crash guard records `gateway.rejection`, the watchdog records
 * `gateway.offline` and alerts the admins, and a signal's graceful drain
 * broadcasts offline from inside the adapter.
 */
import { WATCHDOG_ALERT_TIMEOUT_MS } from "./slack/socket-watchdog";

export type TerminateKind = "signal" | "startup-failed" | "uncaught" | "watchdog";

/**
 * How long a signal's graceful drain waits for queued turns. It and the
 * deadline below fit inside the LaunchAgent's ExitTimeOut (60 s, launchd's
 * maximum), so launchd never kills the gateway mid-drain.
 */
export const GRACEFUL_DRAIN_MS = 54_000;
/**
 * Once any exit starts, the process is gone by this time whatever hangs:
 * the drain budget plus a margin, before launchd's 60 s.
 */
export const TERMINATE_DEADLINE_MS = GRACEFUL_DRAIN_MS + 4_000;

type Drain =
  /** Stop the adapter: stop detached work, finish queued turns, broadcast offline. */
  | { kind: "graceful" }
  /** Stop detached work now; wait up to `noticeWaitMs` for its thread notices. */
  | { kind: "immediate"; noticeWaitMs: number }
  /** Nothing can be running yet. */
  | { kind: "none" };

export interface TerminateSteps {
  drain: Drain;
  /**
   * What the next start reads from the heartbeat. `mark-graceful` suppresses
   * its back-online broadcast; `keep` lets it measure how long it was down;
   * `clear` forgets this run, which never came up.
   */
  heartbeat: "mark-graceful" | "keep" | "clear";
  /** Absent: return to the caller, which reports the error and exits. */
  exitCode?: 0 | 1;
}

export const TERMINATE_STEPS: Readonly<Record<TerminateKind, TerminateSteps>> = {
  signal: { drain: { kind: "graceful" }, heartbeat: "mark-graceful", exitCode: 0 },
  "startup-failed": { drain: { kind: "none" }, heartbeat: "clear" },
  // No notice wait: after an uncaught exception the process state is unknown,
  // and Node documents resuming the event loop then as unsafe.
  uncaught: { drain: { kind: "immediate", noticeWaitMs: 0 }, heartbeat: "keep", exitCode: 1 },
  watchdog: { drain: { kind: "immediate", noticeWaitMs: WATCHDOG_ALERT_TIMEOUT_MS }, heartbeat: "keep", exitCode: 1 },
};

export interface TerminateDeps {
  log: (msg: string) => void;
  /** Refuse new reviews, audio jobs and auto-fixes from here on. */
  closeAdmission: () => void;
  /** Stop the heartbeat ticker and the keep-awake child. */
  stopTimers: () => void;
  markGracefulShutdown: () => void;
  clearHeartbeat: () => void;
  drainGracefully: () => Promise<void>;
  /** Stop detached work synchronously; returns the thread notices still posting. */
  drainNow: (kind: TerminateKind) => Promise<void>[];
  removeRunState: () => void;
  exit: (code: number) => void;
}

/**
 * Build the gateway's one exit routine.
 *
 * The first call runs its kind's steps. A later signal is ignored. A later
 * uncaught exception or watchdog exit is never held up by the exit already
 * running: it stops detached work and exits 1 at once.
 */
export function makeTerminate(
  deps: TerminateDeps,
  opts: { noticeWaitMs?: number; deadlineMs?: number } = {},
): (kind: TerminateKind, reason: string) => Promise<void> {
  let active: TerminateKind | undefined;
  let exited = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const step = (fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      try {
        deps.log(`shutdown step failed: ${(err as Error)?.message ?? String(err)}`);
      } catch {
        /* the log itself is what failed */
      }
    }
  };
  const drainNow = (kind: TerminateKind): Promise<void>[] => {
    let notices: Promise<void>[] = [];
    step(() => {
      notices = deps.drainNow(kind);
    });
    return notices;
  };
  const finish = (code: number): void => {
    if (exited) return;
    exited = true;
    clearTimeout(deadline);
    step(deps.removeRunState);
    deps.exit(code);
  };

  return (kind, reason) => {
    if (active !== undefined) {
      if (kind !== "uncaught" && kind !== "watchdog") return Promise.resolve();
      if (kind === active) return Promise.resolve();
      step(() => deps.log(`${reason} while ${active} shutdown was running; exiting now`));
      step(deps.closeAdmission);
      drainNow(kind);
      finish(1);
      return Promise.resolve();
    }
    active = kind;
    const steps = TERMINATE_STEPS[kind];
    const exitCode = steps.exitCode;
    if (exitCode !== undefined) {
      deadline = setTimeout(() => {
        step(() => deps.log(`shutdown did not finish by its deadline; forcing exit`));
        finish(1);
      }, opts.deadlineMs ?? TERMINATE_DEADLINE_MS);
      deadline.unref?.();
    }
    step(() => deps.log(`${reason}, shutting down…`));
    step(deps.closeAdmission);
    step(deps.stopTimers);
    if (steps.heartbeat === "mark-graceful") step(deps.markGracefulShutdown);
    if (steps.heartbeat === "clear") step(deps.clearHeartbeat);

    if (exitCode === undefined) {
      step(deps.removeRunState);
      return Promise.resolve();
    }
    if (steps.drain.kind === "graceful") {
      return guarded(deps.drainGracefully, step).then(() => finish(exitCode));
    }
    const notices = steps.drain.kind === "immediate" ? drainNow(kind) : [];
    const waitMs = steps.drain.kind === "immediate" ? (opts.noticeWaitMs ?? steps.drain.noticeWaitMs) : 0;
    // Awaited only when there is something to wait for, so an uncaught
    // exception reaches exit() without yielding to the event loop.
    if (waitMs <= 0 || notices.length === 0) {
      finish(exitCode);
      return Promise.resolve();
    }
    return waitForNotices(notices, waitMs, (m) => step(() => deps.log(m))).then(() => finish(exitCode));
  };
}

/** Run an async step; a throw or rejection is logged, never propagated. */
function guarded(fn: () => Promise<void>, step: (fn: () => void) => void): Promise<void> {
  let p: Promise<void>;
  try {
    p = fn();
  } catch (err) {
    p = Promise.reject(err);
  }
  return p.catch((err: unknown) =>
    step(() => {
      throw err;
    }),
  );
}

async function waitForNotices(notices: Promise<void>[], ms: number, log: (msg: string) => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  const settled = Promise.allSettled(notices).then(() => "settled" as const);
  const winner = await Promise.race([settled, timeout]);
  clearTimeout(timer);
  if (winner === "timeout") log(`exiting after ${ms}ms with thread notices still posting; some may not have landed`);
}
