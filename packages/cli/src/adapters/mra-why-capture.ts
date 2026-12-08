/**
 * The online half of a review with history: `mra why <project> --capture-diff
 * <base>...<head> --json` looks up the pull requests behind the lines a diff
 * changes and stores what it finds. The review itself then reads only that
 * store (`MRA_REVIEW_WHY=1`, offline by design), so this runs first.
 *
 * A capture never decides whether the review runs: every way it can go wrong
 * comes back as `{ ok: false, reason }` for the gateway log.
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { findMraBinary, MRA_PROBE_TTL_MS, mraBinaryCacheKey, resolveReviewBaseSha, spawnMraCommand, strippedChildEnv } from "./mra";

/** mra's own bound is 90 s; this leaves it room to stop by itself and report. */
export const WHY_CAPTURE_TIMEOUT_MS = 150_000;

export type WhyCaptureStop = "budget-requests" | "budget-seconds";

export type WhyCaptureResult =
  | { ok: true; captured: number; prs: number; stopped: WhyCaptureStop | null; ms: number }
  | { ok: false; reason: string; ms: number };

// Keyed by install, so an mra replaced or edited in place is asked again. A
// "no" also expires: a shim's file stays the same when the mra behind it is
// upgraded.
const captureSupport = new Map<string, { supported: boolean; expiresAt: number }>();

function helpText(binary: string, argv: string[]): string | undefined {
  try {
    return execFileSync(binary, argv, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return undefined;
  }
}

/**
 * Whether this mra takes `why --capture-diff`. "unknown" when `--help` could
 * not be read, which says nothing about its version; only a definite answer
 * is cached. `why --help` is asked only of an mra that lists `why`: an mra
 * older than the command could read `why --help` as project names to launch.
 */
export function whyCaptureSupport(binary: string): "yes" | "no" | "unknown" {
  const key = mraBinaryCacheKey(binary);
  const cached = captureSupport.get(key);
  if (cached !== undefined && (cached.supported || cached.expiresAt > Date.now())) return cached.supported ? "yes" : "no";
  const top = helpText(binary, ["--help"]);
  if (top === undefined) return "unknown";
  let supported = false;
  if (/^\s*why\s/m.test(top)) {
    const why = helpText(binary, ["why", "--help"]);
    if (why === undefined) return "unknown";
    supported = /--capture-diff\b/.test(why);
  }
  captureSupport.set(key, { supported, expiresAt: Date.now() + MRA_PROBE_TTL_MS });
  return supported ? "yes" : "no";
}

const STOPS: ReadonlySet<unknown> = new Set<WhyCaptureStop | null>([null, "budget-requests", "budget-seconds"]);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** The capture's counts out of its stdout (io.mra.why-capture/v1), or undefined. */
export function parseWhyCapture(stdout: string): { captured: number; prs: number; stopped: WhyCaptureStop | null } | undefined {
  const line = stdout.trim().split("\n").pop() ?? "";
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!parsed || parsed.schema !== "io.mra.why-capture/v1") return undefined;
  const stopped = parsed.stopped ?? null;
  if (!isCount(parsed.captured) || !isCount(parsed.prs) || !STOPS.has(stopped)) return undefined;
  return { captured: parsed.captured, prs: parsed.prs, stopped: stopped as WhyCaptureStop | null };
}

/**
 * Capture the history of the lines `base...head` changes. `cwd` is the
 * workspace the review runs in; the project's checkout is under it. `token`,
 * when given, is the GitHub credential the lookups use (as GH_TOKEN), so they
 * read as the review's pinned account, not whichever account gh has active.
 */
export async function runMraWhyCapture(args: {
  project: string;
  cwd: string;
  headSha: string;
  baseSha?: string;
  baseRef?: string;
  token?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<WhyCaptureResult> {
  const started = Date.now();
  const failed = (reason: string): WhyCaptureResult => ({ ok: false, reason, ms: Date.now() - started });
  const binary = findMraBinary();
  if (!binary) return failed("`mra` binary not found on PATH");
  const support = whyCaptureSupport(binary);
  if (support !== "yes") {
    return failed(support === "no"
      ? "installed `mra` has no `why --capture-diff`"
      : "could not read `mra --help` to check for `why --capture-diff`");
  }
  const baseSha = resolveReviewBaseSha(path.join(args.cwd, args.project), args.headSha, args.baseSha, args.baseRef);
  if (!baseSha) return failed("cannot resolve the review's base SHA");

  const env = strippedChildEnv();
  // The capture is the online step: an inherited MRA_WHY_OFFLINE would make it
  // read nothing and report every PR as not captured.
  delete env.MRA_WHY_OFFLINE;
  env.MRA_WORKSPACE = args.cwd;
  if (args.token !== undefined) env.GH_TOKEN = args.token;
  const raw = await spawnMraCommand(
    binary,
    ["why", args.project, "--capture-diff", `${baseSha}...${args.headSha}`, "--json"],
    args.cwd,
    env,
    args.timeoutMs ?? WHY_CAPTURE_TIMEOUT_MS,
    undefined,
    args.signal,
  );
  if (!raw.ok) return failed(raw.reason ?? "mra why failed");
  const counts = parseWhyCapture(raw.stdout);
  if (!counts) return failed("mra why printed no io.mra.why-capture/v1 result");
  return { ok: true, ...counts, ms: Date.now() - started };
}
