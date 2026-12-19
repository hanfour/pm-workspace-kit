import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

interface Owner {
  pid: number;
  acquiredAt: number;
}

export interface DirectoryLock {
  readonly release: () => void;
}

type Attempt = { lock: DirectoryLock } | { heldBy: "self" } | { heldBy: "other"; pid?: number };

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

export function tryAcquireDirectoryLock(lock: string, staleMs: number): Attempt {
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

export function acquireDirectoryLockSync(
  lockPath: string,
  { acquireTimeoutMs, staleMs, pollMs }: { acquireTimeoutMs: number; staleMs: number; pollMs: number },
  busyError: (pid?: number) => Error,
): DirectoryLock {
  const deadline = Date.now() + acquireTimeoutMs;
  for (;;) {
    const attempt = tryAcquireDirectoryLock(lockPath, staleMs);
    if ("lock" in attempt) return attempt.lock;
    // Blocking this event loop would also prevent a local holder from releasing.
    if (attempt.heldBy === "self") throw busyError(process.pid);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw busyError(attempt.pid);
    syncSleep(Math.min(pollMs, remaining));
  }
}

export function withDirectoryLockSync<T>(lockPath: string, fn: () => T): T {
  const lock = acquireDirectoryLockSync(
    lockPath,
    { acquireTimeoutMs: 500, staleMs: 120_000, pollMs: 5 },
    () => new Error("directory lock is busy"),
  );
  try {
    return fn();
  } finally {
    lock.release();
  }
}
