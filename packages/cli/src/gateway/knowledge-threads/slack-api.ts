import { WebClient } from "@slack/web-api";
import { isKnownNetworkCode, isKnownSlackError, isKnownSlackScope, type SlackErrorCode, type SlackScope } from "./slack-vocabulary";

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
 * Every string in a SlackFailure may reach Slack and admin.log, so each is
 * either text written here or a value from slack-vocabulary's lists. Anything
 * else Slack sends is written to the host's console log only.
 */
export type SlackFailure =
  | { kind: "rate_limited"; retryAfterSec: number }
  | { kind: "platform"; error: SlackErrorCode; needed?: NeededScopes }
  | { kind: "unknown_error" }
  | { kind: "unreadable" }
  | { kind: "other"; error: string };

/** The scopes Slack said are missing: the ones this build knows, and whether it named others. */
export interface NeededScopes {
  known: readonly SlackScope[];
  unknown: boolean;
}

export const UNREADABLE_TEXT = "Slack sent a response that could not be read";
const UNKNOWN_ERROR_TEXT = "Slack answered with an error this build does not know";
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

/** Writes Slack's own words to the host's console log, the one place they may go. */
export function logSlackDetail(what: string, detail: string): void {
  console.warn(`[pmk] ${what}: ${detail.slice(0, LOCAL_DETAIL_LIMIT)}`);
}

function logLocally(what: string, err: unknown): void {
  const e = err as SdkError | undefined;
  logSlackDetail(what, typeof e?.data?.error === "string" ? e.data.error : e?.message ?? String(err));
}

function otherFailure(e: SdkError): string {
  if (e.code === "slack_webapi_http_error" && typeof e.statusCode === "number") return `HTTP ${e.statusCode}`;
  if (e.code === "slack_webapi_request_error") {
    const sys = e.original?.code;
    return isKnownNetworkCode(sys) ? sys : "no answer";
  }
  return "unexpected error";
}

function neededScopes(raw: unknown): NeededScopes | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const names = raw.split(",").map((s) => s.trim());
  const known = names.filter(isKnownSlackScope);
  const unknown = known.length < names.length;
  if (unknown) logSlackDetail("Slack named scopes this build does not know", raw);
  return { known, unknown };
}

export function classifySlackError(err: unknown): SlackFailure {
  const e = (err ?? {}) as SdkError;
  if (e.code === "slack_webapi_rate_limited_error") {
    return { kind: "rate_limited", retryAfterSec: typeof e.retryAfter === "number" ? e.retryAfter : 1 };
  }
  if (e.code === "slack_webapi_platform_error") {
    const code = e.data?.error;
    if (typeof code !== "string") {
      logLocally(UNREADABLE_TEXT, err);
      return { kind: "unreadable" };
    }
    if (!isKnownSlackError(code)) {
      logLocally(UNKNOWN_ERROR_TEXT, err);
      return { kind: "unknown_error" };
    }
    const needed = neededScopes(e.data?.needed);
    return { kind: "platform", error: code, ...(needed ? { needed } : {}) };
  }
  logLocally("Slack request failed", err);
  return { kind: "other", error: otherFailure(e) };
}

export function describeFailure(f: SlackFailure): string {
  if (f.kind === "rate_limited") return `rate limited (Retry-After ${f.retryAfterSec}s)`;
  if (f.kind === "unreadable") return UNREADABLE_TEXT;
  if (f.kind === "unknown_error") return UNKNOWN_ERROR_TEXT;
  return f.error;
}

const SEE_CONSOLE = "see the `[pmk]` warning in the host's console output";

function missingScopeStep(needed: NeededScopes | undefined): string {
  if (!needed) return "the Slack app lacks a scope Slack did not name: compare its Bot Token Scopes with the manifest, then reinstall the app";
  const others = "scopes this build does not know (see the local log)";
  if (needed.known.length === 0) return `the Slack app lacks ${others}: compare its Bot Token Scopes with the manifest, then reinstall the app`;
  const names = needed.known.map((s) => `\`${s}\``).join(", ");
  const [scope, it] = needed.known.length === 1 ? ["scope", "it"] : ["scopes", "them"];
  return `the Slack app lacks the ${names} ${scope}${needed.unknown ? ` plus ${others}` : ""}: add ${it} at api.slack.com/apps → OAuth & Permissions → Bot Token Scopes, then reinstall the app`;
}

/** Fixed text: the bot's handle comes from auth.test, so it is never quoted here. */
const INVITE_STEP = "invite this app's bot to that channel (/invite, then pick the app)";

const TOKEN_ERRORS = new Set<SlackErrorCode>(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);

/**
 * The one thing the operator has to do so a channel can be read. `label` is
 * the channel as the surface shows it (`<#C…>` in Slack, the id in a terminal).
 */
export function operatorStep(f: SlackFailure, label: string): string {
  if (f.kind === "rate_limited") return "Slack kept rate-limiting the reads; run the command again in a minute";
  if (f.kind === "other") return `the request to Slack failed (${f.error}); check the network and run it again`;
  if (f.kind === "unreadable") return `${UNREADABLE_TEXT}; run it again; if it repeats, ${SEE_CONSOLE}`;
  if (f.kind === "unknown_error") return `${UNKNOWN_ERROR_TEXT}; ${SEE_CONSOLE}`;
  switch (f.error) {
    case "not_in_channel":
      return `the bot is not in ${label}: ${INVITE_STEP}`;
    case "channel_not_found":
      return `Slack shows no channel ${label} to the bot: check the id; for a private channel, ${INVITE_STEP} first`;
    case "missing_scope":
      return missingScopeStep(f.needed);
    case "thread_not_found":
      return "Slack has no message at that link (deleted, or a wrong link)";
    default:
      return TOKEN_ERRORS.has(f.error)
        ? `Slack refused the bot token (${f.error}): fix slack.botToken, then run \`pmk gateway doctor\``
        : `Slack answered \`${f.error}\``;
  }
}
