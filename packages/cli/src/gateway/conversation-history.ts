import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ChatMessage } from "@pmk/shared";
import { conversationDir, type ConversationScope } from "./conversation-scope";
import { isRecord } from "./json-store";
import { ConversationHistoryError, digest, isHistoricalUserInput, isHistoryMessage,
  type EventBase, type HistoryData, type HistoryEvent, type HistoryState, type HistoryRead } from "./conversation-events";
import { historyPath, journalOwner, scanJournal, type JournalOwner } from "./conversation-journal";
export { historyPath } from "./conversation-journal";
export { ConversationHistoryError, digest, isHistoricalUserInput, promptMessage,
  type HistoryData, type HistoryEvent, type HistoryState, type HistoryRead } from "./conversation-events";

function diagnostic(file: string, reason: string, details: unknown): void {
  console.warn(`[pmk-history] ${JSON.stringify({ file, reason, details })}`);
}

/** Explicit full inspection; never repairs or substitutes an empty document. */
export function inspectHistory(scope: ConversationScope): HistoryRead {
  const file = historyPath(scope), events: HistoryEvent[] = [], ids = new Map<string, string>();
  try {
    if (!fs.lstatSync(file).isFile()) return { kind: "unreadable", code: "SYMLINK" };
    const scanned = scanJournal(file, (event, ref) => {
      const previous = ids.get(event.id);
      if (previous && previous !== ref.hash) throw new ConversationHistoryError("corrupt");
      if (!previous) { ids.set(event.id, ref.hash); events.push(event); }
    });
    return scanned.badLines.length ? { kind: "corrupt", events, badLines: scanned.badLines }
      : { kind: "ready", events, revision: events.length };
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return { kind: "missing" };
    if (error instanceof ConversationHistoryError && error.reason === "corrupt") return { kind: "corrupt", events, badLines: [] };
    return { kind: "unreadable", code: isRecord(error) && typeof error.code === "string" ? error.code : "READ" };
  }
}

/** Compatibility full history inspection. Normal turns use openJournal. */
export function openHistory(scope: ConversationScope): HistoryState {
  openJournal(scope);
  const read = inspectHistory(scope);
  if (read.kind === "ready") return read;
  if (read.kind === "missing") return { events: [], revision: 0 };
  throw new ConversationHistoryError(read.kind);
}

/** Import only a missing journal, or resume our own interrupted import. Keep the source. */
export function openJournal(scope: ConversationScope): JournalOwner {
  let state: JournalOwner;
  try { state = journalOwner(scope); }
  catch (error) {
    diagnostic(historyPath(scope), error instanceof ConversationHistoryError ? error.reason : "unreadable", "journal open failed");
    throw error;
  }
  if (state.imported?.kind === "import-done") return state;
  const began = state.imported;
  if (state.projection.revision && !began) return state; // Existing channel JSONL is already canonical.
  const source = path.join(conversationDir(scope), scope.kind === "dm" ? "session.json" : "chat-session.json");
  let raw: string;
  try { raw = fs.readFileSync(source, "utf8"); }
  catch (error) {
    if (isRecord(error) && error.code === "ENOENT" && !began) return state;
    diagnostic(source, "migration-read", isRecord(error) ? error.code : "READ");
    throw new ConversationHistoryError("migration");
  }
  let value: unknown;
  try { value = JSON.parse(raw); } catch { diagnostic(source, "migration-parse", "invalid JSON"); throw new ConversationHistoryError("migration"); }
  if (!isRecord(value) || !Array.isArray(value.messages) || !value.messages.every(isHistoryMessage)) {
    diagnostic(source, "migration-schema", "invalid messages"); throw new ConversationHistoryError("migration");
  }
  if (!began && typeof value.historyRevision === "number" && value.historyRevision > 0) {
    diagnostic(source, "migration", "snapshot references a missing canonical history");
    throw new ConversationHistoryError("migration");
  }
  const sourceHash = digest(raw);
  const backup = path.join(path.dirname(source), `.legacy-${path.basename(source)}-${sourceHash}.json`);
  if (!fs.existsSync(backup)) {
    const fd = fs.openSync(backup, "wx", 0o600);
    try { fs.writeFileSync(fd, raw, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } else if (digest(fs.readFileSync(backup, "utf8")) !== sourceHash) {
    throw new ConversationHistoryError("migration");
  }
  if (began?.kind === "import-begin" && began.sourceHash !== sourceHash) throw new ConversationHistoryError("migration");
  const turnId = `import:${sourceHash}`, actor = scope.kind === "dm" ? scope.userId : "legacy";
  const legacyDate = new Date(typeof value.lastActiveAt === "number" ? value.lastActiveAt : 0);
  const at = Number.isFinite(legacyDate.getTime()) ? legacyDate.toISOString() : new Date(0).toISOString();
  const legacyTurns = typeof value.turns === "number" && Number.isSafeInteger(value.turns) && value.turns >= 0
    ? value.turns : value.messages.filter(isHistoricalUserInput).length;
  const common = { v: 1, turnId, actor, at } satisfies EventBaseWithoutId;
  state.append([
    { ...common, id: `${turnId}:begin`, kind: "import-begin", sourceHash, legacyTurns },
    ...value.messages.map((item, index): HistoryEvent => ({ ...common, actor: "userId" in item && typeof item.userId === "string" ? item.userId : actor, id: `${turnId}:${index}`, kind: "legacy", message: item, originalAt: at, userInput: isHistoricalUserInput(item) })),
    { ...common, id: `${turnId}:done`, kind: "import-done", sourceHash, legacyTurns },
  ]);
  return state;
}
type EventBaseWithoutId = Omit<EventBase, "id">;


export function recordHistory(scope: ConversationScope, args: {
  turnId: string; actor: string; key: string; data: HistoryData;
}): { revision: number } {
  const owner = openJournal(scope);
  owner.append([{ v: 1, id: `${args.turnId}:${args.key}`, turnId: args.turnId,
    actor: args.actor, at: new Date().toISOString(), ...args.data }]);
  return { revision: owner.projection.revision };
}
export function conversationTurnId(messageId?: string): string {
  return messageId ? `slack:${messageId}` : `local:${randomUUID()}`;
}
export interface TranscriptEntry extends ChatMessage { ts: string; userId?: string }
export function transcriptEntries(state: HistoryState): TranscriptEntry[] {
  const produced = new Map(state.events.filter((item) => item.kind === "produced").map((item) => [JSON.stringify([item.turnId, item.actor]), item]));
  const entries: TranscriptEntry[] = [];
  for (const item of state.events) {
    switch (item.kind) {
      case "legacy": entries.push({ ...item.message, ts: item.originalAt, ...(item.userInput ? { userId: item.actor } : {}) }); break;
      case "user": entries.push({ role: "user", content: item.effectiveText, ts: item.at, userId: item.actor }); break;
      case "context": entries.push({ ...item.message, ts: item.at }); break;
      case "delivered": {
        const answer = produced.get(JSON.stringify([item.turnId, item.actor]));
        if (answer?.kind === "produced") entries.push({ role: "assistant", content: item.renderedText, ts: item.at,
          ...(answer.requiresWorkspaceEvidence ? { requiresWorkspaceEvidence: true } : {}) });
        break;
      }
      default: break;
    }
  }
  return entries;
}

/** Compatibility append for callers that already own visible transcript entries. */
export function appendLegacyEntries(scope: ConversationScope, entries: TranscriptEntry[]): void {
  openJournal(scope);
  for (const item of entries) {
    recordHistory(scope, { turnId: `compat:${randomUUID()}`, actor: item.userId ?? "legacy", key: "entry",
      data: { kind: "legacy", message: item, originalAt: item.ts, userInput: item.role === "user" && item.userId !== undefined } });
  }
}

export function recoverConversation(scope: ConversationScope, excludeTurnId?: string, includeCodeSources = false): {
  messages: ChatMessage[]; turns: number; approxTokens: number; historyRevision: number;
} { return openJournal(scope).recover(excludeTurnId, includeCodeSources); }
