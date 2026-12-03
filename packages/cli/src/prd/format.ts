import matter from "gray-matter";
import { MAX_PRD_BYTES, PrdError } from "./types";

export interface ParsedPrd {
  title: string;
  data: Record<string, unknown>;
  body: string;
}

export function slugify(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, "-").replace(/(^-+|-+$)/g, "").slice(0, 60);
}

function frontmatter(body: string): ReturnType<typeof matter> {
  if (!body.startsWith("---\n") || !/\n---(?:\n|$)/.test(body)) {
    throw new PrdError("INVALID_DRAFT", "PRD 必須包含完整的 YAML frontmatter。");
  }
  try { return matter(body); }
  catch { throw new PrdError("INVALID_DRAFT", "PRD 的 YAML 格式無效，請重新產生。"); }
}

function safeMetadata(value: object): void {
  const pending = [value];
  const visited = new Set<object>();
  while (pending.length) {
    const current = pending.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    if (visited.size > 10_000) throw new PrdError("INVALID_DRAFT", "PRD metadata 過於複雜。");
    for (const key of Object.keys(current)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) throw new PrdError("INVALID_DRAFT", "PRD metadata 含有不支援的欄位。");
      const child = (current as Record<string, unknown>)[key];
      if (child && typeof child === "object") pending.push(child);
    }
  }
}

export function parsePrdResponse(response: string): ParsedPrd {
  if (typeof response !== "string" || Buffer.byteLength(response, "utf8") > MAX_PRD_BYTES || response.includes("\0")) {
    throw new PrdError("INVALID_DRAFT", "PRD 內容無效或超過 1 MiB 上限。");
  }
  const lines = response.replace(/\r\n?/g, "\n").split("\n");
  const starts = lines.flatMap((line, i) => line.trim() === "=== PRD ===" ? [i] : []);
  const ends = lines.flatMap((line, i) => line.trim() === "=== END ===" ? [i] : []);
  if (starts.length !== 1 || ends.length !== 1 || starts[0] >= ends[0]) {
    throw new PrdError("INCOMPLETE_DRAFT", "模型沒有回傳單一完整 PRD，請重新產生。");
  }
  const parsed = frontmatter(lines.slice(starts[0] + 1, ends[0]).join("\n").trim());
  const data: unknown = parsed.data;
  if (!data || typeof data !== "object" || Array.isArray(data) || !Object.hasOwn(data, "title")) {
    throw new PrdError("INVALID_DRAFT", "PRD 必須包含文件標題。");
  }
  safeMetadata(data);
  const title = (data as Record<string, unknown>).title;
  if (typeof title !== "string" || !title.trim() || title.trim().length > 200 || /[\r\n\0]/.test(title)) {
    throw new PrdError("INVALID_DRAFT", "PRD 標題必須是 200 字以內的非空白文字。");
  }
  if (!parsed.content.trim()) throw new PrdError("INVALID_DRAFT", "PRD 正文不可空白。");
  return { title: title.trim(), data: { ...data }, body: parsed.content };
}

export function stampPrd(parsed: ParsedPrd, docId: string): string {
  return matter.stringify(parsed.body, { ...parsed.data, title: parsed.title, doc_id: docId }).trimEnd() + "\n";
}

export function existingPrdId(content: string): string | undefined {
  if (!content.replace(/\r\n?/g, "\n").startsWith("---\n")) return undefined;
  const parsed = frontmatter(content.replace(/\r\n?/g, "\n"));
  return typeof parsed.data.doc_id === "string" ? parsed.data.doc_id : undefined;
}
