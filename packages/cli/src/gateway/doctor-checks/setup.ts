// `setup`: one list of every setting still waiting on the operator, each with
// the exact action. Read-only, fixes nothing, and never fails the run.
import type { DoctorCheckResult, DoctorContext } from "../doctor";
import { resolveKnowledgeConfig, type ThreadChannel } from "../knowledge-threads/config";
import { operatorStep } from "../knowledge-threads/slack-api";

const ADD_SCOPE = "add it at api.slack.com/apps → OAuth & Permissions → Bot Token Scopes, then reinstall the app";

/**
 * Scopes a configured feature needs. Only features that are configured are
 * asked about; channels:read and groups:read join this table once
 * cross-channel quoting exists.
 */
const FEATURE_SCOPES: ReadonlyArray<{
  scope: string;
  purpose: string;
  channels: (listed: readonly ThreadChannel[]) => string[];
}> = [
  {
    scope: "channels:history",
    purpose: "read threads in public channels",
    channels: (listed) => listed.filter((c) => c.channel.startsWith("C")).map((c) => c.channel),
  },
  {
    scope: "groups:history",
    purpose: "read threads in private channels",
    channels: (listed) => listed.filter((c) => c.channel.startsWith("G")).map((c) => c.channel),
  },
];

async function slackItems(ctx: DoctorContext, listed: readonly ThreadChannel[]): Promise<string[]> {
  const token = ctx.config?.slack?.botToken;
  if (!token) return ["no Slack bot token to read the listed channels with: run `pmk gateway init`"];
  const items: string[] = [];
  const auth = await ctx.runners.slackBotAuth(token);
  if (!auth.ok) items.push(`Slack refused the bot token (${auth.error ?? "unknown"}): fix slack.botToken in ~/.pmk/gateway.json`);
  const missingScopes = new Set<string>();
  if (auth.ok && auth.scopes) {
    const granted = new Set(auth.scopes);
    for (const need of FEATURE_SCOPES) {
      const channels = need.channels(listed);
      if (channels.length > 0 && !granted.has(need.scope)) {
        missingScopes.add(need.scope);
        items.push(`the Slack app lacks \`${need.scope}\`, needed to ${need.purpose} (${channels.join(", ")}): ${ADD_SCOPE}`);
      }
    }
  }
  const botName = auth.user ?? "pmk";
  for (const { channel, project } of listed) {
    const check = await ctx.runners.knowledgeReadCheck(token, channel);
    if (check.ok) continue;
    const f = check.failure;
    // Already listed above with the channels it blocks.
    if (f.kind === "platform" && f.error === "missing_scope" && f.needed && missingScopes.has(f.needed)) continue;
    items.push(`channel ${channel} (project ${project}): ${operatorStep(f, channel, botName)}`);
  }
  return items;
}

async function projectItems(ctx: DoctorContext, listed: readonly ThreadChannel[]): Promise<string[]> {
  const projects = [...new Set(listed.map((c) => c.project))];
  const workspace = ctx.config?.mraWorkspace;
  if (!workspace) {
    return [`project${projects.length > 1 ? "s" : ""} ${projects.join(", ")} need${projects.length > 1 ? "" : "s"} ${projects.length > 1 ? "their repositories" : "its repository"} in an mra workspace: set mraWorkspace in ~/.pmk/gateway.json to the directory holding .collab/repos.json`];
  }
  const res = await ctx.runners.mraList(workspace);
  if (!res.ok) return [`cannot read the mra workspace ${workspace} (${res.error ?? "unknown"}): fix mraWorkspace in ~/.pmk/gateway.json`];
  const repos = new Set(res.repos);
  return projects
    .filter((p) => !repos.has(p))
    .map((p) => `project ${p} has no repository named ${p} in the mra workspace ${workspace}: add the repo to the mra workspace`);
}

export async function setupCheck(ctx: DoctorContext): Promise<DoctorCheckResult> {
  const knowledge = resolveKnowledgeConfig(ctx.config?.knowledge);
  const listed = knowledge.threadChannels;
  const items = [
    ...knowledge.problems.map((p) => `gateway.json knowledge: ${p}: fix or remove the entry`),
    ...(listed.length ? await slackItems(ctx, listed) : []),
    ...(listed.length ? await projectItems(ctx, listed) : []),
  ];
  if (items.length === 0) {
    return {
      name: "setup",
      severity: "pass",
      message: listed.length
        ? `${listed.length} knowledge channel(s) readable; nothing waits on you`
        : "nothing waits on you",
    };
  }
  return {
    name: "setup",
    severity: "warn",
    message: `${items.length} ${items.length === 1 ? "setting waits" : "settings wait"} on you`,
    items,
  };
}
