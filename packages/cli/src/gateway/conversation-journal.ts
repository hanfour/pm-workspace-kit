import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import type { ChatMessage } from "@pmk/shared";
import { conversationDir, type ConversationScope } from "./conversation-scope";
import { KEEP_RECENT_TURNS, MAX_SESSION_TOKENS } from "./messaging";
import { isRecord } from "./json-store";
import { ConversationHistoryError, eventDigest, isHistoryEvent, legacyLine, legacyPromptMessage, promptMessage,
  type HistoryEvent } from "./conversation-events";
import { PROMPT_REFERENCE_LIMIT, TaskProjection, type TaskCard, type TaskQuote } from "./task-card";
import { historicalCodeUnavailable } from "./source-policy";

export function historyPath(scope: ConversationScope): string { return path.join(conversationDir(scope), "messages.jsonl"); }
function hasEstablishedMarker(file: string): boolean {
  try {
    const marker = fs.lstatSync(`${file}.established`);
    if (!marker.isFile() || marker.isSymbolicLink()) throw new ConversationHistoryError("unreadable");
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return false;
    throw error;
  }
}
type Fingerprint = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
function fingerprint(file: string): Fingerprint | undefined {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new ConversationHistoryError("unreadable");
    return stat;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw new ConversationHistoryError("unreadable");
  }
}
function same(a: Fingerprint | undefined, b: Fingerprint | undefined): boolean {
  return a === undefined || b === undefined ? a === b : a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
export interface EventOffset { offset: number; length: number; hash: string; line?: number }
interface TurnOffsets { user?: EventOffset; produced?: EventOffset; delivered?: EventOffset; requiresEvidence?: boolean }
const turnKey = (event: Pick<HistoryEvent, "turnId" | "actor">): string => JSON.stringify([event.turnId, event.actor]);

/** Streaming decode holds at most one line plus a 64 KiB chunk; no complete raw journal string. */
export function scanJournal(file: string, visit: (event: HistoryEvent, ref: EventOffset) => void): { badLines: number[]; newline: boolean } {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const badLines: number[] = [];
  let pending: Buffer[] = [], lineBytes = 0, offset = 0, line = 0, newline = true;
  const decode = (): void => {
    const bytes = Buffer.concat(pending, lineBytes);
    pending = []; lineBytes = 0;
    let parsed: HistoryEvent | undefined;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.trim()) {
        const value: unknown = JSON.parse(text);
        parsed = isHistoryEvent(value) ? value : legacyLine(value, line);
        if (!parsed) badLines.push(line + 1);
      }
    } catch { badLines.push(line + 1); }
    // Projector / I/O errors are operational failures, not malformed JSON lines.
    if (parsed) visit(parsed, { offset, length: bytes.length, hash: eventDigest(parsed), line });
    offset += bytes.length + 1; line++;
  };
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let count: number;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      let start = 0;
      for (let i = 0; i < count; i++) if (chunk[i] === 10) {
        pending.push(Buffer.from(chunk.subarray(start, i))); lineBytes += i - start; decode(); start = i + 1;
      }
      if (start < count) { pending.push(Buffer.from(chunk.subarray(start, count))); lineBytes += count - start; }
      newline = chunk[count - 1] === 10;
    }
    if (lineBytes) decode();
  } finally { fs.closeSync(fd); }
  return { badLines, newline };
}

/** Oversized scopes are not retained: later operations rebuild with transient O(index entries) metadata. */
export const JOURNAL_CACHE_LIMITS = Object.freeze({ owners: 16, indexEntries: 40_000, bytes: 16 * 1024 * 1024 });
const owners = new Map<string, JournalOwner>();
function retain(owner: JournalOwner): void {
  owners.delete(owner.file);
  owners.set(owner.file, owner);
  let entries = 0, bytes = 0;
  for (const value of owners.values()) { entries += value.index.size + value.turns.size + value.attachments.size; bytes += value.residentBytes(); }
  while (owners.size > JOURNAL_CACHE_LIMITS.owners || entries > JOURNAL_CACHE_LIMITS.indexEntries || bytes > JOURNAL_CACHE_LIMITS.bytes) {
    const oldest = owners.values().next().value;
    if (!oldest) break;
    owners.delete(oldest.file); entries -= oldest.index.size + oldest.turns.size + oldest.attachments.size; bytes -= oldest.residentBytes();
  }
}

/** Only immediate operations use this owner; persistent ports resolve the registry on every operation. */
export class JournalOwner {
  readonly index = new Map<string, EventOffset>();
  readonly attachments = new Set<string>();
  readonly turns = new Map<string, TurnOffsets>();
  readonly projection = new TaskProjection();
  stamp?: Fingerprint;
  newline = true;
  metadataBytes = 0;
  imported?: HistoryEvent & { kind: "import-begin" | "import-done" };
  legacyTurns = 0;
  requiresWorkspaceEvidence = false;
  deliveries = 0;
  promptCount = 0;
  promptChars = 0;
  seedChars = 0;
  prompt: Array<{ ref: EventOffset; turnId: string; actor: string; chars: number }> = [];
  seed: Array<{ ref: EventOffset; turnId: string; actor: string; chars: number }> = [];
  private expectingLegacySeedReply = false;
  persistedCard?: TaskCard;
  private cachedCard?: { key: string; value: TaskCard };

  constructor(readonly file: string) {
    this.stamp = fingerprint(file);
    if (!this.stamp) {
      if (hasEstablishedMarker(file)) throw new ConversationHistoryError("migration");
      return;
    }
    const scanned = scanJournal(file, (event, ref) => {
      const previous = this.index.get(event.id);
      if (previous) {
        if (previous.hash !== ref.hash) throw new ConversationHistoryError("corrupt");
      } else this.publish(event, ref);
    });
    if (scanned.badLines.length) throw new ConversationHistoryError("corrupt");
    if (!same(this.stamp, fingerprint(file))) throw new ConversationHistoryError("unreadable");
    this.newline = scanned.newline;
    this.establish();
  }
  private establish(): void {
    const marker = `${this.file}.established`;
    let fd: number;
    try { fd = fs.openSync(marker, "wx", 0o600); }
    catch (error) {
      if (isRecord(error) && error.code === "EEXIST" && hasEstablishedMarker(this.file)) return;
      throw error;
    }
    try { fs.writeFileSync(fd, "Canonical journal created; absence is not an empty conversation.\n"); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  }
  residentBytes(): number { return this.metadataBytes + (this.prompt.length + this.seed.length) * 256 + Buffer.byteLength(JSON.stringify(this.imported ?? null)) + Buffer.byteLength(JSON.stringify(this.projection)) + Buffer.byteLength(JSON.stringify(this.cachedCard ?? null)) + 8192; }
  private publish(event: HistoryEvent, ref: EventOffset): void {
    this.index.set(event.id, ref);
    this.metadataBytes += Buffer.byteLength(event.id) + 160;
    const key = turnKey(event), prior = this.turns.get(key);
    const turn: TurnOffsets = prior ?? {};
    this.projection.accept(event, !!turn.user && !turn.delivered, !!turn.delivered);
    if (event.kind === "user") turn.user = ref;
    if (event.kind === "produced") { turn.produced = ref; turn.requiresEvidence = event.requiresWorkspaceEvidence; }
    if (event.kind === "delivered") { turn.delivered = ref; this.deliveries++; }
    if (event.kind === "user" || event.kind === "produced" || event.kind === "delivered") {
      this.turns.set(key, turn);
      if (!prior) this.metadataBytes += Buffer.byteLength(key) + 224;
    }
    if (event.kind === "attachment") {
      const attachment = JSON.stringify([event.fileId, event.sha256]);
      if (!this.attachments.has(attachment)) { this.attachments.add(attachment); this.metadataBytes += Buffer.byteLength(attachment) + 96; }
    }
    if (event.kind === "legacy" && event.userInput) this.legacyTurns++;
    if (event.kind === "produced" && event.requiresWorkspaceEvidence) this.requiresWorkspaceEvidence = true;
    if (event.kind === "context" || event.kind === "legacy") {
      const message = event.kind === "legacy" ? legacyPromptMessage(event) : promptMessage(event.message);
      if (message.requiresWorkspaceEvidence || ["mra-report", "source-code-excerpt", "code-acquisition-failed"].includes(message.evidence?.kind ?? "")) this.requiresWorkspaceEvidence = true;
    }
    if (event.kind === "legacy" && !event.userInput && !("userId" in event.message) && event.message.role === "user" && !event.message.evidence &&
      (event.message.content.startsWith("這是 `mra ask ") || event.message.content.startsWith("`mra ask "))) this.requiresWorkspaceEvidence = true;
    if (event.kind === "import-begin" || event.kind === "import-done") this.imported = event;
    if (event.kind !== "legacy" && event.kind !== "user" && event.kind !== "context" && event.kind !== "delivered") return;
    const chars = event.kind === "user" ? event.effectiveText.length : event.kind === "delivered" ? event.renderedText.length : event.message.content.length;
    const entry = { ref, turnId: event.turnId, actor: event.actor, chars };
    // Prefix classification exists only at the legacy boundary; new user events are never seeds.
    const legacySeed = event.kind === "legacy" && !event.userInput && !("userId" in event.message) && event.message.role === "user" &&
      event.message.content.startsWith("我先把 workspace 的 PKB context 給你");
    const isSeed = event.kind === "context" && event.phase === "seed" || legacySeed ||
      this.expectingLegacySeedReply && event.kind === "legacy" && event.message.role === "assistant";
    this.expectingLegacySeedReply = legacySeed;
    if (isSeed && this.seed.length < 2) { this.seed.push(entry); this.seedChars += chars; }
    else {
      this.promptCount++; this.prompt.push(entry); this.promptChars += chars;
      if ((this.seedChars + this.promptChars > MAX_SESSION_TOKENS * 3.5 || this.prompt.length > PROMPT_REFERENCE_LIMIT) && this.prompt.length > KEEP_RECENT_TURNS * 2) {
        this.prompt = this.prompt.slice(-KEEP_RECENT_TURNS * 2);
        this.promptChars = this.prompt.reduce((sum, item) => sum + item.chars, 0);
      }
    }
  }
  read(ref: EventOffset): HistoryEvent {
    const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(ref.length);
      let read = 0;
      while (read < buffer.length) {
        const count = fs.readSync(fd, buffer, read, buffer.length - read, ref.offset + read);
        if (!count) throw new ConversationHistoryError("unreadable");
        read += count;
      }
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
      // Canonical legacy-line IDs encode the original line number.
      const event = isHistoryEvent(value) ? value : legacyLine(value, ref.line ?? 0);
      if (!event) throw new ConversationHistoryError("corrupt");
      if (eventDigest(event) !== ref.hash) throw new ConversationHistoryError("corrupt");
      return event;
    } finally { fs.closeSync(fd); }
  }
  append(incoming: HistoryEvent[]): void {
    const added: HistoryEvent[] = [], hashes = new Map<string, string>();
    for (const item of incoming) {
      const normalized: unknown = JSON.parse(JSON.stringify(item));
      if (!isHistoryEvent(normalized)) throw new Error("Invalid internal conversation event");
      const hash = eventDigest(normalized), previous = this.index.get(item.id)?.hash ?? hashes.get(item.id);
      if (previous) { if (previous !== hash) throw new ConversationHistoryError("conflict"); continue; }
      hashes.set(item.id, hash); added.push(normalized);
    }
    if (!added.length) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    let fd: number | undefined;
    try {
      this.establish();
      if (!same(this.stamp, fingerprint(this.file))) throw new ConversationHistoryError("unreadable");
      fd = fs.openSync(this.file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
      const opened = fs.fstatSync(fd, { bigint: true });
      if (this.stamp && !same(this.stamp, opened)) throw new ConversationHistoryError("unreadable");
      let offset = Number(opened.size);
      const separator = offset > 0 && !this.newline ? "\n" : "";
      const lines = added.map((event) => JSON.stringify(event));
      const bytes = Buffer.from(separator + lines.join("\n") + "\n");
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
      const after = fs.fstatSync(fd, { bigint: true });
      if (after.size !== opened.size + BigInt(bytes.length) || !same(after, fingerprint(this.file))) throw new ConversationHistoryError("unreadable");
      offset += separator.length;
      for (let i = 0; i < added.length; i++) {
        const length = Buffer.byteLength(lines[i]);
        this.publish(added[i], { offset, length, hash: eventDigest(added[i]) }); offset += length + 1;
      }
      this.stamp = after; this.newline = true;
      retain(this);
    } catch (error) { owners.delete(this.file); throw error; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  card(turnId: string, actor: string, includeCodeSources: boolean): TaskCard {
    const key = JSON.stringify([this.projection.revision, turnId, actor, includeCodeSources]);
    if (this.cachedCard?.key === key) return this.cachedCard.value;
    const turn = this.turns.get(JSON.stringify([turnId, actor]));
    const latest = this.projection.latestProduced;
    const delivery = latest && this.turns.get(turnKey(latest))?.delivered;
    const value = this.projection.card({ currentTurnId: turnId, actor, includeCodeSources,
      current: turn?.user && this.read(turn.user), lastDelivery: delivery && this.read(delivery), currentPending: !!turn?.user && !turn.delivered });
    this.cachedCard = { key, value }; retain(this); return value;
  }
  userStatements(limit: number): TaskQuote[] {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    return this.projection.recent.slice(-Math.max(0, Math.min(4, Math.floor(limit)))).map(({ turnId, ...quote }) => ({ ...quote }));
  }
  recover(excludeTurnId?: string, includeCodeSources = false): { messages: ChatMessage[]; turns: number; approxTokens: number; historyRevision: number } {
    const entries = [...this.seed, ...this.prompt].filter((entry) => entry.turnId !== excludeTurnId);
    const messages: ChatMessage[] = [];
    for (const entry of entries) {
      const event = this.read(entry.ref);
      if (event.kind === "user") messages.push({ role: "user", content: event.effectiveText });
      if (event.kind === "legacy") messages.push(legacyPromptMessage(event));
      if (event.kind === "context") messages.push({ ...promptMessage(event.message), ...(event.phase === "seed" ? { promptKind: "seed" } : {}) });
      if (event.kind === "delivered") {
        const turn = this.turns.get(JSON.stringify([entry.turnId, entry.actor]));
        if (turn?.produced) messages.push({ role: "assistant", content: event.renderedText,
          ...(turn.requiresEvidence ? { requiresWorkspaceEvidence: true } : {}) });
      }
    }
    if (this.promptCount > this.prompt.length) messages.splice(this.seed.filter((entry) => entry.turnId !== excludeTurnId).length, 0,
      { role: "user", ...{ promptKind: "pruned" }, content: `(此處省略較早的對話，主機仍保存完整原文；本次僅載入${this.prompt.length} 筆可見訊息，省略 ${this.promptCount - this.prompt.length} 筆（依 token 預算或 ${PROMPT_REFERENCE_LIMIT} 筆索引上限裁切）。)` });
    if (this.projection.codeEvidenceUnavailable(includeCodeSources)) messages.push(historicalCodeUnavailable);
    if (this.requiresWorkspaceEvidence && !messages.some((message) => message.requiresWorkspaceEvidence || ["mra-report", "source-code-excerpt", "code-acquisition-failed"].includes(message.evidence?.kind ?? ""))) {
      messages.push({ role: "assistant", content: "歷史查碼結果仍需來源核對。", requiresWorkspaceEvidence: true });
    }
    const turns = this.imported?.kind === "import-done" ? this.imported.legacyTurns : this.legacyTurns;
    return { messages, turns: turns + this.deliveries,
      approxTokens: Math.ceil(messages.reduce((sum, item) => sum + item.content.length, 0) / 3.5), historyRevision: this.projection.revision };
  }
}

/** Unknown filesystem changes always rebuild from byte zero, including prefix rewrites plus growth. */
export function journalOwner(scope: ConversationScope): JournalOwner {
  const file = historyPath(scope), cached = owners.get(file);
  let stamp: Fingerprint | undefined;
  try { stamp = fingerprint(file); } catch (error) { owners.delete(file); throw error; }
  if (cached && same(cached.stamp, stamp)) { retain(cached); return cached; }
  if (cached?.stamp && !stamp) throw new ConversationHistoryError("migration");
  owners.delete(file);
  const owner = new JournalOwner(file); retain(owner); return owner;
}
