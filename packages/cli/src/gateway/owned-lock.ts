import * as fs from "node:fs";
import * as path from "node:path";
import { createJsonFile } from "./json-store";
import { recordedBy, type PsResult } from "./service-control/observe";

/**
 * A lock file that names its holder: a pid and its start time, so a reused
 * pid is not mistaken for the holder.
 *
 * Never removed or replaced by anyone but its holder. Deleting a file after
 * checking its content is never atomic, so a command that removed a stale
 * lock could remove a live one taken in between. A lock left by a command
 * that stopped is reported, and the operator removes it.
 */
export interface Holder {
  pid: number;
  startMs: number;
}

/** Creates the lock holding `self`, whole or not at all, only if it does not exist. */
export function createOwnedLock(file: string, self: Holder): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return createJsonFile(file, self, { mode: 0o600 });
}

export type LockFile = { kind: "missing" } | { kind: "held"; holder: Holder } | { kind: "unreadable" };

/** What the lock file holds now; "missing" when its holder released it in the meantime. */
export function readLock(file: string): LockFile {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  let v: Partial<Holder>;
  try {
    v = JSON.parse(text) as Partial<Holder>;
  } catch {
    return { kind: "unreadable" };
  }
  return typeof v?.pid === "number" && typeof v.startMs === "number"
    ? { kind: "held", holder: { pid: v.pid, startMs: v.startMs } }
    : { kind: "unreadable" };
}

export function holderIn(file: string): Holder | undefined {
  const lock = readLock(file);
  return lock.kind === "held" ? lock.holder : undefined;
}

/** Why the holder is provably gone, or undefined while it may still run. */
export function holderGone(ps: (pid: number) => PsResult, h: Holder): string | undefined {
  const seen = ps(h.pid);
  if (seen.kind === "gone") return `pid ${h.pid} is no longer running`;
  if (seen.kind === "failed") return undefined;
  return recordedBy(seen.startMs, h.startMs) ? undefined : `pid ${h.pid} now runs another process`;
}

export function releaseOwnedLock(file: string, self: Holder): void {
  const h = holderIn(file);
  if (h?.pid === self.pid && h.startMs === self.startMs) fs.rmSync(file, { force: true });
}
