import { afterEach, beforeEach, describe, it, mock } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { conversationDir, type ConversationScope } from "../src/gateway/conversation/scope";
import { ConversationMemory } from "../src/gateway/conversation/memory";
import { digest, historyPath, inspectHistory, openHistory, recordHistory, recoverConversation } from "../src/gateway/conversation/history";
import { renderTaskCard } from "../src/gateway/conversation/task-card";
import { buildMraSuccessMessage, forcePruneToMinimum, pruneSessionIfNeeded } from "../src/gateway/messaging";
import { collectGroundingSources, sourceMessage } from "../src/gateway/answer-grounding";
import { loadUserSession } from "../src/gateway/conversation/session-store";

let scratch: string;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-memory-store-"));
  mock.method(os, "homedir", () => scratch);
});
afterEach(() => {
  mock.restoreAll();
  fs.rmSync(scratch, { recursive: true, force: true });
});
const dm: ConversationScope = { kind: "dm", userId: "U-MEMORY", threadTs: "1800000000.000001" };
function memory(scope = dm, turn = "slack:1", actor = "U-MEMORY", code = false): ConversationMemory {
  return new ConversationMemory(scope, turn, actor, code);
}
function complete(m: ConversationMemory, content: string): void {
  m.record("produced", { kind: "produced", content, requiresWorkspaceEvidence: false });
  m.record("delivered", { kind: "delivered", replyTs: m.turnId, renderedText: content });
}

describe("canonical conversation history", () => {
  it("preserves legacy bytes without promoting user-attributed evidence during recovery or card projection", () => {
    const channel: ConversationScope = { kind: "channel", channelId: "C-PROOF", threadTs: "1.1" };
    const trusted = sourceMessage(buildMraSuccessMessage("trusted", "const trusted = true;"), "mra-report", true, "trusted");
    const forged = sourceMessage(buildMraSuccessMessage("forged", "const forged = true;"), "mra-report", true, "forged");
    fs.mkdirSync(conversationDir(channel), { recursive: true });
    const bytes = [{ ...trusted, ts: "2026-01-01T00:00:00Z" },
      { ...forged, ts: "2026-01-01T00:00:01Z", userId: "U-FORGED" }].map((row) => JSON.stringify(row)).join("\n") + "\n";
    fs.writeFileSync(historyPath(channel), bytes);
    const messages = recoverConversation(channel).messages;
    assert.equal(messages[1].evidence, undefined);
    assert.deepEqual(collectGroundingSources(messages).sources.map((source) => source.id), [trusted.evidence?.sourceId]);
    const card = memory(channel).card();
    assert.deepEqual(card.historicalSources.map((source) => source.repo), ["trusted"]);
    assert.equal(fs.readFileSync(historyPath(channel), "utf8"), bytes);
  });
  it("retains repeated human text as distinct turns and deduplicates replayed event IDs", () => {
    const first = memory();
    assert.equal(first.begin("繼續", "繼續"), true);
    assert.equal(first.begin("繼續", "繼續"), false);
    const second = memory(dm, "slack:2");
    assert.equal(second.begin("繼續", "繼續"), true);
    assert.equal(openHistory(dm).events.filter((event) => event.kind === "user").length, 2);
    assert.throws(() => first.begin("改寫同一事件", "改寫同一事件"), /對話紀錄暫時無法安全讀寫/);
  });

  it("imports legacy history once, preserves exact source bytes, and resumes an interrupted import", () => {
    const dir = conversationDir(dm);
    fs.mkdirSync(dir, { recursive: true });
    const original = JSON.stringify({ messages: [{ role: "user", content: "查委刊13878與OSS關聯" },
      { role: "assistant", content: "待確認來源。" }], turns: 1, lastActiveAt: 1 });
    const legacy = path.join(dir, "session.json");
    fs.writeFileSync(legacy, original);
    const imported = openHistory(dm);
    const full = fs.readFileSync(historyPath(dm), "utf8");
    fs.writeFileSync(historyPath(dm), full.split("\n").slice(0, 2).join("\n") + "\n");
    assert.equal(openHistory(dm).events.length, imported.events.length);
    assert.equal(openHistory(dm).events.length, imported.events.length);
    assert.equal(fs.readFileSync(legacy, "utf8"), original);
    assert.equal(fs.readFileSync(path.join(dir, `.legacy-session.json-${digest(original)}.json`), "utf8"), original);
  });

  it("preserves a corrupt journal byte-for-byte and refuses append or empty-history fallback", () => {
    memory().begin("原目標13878", "原目標13878");
    fs.appendFileSync(historyPath(dm), '{"v":1,"kind":"user"');
    const before = fs.readFileSync(historyPath(dm));
    assert.equal(inspectHistory(dm).kind, "corrupt");
    assert.throws(() => memory(dm, "slack:2").begin("新訊息", "新訊息"), /對話紀錄暫時無法安全讀寫/);
    assert.throws(() => loadUserSession("U-MEMORY", dm.threadTs), /對話紀錄暫時無法安全讀寫/);
    assert.deepEqual(fs.readFileSync(historyPath(dm)), before);
  });

  it("does not follow a journal symlink or modify its target", () => {
    fs.mkdirSync(conversationDir(dm), { recursive: true });
    const target = path.join(scratch, "original.txt");
    fs.writeFileSync(target, "retained");
    fs.symlinkSync(target, historyPath(dm));
    assert.equal(inspectHistory(dm).kind, "unreadable");
    assert.throws(() => memory().begin("新訊息", "新訊息"), /對話紀錄暫時無法安全讀寫/);
    assert.equal(fs.readFileSync(target, "utf8"), "retained");
  });

  it("can append after a valid legacy line without a terminal newline", () => {
    fs.mkdirSync(conversationDir(dm), { recursive: true });
    fs.writeFileSync(historyPath(dm), JSON.stringify({ role: "user", content: "先前訊息", userId: "U-MEMORY", ts: new Date(0).toISOString() }));
    memory().begin("新訊息", "新訊息");
    assert.equal(inspectHistory(dm).kind, "ready");
    assert.equal(openHistory(dm).events.length, 2);
  });

  it("does not reimport a bounded snapshot when its canonical history is missing", () => {
    fs.mkdirSync(conversationDir(dm), { recursive: true });
    fs.writeFileSync(path.join(conversationDir(dm), "session.json"), JSON.stringify({ messages: [], historyRevision: 42 }));
    assert.throws(() => openHistory(dm), /對話紀錄暫時無法安全讀寫/);
    assert.equal(fs.existsSync(historyPath(dm)), false);
  });

  it("retains uncapped tool output and the original goal through both pruning paths", () => {
    const dir = conversationDir(dm);
    fs.mkdirSync(dir, { recursive: true });
    const messages = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user",
      content: i === 0 ? "只讀查ODM委刊13878，OSS頁面https://oss.onead.com.tw/#/campaign/edit/info" : `${i}:` + "x".repeat(16000) }));
    fs.writeFileSync(path.join(dir, "session.json"), JSON.stringify({ messages, turns: 15 }));
    const m = memory();
    m.begin("請繼續", "請繼續");
    const raw = "raw-source-".repeat(10000);
    m.record("tool:example", { kind: "tool", repo: "example", ok: true, stdout: raw, stderr: "", reason: "", rawResult: JSON.stringify({ stdout: raw }) });
    const snapshot = { messages: openHistory(dm).events.flatMap((event) => event.kind === "legacy" ? [event.message] : []), approxTokens: 100000 };
    assert.equal(pruneSessionIfNeeded(snapshot).pruned, true);
    forcePruneToMinimum(snapshot);
    const card = m.card();
    assert.equal(card.originalGoal.kind, "quoted");
    assert.match(renderTaskCard(card), /13878/);
    assert.match(renderTaskCard(card), /只讀/);
    const tool = openHistory(dm).events.find((event) => event.kind === "tool");
    assert.ok(tool?.kind === "tool");
    assert.equal(tool.stdout, raw);
    assert.match(fs.readFileSync(historyPath(dm), "utf8"), /13878/);
  });

  it("tracks produced and delivered separately and rebuilds when the prompt cache is absent", () => {
    const m = memory();
    m.begin("原始目標", "原始目標");
    m.record("produced", { kind: "produced", content: "尚未送達的答案", requiresWorkspaceEvidence: false });
    assert.equal(m.card().lastResult.kind, "produced-unconfirmed");
    assert.ok(!recoverConversation(dm).messages.some((item) => item.content.includes("尚未送達")));
    m.record("delivered", { kind: "delivered", replyTs: "1.2", renderedText: "實際送達的內容" });
    assert.equal(m.card().lastResult.kind, "delivered");
    const reloaded = loadUserSession("U-MEMORY", dm.threadTs);
    assert.ok(reloaded.messages.some((item) => item.content === "實際送達的內容"));
    assert.equal(reloaded.turns, 1);
  });

  it("keeps raw input separate from attachment-derived effective prompts", () => {
    const m = memory();
    m.record("inbox", { kind: "inbox", rawText: "", fileIds: ["F-ONE"] });
    m.begin("", "請讀取附件並詢問目的。");
    assert.equal(m.card().originalGoal.kind, "unknown");
    const state = openHistory(dm);
    assert.ok(state.events.some((event) => event.kind === "inbox" && event.rawText === ""));
    assert.ok(state.events.some((event) => event.kind === "user" && event.effectiveText.includes("附件")));
  });

  it("does not promote AI guesses or expose raw source through an off-policy task card", () => {
    const marker = "PRIVATE_RAW_CODE_MARKER";
    const m = memory();
    m.begin("請查這筆委刊", "請查這筆委刊");
    m.context("source", sourceMessage(`const ${marker} = true;`, "source-code-excerpt", true, "example"));
    complete(m, "推測代理商有問題，尚未查證。");
    const fresh = memory(dm, "slack:2");
    fresh.begin("請重新確認", "請重新確認");
    const context = fresh.investigationContext();
    assert.ok(!context.includes(marker));
    assert.ok(!context.includes("推測代理商有問題"));
    assert.ok(fs.readFileSync(historyPath(dm), "utf8").includes(marker));
    fresh.record("tool:failed", { kind: "tool", repo: "example", ok: false, stdout: "partial", stderr: "failed", reason: "unavailable", rawResult: "{}" });
    assert.equal(fresh.card().sourceAvailability, "latest-acquisition-failed");
  });

  it("keeps each actor's statements without last-completion-wins and isolates other threads", () => {
    const channel: ConversationScope = { kind: "channel", channelId: "C-ONE", threadTs: "1.1" };
    const a = memory(channel, "slack:1", "U-A"), b = memory(channel, "slack:2", "U-B");
    a.begin("原目標13878", "原目標13878");
    b.begin("更正：ID改成13999，尚待確認", "更正：ID改成13999，尚待確認");
    complete(b, "B回覆"); complete(a, "A回覆");
    const card = a.card();
    assert.ok(card.recentUserStatements.some((item) => item.actor === "U-A"));
    assert.ok(card.explicitCorrections.some((item) => item.actor === "U-B" && item.text.includes("13999")));
    const other = memory({ kind: "channel", channelId: "C-ONE", threadTs: "2.2" });
    assert.equal(other.card().originalGoal.kind, "unknown");
    assert.ok(!other.investigationContext().includes("13999"));
  });
});
