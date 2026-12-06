import * as fs from "node:fs";
import * as path from "node:path";
import type { PsResult } from "./observe";
import { SAME_START_MS } from "./observe";

/** Who holds the control lock: a pid and its start time, so a reused pid is not mistaken for the holder. */
interface Holder {
  pid: number;
  startMs: number;
}

export interface LockDeps {
  file: string;
  self: Holder;
  ps: (pid: number) => PsResult;
  say: (line: string) => void;
}

export type Locked<T> = { kind: "ran"; value: T } | { kind: "held"; message: string };

function readHolder(file: string): Holder | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Holder>;
    return typeof v.pid === "number" && typeof v.startMs === "number" ? { pid: v.pid, startMs: v.startMs } : undefined;
  } catch {
    return undefined;
  }
}

function create(d: LockDeps): boolean {
  fs.mkdirSync(path.dirname(d.file), { recursive: true });
  let fd: number;
  try {
    fd = fs.openSync(d.file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    fs.writeSync(fd, JSON.stringify(d.self));
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/** The holder is no longer that process: its pid is gone, or now runs something started at another time. */
function stale(d: LockDeps, h: Holder): boolean {
  const seen = d.ps(h.pid);
  if (seen.kind === "gone") return true;
  if (seen.kind === "failed") return false;
  return Math.abs(seen.startMs - h.startMs) > SAME_START_MS;
}

/**
 * Moves the stale lock out of the way. A rename is atomic, so when two
 * commands replace the same stale lock, the one that moved a fresh lock
 * instead puts it back and gives way.
 */
function setAside(d: LockDeps, stale: Holder): boolean {
  const aside = `${d.file}.stale-${d.self.pid}`;
  try {
    fs.renameSync(d.file, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  const moved = readHolder(aside);
  if (moved && (moved.pid !== stale.pid || moved.startMs !== stale.startMs)) {
    try {
      fs.linkSync(aside, d.file);
    } catch {
      // Someone created a lock meanwhile; theirs stands.
    }
    fs.rmSync(aside, { force: true });
    return false;
  }
  fs.rmSync(aside, { force: true });
  return true;
}

function release(d: LockDeps): void {
  const h = readHolder(d.file);
  if (h && h.pid === d.self.pid && h.startMs === d.self.startMs) fs.rmSync(d.file, { force: true });
}

/**
 * Runs `fn` holding ~/.pmk/gateway/control.lock, so two commands never
 * change the service at once. A lock whose holder has exited is replaced,
 * and the replacement is said.
 */
export async function withControlLock<T>(d: LockDeps, fn: () => Promise<T>): Promise<Locked<T>> {
  if (!create(d)) {
    const holder = readHolder(d.file);
    if (!holder) {
      return {
        kind: "held",
        message: `${d.file} exists but names no holder; another command may be starting. If no pmk gateway command runs, remove the file and run the command again.`,
      };
    }
    if (!stale(d, holder)) {
      return { kind: "held", message: `another gateway command (pid ${holder.pid}) is changing the service; nothing was changed. Run this again when it finishes.` };
    }
    if (!setAside(d, holder) || !create(d)) {
      return { kind: "held", message: `another gateway command took ${d.file} first; nothing was changed. Run this again when it finishes.` };
    }
    d.say(`replaced a stale control lock left by pid ${holder.pid}, which is no longer running.`);
  }
  try {
    return { kind: "ran", value: await fn() };
  } finally {
    release(d);
  }
}
