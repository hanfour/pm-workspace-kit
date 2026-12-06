import { isThreadChannelId } from "./config";

export interface ThreadRef {
  channel: string;
  /** The linked message. */
  ts: string;
  /** The thread's parent, when the link names one (a link to a reply). */
  threadTs?: string;
  host: string;
}

const TS_RE = /^\d{10}\.\d{6}$/;

/** Slack wraps links in slash-command text as `<url>` or `<url|label>`. */
function unwrap(input: string): string {
  const m = /^<([^|>]+)(?:\|[^>]*)?>$/.exec(input.trim());
  return m ? m[1] : input.trim();
}

/** `https://<team>.slack.com/archives/<C…>/p<16 digits>[?thread_ts=<ts>]` */
export function parseSlackMessageLink(input: string): ThreadRef | undefined {
  let url: URL;
  try {
    url = new URL(unwrap(input));
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || !(url.hostname === "slack.com" || url.hostname.endsWith(".slack.com"))) {
    return undefined;
  }
  const m = /^\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})$/.exec(url.pathname);
  if (!m || !isThreadChannelId(m[1])) return undefined;
  const ts = `${m[2]}.${m[3]}`;
  const threadTs = url.searchParams.get("thread_ts");
  if (threadTs !== null && !TS_RE.test(threadTs)) return undefined;
  return {
    channel: m[1],
    ts,
    ...(threadTs && threadTs !== ts ? { threadTs } : {}),
    host: url.hostname,
  };
}

/**
 * A channel id, a `<#C…|name>` mention, or any message link in that channel.
 * A link comes back whole, so its workspace can be checked like a capture's.
 */
export function parseChannelOrLink(input: string): { channel: string; link?: ThreadRef } | undefined {
  const mention = /^<#([A-Z0-9]+)(?:\|[^>]*)?>$/.exec(input.trim());
  const candidate = mention ? mention[1] : input.trim();
  if (isThreadChannelId(candidate)) return { channel: candidate };
  const link = parseSlackMessageLink(input);
  return link ? { channel: link.channel, link } : undefined;
}

export function isSlackTs(value: string): boolean {
  return TS_RE.test(value);
}

export function permalinkOf(host: string, channel: string, threadTs: string): string {
  return `https://${host}/archives/${channel}/p${threadTs.replace(".", "")}`;
}
