import * as path from "node:path";
import type { ChatMessage } from "@pmk/shared";
import { conversationDir, type ConversationScope } from "./conversation-scope";
import {
  digest, openHistory, openJournal, recordHistory, type HistoryData, type HistoryState,
} from "./conversation-history";
import { escalationQuestion, renderTaskCard, taskCardMessages, type TaskCard, type TaskQuote } from "./task-card";
import type { ExtractedAttachment } from "./attachments/types";
import { writeJsonFile } from "./json-store";

export class ConversationMemory {
  constructor(readonly scope: ConversationScope, readonly turnId: string, readonly actor: string,
    private readonly includeCodeSources: boolean) {}

  /** Explicit diagnostics only: loads all events. Turn execution uses bounded selectors. */
  state(): HistoryState { return openHistory(this.scope); }
  revision(): number { return openJournal(this.scope).projection.revision; }
  hasEvent(key: string): boolean { return openJournal(this.scope).index.has(`${this.turnId}:${key}`); }
  currentUserStatements(limit = 2): TaskQuote[] { return openJournal(this.scope).userStatements(limit); }

  record(key: string, data: HistoryData): void {
    recordHistory(this.scope, { turnId: this.turnId, actor: this.actor, key, data });
  }

  begin(text: string, effectiveText: string): boolean {
    const previous = this.hasEvent("user");
    this.record("user", { kind: "user", text, effectiveText });
    return !previous;
  }

  context(phase: "seed" | "mra" | "source", message: ChatMessage, rawContent = message.content): void {
    this.record(`context:${phase}:${message.evidence?.sourceId ?? digest(message.role + message.content)}`,
      { kind: "context", phase, message, rawContent });
  }

  toolResult(repo: string, result: { ok: boolean; stdout: string; stderr: string; reason?: string }, key = `tool:${repo}`): void {
    this.record(key, { kind: "tool", repo, ok: result.ok, stdout: result.stdout, stderr: result.stderr,
      reason: result.reason ?? "", rawResult: JSON.stringify(result) });
  }

  rememberAttachment(entry: ExtractedAttachment): void {
    const sha256 = digest(entry.text);
    if (openJournal(this.scope).attachments.has(JSON.stringify([entry.fileId, sha256]))) return;
    this.record(`attachment:${entry.fileId}:${sha256}`, { kind: "attachment", fileId: entry.fileId, name: entry.name, text: entry.text, sha256 });
  }

  card(): TaskCard {
    const owner = openJournal(this.scope);
    const card = owner.card(this.turnId, this.actor, this.includeCodeSources);
    if (owner.persistedCard === card) return card;
    // A rebuildable view: always derive from the current revision in this synchronous step.
    // Never write a request's stale card back after awaiting a model response.
    try { writeJsonFile(path.join(conversationDir(this.scope), "task-card.json"), card, { mode: 0o600 }); owner.persistedCard = card; }
    catch (error) { console.warn(`[pmk-memory] ${JSON.stringify({ reason: "task-card-cache", turnId: this.turnId,
      historyRevision: card.historyRevision, error: error instanceof Error ? error.name : "unknown" })}`); }
    return card;
  }

  messages(): ChatMessage[] { return taskCardMessages(this.card()); }
  investigationContext(): string { return renderTaskCard(this.card()); }
  escalationQuestion(): string { return escalationQuestion(this.card()); }
  userObservations(): string[] {
    return [renderTaskCard(this.card())];
  }
}
