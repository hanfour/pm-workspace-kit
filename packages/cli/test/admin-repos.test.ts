import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { WebClient } from "@slack/web-api";
import { adminRepos } from "../src/gateway/slack/admin-repos";
import { SlashCommandHandler } from "../src/gateway/slack/slash-command";
import { loadGatewayConfig, gatewayConfigPath } from "../src/gateway/config";
import { useIsolatedHome } from "./helpers/isolated-home";
useIsolatedHome();
function configure() {
  const file = gatewayConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, admins: ["UADMIN"] }));
  return file;
}
test("direct repository handler refuses channel calls without running children", async () => {
  const result = await adminRepos({ actor: "UUNKNOWN", channelId: "C123", tokens: ["add", "owner/repo"] }, async () => { throw new Error("must not run"); });
  assert.match(result.text, /current admin in a DM/);
});
test("actual slash handler enforces DM and live admin membership", async () => {
  configure();
  const messages: string[] = [];
  const web = { chat: { postMessage: async (args: {
        text: string;
      }) => { messages.push(args.text); return {}; } } } as unknown as WebClient;
  const handler = new SlashCommandHandler({ web, config: loadGatewayConfig() });
  await handler.run({ channelId: "C123", userId: "UADMIN", rest: "admin repos add owner/repo", scope: { kind: "channel", channelId: "C123" } });
  assert.match(messages.pop()!, /DM/);
  await handler.run({ channelId: "D123", userId: "UOTHER", rest: "admin repos add owner/repo", scope: { kind: "user", userId: "UOTHER" } });
  assert.match(messages.pop()!, /管理員/);
});
import { execFileSync } from "node:child_process";
import type { GithubExec } from "../src/adapters/github";
import { readAdminLog } from "../src/gateway/admin-log";
for (const change of ["none", "admins", "workspace", "policy", "token", "ambient-final"]) {
  test(`live context ${change} during pending children`, async () => {
    const file = configure();
    const workspace = path.join(process.env.HOME!, "workspace");
    fs.mkdirSync(path.join(workspace, ".collab"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".collab/repos.json"), '{"repos":[]}');
    const cfg = { version: 1, admins: ["UADMIN"], mraWorkspace: workspace, review: change === "ambient-final" ? {} : { ghToken: "secret-token" } };
    fs.writeFileSync(file, JSON.stringify(cfg));
    let authCalls = 0;
    const exec: GithubExec = async (binary, args, opts) => {
      if (binary === "git" && args.includes("get-url")) return { stdout: execFileSync("git", args, { encoding: "utf8" }) };
      assert.ok(!args.join(" ").includes("secret-token"));
      if (binary === "gh" && args[0] === "auth") {
        authCalls++;
        if (change === "ambient-final" && authCalls === 2)
          fs.writeFileSync(file, JSON.stringify({ ...cfg, admins: [] }));
        return { stdout: "secret-token" };
      }
      if (binary === "gh") {
        assert.equal(opts.env?.GH_TOKEN, "secret-token");
        return { stdout: JSON.stringify({ full_name: "Owner/Repo", archived: false, visibility: "private", size: 1, default_branch: "main" }) };
      }
      const clone = args.at(-1)!;
      const git = (values: string[]) => execFileSync("git", values, { stdio: "ignore" });
      git(["init", "-b", "main", clone]);
      git(["-C", clone, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "fixture"]);
      git(["-C", clone, "remote", "add", "origin", "https://github.com/Owner/Repo.git"]);
      if (change === "admins")
        fs.writeFileSync(file, JSON.stringify({ ...cfg, admins: [] }));
      if (change === "workspace")
        fs.writeFileSync(file, JSON.stringify({ ...cfg, mraWorkspace: workspace + "-other" }));
      if (change === "policy")
        fs.writeFileSync(file, JSON.stringify({ ...cfg, review: { ...cfg.review, repoAllowlist: [] } }));
      if (change === "token")
        fs.writeFileSync(file, JSON.stringify({ ...cfg, review: { ghToken: "new-secret" } }));
      return { stdout: "" };
    };
    const reply = await adminRepos({ actor: "UADMIN", channelId: "D123", tokens: ["add", "Owner/Repo"] }, exec);
    assert.ok(!reply.text.includes("secret-token"));
    const audit = readAdminLog(20);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].args, "Owner/Repo");
    assert.ok(!JSON.stringify(audit).includes("secret-token"));
    if (change === "none") {
      assert.match(reply.text, /is registered/);
      assert.ok(fs.existsSync(path.join(workspace, "Repo")));
    }
    else {
      assert.match(reply.text, /authorization/);
      assert.ok(!fs.existsSync(path.join(workspace, "Repo")));
      assert.equal(JSON.parse(fs.readFileSync(path.join(workspace, ".collab/repos.json"), "utf8")).repos.length, 0);
    }
  });
}
