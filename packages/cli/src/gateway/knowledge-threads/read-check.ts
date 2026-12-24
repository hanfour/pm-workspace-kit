import { classifySlackError, type KnowledgeWebClient, type SlackFailure, SlackDeadlineReached } from "./slack-api";

export type ReadCheck =
  | { ok: true; checked: "replies" | "empty-channel" }
  | { ok: false; failure: SlackFailure };

/**
 * Can the bot read threads here? Reads the newest message, then the replies
 * of its thread (or of the message itself, which needs the same permission).
 */
export async function checkChannelReadable(client: KnowledgeWebClient, channel: string): Promise<ReadCheck> {
  try {
    const history = await client.conversations.history({ channel, limit: 1 });
    const latest = history.messages?.[0];
    if (!latest?.ts) return { ok: true, checked: "empty-channel" };
    await client.conversations.replies({ channel, ts: latest.thread_ts ?? latest.ts, limit: 1 });
    return { ok: true, checked: "replies" };
  } catch (err) {
    // The caller's own deadline: it reports that, not a failure of Slack's.
    if (err instanceof SlackDeadlineReached) throw err;
    return { ok: false, failure: classifySlackError(err) };
  }
}

export interface BotIdentity {
  userId?: string;
  botId?: string;
  /** Host of the workspace the token belongs to; links from any other host are refused. */
  workspaceHost?: string;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export async function whoAmI(client: KnowledgeWebClient): Promise<{ ok: true; self: BotIdentity } | { ok: false; failure: SlackFailure }> {
  try {
    const res = await client.auth.test();
    const workspaceHost = hostOf(res.url);
    return {
      ok: true,
      self: { userId: res.user_id, botId: res.bot_id, ...(workspaceHost ? { workspaceHost } : {}) },
    };
  } catch (err) {
    return { ok: false, failure: classifySlackError(err) };
  }
}
