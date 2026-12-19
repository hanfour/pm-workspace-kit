import * as fs from "node:fs";
import * as path from "node:path";
import { writeJsonFile } from "./json-store";
import { execFileSync } from "node:child_process";
import { isSafeRepoPath, resolveRepoSlug, type GithubExec } from "../adapters/github";
import { execInGroup } from "../adapters/process-group";
import { resolveProjectByRemote } from "../adapters/mra";
import { createOwnedLock, releaseOwnedLock } from "./owned-lock";
import { selfStartMs } from "./service-control/real-deps";
type RefusalCode = "invalid-input" | "workspace" | "busy" | "policy" | "identity" | "metadata" | "conflict" | "changed" | "authorization" | "operation";
export type AddRepoResult = {
  kind: "added" | "already-present";
  project: string;
} | {
  kind: "refused";
  code: RefusalCode;
};
export const reposExec: GithubExec = async (file, args, opts) => ({ stdout: await execInGroup(file, args, { ...opts, timeoutMs: opts.timeoutMs ?? 30000, leashed: true }) });
export const safeRepoSlug = (s: string): boolean => /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) && !s.endsWith(".git");
type Entry = {
  name: string;
  archived?: boolean;
  clone?: boolean;
  [key: string]: unknown;
};
export interface AddRepoInput {
  workspace: string;
  slug: string;
  token: string;
  expectedGhUser?: string;
  allowPublicRepos: boolean;
  repoAllowlist?: string[];
  authorize: () => Promise<boolean>;
  exec?: GithubExec;
  gh?: string;
}
function realDir(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory() && fs.realpathSync(p) === path.resolve(p);
  } catch {
    return false;
  }
}
function present(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
function git(p: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", p, ...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
}
function matching(p: string, slug: string): boolean {
  if (!realDir(p) || !realDir(path.join(p, ".git")) || present(path.join(p, ".git/objects/info/alternates")))
    return false;
  try {
    if (git(p, ["rev-parse", "--show-toplevel"]) !== fs.realpathSync(p))
      return false;
    git(p, ["rev-parse", "--verify", "HEAD^{commit}"]);
    const origin = git(p, ["config", "--get", "remote.origin.url"]);
    const m = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(origin);
    return !!m && m[1].toLowerCase() === slug.toLowerCase();
  } catch {
    return false;
  }
}
export async function addWorkspaceRepo(input: AddRepoInput): Promise<AddRepoResult> {
  const refused = (code: RefusalCode): AddRepoResult => ({ kind: "refused", code });
  if (!safeRepoSlug(input.slug) || !input.token || !path.isAbsolute(input.workspace))
    return refused("invalid-input");
  let workspace: string;
  try {
    workspace = fs.realpathSync(input.workspace);
  } catch {
    return refused("workspace");
  }
  const collab = path.join(workspace, ".collab"), manifest = path.join(collab, "repos.json");
  if (!realDir(workspace) || !realDir(collab))
    return refused("workspace");
  const lock = path.join(collab, "pmk-repos-add.lock"), holder = { pid: process.pid, startMs: selfStartMs() };
  let held = false;
  let staging: string | undefined;
  try {
    held = createOwnedLock(lock, holder);
    if (!held)
      return refused("busy");
    if (!fs.lstatSync(manifest).isFile() || fs.lstatSync(manifest).isSymbolicLink())
      return refused("workspace");
    const bytes = fs.readFileSync(manifest), mode = fs.statSync(manifest).mode & 0o7777;
    const data = JSON.parse(bytes.toString()) as { repos: Entry[] };
    if (!data || typeof data !== "object" || !Array.isArray(data.repos))
      return refused("workspace");
    const names = new Set<string>();
    for (const entry of data.repos) {
      if (!entry || typeof entry !== "object" || typeof entry.name !== "string" || !isSafeRepoPath(entry.name) || names.has(entry.name.toLowerCase()) || (entry.archived !== undefined && typeof entry.archived !== "boolean") || (entry.clone !== undefined && typeof entry.clone !== "boolean"))
        return refused("workspace");
      names.add(entry.name.toLowerCase());
      let component = workspace;
      for (const part of entry.name.split("/")) {
        component = path.join(component, part);
        if (present(component) && !realDir(component))
          return refused("workspace");
      }
    }
    const run = input.exec ?? reposExec, gh = input.gh ?? "gh";
    const env = { ...process.env, GH_TOKEN: input.token, GITHUB_TOKEN: input.token, GH_HOST: "github.com", GIT_TERMINAL_PROMPT: "0" };
    if (input.expectedGhUser) {
      const user = JSON.parse((await run(gh, ["api", "--hostname", "github.com", "user"], { env })).stdout);
      if (typeof user.login !== "string" || user.login !== input.expectedGhUser)
        return refused("identity");
    }
    const meta = JSON.parse((await run(gh, ["api", "--hostname", "github.com", `repos/${input.slug}`], { env })).stdout);
    if (typeof meta.full_name !== "string" || meta.full_name.toLowerCase() !== input.slug.toLowerCase() || !safeRepoSlug(meta.full_name) || meta.archived !== false || typeof meta.default_branch !== "string" || !meta.default_branch || typeof meta.size !== "number" || meta.size < 0 || !["private", "public", "internal"].includes(meta.visibility))
      return refused("metadata");
    if (meta.visibility === "public" && !input.allowPublicRepos)
      return refused("policy");
    let project = meta.full_name.split("/")[1] as string;
    for (const entry of data.repos) {
      if (matching(path.join(workspace, entry.name), input.slug)) {
        if (entry.archived)
          return refused("conflict");
        project = entry.name;
        break;
      }
    }
    const entry = data.repos.find(e => e.name.toLowerCase() === project.toLowerCase());
    if (entry?.archived || (entry && entry.name !== project))
      return refused("conflict");
    const dest = path.join(workspace, project);
    const existed = present(dest);
    if (existed && !matching(dest, input.slug))
      return refused("conflict");
    for (let ancestor = path.dirname(dest);; ancestor = path.dirname(ancestor)) {
      if (present(path.join(ancestor, ".git")))
        return refused("conflict");
      if (ancestor === path.dirname(ancestor))
        break;
    }
    if (!existed) {
      if (input.repoAllowlist && !input.repoAllowlist.includes(meta.full_name))
        return refused("policy");
      staging = fs.mkdtempSync(path.join(collab, "pmk-repo-"));
      const clone = path.join(staging, "clone");
      const cloneEnv = { ...env, GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${input.token}`).toString("base64")}`, GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: "", GIT_CONFIG_KEY_2: "core.hooksPath", GIT_CONFIG_VALUE_2: "/dev/null" };
      await run("git", ["-c", "core.hooksPath=/dev/null", "clone", "--single-branch", "--branch", meta.default_branch, "--", `https://github.com/${meta.full_name}.git`, clone], { env: cloneEnv, timeoutMs: 120000 });
      if (!matching(clone, input.slug))
        return refused("conflict");
    }
    const actualSlug = await resolveRepoSlug(existed ? workspace : staging!, existed ? project : "clone", { exec: run });
    if (!actualSlug || actualSlug.toLowerCase() !== input.slug.toLowerCase())
      return refused("conflict");
    if (input.repoAllowlist && !input.repoAllowlist.includes(actualSlug))
      return refused("policy");
    if (!await input.authorize())
      return refused("authorization");
    if (!realDir(collab) || !fs.lstatSync(manifest).isFile() || fs.lstatSync(manifest).isSymbolicLink() || !fs.readFileSync(manifest).equals(bytes))
      return refused("changed");
    if (!existed) {
      if (present(dest))
        return refused("conflict");
      fs.renameSync(path.join(staging!, "clone"), dest);
    }
    else if (!matching(dest, input.slug))
      return refused("conflict");
    const reconciled = entry?.clone === false;
    if (reconciled)
      entry.clone = true;
    if (!entry || reconciled) {
      if (!entry)
        data.repos.push({ name: project, clone: true, branch: meta.default_branch, description: "", archived: false });
      writeJsonFile(manifest, data, { mode });
    }
    const saved = JSON.parse(fs.readFileSync(manifest, "utf8"));
    if (!saved.repos.some((e: Entry) => e.name === project && !e.archived) || resolveProjectByRemote(workspace, input.slug) !== project)
      return refused("operation");
    return { kind: existed && entry && !reconciled ? "already-present" : "added", project };
  } catch {
    return refused("operation");
  } finally {
    try {
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
    } finally {
      if (held) releaseOwnedLock(lock, holder);
    }
  }
}
