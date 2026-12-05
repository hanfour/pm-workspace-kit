/**
 * Every way the gateway process ends, and what each one cleans up.
 *
 * The four exits used to clean up by hand at their own call sites, and each
 * forgot something different: an uncaught exception left reviews running
 * with their claims held, the watchdog exited before its thread notices were
 * sent, and neither removed runtime.json. The table below is the one place
 * that decides; the call sites only name their kind.
 *
 * The event that explains an exit is recorded by its caller, before it calls
 * here: the crash guard records `gateway.rejection`, the watchdog records
 * `gateway.offline` and alerts the admins, and a signal's graceful drain
 * broadcasts offline from inside the adapter.
 */
import { WATCHDOG_ALERT_TIMEOUT_MS } from "./slack/socket-watchdog";

export type TerminateKind = "signal" | "startup-failed" | "uncaught" | "watchdog";

type Drain =
  /** Stop the adapter: abort detached work, finish queued turns (bounded), broadcast offline. */
  | { kind: "graceful" }
  /** Abort and release detached work now; wait up to `noticeWaitMs` for its thread notices. */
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
  removeRunState: boolean;
  /** Absent: return to the caller, which reports the error and exits. */
  exitCode?: 0 | 1;
}

export const TERMINATE_STEPS: Readonly<Record<TerminateKind, TerminateSteps>> = {
  signal: { drain: { kind: "graceful" }, heartbeat: "mark-graceful", removeRunState: true, exitCode: 0 },
  "startup-failed": { drain: { kind: "none" }, heartbeat: "clear", removeRunState: true },
  // No notice wait: after an uncaught exception the process state is unknown,
  // and Node documents resuming the event loop then as unsafe.
  uncaught: { drain: { kind: "immediate", noticeWaitMs: 0 }, heartbeat: "keep", removeRunState: true, exitCode: 1 },
  watchdog: {
    drain: { kind: "immediate", noticeWaitMs: WATCHDOG_ALERT_TIMEOUT_MS },
    heartbeat: "keep",
    removeRunState: true,
    exitCode: 1,
  },
};

export interface TerminateDeps {
  log: (msg: string) => void;
  /** Stop the heartbeat ticker and the keep-awake child. */
  stopTimers: () => void;
  markGracefulShutdown: () => void;
  clearHeartbeat: () => void;
  /** Never rejects: the caller logs its own failures. */
  drainGracefully: () => Promise<void>;
  /** Abort and release detached work synchronously; returns the thread notices still posting. */
  drainNow: (kind: TerminateKind) => Promise<void>[];
  removeRunState: () => void;
  exit: (code: number) => void;
}

/**
 * Build the gateway's one exit routine. Runs once: a later call is ignored,
 * except an uncaught exception, which cannot wait for the exit in progress.
 */
export function makeTerminate(
  deps: TerminateDeps,
  opts: { noticeWaitMs?: number } = {},
): (kind: TerminateKind, reason: string) => Promise<void> {
  let started = false;
  return async (kind, reason) => {
    if (started && kind !== "uncaught") return;
    started = true;
    const steps = TERMINATE_STEPS[kind];
    deps.log(`${reason}, shutting down…`);
    deps.stopTimers();
    if (steps.heartbeat === "mark-graceful") deps.markGracefulShutdown();
    if (steps.heartbeat === "clear") deps.clearHeartbeat();
    if (steps.drain.kind === "graceful") await deps.drainGracefully();
    if (steps.drain.kind === "immediate") {
      const notices = drainSafely(deps, kind);
      const waitMs = opts.noticeWaitMs ?? steps.drain.noticeWaitMs;
      // Awaited only when there is something to wait for, so an uncaught
      // exception reaches exit() without yielding to the event loop.
      if (waitMs > 0 && notices.length > 0) await waitForNotices(notices, waitMs, deps.log);
    }
    if (steps.removeRunState) deps.removeRunState();
    if (steps.exitCode !== undefined) deps.exit(steps.exitCode);
  };
}

function drainSafely(deps: TerminateDeps, kind: TerminateKind): Promise<void>[] {
  try {
    return deps.drainNow(kind);
  } catch (err) {
    deps.log(`drain failed: ${(err as Error).message}`);
    return [];
  }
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
