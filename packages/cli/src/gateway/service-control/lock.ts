import { createOwnedLock, holderGone, holderIn, releaseOwnedLock, type Holder } from "../owned-lock";
import type { PsResult } from "./observe";

export interface LockDeps {
  file: string;
  self: Holder;
  ps: (pid: number) => PsResult;
}

export type Locked<T> = { kind: "ran"; value: T } | { kind: "held"; message: string };

const removeHint = (d: LockDeps) =>
  `Remove it with \`rm ${d.file}\` and run this again; that is safe only if no pmk gateway command runs.`;

/** Never removes or replaces a lock it did not create (see owned-lock.ts). */
function refusal(d: LockDeps): string {
  const holder = holderIn(d.file);
  if (!holder) {
    return `${d.file} exists but names no holder (another command may be starting); nothing was changed. ${removeHint(d)}`;
  }
  const gone = holderGone(d.ps, holder);
  if (gone) {
    return `${d.file} was left by a gateway command that did not finish: ${gone}. Nothing was changed. ${removeHint(d)}`;
  }
  return `another gateway command (pid ${holder.pid}) is changing the service; nothing was changed. Run this again when it finishes.`;
}

/**
 * Runs `fn` holding ~/.pmk/gateway/control.lock, so two commands never
 * change the service at once.
 */
export async function withControlLock<T>(d: LockDeps, fn: () => Promise<T>): Promise<Locked<T>> {
  if (!createOwnedLock(d.file, d.self)) return { kind: "held", message: refusal(d) };
  try {
    return { kind: "ran", value: await fn() };
  } finally {
    releaseOwnedLock(d.file, d.self);
  }
}
