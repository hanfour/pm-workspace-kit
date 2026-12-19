import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import nativeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { addWorkspaceRepo, type AddRepoInput } from "../src/gateway/workspace-repos";
import type { GithubExec } from "../src/adapters/github";
import { useIsolatedHome } from "./helpers/isolated-home";
useIsolatedHome();
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-repos-")), workspace = path.join(root, "workspace"), source = path.join(root, "source");
  fs.mkdirSync(path.join(workspace, ".collab"), { recursive: true });
  const manifest = path.join(workspace, ".collab/repos.json");
  fs.writeFileSync(manifest, JSON.stringify({ custom: 42, repos: [] }));
  const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-b", "main", source]);
  git(["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "fixture"]);
  const exec: GithubExec = async (file, args, opts) => {
    if (file === "git" && args.includes("get-url")) return { stdout: git(args) };
    assert.ok(!args.join(" ").includes("secret-token"));
    if (file === "gh")
      return { stdout: JSON.stringify({ full_name: "Owner/Repo", archived: false, visibility: "private", size: 0, default_branch: "main" }) };
    assert.equal(opts.env?.GH_TOKEN, "secret-token");
    git(["clone", source, args.at(-1)!]);
    git(["-C", args.at(-1)!, "remote", "set-url", "origin", "https://github.com/Owner/Repo.git"]);
    return { stdout: "" };
  };
  const input: AddRepoInput = { workspace, slug: "owner/repo", token: "secret-token", allowPublicRepos: false, authorize: async () => true, exec };
  return { root, workspace, manifest, input };
}
test("clones, preserves fields, reconciles clone flag, and retries", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "added", project: "Repo" });
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "already-present", project: "Repo" });
    const data = JSON.parse(fs.readFileSync(f.manifest, "utf8"));
    assert.equal(data.custom, 42);
    data.repos[0].clone = false;
    data.repos[0].branch = "custom";
    fs.writeFileSync(f.manifest, JSON.stringify(data));
    assert.equal((await addWorkspaceRepo(f.input)).kind, "added");
    assert.equal(JSON.parse(fs.readFileSync(f.manifest, "utf8")).repos[0].branch, "custom");
    assert.ok(!fs.readFileSync(path.join(f.workspace, "Repo/.git/config"), "utf8").includes("secret-token"));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
for (const scenario of ["authorization", "external", "busy", "corrupt", "symlink", "policy", "collision", "clone-failure"])
  test(`refuses ${scenario}`, async () => {
    const f = fixture();
    try {
      if (scenario === "authorization")
        f.input.authorize = async () => false;
      if (scenario === "external")
        f.input.authorize = async () => { fs.writeFileSync(f.manifest, '{"repos":[],"changed":true}'); return true; };
      if (scenario === "busy")
        fs.writeFileSync(path.join(f.workspace, ".collab/pmk-repos-add.lock"), "{}");
      if (scenario === "corrupt")
        fs.writeFileSync(f.manifest, '{"repos":[{"name":"../escape"}]}');
      if (scenario === "symlink") {
        fs.renameSync(f.manifest, f.manifest + ".real");
        fs.symlinkSync(f.manifest + ".real", f.manifest);
      }
      if (scenario === "policy")
        f.input.repoAllowlist = [];
      if (scenario === "collision")
        fs.mkdirSync(path.join(f.workspace, "Repo"));
      if (scenario === "clone-failure") {
        const original = f.input.exec!;
        f.input.exec = async (file, args, opts) => { if (file === "git")
          throw new Error("secret-token"); return original(file, args, opts); };
      }
      const result = await addWorkspaceRepo(f.input);
      assert.deepEqual(result, { kind: "refused", code: ({ authorization: "authorization", external: "changed", busy: "busy", corrupt: "workspace", symlink: "workspace", policy: "policy", collision: "conflict", "clone-failure": "operation" } as Record<string, string>)[scenario] });
      assert.ok(!JSON.stringify(result).includes("secret-token"));
      assert.ok(!fs.readdirSync(path.join(f.workspace, ".collab")).some(n => n.startsWith("pmk-repo-")));
      if (scenario !== "collision")
        assert.ok(!fs.existsSync(path.join(f.workspace, "Repo")));
    }
    finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });
test("registered aliases are reused and missing registered clones recover", async () => {
  const f = fixture();
  try {
    assert.equal((await addWorkspaceRepo(f.input)).kind, "added");
    fs.renameSync(path.join(f.workspace, "Repo"), path.join(f.workspace, "alias"));
    fs.writeFileSync(f.manifest, JSON.stringify({ repos: [{ name: "alias", branch: "preserved", custom: 42 }] }));
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "already-present", project: "alias" });
    fs.rmSync(path.join(f.workspace, "alias"), { recursive: true });
    fs.writeFileSync(f.manifest, JSON.stringify({ repos: [{ name: "Repo", branch: "preserved", custom: 42 }] }));
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "added", project: "Repo" });
    assert.equal(JSON.parse(fs.readFileSync(f.manifest, "utf8")).repos[0].custom, 42);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
test("public policy, exact canonical allowlist and identity are enforced", async () => {
  const f = fixture();
  try {
    const original = f.input.exec!;
    f.input.exec = async (file, args, opts) => {
      if (file === "gh" && args.at(-1) === "user")
        return { stdout: JSON.stringify({ login: "actual" }) };
      const result = await original(file, args, opts);
      if (file === "gh") {
        const metadata = JSON.parse(result.stdout);
        metadata.visibility = "public";
        return { stdout: JSON.stringify(metadata) };
      }
      return result;
    };
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "refused", code: "policy" });
    f.input.allowPublicRepos = true;
    f.input.repoAllowlist = ["owner/repo"];
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "refused", code: "policy" });
    f.input.repoAllowlist = ["Owner/Repo"];
    f.input.expectedGhUser = "expected";
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "refused", code: "identity" });
    f.input.expectedGhUser = "Actual";
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "refused", code: "identity" });
    f.input.expectedGhUser = "actual";
    assert.equal((await addWorkspaceRepo(f.input)).kind, "added");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
test("lock contention refuses then retry preserves an outside addition", async () => {
  const f = fixture();
  try {
    const lock = path.join(f.workspace, ".collab/pmk-repos-add.lock");
    fs.writeFileSync(lock, "{}");
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "refused", code: "busy" });
    fs.writeFileSync(f.manifest, JSON.stringify({ repos: [{ name: "other", custom: true }] }));
    fs.rmSync(lock);
    assert.equal((await addWorkspaceRepo(f.input)).kind, "added");
    assert.deepEqual(JSON.parse(fs.readFileSync(f.manifest, "utf8")).repos.map((entry: {
      name: string;
    }) => entry.name), ["other", "Repo"]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("rejects a relative workspace before invoking children", async () => {
  const f = fixture();
  try {
    f.input.workspace = path.relative(process.cwd(), f.workspace);
    f.input.exec = async () => { throw new Error("must not run"); };
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "refused", code: "invalid-input" });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("manifest publication failure retains clone and retry preserves mode", async (t) => {
  const f = fixture();
  const originalRename = nativeFs.renameSync;
  let clones = 0;
  const originalExec = f.input.exec!;
  f.input.exec = async (file, args, opts) => {
    if (file === "git" && args.includes("clone")) clones++;
    return originalExec(file, args, opts);
  };
  fs.chmodSync(f.manifest, 0o640);
  const before = fs.readFileSync(f.manifest);
  const failPublish = t.mock.method(nativeFs, "renameSync", (source: fs.PathLike, destination: fs.PathLike) => {
    if (String(destination) === fs.realpathSync(f.manifest)) {
      throw Object.assign(new Error("injected manifest failure"), { code: "EIO" });
    }
    return originalRename(source, destination);
  });
  try {
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "refused", code: "operation" });
    assert.ok(fs.existsSync(path.join(f.workspace, "Repo/.git")));
    assert.deepEqual(fs.readFileSync(f.manifest), before);
    assert.deepEqual(fs.readdirSync(path.join(f.workspace, ".collab")), ["repos.json"]);
    failPublish.mock.restore();
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "added", project: "Repo" });
    assert.equal(clones, 1);
    assert.equal(fs.statSync(f.manifest).mode & 0o7777, 0o640);
  } finally {
    failPublish.mock.restore();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("adding a repo preserves safe legacy names and custom manifest fields", async () => {
  const f = fixture();
  try {
    const legacy = [{ name: "_legacy", custom: { retained: true } }, { name: "team/.repo", custom: "preserved" }];
    fs.writeFileSync(f.manifest, JSON.stringify({ custom: 42, extra: { retained: true }, repos: legacy }));
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "added", project: "Repo" });
    const data = JSON.parse(fs.readFileSync(f.manifest, "utf8"));
    assert.equal(data.custom, 42);
    assert.deepEqual(data.extra, { retained: true });
    assert.deepEqual(data.repos.slice(0, 2), legacy);
    assert.equal(data.repos[2].name, "Repo");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("reused clone refuses a canonical allowlist that excludes its actual origin spelling", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "added", project: "Repo" });
    const repo = path.join(f.workspace, "Repo");
    const origin = "https://github.com/owner/repo.git";
    execFileSync("git", ["-C", repo, "remote", "set-url", "origin", origin]);
    const before = fs.readFileSync(f.manifest);
    f.input.repoAllowlist = ["Owner/Repo"];
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "refused", code: "policy" });
    assert.deepEqual(fs.readFileSync(f.manifest), before);
    assert.equal(execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8" }).trim(), origin);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("reused clone accepts an allowlist matching its actual origin spelling", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "added", project: "Repo" });
    const repo = path.join(f.workspace, "Repo");
    const origin = "https://github.com/owner/repo.git";
    execFileSync("git", ["-C", repo, "remote", "set-url", "origin", origin]);
    f.input.repoAllowlist = ["owner/repo"];
    assert.deepEqual(await addWorkspaceRepo(f.input), { kind: "already-present", project: "Repo" });
    assert.equal(execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8" }).trim(), origin);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
