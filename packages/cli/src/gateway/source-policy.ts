import { createHash, randomUUID } from "node:crypto";
import type { ChatMessage } from "@pmk/shared";

export const MAX_GROUNDING_SOURCES = 3;
export const MAX_GROUNDING_SOURCE_CHARS = 36_000;
export interface GroundingSource {
  id: string;
  kind: "mra-report" | "pkb-summary" | "source-code-excerpt" | "knowledge-atom";
  content: string;
  complete: boolean;
  repo?: string;
}

export function validateSource(message: ChatMessage):
  | { kind: "source"; source: GroundingSource }
  | { kind: "failed" | "invalid" } {
  const meta = message.evidence;
  if (!meta || message.role !== "user" || ("userId" in message && message.userId !== undefined) || typeof message.content !== "string" ||
    typeof meta.sourceId !== "string" || !/^[a-zA-Z0-9-]{1,90}$/.test(meta.sourceId) ||
    !["mra-report", "pkb-summary", "source-code-excerpt", "code-acquisition-failed"].includes(meta.kind) ||
    typeof meta.complete !== "boolean" || meta.sha256 !== createHash("sha256").update(message.content).digest("hex")) return { kind: "invalid" };
  if (meta.kind === "code-acquisition-failed") return { kind: "failed" };
  if (meta.kind === "source-code-excerpt" && !meta.complete) return { kind: "invalid" };
  let content = message.content;
  if (meta.kind === "mra-report") {
    const marker = "```mra-result\n", start = content.indexOf(marker), end = content.lastIndexOf("\n```");
    if (!meta.complete || start < 0 || end < start + marker.length || content.slice(end).trim() !== "```") return { kind: "invalid" };
    content = content.slice(start + marker.length, end);
  }
  if (!content.trim() || content.length > MAX_GROUNDING_SOURCE_CHARS) return { kind: "invalid" };
  return { kind: "source", source: { id: meta.sourceId, kind: meta.kind, complete: meta.complete,
    content, ...(meta.repo ? { repo: meta.repo } : {}) } };
}

export function isCodeEvidence(kind: NonNullable<ChatMessage["evidence"]>["kind"] | undefined): boolean {
  return kind === "mra-report" || kind === "source-code-excerpt" || kind === "code-acquisition-failed";
}

export function modelMessages(messages: ChatMessage[], includeCodeSources: boolean): ChatMessage[] {
  return includeCodeSources ? messages : messages.filter((message) => message.evidence?.kind !== "source-code-excerpt");
}

export function requiresWorkspaceEvidence(messages: ChatMessage[]): boolean {
  return messages.some((message) => message.requiresWorkspaceEvidence === true || isCodeEvidence(message.evidence?.kind));
}

const HISTORICAL_CODE_UNAVAILABLE = "本串最近一次程式證據仍未能通過核對；舊摘要不能當作新的查證結果。";
export const historicalCodeUnavailable: ChatMessage = Object.freeze({
  role: "user", content: HISTORICAL_CODE_UNAVAILABLE,
  evidence: Object.freeze({ kind: "code-acquisition-failed", sourceId: "history-code-evidence-unavailable",
    sha256: createHash("sha256").update(HISTORICAL_CODE_UNAVAILABLE).digest("hex"), complete: true }),
});

export function sourceMessage(
  content: string,
  kind: "mra-report" | "pkb-summary" | "source-code-excerpt" | "code-acquisition-failed",
  complete: boolean,
  repo?: string,
): ChatMessage {
  return {
    role: "user", content,
    evidence: {
      kind, complete, ...(repo ? { repo } : {}), sourceId: `source-${randomUUID()}`,
      sha256: createHash("sha256").update(content).digest("hex"),
    },
  };
}
