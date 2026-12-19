import { createHash } from "node:crypto";
import type { ChatMessage } from "@pmk/shared";
import { isRecord } from "../json-store";

export interface EventBase {
  v: 1;
  id: string;
  turnId: string;
  actor: string;
  at: string;
}

export type HistoryData =
  | { kind: "inbox"; rawText: string; fileIds: string[] }
  | { kind: "user"; text: string; effectiveText: string }
  | { kind: "context"; phase: "seed" | "mra" | "source"; message: ChatMessage; rawContent: string }
  | { kind: "tool"; repo: string; ok: boolean; stdout: string; stderr: string; reason: string; rawResult: string }
  | { kind: "attachment"; fileId: string; name: string; text: string; sha256: string }
  | { kind: "retrieval"; atomIds: string[]; content: string }
  | { kind: "draft"; content: string }
  | { kind: "produced"; content: string; requiresWorkspaceEvidence: boolean }
  | { kind: "delivered"; replyTs: string; renderedText: string }
  | { kind: "failure"; phase: string; message: string }
  | { kind: "legacy"; message: ChatMessage; userInput: boolean; originalAt: string }
  | { kind: "import-begin" | "import-done"; sourceHash: string; legacyTurns: number };
export type HistoryEvent = EventBase & HistoryData;
export interface HistoryState { events: HistoryEvent[]; revision: number }
export type HistoryRead =
  | { kind: "missing" }
  | ({ kind: "ready" } & HistoryState)
  | { kind: "corrupt"; events: HistoryEvent[]; badLines: number[] }
  | { kind: "unreadable"; code: string };

export class ConversationHistoryError extends Error {
  constructor(readonly reason: "corrupt" | "unreadable" | "conflict" | "migration") {
    super("對話紀錄暫時無法安全讀寫，請稍後再試。");
    this.name = "ConversationHistoryError";
  }
}

function evidence(value: unknown): value is NonNullable<ChatMessage["evidence"]> {
  return isRecord(value) && ["mra-report", "pkb-summary", "source-code-excerpt", "code-acquisition-failed"].includes(String(value.kind)) &&
    typeof value.sourceId === "string" && typeof value.sha256 === "string" && typeof value.complete === "boolean" &&
    (value.repo === undefined || typeof value.repo === "string");
}
export function isHistoryMessage(value: unknown): value is ChatMessage {
  return isRecord(value) && (value.role === "user" || value.role === "assistant") && typeof value.content === "string" &&
    (value.evidence === undefined || evidence(value.evidence)) &&
    (value.userId === undefined || typeof value.userId === "string") &&
    (value.promptKind === undefined || value.promptKind === "seed" || value.promptKind === "pruned") &&
    (value.requiresWorkspaceEvidence === undefined || value.requiresWorkspaceEvidence === true);
}
function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
export function isHistoryEvent(value: unknown): value is HistoryEvent {
  if (!isRecord(value) || value.v !== 1 || typeof value.id !== "string" || !value.id ||
    typeof value.turnId !== "string" || typeof value.actor !== "string" || typeof value.at !== "string") return false;
  switch (value.kind) {
    case "inbox": return typeof value.rawText === "string" && stringArray(value.fileIds);
    case "user": return typeof value.text === "string" && typeof value.effectiveText === "string";
    case "context": return ["seed", "mra", "source"].includes(String(value.phase)) && isHistoryMessage(value.message) && typeof value.rawContent === "string";
    case "tool": return typeof value.repo === "string" && typeof value.ok === "boolean" && typeof value.stdout === "string" && typeof value.stderr === "string" && typeof value.reason === "string" && typeof value.rawResult === "string";
    case "attachment": return typeof value.fileId === "string" && typeof value.name === "string" && typeof value.text === "string" && typeof value.sha256 === "string";
    case "retrieval": return stringArray(value.atomIds) && typeof value.content === "string";
    case "draft": return typeof value.content === "string";
    case "produced": return typeof value.content === "string" && typeof value.requiresWorkspaceEvidence === "boolean";
    case "delivered": return typeof value.replyTs === "string" && typeof value.renderedText === "string";
    case "failure": return typeof value.phase === "string" && typeof value.message === "string";
    case "legacy": return isHistoryMessage(value.message) && typeof value.userInput === "boolean" && typeof value.originalAt === "string";
    case "import-begin": case "import-done": return typeof value.sourceHash === "string" && typeof value.legacyTurns === "number" && Number.isFinite(value.legacyTurns);
    default: return false;
  }
}

export function digest(text: string): string { return createHash("sha256").update(text).digest("hex"); }

export function isHistoricalUserInput(item: ChatMessage & { userId?: string }): boolean {
  if (item.role !== "user") return false;
  if (typeof item.userId === "string") return true;
  return !item.evidence && ![
    "我先把 workspace 的 PKB context 給你", "這是 `mra ask ", "`mra ask ", "(此處省略",
  ].some((prefix) => item.content.startsWith(prefix));
}

export function legacyLine(value: unknown, line: number): HistoryEvent | undefined {
  if (!isRecord(value) || value.v !== undefined || !isHistoryMessage(value) || typeof value.ts !== "string" ||
    (value.userId !== undefined && typeof value.userId !== "string")) return undefined;
  return {
    v: 1, id: `legacy-line:${line}:${digest(JSON.stringify(value))}`, turnId: `legacy-line:${line}`,
    actor: typeof value.userId === "string" ? value.userId : "legacy", at: value.ts,
    kind: "legacy", message: value, originalAt: value.ts, userInput: value.role === "user" && typeof value.userId === "string",
  };
}

/** Apply provenance before discarding attribution from an archived entry. */
export function promptMessage(entry: ChatMessage & { userId?: string }): ChatMessage {
  return { role: entry.role, content: entry.content,
    ...(entry.evidence && entry.role === "user" && entry.userId === undefined ? { evidence: entry.evidence } : {}),
    ...("promptKind" in entry && entry.userId === undefined && (entry.promptKind === "seed" || entry.promptKind === "pruned") ? { promptKind: entry.promptKind } : {}),
    ...(entry.requiresWorkspaceEvidence === true && entry.role === "assistant" ? { requiresWorkspaceEvidence: true } : {}),
  };
}

/** JSON object order and ingestion timestamp do not change event identity. */
export function eventDigest(item: HistoryEvent): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
    return value;
  };
  const { at, ...semantic } = item;
  return digest(JSON.stringify(stable(semantic)));
}

/** Only the legacy decoder recognizes historical host wrappers by text. Attribution wins first. */
export function legacyPromptMessage(event: HistoryEvent & { kind: "legacy" }): ChatMessage {
  const entry = event.userInput ? { ...event.message, userId: event.actor } : event.message;
  if ("userId" in entry && typeof entry.userId === "string") return promptMessage(entry);
  const content = entry.content;
  const promptKind = entry.role === "user" && content.startsWith("我先把 workspace 的 PKB context 給你") ? "seed"
    : entry.role === "user" && content.startsWith("(此處省略") ? "pruned" : undefined;
  return { ...promptMessage(entry), ...(promptKind ? { promptKind } : {}) };
}
