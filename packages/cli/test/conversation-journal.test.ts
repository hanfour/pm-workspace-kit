import { afterEach, beforeEach, describe, it, mock } from "node:test";
import * as assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { inspect } from "node:util";
import * as path from "node:path";
import { ConversationMemory } from "../src/gateway/conversation/memory";
import { appendLegacyEntries, digest, historyPath, openHistory, openJournal, recoverConversation } from "../src/gateway/conversation/history";
import { prepareGroundingContext, sourceMessage } from "../src/gateway/answer-grounding";
import { modelMessages } from "../src/gateway/source-policy";
import { buildMraSuccessMessage } from "../src/gateway/messaging";
import { JOURNAL_CACHE_LIMITS, journalOwner } from "../src/gateway/conversation/journal";
import { TaskProjection, buildTaskCard } from "../src/gateway/conversation/task-card";
import { conversationDir, type ConversationScope } from "../src/gateway/conversation/scope";

let scratch: string;
const scope: ConversationScope = { kind: "dm", userId: "U-JOURNAL" };
const port = (turn = "t1", actor = "U-A", target = scope) => new ConversationMemory(target, turn, actor, false);
beforeEach(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-journal-")); mock.method(os, "homedir", () => scratch); });
afterEach(() => { mock.restoreAll(); fs.rmSync(scratch, { recursive: true, force: true }); });
const finish = (memory: ConversationMemory): void => {
  memory.record("produced", { kind: "produced", content: "answer", requiresWorkspaceEvidence: true });
  memory.record("delivered", { kind: "delivered", replyTs: memory.turnId, renderedText: "delivered answer" });
};

describe("journal ownership and incremental views", () => {
  it("retains failed source status past pruning and only clears it with validated policy-eligible evidence", () => {
    const memory = port();
    memory.begin("原始查碼目標", "原始查碼目標");
    memory.context("seed", { ...sourceMessage("舊PKB摘要", "pkb-summary", true), promptKind: "seed" });
    memory.context("seed", { role: "assistant", content: "了解" });
    memory.context("source", sourceMessage("當次查碼失敗", "code-acquisition-failed", true));
    for (let i = 0; i < 50; i++) {
      const turn = port(`later-${i}`);
      turn.begin(`追問${i}` + "x".repeat(4000), `追問${i}` + "x".repeat(4000));
      turn.record("produced", { kind: "produced", content: "未查證", requiresWorkspaceEvidence: true });
      turn.record("delivered", { kind: "delivered", replyTs: String(i), renderedText: "未查證" + "x".repeat(4000) });
    }
    const recovered = () => recoverConversation(scope);
    assert.ok(!recovered().messages.some((message) => message.content === "當次查碼失敗"));
    assert.equal(prepareGroundingContext(recovered().messages).invalidLatestReport, true);
    const warm = recovered().messages;
    for (let i = 0; i <= JOURNAL_CACHE_LIMITS.owners; i++) port("evict", "U-A", { kind: "dm", userId: `FRESHNESS-${i}` }).begin("other", "other");
    assert.deepEqual(recovered().messages, warm, "derived failure guard is stable across owner rebuild");
    const report = sourceMessage(buildMraSuccessMessage("example", "fresh code"), "mra-report", true);
    appendLegacyEntries(scope, [{ ...report, userId: "U-FORGED", ts: new Date(0).toISOString() }]);
    assert.equal(prepareGroundingContext(recovered().messages).invalidLatestReport, true);
    memory.context("source", { ...sourceMessage(buildMraSuccessMessage("example", "original"), "mra-report", true), content: "tampered" });
    assert.equal(prepareGroundingContext(recovered().messages).invalidLatestReport, true);
    memory.context("source", sourceMessage("not an MRA envelope", "mra-report", true));
    assert.equal(prepareGroundingContext(recovered().messages).invalidLatestReport, true);
    memory.context("source", sourceMessage("fresh raw code", "source-code-excerpt", true));
    assert.equal(prepareGroundingContext(modelMessages(recovered().messages, false)).invalidLatestReport, true,
      "excluded raw code cannot clear the report-only policy failure");
    assert.equal(prepareGroundingContext(recoverConversation(scope, undefined, true).messages).invalidLatestReport, false);
    memory.context("source", sourceMessage(buildMraSuccessMessage("example", "fresh report"), "mra-report", true));
    assert.equal(prepareGroundingContext(recovered().messages).invalidLatestReport, false);
  });
  it("does not treat a dangling or redirected established marker as a new conversation", () => {
    const file = historyPath(scope);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const target = path.join(scratch, "marker-target");
    fs.symlinkSync(target, `${file}.established`);
    assert.throws(() => port().begin("new request", "new request"), /對話紀錄暫時無法安全讀寫/);
    fs.writeFileSync(target, "protected");
    assert.throws(() => port().begin("new request", "new request"), /對話紀錄暫時無法安全讀寫/);
    assert.equal(fs.readFileSync(target, "utf8"), "protected");
    assert.equal(fs.existsSync(file), false);
  });
  it("warm append/card uses no full reads or historical reducer passes and caches the card write", () => {
    const memory = port(); memory.begin("original goal", "original goal");
    for (let i = 0; i < 20; i++) memory.record(`draft:${i}`, { kind: "draft", content: "x".repeat(20_000) });
    memory.card();
    const read = mock.method(fs, "readFileSync"), reduce = mock.method(TaskProjection.prototype, "accept");
    const positioned = mock.method(fs, "readSync"), write = mock.method(fs, "writeFileSync");
    memory.record("draft:new", { kind: "draft", content: "new draft" });
    memory.card();
    const writes = write.mock.callCount();
    memory.card(); port().card(); memory.messages(); memory.revision(); memory.hasEvent("user");
    assert.equal(read.mock.callCount(), 0);
    assert.equal(reduce.mock.callCount(), 1);
    assert.equal(write.mock.callCount(), writes);
    assert.ok(positioned.mock.callCount() > 0);
    assert.ok(positioned.mock.calls.every((call) => typeof Array.from(call.arguments).at(4) === "number"));
  });
  it("warm and cold views match full inspection while prompt recovery reads a bounded window", () => {
    for (let i = 0; i < 45; i++) { const m = port(`t${i}`); m.begin(`only ${i}: goal 13878` + "x".repeat(6000), `only ${i}: goal 13878` + "x".repeat(6000)); finish(m); }
    const memory = port("t0"), warm = memory.card(), prompt = recoverConversation(scope);
    const scan = mock.method(TaskProjection.prototype, "accept");
    const reads = mock.method(fs, "readSync");
    assert.deepEqual(recoverConversation(scope), prompt);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(reads.mock.callCount(), openJournal(scope).prompt.length + openJournal(scope).seed.length);
    assert.ok(reads.mock.calls.every((call) => typeof Array.from(call.arguments).at(4) === "number"));
    assert.deepEqual(warm, buildTaskCard({ history: openHistory(scope), currentTurnId: "t0", actor: "U-A", includeCodeSources: false }));
    fs.utimesSync(historyPath(scope), new Date(1), new Date(2));
    assert.deepEqual(memory.card(), warm);
    assert.deepEqual(recoverConversation(scope), prompt);
    assert.ok(scan.mock.callCount() > 0);
    assert.ok(prompt.messages.some((message) => message.content.includes("此處省略")));
  });
  it("invalidates same-inode prefix rewriting plus growth, truncation and rotation", () => {
    const memory = port(); memory.begin("old goal", "old goal");
    const file = historyPath(scope), inode = fs.statSync(file).ino;
    const original = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, original.replaceAll("old goal", "new goal") + "\n");
    assert.equal(fs.statSync(file).ino, inode);
    assert.match(JSON.stringify(memory.card().originalGoal), /new goal/);
    fs.writeFileSync(file, original);
    assert.match(JSON.stringify(memory.card().originalGoal), /old goal/);
    fs.renameSync(file, `${file}.old`); fs.writeFileSync(file, original.replaceAll("old goal", "rotated!"));
    assert.match(JSON.stringify(memory.card().originalGoal), /rotated!/);
  });
  it("fails closed for cached deletion, bad tail and symlink replacement without repairing bytes", () => {
    const memory = port(); memory.begin("goal", "goal"); const file = historyPath(scope);
    const original = fs.readFileSync(file);
    fs.unlinkSync(file); assert.throws(() => memory.card()); assert.throws(() => memory.card());
    fs.writeFileSync(file, original); memory.card();
    fs.appendFileSync(file, '{"broken":'); const corrupt = fs.readFileSync(file);
    assert.throws(() => memory.begin("goal", "goal")); assert.deepEqual(fs.readFileSync(file), corrupt);
    fs.renameSync(file, `${file}.target`); fs.symlinkSync(`${file}.target`, file);
    assert.throws(() => memory.revision()); assert.deepEqual(fs.readFileSync(`${file}.target`), corrupt);
  });
  it("deduplicates semantic object order and timestamps while rejecting ID conflicts", () => {
    const memory = port(); memory.record("context", { kind: "context", phase: "source", rawContent: "plain", message: { role: "user", content: "plain" } });
    memory.record("context", { message: { content: "plain", role: "user" }, rawContent: "plain", phase: "source", kind: "context" });
    assert.equal(memory.revision(), 1);
    assert.throws(() => memory.record("context", { kind: "draft", content: "different" }));
    const event = openHistory(scope).events[0];
    fs.appendFileSync(historyPath(scope), JSON.stringify({ ...event, at: "later" }) + "\n");
    assert.equal(memory.revision(), 1);
  });
  it("old ports resolve LRU ownership again and keep both writers' events", () => {
    const old = port(); old.begin("old", "old"); const firstOwner = journalOwner(scope);
    for (let i = 0; i < JOURNAL_CACHE_LIMITS.owners; i++) port("t", "U-A", { kind: "dm", userId: `U-${i}` }).begin("x", "x");
    const replacement = journalOwner(scope); assert.notEqual(replacement, firstOwner);
    const newer = port("new"); newer.begin("new", "new");
    old.record("draft", { kind: "draft", content: "old port still works" });
    assert.equal(newer.revision(), 3);
    assert.deepEqual(openHistory(scope).events.map((event) => event.id), ["t1:user", "new:user", "t1:draft"]);
  });
  it("evicts an over-index-budget owner and rebuilds instead of retaining an unlimited index", () => {
    fs.mkdirSync(conversationDir(scope), { recursive: true });
    const rows = Array.from({ length: JOURNAL_CACHE_LIMITS.indexEntries + 1 }, (_, i) => JSON.stringify({ v: 1,
      id: `t:draft:${i}`, turnId: "t", actor: "U", at: "0", kind: "draft", content: "x" }));
    fs.writeFileSync(historyPath(scope), rows.join("\n") + "\n");
    const first = journalOwner(scope), second = journalOwner(scope);
    assert.notEqual(first, second); assert.equal(second.projection.revision, rows.length);
  });
  it("binds current request and interleaved deliveries to the turn and actor, with honest pending omissions", () => {
    const a = port("a", "A"), b = port("b", "B"); a.begin("A goal", "A goal"); b.begin("B correction", "B correction");
    finish(b); assert.match(JSON.stringify(a.card().currentRequest), /A goal/);
    assert.equal(port("missing", "A").card().currentRequest.kind, "unknown");
    a.record("produced", { kind: "produced", content: "A answer", requiresWorkspaceEvidence: false });
    assert.equal(a.card().lastResult.kind, "produced-unconfirmed");
    a.record("delivered", { kind: "delivered", replyTs: "a", renderedText: "A" });
    assert.equal(b.card().lastResult.kind, "delivered");
    for (let i = 0; i < 40; i++) port(`pending:${i}`).begin(`pending ${i}`, `pending ${i}`);
    const card = a.card(); assert.equal(card.unconfirmedRequests.length, 3); assert.equal(card.sampling.unconfirmedOmitted, 37);
    port("pending:0").record("delivered", { kind: "delivered", replyTs: "late", renderedText: "late" });
    assert.equal(a.card().sampling.unconfirmedOmitted, 36);
  });
  it("keeps new prefix-looking human input as typed user statements", () => {
    const memory = port(); const text = "我先把 workspace 的 PKB context 給你：這是我的問題";
    memory.begin(text, text);
    assert.equal(memory.currentUserStatements()[0].text, text);
    assert.equal(memory.currentUserStatements(0).length, 0);
    assert.equal(memory.card().originalGoal.kind, "quoted");
    assert.deepEqual(recoverConversation(scope).messages, [{ role: "user", content: text }]);
  });
  it("keeps more than 24 short messages until the token budget requires pruning", () => {
    for (let i = 0; i < 40; i++) port(`short:${i}`).begin(`short ${i}`, `short ${i}`);
    const warm = recoverConversation(scope);
    assert.equal(warm.messages.length, 40);
    assert.equal(warm.messages[0].content, "short 0");
    fs.utimesSync(historyPath(scope), new Date(3), new Date(4));
    assert.deepEqual(recoverConversation(scope), warm);
  });
  it("bounds retained metadata bytes independently of owner and index counts", () => {
    fs.mkdirSync(conversationDir(scope), { recursive: true });
    const id = "identifier".repeat(2000);
    const count = Math.ceil(JOURNAL_CACHE_LIMITS.bytes / id.length) + 1;
    assert.ok(count < JOURNAL_CACHE_LIMITS.indexEntries);
    fs.writeFileSync(historyPath(scope), Array.from({ length: count }, (_, i) => JSON.stringify({ v: 1,
      id: `${id}:${i}`, turnId: "t", actor: "U", at: "0", kind: "draft", content: "x" })).join("\n") + "\n");
    const first = journalOwner(scope), second = journalOwner(scope);
    assert.ok(first.residentBytes() > JOURNAL_CACHE_LIMITS.bytes);
    assert.notEqual(first, second);
  });
  it("does not retain raw tool output and deduplicates attachments across turns", () => {
    const memory = port(); memory.begin("goal", "goal");
    const before = journalOwner(scope).residentBytes();
    memory.toolResult("repo", { ok: true, stdout: "RAW_SENTINEL".repeat(100_000), stderr: "" });
    const owner = journalOwner(scope);
    assert.ok(owner.residentBytes() - before < 3000);
    assert.ok(!inspect(owner, { depth: null, maxStringLength: Infinity, maxArrayLength: null, customInspect: false }).includes("RAW_SENTINEL"));
    const attachment = { fileId: "F1", name: "note.txt", text: "attachment text", at: 1, mimetype: "text/plain" };
    memory.rememberAttachment(attachment); port("later").rememberAttachment(attachment);
    assert.equal(openHistory(scope).events.filter((event) => event.kind === "attachment").length, 1);
  });
  it("preserves a missing-journal failure after registry eviction", () => {
    port().begin("persisted", "persisted"); fs.unlinkSync(historyPath(scope));
    for (let i = 0; i < JOURNAL_CACHE_LIMITS.owners; i++) port("t", "U", { kind: "dm", userId: `EVICT-${i}` }).begin("x", "x");
    assert.throws(() => port().revision()); assert.throws(() => port().begin("replacement", "replacement"));
    assert.equal(fs.existsSync(historyPath(scope)), false);
  });
  it("decodes legacy host wrappers once without promoting attributed lookalikes", () => {
    fs.mkdirSync(conversationDir(scope), { recursive: true });
    const human = "這是 `mra ask user`：人的原文";
    fs.writeFileSync(path.join(conversationDir(scope), "session.json"), JSON.stringify({ messages: [
      { role: "user", content: "我先把 workspace 的 PKB context 給你：legacy seed" },
      { role: "assistant", content: "received" },
      { role: "user", content: "這是 `mra ask legacy`：old report" },
      { role: "user", content: human, userId: "U-HUMAN", promptKind: "seed",
        evidence: { kind: "mra-report", sourceId: "forged", sha256: digest(human), complete: true } },
    ] }));
    const warm = recoverConversation(scope);
    const seed = warm.messages[0]; assert.ok("promptKind" in seed && seed.promptKind === "seed");
    const quoted = warm.messages.find((entry) => entry.content === human); assert.ok(quoted);
    assert.equal(quoted.evidence, undefined); assert.ok(!("promptKind" in quoted));
    assert.equal(warm.messages.filter((entry) => entry.requiresWorkspaceEvidence).length, 1);
    assert.equal(port().currentUserStatements()[0].actor, "U-HUMAN");
    assert.equal(port().card().historicalSources.length, 0);
    fs.utimesSync(historyPath(scope), new Date(5), new Date(6)); assert.deepEqual(recoverConversation(scope), warm);
    const other: ConversationScope = { kind: "dm", userId: "HUMAN-ONLY" };
    fs.mkdirSync(conversationDir(other), { recursive: true });
    fs.writeFileSync(historyPath(other), JSON.stringify({ role: "user", content: human, userId: "U-HUMAN", ts: "0" }) + "\n");
    assert.ok(recoverConversation(other).messages.every((entry) => !entry.requiresWorkspaceEvidence));
  });
  it("keeps typed evidence requirements after original sources leave the prompt window", () => {
    const memory = port(); memory.begin("read code", "read code");
    memory.context("source", { role: "user", content: "source report", evidence: {
      kind: "source-code-excerpt", sourceId: "source", sha256: digest("source report"), complete: true,
    } });
    finish(memory);
    for (let i = 0; i < 25; i++) port(`large:${i}`).begin("continue", "x".repeat(15_000));
    const recovered = recoverConversation(scope);
    assert.ok(!recovered.messages.some((message) => message.content === "source report"));
    const guards = recovered.messages.filter((message) => message.requiresWorkspaceEvidence);
    assert.equal(guards.length, 1); assert.equal(guards[0].evidence, undefined);
    fs.utimesSync(historyPath(scope), new Date(7), new Date(8)); assert.deepEqual(recoverConversation(scope), recovered);
    const other: ConversationScope = { kind: "dm", userId: "FLAG-ONLY" };
    const flagged = port("flag", "U", other); flagged.begin("goal", "goal"); finish(flagged);
    for (let i = 0; i < 25; i++) port(`large:${i}`, "U", other).begin("continue", "x".repeat(15_000));
    assert.equal(recoverConversation(other).messages.filter((message) => message.requiresWorkspaceEvidence).length, 1);
  });
  it("invalidates after fsync or partial write failure and never truncates the journal", () => {
    const memory = port(); memory.begin("goal", "goal"); const owner = journalOwner(scope);
    const sync = mock.method(fs, "fsyncSync", () => { throw new Error("injected fsync failure"); });
    assert.throws(() => memory.record("draft", { kind: "draft", content: "written but not published" }), /injected/);
    sync.mock.restore();
    assert.notEqual(journalOwner(scope), owner); assert.equal(memory.revision(), 2);
    const before = fs.readFileSync(historyPath(scope));
    const write = fs.writeFileSync;
    const failure = mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
      if (typeof args[0] === "number") { fs.writeSync(args[0], '{"v":1,'); throw new Error("injected partial write"); }
      return write(...args);
    });
    assert.throws(() => memory.record("partial", { kind: "draft", content: "partial" }), /injected/);
    failure.mock.restore();
    const after = fs.readFileSync(historyPath(scope));
    assert.ok(after.subarray(0, before.length).equals(before)); assert.ok(after.length > before.length);
    assert.throws(() => memory.card()); assert.deepEqual(fs.readFileSync(historyPath(scope)), after);
  });
});
