import { execFileSync } from "node:child_process";
import { SERVICE_LABEL, serviceLabelValid } from "./run-state";

/** `launchctl print` is a read: a few seconds is plenty. */
export const PRINT_TIMEOUT_MS = 5_000;

/** What `launchctl print gui/<uid>/<label>` showed. */
export type PrintResult =
  | { kind: "not-listed" }
  | { kind: "printed"; text: string }
  /** No answer: a timeout, or launchctl could not be run. Says nothing about the label. */
  | { kind: "failed"; reason: string };

/**
 * Read-only: runs `launchctl print` and nothing else, with a timeout, so a
 * hung launchctl cannot hang the caller. A non-zero exit means launchd does
 * not list the label.
 */
export function printService(
  label: string,
  uid: number,
  o: { binary?: string; timeoutMs?: number } = {},
): PrintResult {
  if (!serviceLabelValid(label)) return { kind: "failed", reason: `invalid service label: ${label}` };
  const timeoutMs = o.timeoutMs ?? PRINT_TIMEOUT_MS;
  try {
    const text = execFileSync(o.binary ?? "launchctl", ["print", `gui/${uid}/${label}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: timeoutMs,
    });
    return { kind: "printed", text };
  } catch (error) {
    const e = error as { code?: string; signal?: string | null; status?: number | null; message?: string };
    if (e.code === "ETIMEDOUT" || (typeof e.signal === "string" && e.signal.length > 0)) {
      return { kind: "failed", reason: `launchctl print did not return within ${timeoutMs / 1000}s` };
    }
    if (typeof e.status === "number") return { kind: "not-listed" };
    return { kind: "failed", reason: `launchctl print could not run: ${e.message ?? String(error)}` };
  }
}

/**
 * How to make launchd run the plist on disk, by hand, until a command does
 * it safely. Never `bootout && bootstrap`: that sequence took the service
 * down twice.
 */
export function reloadSteps(uid: number, plistPath: string, label = SERVICE_LABEL): string[] {
  const target = `gui/${uid}/${label}`;
  return [
    `1. launchctl bootout ${target}`,
    `2. wait until \`launchctl print ${target}\` reports the service is not found`,
    `3. launchctl bootstrap gui/${uid} ${plistPath}   (retry if it says Input/output error)`,
    "Why: bootout returns while the job is still unloading, so a bootstrap run straight after it fails and leaves the service down.",
  ];
}
