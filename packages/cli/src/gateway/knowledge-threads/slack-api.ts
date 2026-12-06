import { WebClient } from "@slack/web-api";

/** The fields of a Slack message this layer reads. */
export interface SlackMessage {
  ts?: string;
  thread_ts?: string;
  reply_count?: number;
  user?: string;
  bot_id?: string;
  /** Set on posts by apps, workflows and integrations, also when `user` is set. */
  app_id?: string;
  bot_profile?: { id?: string };
  subtype?: string;
  text?: string;
  edited?: { ts?: string };
  files?: Array<{ name?: string; title?: string; filetype?: string }>;
}

/** The slice of @slack/web-api's WebClient that thread capture uses. */
export interface KnowledgeWebClient {
  auth: {
    test(): Promise<{
      ok?: boolean;
      user_id?: string;
      bot_id?: string;
      user?: string;
      /** The workspace URL, e.g. `https://acme.slack.com/`. */
      url?: string;
      response_metadata?: { scopes?: string[] };
    }>;
  };
  conversations: {
    history(args: { channel: string; limit: number }): Promise<{ ok?: boolean; messages?: SlackMessage[] }>;
    replies(args: { channel: string; ts: string; cursor?: string; limit?: number }): Promise<{
      ok?: boolean;
      messages?: SlackMessage[];
      has_more?: boolean;
      response_metadata?: { next_cursor?: string };
    }>;
  };
}

/**
 * Rate limits come back to the caller instead of being retried inside the
 * client, so the reader can bound the wait and record it per page. Each
 * attempt stops after 10 s, so a stalled request cannot keep an admin
 * command from answering.
 */
export function createKnowledgeWebClient(botToken: string, slackApiUrl?: string): KnowledgeWebClient {
  return new WebClient(botToken, {
    rejectRateLimitedCalls: true,
    timeout: 10_000,
    retryConfig: { retries: 2 },
    ...(slackApiUrl ? { slackApiUrl } : {}),
  }) as unknown as KnowledgeWebClient;
}

/**
 * Every string in a SlackFailure may reach Slack and admin.log: it is a Slack
 * error code, a scope name, or text written here. The SDK reports a body it
 * cannot parse as JSON as `data.error`, raw, so it can hold thread text.
 */
export type SlackFailure =
  | { kind: "rate_limited"; retryAfterSec: number }
  | { kind: "platform"; error: string; needed?: string }
  | { kind: "unreadable" }
  | { kind: "other"; error: string };

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const SCOPES = /^[a-z][a-z0-9_.:,]{0,127}$/;
const SYSTEM_CODE = /^E[A-Z0-9_]{1,31}$/;
const UNREADABLE_TEXT = "Slack sent a response that could not be read";
const LOCAL_DETAIL_LIMIT = 500;

type SdkError = {
  code?: string;
  retryAfter?: number;
  statusCode?: number;
  original?: { code?: unknown };
  data?: { error?: unknown; needed?: unknown };
  message?: string;
};

export function isSlackSdkError(err: unknown): boolean {
  const code = (err as SdkError | undefined)?.code;
  return typeof code === "string" && code.startsWith("slack_webapi_");
}

function logLocally(what: string, err: unknown): void {
  const e = err as SdkError | undefined;
  const raw = typeof e?.data?.error === "string" ? e.data.error : e?.message ?? String(err);
  console.warn(`[pmk] ${what}: ${raw.slice(0, LOCAL_DETAIL_LIMIT)}`);
}

function otherFailure(e: SdkError): string {
  if (e.code === "slack_webapi_http_error" && typeof e.statusCode === "number") return `HTTP ${e.statusCode}`;
  if (e.code === "slack_webapi_request_error") {
    const sys = e.original?.code;
    return typeof sys === "string" && SYSTEM_CODE.test(sys) ? sys : "no answer";
  }
  return "unexpected error";
}

export function classifySlackError(err: unknown): SlackFailure {
  const e = (err ?? {}) as SdkError;
  if (e.code === "slack_webapi_rate_limited_error") {
    return { kind: "rate_limited", retryAfterSec: typeof e.retryAfter === "number" ? e.retryAfter : 1 };
  }
  if (e.code === "slack_webapi_platform_error") {
    const code = e.data?.error;
    if (typeof code !== "string" || !ERROR_CODE.test(code)) {
      logLocally(UNREADABLE_TEXT, err);
      return { kind: "unreadable" };
    }
    const needed = e.data?.needed;
    return { kind: "platform", error: code, ...(typeof needed === "string" && SCOPES.test(needed) ? { needed } : {}) };
  }
  logLocally("Slack request failed", err);
  return { kind: "other", error: otherFailure(e) };
}

export function describeFailure(f: SlackFailure): string {
  if (f.kind === "rate_limited") return `rate limited (Retry-After ${f.retryAfterSec}s)`;
  if (f.kind === "unreadable") return UNREADABLE_TEXT;
  return f.error;
}

const TOKEN_ERRORS = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);

/**
 * The one thing the operator has to do so a channel can be read. `label` is
 * the channel as the surface shows it (`<#C…>` in Slack, the id in a terminal).
 */
export function operatorStep(f: SlackFailure, label: string, botName: string): string {
  if (f.kind === "rate_limited") return "Slack kept rate-limiting the reads; run the command again in a minute";
  if (f.kind === "other") return `the request to Slack failed (${f.error}); check the network and run it again`;
  if (f.kind === "unreadable") return `${UNREADABLE_TEXT}; run it again; if it repeats, see the \`[pmk]\` warning in the host's console output`;
  switch (f.error) {
    case "not_in_channel":
      return `the bot is not in ${label}: type \`/invite @${botName}\` in that channel`;
    case "channel_not_found":
      return `Slack shows no channel ${label} to the bot: check the id; for a private channel, type \`/invite @${botName}\` there first`;
    case "missing_scope":
      return f.needed
        ? `the Slack app lacks the \`${f.needed}\` scope: add it at api.slack.com/apps → OAuth & Permissions → Bot Token Scopes, then reinstall the app`
        : "the Slack app lacks a scope Slack did not name: compare its Bot Token Scopes with the manifest, then reinstall the app";
    case "thread_not_found":
      return "Slack has no message at that link (deleted, or a wrong link)";
    default:
      return TOKEN_ERRORS.has(f.error)
        ? `Slack refused the bot token (${f.error}): fix slack.botToken, then run \`pmk gateway doctor\``
        : `Slack answered \`${f.error}\``;
  }
}
