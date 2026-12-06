import * as fs from "node:fs";
import * as path from "node:path";
import type { PsResult } from "./observe";
import { sameStart } from "./observe";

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
  /** Called before each file operation; tests interleave other commands here. */
  beforeFs?: (op: string) => void;
}

export type Locked<T> = { kind: "ran"; value: T } | { kind: "held"; message: string };

/** A reclaim guard older than this was left by a command that stopped mid-reclaim. */
export const RECLAIM_GUARD_STALE_MS = 10_000;

const guardFile = (d: LockDeps) => `${d.file}.reclaim`;

function readText(d: LockDeps, file: string): string | undefined {
  d.beforeFs?.(`read ${path.basename(file)}`);
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function holderIn(text: string | undefined): Holder | undefined {
  try {
    const v = JSON.parse(text ?? "") as Partial<Holder>;
    return typeof v.pid === "number" && typeof v.startMs === "number" ? { pid: v.pid, startMs: v.startMs } : undefined;
  } catch {
    return undefined;
  }
}

const isSelf = (d: LockDeps, h: Holder | undefined) => h?.pid === d.self.pid && h.startMs === d.self.startMs;

/** Creates `file` holding this command, only if it does not exist. */
function createExclusive(d: LockDeps, file: string): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  d.beforeFs?.(`create ${path.basename(file)}`);
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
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

function removeIfSelf(d: LockDeps, file: string): void {
  if (!isSelf(d, holderIn(readText(d, file)))) return;
  d.beforeFs?.(`remove ${path.basename(file)}`);
  fs.rmSync(file, { force: true });
}

/** The holder is no longer that process: its pid is gone, or now runs something started at another time. */
function stale(d: LockDeps, h: Holder): boolean {
  const seen = d.ps(h.pid);
  if (seen.kind === "gone") return true;
  if (seen.kind === "failed") return false;
  return !sameStart(seen.startMs, h.startMs);
}

type Reclaim = "replaced" | "taken" | "busy" | "guard-removed";

/** Removes a reclaim guard left more than RECLAIM_GUARD_STALE_MS ago. */
function removeStaleGuard(d: LockDeps): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(guardFile(d)).mtimeMs;
  } catch {
    return false;
  }
  if (Date.now() - mtimeMs <= RECLAIM_GUARD_STALE_MS) return false;
  d.beforeFs?.("remove stale guard");
  fs.rmSync(guardFile(d), { force: true });
  return true;
}

/**
 * Replaces a stale lock. Reclaims run one at a time under an O_EXCL guard,
 * and the lock is removed only if it still holds exactly the stale content
 * read before, so a lock another command took meanwhile is never touched.
 */
function reclaim(d: LockDeps, staleText: string): Reclaim {
  if (!createExclusive(d, guardFile(d))) return removeStaleGuard(d) ? "guard-removed" : "busy";
  try {
    if (readText(d, d.file) !== staleText) return "taken";
    d.beforeFs?.("remove stale lock");
    fs.rmSync(d.file, { force: true });
    return createExclusive(d, d.file) ? "replaced" : "taken";
  } finally {
    removeIfSelf(d, guardFile(d));
  }
}

function acquire(d: LockDeps): Locked<never> | undefined {
  if (createExclusive(d, d.file)) return undefined;
  const text = readText(d, d.file);
  const holder = holderIn(text);
  if (text === undefined || !holder) {
    return {
      kind: "held",
      message: `${d.file} exists but names no holder; another command may be starting. If no pmk gateway command runs, remove the file and run the command again.`,
    };
  }
  if (!stale(d, holder)) {
    return { kind: "held", message: `another gateway command (pid ${holder.pid}) is changing the service; nothing was changed. Run this again when it finishes.` };
  }
  switch (reclaim(d, text)) {
    case "replaced":
      d.say(`replaced a stale control lock left by pid ${holder.pid}, which is no longer running.`);
      return undefined;
    case "taken":
      return { kind: "held", message: `another gateway command took ${d.file} first; nothing was changed. Run this again when it finishes.` };
    case "busy":
      return { kind: "held", message: `another gateway command is replacing a stale ${d.file}; nothing was changed. Run this again when it finishes.` };
    case "guard-removed":
      return {
        kind: "held",
        message: `removed ${guardFile(d)}, left over ${RECLAIM_GUARD_STALE_MS / 1_000} s ago by a command that stopped while replacing a stale lock; nothing was changed. Run this again.`,
      };
  }
}

/**
 * Runs `fn` holding ~/.pmk/gateway/control.lock, so two commands never
 * change the service at once. A lock whose holder has exited is replaced,
 * and the replacement is said.
 */
export async function withControlLock<T>(d: LockDeps, fn: () => Promise<T>): Promise<Locked<T>> {
  const refused = acquire(d);
  if (refused) return refused;
  try {
    return { kind: "ran", value: await fn() };
  } finally {
    removeIfSelf(d, d.file);
  }
}
