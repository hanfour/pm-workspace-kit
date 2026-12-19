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
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gatewayDir } from "./config";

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

interface Owner {
  pid: number;
  acquiredAt: number;
}

interface AuthorizationLock {
  readonly release: () => void;
}

type Attempt = { lock: AuthorizationLock } | { heldBy: "self" } | { heldBy: "other"; pid?: number };

const OWNER_MARKER = /^owner-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function removeOwner(lock: string, marker: string): void {
  try {
    fs.unlinkSync(path.join(lock, marker));
    // Only remove an empty directory. A successor is published nonempty.
    fs.rmdirSync(lock);
  } catch {
    /* Already released, raced another reaper, or unable to clean up. */
  }
}

function ownerExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM and other probe failures cannot establish that the owner exited.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function inspectLock(lock: string, stat: fs.Stats, staleMs: number): Attempt {
  const busy = { heldBy: "other" } as const;
  if (!stat.isDirectory()) return busy;
  try {
    const entries = fs.readdirSync(lock);
    if (entries.length === 0) {
      // Legacy writers created the directory before writing their owner file.
      if (Date.now() - stat.mtimeMs > staleMs) fs.rmdirSync(lock);
      return busy;
    }
    const [marker] = entries;
    if (entries.length !== 1 || (marker !== "owner" && !OWNER_MARKER.test(marker))) return busy;
    const file = path.join(lock, marker);
    if (!fs.lstatSync(file).isFile()) return busy;
    const { pid, acquiredAt } = JSON.parse(fs.readFileSync(file, "utf8")) as Owner;
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
        !Number.isSafeInteger(acquiredAt) || acquiredAt < 0) return busy;
    if (pid === process.pid) return { heldBy: "self" };
    if (ownerExited(pid)) removeOwner(lock, marker);
    return { heldBy: "other", pid };
  } catch {
    // Malformed, unreadable, or changed while inspecting. Retry until timeout.
    return busy;
  }
}

function tryAcquire(staleMs: number): Attempt {
  const lock = authorizationLockPath();
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  // POSIX rename can replace an empty directory. Respect the grace period
  // for legacy directories already present when we check.
  const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (stat) return inspectLock(lock, stat, staleMs);

  const marker = `owner-${randomUUID()}`;
  const staging = fs.mkdtempSync(`${lock}.tmp-`);
  try {
    fs.writeFileSync(
      path.join(staging, marker),
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now() } satisfies Owner),
      { mode: 0o600, flag: "wx" },
    );
    fs.renameSync(staging, lock);
    return { lock: { release: () => removeOwner(lock, marker) } };
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTEMPTY") return { heldBy: "other" };
    throw error;
  }
}

function syncSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
  const { acquireTimeoutMs, staleMs, pollMs } = { ...DEFAULTS, ...opts };
  const deadline = Date.now() + acquireTimeoutMs;
  for (;;) {
    const attempt = tryAcquire(staleMs);
    if ("lock" in attempt) return attempt.lock;
    if (attempt.heldBy === "self") throw new AuthorizationLockBusyError(process.pid);
    if (Date.now() >= deadline) {
      throw new AuthorizationLockBusyError(attempt.pid);
    }
    syncSleep(pollMs);
  }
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
      const attempt = tryAcquire(staleMs);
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
