import { WebClient } from "@slack/web-api";
import type { KnowledgeWebClient } from "../knowledge-threads/slack-api";

/**
 * When a doctor request to Slack must be over. `signal` ends it early: once
 * aborted, nothing more is sent.
 */
export interface SlackDeadline {
  at: number;
  signal?: AbortSignal;
}

/**
 * Every doctor request to Slack ends on its own: one retry, and each attempt
 * stops at `timeoutMs`, so a call is over within `worstMs`, inside setup's
 * per-request wait, instead of retrying for minutes after doctor moved on.
 */
export const DOCTOR_SLACK_LIMITS = (() => {
  const timeoutMs = 4_000;
  const retries = 1;
  const backoffMs = 500;
  return { timeoutMs, retries, backoffMs, worstMs: (retries + 1) * timeoutMs + retries * backoffMs };
})();

export function defaultDeadline(): SlackDeadline {
  return { at: Date.now() + DOCTOR_SLACK_LIMITS.worstMs };
}

/** A request that failed before Slack answered it, or an HTTP error status. */
const RETRYABLE = new Set(["slack_webapi_request_error", "slack_webapi_http_error"]);

/**
 * One doctor request. The SDK never retries; this does, at most
 * `retries` times. Before every send it checks the signal and the deadline,
 * and each attempt's HTTP timeout is the per-attempt limit or what is left
 * before the deadline, whichever is shorter. So after the deadline nothing is
 * sent.
 */
export async function doctorSlackCall<T>(
  token: string,
  slackApiUrl: string | undefined,
  deadline: SlackDeadline,
  call: (client: WebClient) => Promise<T>,
): Promise<T> {
  const { timeoutMs, retries, backoffMs } = DOCTOR_SLACK_LIMITS;
  for (let attempt = 0; ; attempt++) {
    const left = deadline.at - Date.now();
    if (deadline.signal?.aborted || left <= 0) throw new Error("timeout");
    const client = new WebClient(token, {
      timeout: Math.min(timeoutMs, left),
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      ...(slackApiUrl ? { slackApiUrl } : {}),
    });
    try {
      return await call(client);
    } catch (err) {
      const retryable = RETRYABLE.has((err as { code?: string }).code ?? "");
      if (attempt >= retries || !retryable || deadline.at - Date.now() <= backoffMs) throw err;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
}

/** The calls thread checks make, each one a doctorSlackCall against `deadline`. */
export function doctorKnowledgeClient(token: string, slackApiUrl: string | undefined, deadline: SlackDeadline): KnowledgeWebClient {
  const send = <T>(call: (c: WebClient) => Promise<T>) => doctorSlackCall(token, slackApiUrl, deadline, call);
  return {
    auth: { test: () => send((c) => c.auth.test()) },
    conversations: {
      history: (args) => send((c) => c.conversations.history(args)),
      replies: (args) => send((c) => c.conversations.replies(args)),
    },
  } as KnowledgeWebClient;
}
