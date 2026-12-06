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
export function createKnowledgeWebClient(botToken: string): KnowledgeWebClient {
  return new WebClient(botToken, {
    rejectRateLimitedCalls: true,
    timeout: 10_000,
    retryConfig: { retries: 2 },
  }) as unknown as KnowledgeWebClient;
}

export type SlackFailure =
  | { kind: "rate_limited"; retryAfterSec: number }
  | { kind: "platform"; error: string; needed?: string }
  | { kind: "other"; error: string };

export function classifySlackError(err: unknown): SlackFailure {
  const e = (err ?? {}) as { code?: string; retryAfter?: number; data?: { error?: string; needed?: string }; message?: string };
  if (e.code === "slack_webapi_rate_limited_error") {
    return { kind: "rate_limited", retryAfterSec: typeof e.retryAfter === "number" ? e.retryAfter : 1 };
  }
  if (e.code === "slack_webapi_platform_error" && typeof e.data?.error === "string") {
    return {
      kind: "platform",
      error: e.data.error,
      ...(typeof e.data.needed === "string" ? { needed: e.data.needed } : {}),
    };
  }
  return { kind: "other", error: e.message ?? String(err) };
}

export function describeFailure(f: SlackFailure): string {
  if (f.kind === "rate_limited") return `rate limited (Retry-After ${f.retryAfterSec}s)`;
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
