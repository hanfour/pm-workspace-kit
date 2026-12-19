/**
 * Prepare an ISOLATED checkout of a PR head for `mra review --pr`, in a
 * gateway-owned parallel workspace (never the operator's working clone). Uses
 * the real project NAME (so mra's dep-graph/consumer analysis works) by copying
 * .collab metadata; reference-clones to share the object store; physically
 * copies PKB (symlink would pollute the source clone via mra's writeback).
 * Verified constraints: project-path.sh (name must be workspace-contained),
 * review.sh (diff is local base...HEAD; HEAD must be the PR head).
 */
import type { PkbStatus } from "../../adapters/mra";
import { execInGroup } from "../../adapters/process-group";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { reviewWorkspaceDir } from "../config";

/** clone and fetch talk to GitHub; a stalled connection must not hold a run forever. */
const GIT_NETWORK_TIMEOUT_MS = 5 * 60 * 1000;
/** Every other git call here is local. */
const GIT_LOCAL_TIMEOUT_MS = 60 * 1000;

/**
 * Async on purpose: a synchronous git call blocks the event loop, so neither
 * the shutdown deadline nor a signal handler could run while it waits. The
 * run's abort signal and the timeout stop git and whatever it started.
 */
async function git(
  cwd: string,
  args: string[],
  opts: { signal?: AbortSignal; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<string> {
  const out = await execInGroup("git", args, {
    cwd, env: opts.env ?? process.env, signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS,
  });
  return out.trim();
}

/** PR-controlled metadata must never redirect filesystem operations outside the clone. */
function assertMetadataDirectory(cloneDir: string): void {
  const root = fs.realpathSync(cloneDir);
  for (const entry of [path.join(cloneDir, ".mra"), path.join(cloneDir, ".mra", "pkb")]) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(entry); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("unsafe PR metadata directory");
    const relative = path.relative(root, fs.realpathSync(entry));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("PR metadata escapes review clone");
    }
  }
}

/**
 * Whether a review should build the PKB before it runs, given mra's verdict on
 * it (`mra pkb-status`). Only when the PKB cannot be used as it is: a review
 * without one greps the whole codebase, hits --max-turns and comes back
 * REVIEW_INCOMPLETE. A stale PKB is still useful and the nightly refresh
 * rebuilds it; making the person wait up to 15 minutes for that (the old
 * "older than 7 days" rule) bought little. If mra could not be asked, review
 * without building rather than guess.
 */
export function pkbNeedsBuild(status: PkbStatus | undefined): boolean {
  return status !== undefined && (status.state === "missing" || status.state === "incomplete" || status.state === "invalid");
}

/**
 * Git env that authenticates github.com clone/fetch with a PINNED token via
 * `http.extraheader`, injected through GIT_CONFIG_* env vars (NOT process args,
 * so the token never appears in `ps`). This overrides the host's git credential
 * helper / active `gh` account — so clone+fetch use the SAME stable identity as
 * the `gh` POST, independent of which gh account is currently active. Without a
 * token, returns the ambient env unchanged. (Live-found 2026-06-23: a fresh
 * clone failed "Repository not found" because git used the active gh account,
 * which had flipped to one without access to the private repo.)
 */
/** True if `ref` resolves to a commit in the repo at `cwd` (quiet, no throw to caller). */
async function revParseOk(cwd: string, ref: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { signal });
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalise an SSH github remote to HTTPS so the pinned-token `http.extraheader`
 * applies. `git@github.com:owner/repo(.git)` (and `ssh://git@github.com/...`) →
 * `https://github.com/owner/repo.git`. HTTPS URLs and local-path origins (tests)
 * pass through unchanged. (Live-found 2026-06-23: 17/20 OneAD repos use SSH
 * origins; cloning those over SSH from the launchd gateway has no agent/keys.)
 */
export function toHttpsGithub(url: string): string {
  const m =
    /^git@github\.com:(.+?)(?:\.git)?$/.exec(url) ??
    /^ssh:\/\/git@github\.com\/(.+?)(?:\.git)?$/.exec(url);
  return m ? `https://github.com/${m[1]}.git` : url;
}

function gitAuthEnv(token?: string): NodeJS.ProcessEnv {
  if (!token) return process.env;
  const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}`,
  };
}

/**
 * Copy the workspace-level .collab metadata (repos.json, dep-graph.json) from
 * the operator's main workspace into the gateway-owned review workspace so
 * `mra review` runs under the real project name with consumer/dep-graph context.
 *
 * Best-effort by design: a missing source file is intentionally skipped, not an
 * error. `mra review` tolerates an absent dep-graph.json (it guards it with
 * `[[ -f ]]`), so absence merely drops cross-project consumer analysis rather
 * than failing the review. Overwrites on each prepare to stay fresh.
 */
export function ensureReviewWorkspaceMeta(mainWorkspace: string, reviewWorkspace: string): void {
  const dst = path.join(reviewWorkspace, ".collab");
  fs.mkdirSync(dst, { recursive: true });
  for (const f of ["repos.json", "dep-graph.json"]) {
    const src = path.join(mainWorkspace, ".collab", f);
    // best-effort: skip silently if the source file isn't present (see contract above)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dst, f));
  }
}

/** Where every review run keeps its private workspace, one directory per run. */
export function reviewRunsDir(): string {
  return path.join(reviewWorkspaceDir(), "runs");
}

/**
 * A path for one run's workspace. Nothing is created here: the directory
 * appears when the metadata is copied in, and the run that asked for the path
 * removes it with {@link removeReviewRunDir} when it ends.
 */
export function newReviewRunDir(): string {
  return path.join(reviewRunsDir(), randomUUID());
}

/** Remove one run's workspace: the clone, the copied metadata, everything. */
export function removeReviewRunDir(runDir: string): void {
  fs.rmSync(runDir, { recursive: true, force: true });
}

/**
 * How old a leftover run workspace must be before startup removes it.
 *
 * Far beyond any review child's lifetime on purpose. The directory's age says
 * when the run started, not whether its mra has exited: the clone and review
 * timeouts live in the gateway process, and a child that
 * outlives a crashed gateway can keep working well past the 45 minutes after
 * which its claim is released. Deleting a checkout under it would corrupt a
 * review; a leftover costs only disk, so this waits a day.
 */
export const REVIEW_RUN_LEFTOVER_MS = 24 * 60 * 60 * 1000;

/** The shape of the names {@link newReviewRunDir} creates (`randomUUID`). */
const RUN_DIR_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** True for a real directory; false for a symlink, a file, or nothing there. */
function isRealDirectory(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Remove run workspaces a previous gateway process left behind (it exited
 * before the run's own cleanup). Returns how many were removed.
 *
 * It deletes recursively, so it only touches what a run provably created: the
 * root must be a real directory (a symlinked root would aim the sweep at
 * whatever it points to), and an entry must be a real directory named as
 * {@link newReviewRunDir} names them. Anything else is left alone.
 */
export function sweepStaleReviewRuns(
  maxAgeMs: number = REVIEW_RUN_LEFTOVER_MS,
  now: number = Date.now(),
  runsDir: string = reviewRunsDir(),
): number {
  if (!isRealDirectory(runsDir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(runsDir)) {
    if (!RUN_DIR_NAME.test(name)) continue;
    const runDir = path.join(runsDir, name);
    try {
      const stat = fs.lstatSync(runDir);
      if (!stat.isDirectory() || now - stat.mtimeMs < maxAgeMs) continue;
      removeReviewRunDir(runDir);
      removed++;
    } catch {
      // Vanished or unreadable: leave it for the next start rather than abort the sweep.
    }
  }
  return removed;
}

export async function prepareReviewClone(args: {
  mainClone: string; reviewWorkspace: string; project: string;
  slug: string; pr: number; expectedHeadSha: string; baseRef: string;
  /** Pinned token for git clone/fetch auth (via http.extraheader). Undefined → ambient git creds. */
  ghToken?: string;
  /** The run's abort signal: a shutdown stops whatever git call is running. */
  signal?: AbortSignal;
}): Promise<{ ok: true; cloneDir: string; baseRef: string } | { ok: false; reason: string }> {
  const cloneDir = path.join(args.reviewWorkspace, args.project);
  // Authenticate clone+fetch with the pinned token so they don't depend on the
  // host's active gh account (git's credential helper otherwise uses it).
  const env = gitAuthEnv(args.ghToken);
  const { signal } = args;
  try {
    // Normalise SSH→HTTPS so the pinned-token extraheader can authenticate the
    // clone regardless of the main clone's remote protocol (most OneAD repos
    // are SSH, which the launchd gateway can't auth).
    const originUrl = toHttpsGithub(await git(args.mainClone, ["remote", "get-url", "origin"], { signal }));
    if (!fs.existsSync(cloneDir)) {
      // --reference shares the object store with the main clone (cheap). Per Task 0
      // spike: switch to a plain `git clone <originUrl> <cloneDir>` if --reference is unsafe.
      await git(args.mainClone, ["clone", "--reference", args.mainClone, originUrl, cloneDir],
        { signal, env, timeoutMs: GIT_NETWORK_TIMEOUT_MS });
    }
    await git(cloneDir, ["fetch", "origin", `pull/${args.pr}/head`], { signal, env, timeoutMs: GIT_NETWORK_TIMEOUT_MS });
    await git(cloneDir, ["checkout", "--detach", "FETCH_HEAD"], { signal });
    const head = await git(cloneDir, ["rev-parse", "HEAD"], { signal });
    if (head !== args.expectedHeadSha) {
      return { ok: false, reason: `head-mismatch: local ${head.slice(0, 8)} != pr ${args.expectedHeadSha.slice(0, 8)}` };
    }
    assertMetadataDirectory(cloneDir);
    // physical PKB copy (NEVER symlink — mra writes back post-review)
    const pkbSrc = path.join(args.mainClone, ".mra", "pkb");
    if (fs.existsSync(pkbSrc)) {
      const pkbDst = path.join(cloneDir, ".mra", "pkb");
      fs.rmSync(pkbDst, { recursive: true, force: true });
      fs.cpSync(pkbSrc, pkbDst, { recursive: true });
    }
    // Best-effort empty-diff guard. A fresh clone only has origin/<branch> for
    // non-default branches, so the bare base (e.g. "FIN-dev") can be an unknown
    // revision — resolve to origin/<base>. If neither resolves, skip this
    // pre-check and let mra compute the diff itself (it does its own base
    // resolution). Live-found 2026-06-23 (finance-system-ui base=FIN-dev).
    const base = (await revParseOk(cloneDir, args.baseRef, signal))
      ? args.baseRef
      : (await revParseOk(cloneDir, `origin/${args.baseRef}`, signal))
        ? `origin/${args.baseRef}`
        : undefined;
    if (base) {
      const diff = await git(cloneDir, ["diff", `${base}...HEAD`, "--name-only"], { signal });
      if (!diff.trim()) return { ok: false, reason: "empty-diff" };
    }
    return { ok: true, cloneDir, baseRef: args.baseRef };
  } catch (err) {
    return { ok: false, reason: `prepare-failed: ${(err as Error).message}` };
  }
}
