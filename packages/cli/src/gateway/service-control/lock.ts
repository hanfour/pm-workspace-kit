import * as fs from "node:fs";
import * as path from "node:path";
import type { PsResult } from "./observe";
import { recordedBy } from "./observe";

/** Who holds the control lock: a pid and its start time, so a reused pid is not mistaken for the holder. */
interface Holder {
  pid: number;
  startMs: number;
}

export interface LockDeps {
  file: string;
  self: Holder;
  ps: (pid: number) => PsResult;
}

export type Locked<T> = { kind: "ran"; value: T } | { kind: "held"; message: string };

function holderIn(file: string): Holder | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Holder>;
    return typeof v.pid === "number" && typeof v.startMs === "number" ? { pid: v.pid, startMs: v.startMs } : undefined;
  } catch {
    return undefined;
  }
}

/** Creates the lock holding this command, only if it does not exist. */
function createExclusive(d: LockDeps): boolean {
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

/** Why the holder is provably gone, or undefined while it may still run. */
function holderGone(d: LockDeps, h: Holder): string | undefined {
  const seen = d.ps(h.pid);
  if (seen.kind === "gone") return `pid ${h.pid} is no longer running`;
  if (seen.kind === "failed") return undefined;
  return recordedBy(seen.startMs, h.startMs) ? undefined : `pid ${h.pid} now runs another process`;
}

const removeHint = (d: LockDeps) =>
  `Remove it with \`rm ${d.file}\` and run this again; that is safe only if no pmk gateway command runs.`;

/**
 * Never removes or replaces a lock it did not create. Deleting a file after
 * checking its content is never atomic, so a command that removed a stale
 * lock could remove a live one taken in between. A lock left by a command
 * that stopped is removed by the operator.
 */
function refusal(d: LockDeps): string {
  const holder = holderIn(d.file);
  if (!holder) {
    return `${d.file} exists but names no holder (another command may be starting); nothing was changed. ${removeHint(d)}`;
  }
  const gone = holderGone(d, holder);
  if (gone) {
    return `${d.file} was left by a gateway command that did not finish: ${gone}. Nothing was changed. ${removeHint(d)}`;
  }
  return `another gateway command (pid ${holder.pid}) is changing the service; nothing was changed. Run this again when it finishes.`;
}

function removeIfSelf(d: LockDeps): void {
  const h = holderIn(d.file);
  if (h?.pid === d.self.pid && h.startMs === d.self.startMs) fs.rmSync(d.file, { force: true });
}

/**
 * Runs `fn` holding ~/.pmk/gateway/control.lock, so two commands never
 * change the service at once.
 */
export async function withControlLock<T>(d: LockDeps, fn: () => Promise<T>): Promise<Locked<T>> {
  if (!createExclusive(d)) return { kind: "held", message: refusal(d) };
  try {
    return { kind: "ran", value: await fn() };
  } finally {
    removeIfSelf(d);
  }
}
