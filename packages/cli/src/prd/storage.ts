import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { existingPrdId, parsePrdResponse, slugify, stampPrd } from "./format";
import { directoryInside, exists, publishExclusive, regularFile, replaceJournal } from "./files";
import { MAX_PRD_BYTES, PrdError, type PrdDocument, type PrdWorkspace, type SavePrdInput } from "./types";

interface Journal {
  version: 1;
  operationId: string;
  inputHash: string;
  state: "prepared" | "saved";
  directory: string;
  date: string;
  docId: string;
  title: string;
  filename: string;
  content: string;
  contentHash: string;
}
const digest = (content: string) => createHash("sha256").update(content).digest("hex");

export function nextPrdNumber(directory: string, year: number, reservations?: string): number {
  let max = 0;
  const pattern = new RegExp(`^PRD-${year}-(\\d{4,})$`);
  const consider = (id: string | undefined) => {
    const matched = id?.match(pattern);
    if (matched) {
      const number = Number(matched[1]);
      if (!Number.isSafeInteger(number) || number >= 999_999_999) throw new PrdError("ID_EXHAUSTED", "PRD 文件編號超出範圍。");
      max = Math.max(max, number);
    }
  };
  if (exists(directory)) for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !name.endsWith(".md")) continue;
    if (stat.size > MAX_PRD_BYTES * 2) throw new PrdError("INVALID_EXISTING_DOCUMENT", "現有文件過大，無法安全配置 PRD 編號。");
    consider(existingPrdId(fs.readFileSync(file, "utf8")));
  }
  if (reservations) for (const name of fs.readdirSync(reservations)) consider(name);
  return max + 1;
}

function reserveId(directory: string, reservations: string, year: number): string {
  for (let n = nextPrdNumber(directory, year, reservations); ; n++) {
    if (n > 999_999_999) throw new PrdError("ID_EXHAUSTED", "PRD 文件編號超出範圍。");
    const id = `PRD-${year}-${String(n).padStart(4, "0")}`;
    try { fs.closeSync(fs.openSync(path.join(reservations, id), "wx", 0o600)); return id; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
}

function readJournal(file: string, operationId: string, inputHash: string, directory: string): Journal {
  regularFile(file);
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new PrdError("STATE_CORRUPT", "PRD 保存紀錄無法讀取，未建立新的副本。"); }
  const j = value as Journal;
  if (!j || j.version !== 1 || j.operationId !== operationId || j.directory !== directory || j.inputHash !== inputHash) {
    throw new PrdError("OPERATION_CONFLICT", "這次保存識別已用於其他內容或目錄，未覆寫文件。");
  }
  if (!/^PRD-\d{4}-\d{4,}$/.test(j.docId) || typeof j.title !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(j.date)
      || !["prepared", "saved"].includes(j.state) || typeof j.content !== "string" || digest(j.content) !== j.contentHash
      || j.filename !== `${j.date}-${slugify(j.title) || "untitled"}-${j.docId.toLowerCase()}.md`) {
    throw new PrdError("STATE_CORRUPT", "PRD 保存紀錄格式無效，未覆寫文件。");
  }
  return j;
}

export interface SavePrdHooks {
  /** Fault-injection/observation seam; never accepted by the JSON transport. */
  checkpoint?: (phase: "prepared" | "published" | "committed") => void;
  now?: () => Date;
}

export function savePrd(context: PrdWorkspace, input: SavePrdInput, hooks: SavePrdHooks = {}): PrdDocument {
  if (!input || typeof input.operationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(input.operationId)) {
    throw new PrdError("INVALID_REQUEST", "PRD 保存識別無效。");
  }
  const parsed = parsePrdResponse(input.response);
  try {
    const root = fs.realpathSync(context.workspace);
    if (!fs.statSync(root).isDirectory()) throw new PrdError("UNSAFE_PATH", "PRD 工作區不是資料夾。");
    const directory = context.directory ?? "docs/prds";
    const docs = directoryInside(root, directory);
    const operations = directoryInside(root, ".pmk/prd/operations");
    const reservations = directoryInside(root, ".pmk/prd/ids");
    const file = path.join(operations, `${digest(input.operationId)}.json`);
    const inputHash = digest(JSON.stringify({ response: input.response, directory }));
    if (!exists(file)) {
      const date = (hooks.now?.() ?? new Date()).toISOString().slice(0, 10);
      const docId = reserveId(docs, reservations, Number(date.slice(0, 4)));
      const content = stampPrd(parsed, docId);
      const journal: Journal = { version: 1, operationId: input.operationId, inputHash, state: "prepared", directory, date,
        docId, title: parsed.title, filename: `${date}-${slugify(parsed.title) || "untitled"}-${docId.toLowerCase()}.md`, content, contentHash: digest(content) };
      publishExclusive(file, JSON.stringify(journal));
    }
    const journal = readJournal(file, input.operationId, inputHash, directory);
    hooks.checkpoint?.("prepared");
    const target = path.join(docs, journal.filename);
    if (journal.state === "saved" && !exists(target)) throw new PrdError("DOCUMENT_MISSING", "原本保存的 PRD 已不存在，未自動建立副本。");
    if (!publishExclusive(target, journal.content)) {
      regularFile(target);
      if (digest(fs.readFileSync(target, "utf8")) !== journal.contentHash) throw new PrdError("DOCUMENT_CHANGED", "原本保存的 PRD 已變更，未覆寫或建立副本。");
    }
    hooks.checkpoint?.("published");
    replaceJournal(file, JSON.stringify({ ...journal, state: "saved" }));
    hooks.checkpoint?.("committed");
    return { docId: journal.docId, title: journal.title, path: target, content: journal.content };
  } catch (error) {
    if (error instanceof PrdError) throw error;
    throw new PrdError("SAVE_FAILED", "PRD 保存未能完成，請使用同一個操作重新取得結果。");
  }
}
