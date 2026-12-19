import { WebClient } from "@slack/web-api";
import type { KnowledgeWebClient } from "../knowledge-threads/slack-api";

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
