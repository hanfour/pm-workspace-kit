import { createHash } from "node:crypto";
import type { GroundingSource } from "./answer-grounding";

export interface EvidenceBlock {
  readonly id: string;
  readonly sourceId: string;
  /** UTF-16 offsets into the original source, with end excluded. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface SourceView {
  readonly id: string;
  readonly kind: GroundingSource["kind"];
  readonly complete: boolean;
  readonly repo?: string;
  readonly content: string;
  readonly evidenceIds: readonly string[];
}

export type EvidenceView =
  | { readonly kind: "available"; readonly hash: string; readonly sources: readonly SourceView[]; readonly catalog: readonly EvidenceBlock[] }
  | { readonly kind: "too-large"; readonly hash: string };

export function buildEvidenceView(
  sources: readonly Readonly<GroundingSource>[],
  state: { omitted: boolean; invalidLatestReport: boolean },
): EvidenceView {
  const hash = createHash("sha256").update(JSON.stringify({ sources, ...state })).digest("hex");
  const catalog: EvidenceBlock[] = [];
  const views: SourceView[] = [];
  let blockCount = 0;
  for (const source of sources) {
    const chunks: Array<{ start: number; end: number }> = [];
    let start = 0;
    let lines = 0;
    for (const match of source.content.matchAll(/[^\n]*\n|[^\n]+$/g)) {
      const end = match.index + match[0].length;
      lines++;
      if (lines >= 8 || end - start >= 1600 || end === source.content.length) {
        chunks.push({ start, end }); start = end; lines = 0;
      }
    }
    const tail = chunks.at(-1);
    if (tail && chunks.length > 1 && source.content.slice(tail.start, tail.end).trim().length < 8) {
      chunks[chunks.length - 2].end = tail.end;
      chunks.pop();
    }
    blockCount += chunks.length;
    if (blockCount > 128) return Object.freeze({ kind: "too-large", hash });
    const evidenceIds: string[] = [];
    const rendered: string[] = [];
    for (const chunk of chunks) {
      const text = source.content.slice(chunk.start, chunk.end);
      if (text.trim().length < 8) { rendered.push(text); continue; }
      const id = `E${catalog.length + 1}`;
      evidenceIds.push(id);
      catalog.push(Object.freeze({ id, sourceId: source.id, start: chunk.start, end: chunk.end, text }));
      rendered.push(`[${id}]\n${text}`);
    }
    views.push(Object.freeze({ id: source.id, kind: source.kind, complete: source.complete,
      ...(source.repo ? { repo: source.repo } : {}), content: rendered.join(""), evidenceIds: Object.freeze(evidenceIds) }));
  }
  return Object.freeze({ kind: "available", hash, sources: Object.freeze(views), catalog: Object.freeze(catalog) });
}
