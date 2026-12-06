import type { KnowledgeWebClient, SlackMessage } from "../../src/gateway/knowledge-threads/slack-api";

/** The error shape @slack/web-api throws for `ok: false` answers. */
export function platformError(error: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`An API error occurred: ${error}`), {
    code: "slack_webapi_platform_error",
    data: { ok: false, error, ...extra },
  });
}

/** The error shape @slack/web-api throws when `rejectRateLimitedCalls` is set. */
export function rateLimited(retryAfter: number): Error {
  return Object.assign(new Error("A rate-limit has been reached"), {
    code: "slack_webapi_rate_limited_error",
    retryAfter,
  });
}

export interface FakeCall {
  method: "auth.test" | "conversations.history" | "conversations.replies";
  channel?: string;
  ts?: string;
  cursor?: string;
}

export interface FakeSlackOptions {
  /** Keyed `<channel>:<threadTs>`; the first message is the parent. */
  threads?: Record<string, SlackMessage[]>;
  /** Channel → recent top-level messages for conversations.history. */
  history?: Record<string, SlackMessage[]>;
  pageSize?: number;
  /** Return an error to fail this call instead of answering it. */
  fail?: (call: FakeCall, attempt: number) => Error | undefined;
  auth?: { user_id?: string; bot_id?: string; user?: string; url?: string; scopes?: string[] };
}

/** A WebClient stand-in: answers from fixtures and records every call. */
export function fakeSlack(opts: FakeSlackOptions = {}): { client: KnowledgeWebClient; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const attempts = new Map<string, number>();
  const check = (call: FakeCall): void => {
    calls.push(call);
    const key = JSON.stringify(call);
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    const err = opts.fail?.(call, attempt);
    if (err) throw err;
  };
  const pageSize = opts.pageSize ?? 1000;
  const auth = { url: "https://acme.slack.com/", ...(opts.auth ?? { user_id: "U0PMKBOT1", bot_id: "B0PMKBOT1", user: "pmk" }) };
  const client: KnowledgeWebClient = {
    auth: {
      test: async () => {
        check({ method: "auth.test" });
        return {
          ok: true,
          user_id: auth.user_id,
          bot_id: auth.bot_id,
          user: auth.user,
          url: auth.url,
          response_metadata: auth.scopes ? { scopes: auth.scopes } : undefined,
        };
      },
    },
    conversations: {
      history: async ({ channel }) => {
        check({ method: "conversations.history", channel });
        const messages = opts.history?.[channel];
        if (!messages) throw platformError("channel_not_found");
        return { ok: true, messages: messages.slice(0, 1) };
      },
      replies: async ({ channel, ts, cursor }) => {
        check({ method: "conversations.replies", channel, ts, ...(cursor ? { cursor } : {}) });
        // Like Slack, the ts of a reply answers with the whole thread.
        const thread = opts.threads?.[`${channel}:${ts}`] ??
          Object.entries(opts.threads ?? {}).find(([key, msgs]) => key.startsWith(`${channel}:`) && msgs.some((m) => m.ts === ts))?.[1];
        if (!thread) throw platformError("thread_not_found");
        const [parent, ...replies] = thread;
        const start = cursor ? Number(cursor) : 0;
        const page = replies.slice(start, start + pageSize);
        const next = start + pageSize < replies.length ? String(start + pageSize) : "";
        return {
          ok: true,
          messages: [parent, ...page],
          has_more: next !== "",
          response_metadata: { next_cursor: next },
        };
      },
    },
  };
  return { client, calls };
}
