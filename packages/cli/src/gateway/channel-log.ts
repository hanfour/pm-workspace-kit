/** Visible transcript compatibility API over the canonical conversation journal.
 * Legacy JSONL rows remain readable in place. Legacy JSON snapshots are imported
 * once without deleting their source. New free-chat turns append explicit events.
 */
import type { ChatMessage } from "@pmk/shared";
import { appendLegacyEntries, openHistory, promptMessage, transcriptEntries } from "./conversation-history";

export interface ChannelLogEntry {
  ts: string;
  role: "user" | "assistant";
  userId?: string;
  content: string;
  evidence?: ChatMessage["evidence"];
  requiresWorkspaceEvidence?: true;
}
export interface LoadChannelTurnsOptions { limit?: number; sinceMs?: number }

export function appendChannelTurns(channelId: string, threadTs: string | undefined, entries: ChannelLogEntry[]): void {
  if (entries.length) appendLegacyEntries({ kind: "channel", channelId, threadTs }, entries);
}

export function loadChannelTurns(channelId: string, threadTs?: string, opts: LoadChannelTurnsOptions = {}): ChannelLogEntry[] {
  let result: ChannelLogEntry[] = transcriptEntries(openHistory({ kind: "channel", channelId, threadTs }));
  if (opts.sinceMs !== undefined) {
    const cutoff = Date.now() - opts.sinceMs;
    result = result.filter((item) => Number.isFinite(Date.parse(item.ts)) && Date.parse(item.ts) >= cutoff);
  }
  if (opts.limit !== undefined && opts.limit >= 0 && result.length > opts.limit) result = result.slice(result.length - opts.limit);
  return result;
}

export function entriesToMessages(entries: ChannelLogEntry[]): ChatMessage[] {
  return entries.map(promptMessage);
}
