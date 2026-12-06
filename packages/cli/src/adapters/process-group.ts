import type { ChildProcess } from "node:child_process";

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
