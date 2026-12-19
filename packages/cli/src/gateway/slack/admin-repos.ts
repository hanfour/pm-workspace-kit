import { loadRawGatewayConfig, resolveReviewConfig, resolveReviewGhToken, resolveGithubToken } from "../config";
import { addWorkspaceRepo, reposExec, safeRepoSlug } from "../workspace-repos";
import type { GithubExec } from "../../adapters/github";
import { logAdmin, type AdminSlashArgs, type AdminSlashResult } from "./admin-shared";
const guidance = {
  "invalid-input": "Use exactly repos add owner/repo.",
  workspace: "Check that the workspace has a real .collab/repos.json with a valid repos array and safe project paths.",
  busy: "Another add holds .collab/pmk-repos-add.lock. Retry when it finishes; inspect abandoned locks on the host.",
  policy: "The existing review allowlist or public repository policy excludes this repository. Ask the host operator to check policy.",
  identity: "The selected GitHub credential does not match review.expectedGhUser. Check credentials on the host.",
  metadata: "GitHub did not return an active repository with a default branch under this exact owner/repo. Check access and repository name.",
  conflict: "A project path or origin conflicts with this repository. Inspect the existing directory and manifest on the host.",
  changed: "The workspace manifest changed during this command. Retry with the current manifest.",
  authorization: "Admin membership, workspace or credential/policy context changed. Retry after checking current configuration.",
  operation: "Check GitHub access, local Git and workspace write permissions on the host, then retry. A published clone is retained for reconciliation.",
};
export async function adminRepos(args: AdminSlashArgs, exec: GithubExec = reposExec): Promise<AdminSlashResult> {
  let code = "operation", ok = false;
  let auditSlug: string | undefined;
  try {
    if (!args.channelId?.startsWith("D") || !loadRawGatewayConfig().admins.includes(args.actor)) {
      code = "authorization";
      return { text: ":no_entry: Repository commands require a current admin in a DM." };
    }
    const [sub, slug, ...rest] = args.tokens;
    if (sub !== "add" || !slug || rest.length || !safeRepoSlug(slug)) {
      code = "invalid-input";
      return { text: "usage: `/pmk admin repos add <owner/repo>`" };
    }
    auditSlug = slug;
    const context = async () => {
      const cfg = loadRawGatewayConfig();
      if (!cfg.admins.includes(args.actor))
        throw new Error("authorization");
      const review = resolveReviewConfig(cfg.review);
      const configured = resolveReviewGhToken(cfg.review) ?? resolveGithubToken(cfg.github);
      const token = configured ?? (await exec("gh", ["auth", "token", "--hostname", "github.com"], { timeoutMs: 30000 })).stdout.trim();
      const final = loadRawGatewayConfig();
      if (!final.admins.includes(args.actor) || JSON.stringify(final) !== JSON.stringify(cfg))
        throw new Error("authorization");
      return { workspace: process.env.PMK_MRA_WORKSPACE ?? cfg.mraWorkspace ?? "", token,
        reviewEnabled: review.enabled,
        source: JSON.stringify([cfg.review?.ghToken, cfg.github?.token]),
        allowPublicRepos: review.allowPublicRepos, repoAllowlist: review.repoAllowlist, expectedGhUser: review.expectedGhUser };
    };
    const initial = await context();
    if (!initial.workspace) {
      code = "workspace";
      return { text: ":x: Repository add refused (workspace). Configure an mra workspace on the host." };
    }
    const result = await addWorkspaceRepo({ ...initial, slug, exec, authorize: async () => {
        try {
          return JSON.stringify(await context()) === JSON.stringify(initial);
        }
        catch {
          return false;
        }
      } });
    ok = result.kind !== "refused";
    code = result.kind === "refused" ? result.code : result.kind;
    if (result.kind === "refused") {
      return { text: `:x: Repository add refused (${result.code}). ${guidance[result.code]}` };
    }
    const status = result.kind === "already-present" ? "is already registered" : "is registered";
    const next = initial.reviewEnabled
      ? "React with :cr: on a PR link to trigger review."
      : "Review is currently disabled; ask the host operator to enable it before triggering :cr:.";
    return { text: `:white_check_mark: ${slug} ${status} as ${result.project}. ${next}` };
  } catch {
    return { text: ":x: Repository add refused (operation). Check configuration and GitHub access on the host, then retry." };
  } finally {
    logAdmin(args.actor, "repos.add", ok, auditSlug, code);
  }
}
