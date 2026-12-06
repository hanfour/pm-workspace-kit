// `setup`: one list of every setting still waiting on the operator, each with
// the exact action. Read-only, fixes nothing, and never fails the run.
import type { DoctorCheckResult, DoctorContext } from "../doctor";
import { problemText, resolveKnowledgeConfig, type ThreadChannel } from "../knowledge-threads/config";
import { operatorStep } from "../knowledge-threads/slack-api";
import type { SlackDeadline } from "../doctor-slack";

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

export interface SetupLimits {
  /** Longest wait for one Slack or mra answer. */
  requestMs: number;
  /** Longest the whole section may take; what it has not reached by then is listed as not checked. */
  totalMs: number;
}

const DEFAULT_LIMITS: SetupLimits = { requestMs: 10_000, totalMs: 30_000 };

type Answer<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Calls that share one deadline; each also stops at `requestMs`. Each call is
 * handed the moment its wait ends and a signal aborted then, so it sends no
 * request after it. Never rejects.
 */
function budget(limits: SetupLimits) {
  const deadline = Date.now() + limits.totalMs;
  return async <T>(call: (deadline: SlackDeadline) => Promise<T>): Promise<Answer<T>> => {
    const wait = Math.min(limits.requestMs, deadline - Date.now());
    if (wait <= 0) return { ok: false, reason: "timeout" };
    const stop = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<Answer<T>>((resolve) => {
      timer = setTimeout(() => {
        stop.abort();
        resolve({ ok: false, reason: "timeout" });
      }, wait);
    });
    const at = Date.now() + wait;
    const answer = (async (): Promise<Answer<T>> => ({ ok: true, value: await call({ at, signal: stop.signal }) }))().catch(
      (err: unknown): Answer<T> => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }),
    );
    try {
      return await Promise.race([answer, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}

type Ask = ReturnType<typeof budget>;

async function slackItems(ctx: DoctorContext, listed: readonly ThreadChannel[], ask: Ask): Promise<string[]> {
  const token = ctx.config?.slack?.botToken;
  if (!token) return ["no Slack bot token to read the listed channels with: run `pmk gateway init`"];
  const items: string[] = [];
  const answer = await ask((deadline) => ctx.runners.slackBotAuth(token, deadline));
  const auth = answer.ok ? answer.value : undefined;
  if (!answer.ok) items.push(`Slack bot token: not checked: ${answer.reason}`);
  else if (!answer.value.ok) items.push(`Slack refused the bot token (${answer.value.error ?? "unknown"}): fix slack.botToken in ~/.pmk/gateway.json`);
  const missingScopes = new Set<string>();
  if (auth?.ok && auth.scopes) {
    const granted = new Set(auth.scopes);
    for (const need of FEATURE_SCOPES) {
      const channels = need.channels(listed);
      if (channels.length > 0 && !granted.has(need.scope)) {
        missingScopes.add(need.scope);
        items.push(`the Slack app lacks \`${need.scope}\`, needed to ${need.purpose} (${channels.join(", ")}): ${ADD_SCOPE}`);
      }
    }
  }
  const botName = auth?.user ?? "pmk";
  for (const { channel, project } of listed) {
    const read = await ask((deadline) => ctx.runners.knowledgeReadCheck(token, channel, deadline));
    if (!read.ok) {
      items.push(`channel ${channel} (project ${project}): not checked: ${read.reason}`);
      continue;
    }
    const check = read.value;
    if (check.ok) continue;
    const f = check.failure;
    // Already listed above with the channels it blocks.
    if (f.kind === "platform" && f.error === "missing_scope" && f.needed && !f.needed.unknown
      && f.needed.known.length > 0 && f.needed.known.every((s) => missingScopes.has(s))) continue;
    items.push(`channel ${channel} (project ${project}): ${operatorStep(f, channel, botName)}`);
  }
  return items;
}

async function projectItems(ctx: DoctorContext, listed: readonly ThreadChannel[], ask: Ask): Promise<string[]> {
  const projects = [...new Set(listed.map((c) => c.project))];
  const workspace = ctx.config?.mraWorkspace;
  if (!workspace) {
    return [`project${projects.length > 1 ? "s" : ""} ${projects.join(", ")} need${projects.length > 1 ? "" : "s"} ${projects.length > 1 ? "their repositories" : "its repository"} in an mra workspace: set mraWorkspace in ~/.pmk/gateway.json to the directory holding .collab/repos.json`];
  }
  const answer = await ask(() => ctx.runners.mraList(workspace));
  if (!answer.ok) return [`mra workspace ${workspace}: not checked: ${answer.reason}`];
  const res = answer.value;
  if (!res.ok) return [`cannot read the mra workspace ${workspace} (${res.error ?? "unknown"}): fix mraWorkspace in ~/.pmk/gateway.json`];
  const repos = new Set(res.repos);
  return projects
    .filter((p) => !repos.has(p))
    .map((p) => `project ${p} has no repository named ${p} in the mra workspace ${workspace}: add the repo to the mra workspace`);
}

async function setupItems(ctx: DoctorContext, limits: SetupLimits): Promise<{ items: string[]; listed: number }> {
  const knowledge = resolveKnowledgeConfig(ctx.config?.knowledge);
  const listed = knowledge.threadChannels;
  const ask = budget(limits);
  const items = [
    ...knowledge.problems.map((p) => `gateway.json ${problemText(p, "with-detail")}; fix or remove the entry`),
    ...(listed.length ? await slackItems(ctx, listed, ask) : []),
    ...(listed.length ? await projectItems(ctx, listed, ask) : []),
  ];
  return { items, listed: listed.length };
}

/** Read-only and never fails doctor: anything that goes wrong is a warning item. */
export async function setupCheck(ctx: DoctorContext, limits: SetupLimits = DEFAULT_LIMITS): Promise<DoctorCheckResult> {
  let found: { items: string[]; listed: number };
  try {
    found = await setupItems(ctx, limits);
  } catch (err) {
    found = { items: [`setup could not finish: ${err instanceof Error ? err.message : String(err)}`], listed: 0 };
  }
  const { items, listed } = found;
  if (items.length === 0) {
    return {
      name: "setup",
      severity: "pass",
      message: listed
        ? `${listed} knowledge channel(s) readable; nothing waits on you`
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
