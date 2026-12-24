/**
 * Where mra and its workspace are on this machine: the binary, the workspace
 * root, a repository inside it, and the repositories a workspace registers.
 * Split from adapters/mra.ts, which re-exports everything here.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, type Dirent } from "node:fs";
import * as path from "node:path";
import { homeDir } from "../home";

/** File mra creates at `mra init`; presence = workspace root. */
export const WORKSPACE_MARKER_PRIMARY = path.join(".collab", "repos.json");

/** Older / alternate markers we still detect for forward-compat. */
const WORKSPACE_MARKER_FALLBACKS = [
  ".collab",
  ".mra-config",
  "mra-workspace.json",
];

const FALLBACK_BIN_PATHS: string[] =
  process.platform === "win32"
    ? []
    : [
        path.join(homeDir(), ".local", "bin", "mra"),
        path.join(homeDir(), "multi-repo-agent", "bin", "mra.sh"),
        "/opt/homebrew/bin/mra",
        "/usr/local/bin/mra",
      ];

/**
 * Locate the `mra` executable. PATH first, then known install
 * locations. Returns undefined when mra is not installed.
 *
 * Note: many users alias `mra` as a shell function pointing at
 * `~/multi-repo-agent/bin/mra.sh`. `which mra` won't see shell
 * functions from non-interactive shells, so the fs fallback list
 * includes that canonical path.
 */
export function findMraBinary(): string | undefined {
  if (process.env.PMK_SKIP_MRA_PROBE === "1") return undefined;
  try {
    const out = execFileSync(
      process.platform === "win32" ? "where" : "which",
      ["mra"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
      .toString()
      .trim();
    const first = out.split(/\r?\n/)[0];
    if (first) return first;
  } catch {
    /* fall through to fs probe */
  }
  for (const p of FALLBACK_BIN_PATHS) {
    try {
      if (existsSync(p) && statSync(p).isFile()) return p;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/**
 * Walk up from `start` looking for a directory that holds an mra
 * workspace. Primary signal is `.collab/repos.json` (what `mra init`
 * creates); fallbacks accept just the `.collab` dir or older marker
 * files for forward-compat.
 */
export function findMraWorkspace(
  start: string = process.cwd(),
): string | undefined {
  let cur = path.resolve(start);
  while (true) {
    if (existsSync(path.join(cur, WORKSPACE_MARKER_PRIMARY))) return cur;
    for (const m of WORKSPACE_MARKER_FALLBACKS) {
      if (existsSync(path.join(cur, m))) return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/**
 * Resolve a repo identifier within the current mra workspace. Accepts
 * either a bare name (`erp/order` → `<workspace>/erp/order`) or an
 * absolute path. Returns the resolved absolute path or undefined if
 * the directory doesn't exist.
 */
export function resolveMraRepo(
  workspace: string,
  repo: string,
): string | undefined {
  const abs = path.isAbsolute(repo) ? repo : path.join(workspace, repo);
  if (!existsSync(abs)) return undefined;
  if (!statSync(abs).isDirectory()) return undefined;
  return abs;
}

export interface ReposJson {
  repos: Array<{ name: string; archived?: boolean; clone?: boolean }>;
}

/**
 * Map a GitHub `owner/repo` slug to the mra project NAME whose local clone's
 * origin points at it. Enumerates `.collab/repos.json` (all non-archived repos,
 * not just PKB-having ones). Used by the review flow to turn a PR link into the
 * `<project>` arg for `mra review`. Case-insensitive; `.git` stripped.
 */
export function resolveProjectByRemote(
  workspace: string,
  ownerRepo: string,
): string | undefined {
  const want = normalizeSlug(ownerRepo);
  // 1. Preferred: repos.json-registered (non-archived) repos — the mra-managed
  //    manifest. Fast path that respects the operator's curated set.
  const fromManifest = matchManifestRepo(workspace, want);
  if (fromManifest) return fromManifest;
  // 2. Fallback: any git repo physically present under the workspace whose
  //    origin matches. A cloned-but-UNREGISTERED repo (not in repos.json) can
  //    still be reviewed — `mra review` only needs the dir to exist; dep-graph
  //    context just degrades. Without this, a valid clone missing from the
  //    manifest is wrongly reported as "not in workspace" (live-found 2026-06-23).
  return matchWorkspaceDir(workspace, want);
}

function matchManifestRepo(workspace: string, want: string): string | undefined {
  const reposJson = path.join(workspace, ".collab", "repos.json");
  if (!existsSync(reposJson)) return undefined;
  let manifest: ReposJson;
  try {
    manifest = JSON.parse(readFileSync(reposJson, "utf8")) as ReposJson;
  } catch {
    return undefined;
  }
  for (const r of manifest.repos ?? []) {
    if (r.archived) continue;
    if (originSlugOf(path.join(workspace, r.name)) === want) return r.name;
  }
  return undefined;
}

function matchWorkspaceDir(workspace: string, want: string): string | undefined {
  let entries: Dirent[];
  try {
    entries = readdirSync(workspace, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    if (originSlugOf(path.join(workspace, e.name)) === want) return e.name;
  }
  return undefined;
}

/** `owner/repo` slug of a repo's `origin` remote, or undefined (not a git repo / no origin). */
function originSlugOf(repoPath: string): string | undefined {
  if (!existsSync(path.join(repoPath, ".git"))) return undefined;
  let remote = "";
  try {
    remote = execFileSync("git", ["-C", repoPath, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
  return remote ? normalizeSlug(remote) : undefined;
}

/** Reduce a remote URL or `owner/repo` to a lowercase `owner/repo` (no `.git`). */
function normalizeSlug(s: string): string {
  const noGit = s.replace(/\.git$/, "");
  const m = /[:/]([^/:]+\/[^/]+)$/.exec(noGit) ?? /^([^/]+\/[^/]+)$/.exec(noGit);
  return (m ? m[1] : noGit).toLowerCase();
}
