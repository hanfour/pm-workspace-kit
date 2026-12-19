/**
 * The single cross-process authorization lock shared by gateway-config
 * writers and the GitHub-approve POST path (#90 — the #70 release-veto
 * precondition).
 *
 * Why it exists: `ApproveFlow.publishReservation` re-validates live policy with
 * a three-phase revision fence before POSTing, but fences are reads — they
 * cannot exclude a writer landing between the last read and the POST. This
 * lock makes them mutually exclusive: while the approve critical section
 * holds it, `saveGatewayConfig` blocks (bounded), so every config write is
 * serialized either wholly before the section's policy reads (the fences
 * then reject) or wholly after the POST completes.
 *
 * Publish a nonempty directory at ~/.pmk/gateway/authorization.lock/
 * by atomic rename. Each acquisition has a unique owner filename, so a
 * delayed release or competing reaper cannot unlink a successor's marker.
 * A live holder may be waiting on GitHub for arbitrarily long.
 */
import * as path from "node:path";
import { gatewayDir } from "./config";
import {
  acquireDirectoryLockSync,
  type DirectoryLock as AuthorizationLock,
  tryAcquireDirectoryLock,
} from "./directory-lock";

export class AuthorizationLockBusyError extends Error {
  constructor(heldByPid?: number) {
    super(
      `authorization lock is busy${heldByPid ? ` (held by pid ${heldByPid})` : ""} — ` +
        "a GitHub approve may be in flight; retry shortly",
    );
    this.name = "AuthorizationLockBusyError";
  }
}

export interface AuthorizationLockOptions {
  /** Give up acquiring after this long. Default 15s. */
  acquireTimeoutMs?: number;
  /** Grace period for an empty, ownerless lock directory only. Default 120s. */
  staleMs?: number;
  /** Retry cadence while waiting. Default 50ms. */
  pollMs?: number;
}

const DEFAULTS = { acquireTimeoutMs: 15_000, staleMs: 120_000, pollMs: 50 };

export function authorizationLockPath(): string {
  return path.join(gatewayDir(), "authorization.lock");
}

/**
 * Synchronous acquire for the (sync) config-write path.
 *
 * - Held by ANOTHER process: block-spin up to `acquireTimeoutMs` (a foreign
 *   event loop keeps running; the hold is seconds).
 * - Held by THIS process (an in-flight approve section on the same event
 *   loop): throw {@link AuthorizationLockBusyError} IMMEDIATELY — spinning
 *   here would starve the very section we are waiting on. The admin surface
 *   reports it honestly ("approve in flight; retry shortly") instead of
 *   writing around the lock.
 */
export function acquireAuthorizationLockSync(opts: AuthorizationLockOptions = {}): AuthorizationLock {
  return acquireDirectoryLockSync(
    authorizationLockPath(),
    { ...DEFAULTS, ...opts },
    (pid) => new AuthorizationLockBusyError(pid),
  );
}

export function releaseAuthorizationLock(lock: AuthorizationLock): void {
  lock.release();
}

/**
 * In-process FIFO chain: two async sections in the SAME process serialize
 * here first (fair, no fs polling against ourselves), then take the file
 * lock to exclude OTHER processes.
 */
let inProcessChain: Promise<unknown> = Promise.resolve();

/**
 * Run `fn` while holding the authorization lock (async acquire). Used by the
 * approve POST critical section: policy reads, preflights, and the POST all
 * happen under the same hold, excluding concurrent config writes.
 */
export function withAuthorizationLock<T>(
  fn: () => Promise<T> | T,
  opts: AuthorizationLockOptions = {},
): Promise<T> {
  const { acquireTimeoutMs, staleMs, pollMs } = { ...DEFAULTS, ...opts };
  const run = async (): Promise<T> => {
    const deadline = Date.now() + acquireTimeoutMs;
    let lock: AuthorizationLock;
    for (;;) {
      const attempt = tryAcquireDirectoryLock(authorizationLockPath(), staleMs);
      if ("lock" in attempt) {
        lock = attempt.lock;
        break;
      }
      // heldBy "self" can only mean a sync holder or a leaked release on this
      // pid — the chain already serialized async sections. Treat it like any
      // contended hold: poll until free or timed out.
      if (Date.now() >= deadline) {
        throw new AuthorizationLockBusyError(
          attempt.heldBy === "other" ? attempt.pid : process.pid,
        );
      }
      await new Promise<void>((r) => setTimeout(r, pollMs));
    }
    try {
      return await fn();
    } finally {
      releaseAuthorizationLock(lock);
    }
  };
  // Chain regardless of the predecessor's outcome (its errors surface to its
  // own caller; the chain link swallows them so the queue never jams).
  const next = inProcessChain.then(run, run);
  inProcessChain = next.catch(() => undefined);
  return next;
}
