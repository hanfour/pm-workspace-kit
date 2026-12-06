/**
 * The Slack values this build will quote on Slack or in admin.log. A value is
 * shown only when it is listed here; anything else, however it looks, goes to
 * the host's console log alone. Sources: the error tables Slack documents for
 * auth.test, conversations.history, conversations.replies and
 * conversations.info, and the OAuth scope list.
 */
export const KNOWN_SLACK_ERRORS = [
  "access_denied",
  "accesslimited",
  "account_inactive",
  "channel_is_limited_access",
  "channel_not_found",
  "deprecated_endpoint",
  "ekm_access_denied",
  "enterprise_is_restricted",
  "external_channel_migrating",
  "fatal_error",
  "internal_error",
  "invalid_arg_name",
  "invalid_arguments",
  "invalid_array_arg",
  "invalid_auth",
  "invalid_charset",
  "invalid_cursor",
  "invalid_form_data",
  "invalid_metadata_filter_keys",
  "invalid_post_type",
  "invalid_ts_latest",
  "invalid_ts_oldest",
  "list_record_comment_fetch_failed",
  "method_deprecated",
  "method_not_supported_for_channel_type",
  "missing_argument",
  "missing_post_type",
  "missing_scope",
  "no_permission",
  "not_allowed_token_type",
  "not_authed",
  "not_in_channel",
  "org_login_required",
  "ratelimited",
  "request_timeout",
  "restricted_action",
  "service_unavailable",
  "team_access_not_granted",
  "team_added_to_org",
  "thread_not_found",
  "token_expired",
  "token_revoked",
  "two_factor_setup_required",
] as const;

export type SlackErrorCode = (typeof KNOWN_SLACK_ERRORS)[number];

export const KNOWN_SLACK_SCOPES = [
  "app_mentions:read",
  "bookmarks:read",
  "channels:history",
  "channels:join",
  "channels:manage",
  "channels:read",
  "chat:write",
  "chat:write.customize",
  "chat:write.public",
  "commands",
  "emoji:read",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "groups:write",
  "im:history",
  "im:read",
  "im:write",
  "links:read",
  "metadata.message:read",
  "mpim:history",
  "mpim:read",
  "mpim:write",
  "pins:read",
  "reactions:read",
  "reactions:write",
  "team:read",
  "usergroups:read",
  "users.profile:read",
  "users:read",
  "users:read.email",
] as const;

export type SlackScope = (typeof KNOWN_SLACK_SCOPES)[number];

/** Node's codes for a request that got no answer; they come from this host, not from Slack. */
export const KNOWN_NETWORK_CODES = [
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
] as const;

function member<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

export const isKnownSlackError = (value: unknown): value is SlackErrorCode => member(KNOWN_SLACK_ERRORS, value);
export const isKnownSlackScope = (value: unknown): value is SlackScope => member(KNOWN_SLACK_SCOPES, value);
export const isKnownNetworkCode = (value: unknown): value is (typeof KNOWN_NETWORK_CODES)[number] => member(KNOWN_NETWORK_CODES, value);
