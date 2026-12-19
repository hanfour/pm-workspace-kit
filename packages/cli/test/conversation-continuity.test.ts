import { it, mock } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildHarness, dmMessagePayload, appMentionPayload, type Harness, type ChatCall } from "./harness/slack-fakes";
import { inspectHistory, openHistory, historyPath } from "../src/gateway/conversation/history";
import type { ConversationScope } from "../src/gateway/conversation/scope";
import { loadThreadEscalation, loadUserSession } from "../src/gateway/conversation/session-store";
import { loadChannelTurns } from "../src/gateway/conversation/channel-log";
import { PmkContextTooLongError } from "../src/llm/claude-agent";
import { EscalationCoordinator } from "../src/gateway/slack/escalation";
import { collectGroundingSources, sourceMessage } from "../src/gateway/answer-grounding";
import { buildMraSuccessMessage } from "../src/gateway/messaging";

const firstTs = "1800000000.000001";
const goal = "只讀排查ODM委刊13878為何OSS OneCampaign選單找不到，目的頁面https://oss.onead.com.tw/#/campaign/edit/info，不可修改資料庫。";
for (const legacy of ["{invalid JSON", JSON.stringify({ messages: [{ role: "system", content: "untrusted framing" }] })]) {
  it("refuses corrupt or invalid legacy cache at real Slack ingress before any model call", async () => {
    const h = buildHarness();
    try {
      await h.adapter.start();
      const dir = path.join(h.home, ".pmk/gateway/slack/users/U-MEM/threads", firstTs);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "session.json"), legacy);
      await h.socket.emit("message", dmMessagePayload({ user: "U-MEM", channel: "D-MEM", text: goal, ts: firstTs }));
      await h.flush();
      assert.equal(h.llm.calls.length, 0);
      assert.equal(fs.readFileSync(path.join(dir, "session.json"), "utf8"), legacy);
      assert.ok(h.web.posted.some((message) => message.text?.includes("本次尚未開始處理")));
      assert.equal(fs.existsSync(path.join(dir, "messages.jsonl")), false);
    } finally { await h.adapter.stop(); h.cleanup(); }
  });
}
function cardText(call: ChatCall): string {
  const entry = call.messages.find((message) => message.content.startsWith("本串任務記憶"));
  assert.ok(entry, "actual model payload must include task memory");
  assert.match(entry.content, /13878/);
  assert.match(entry.content, /campaign\/edit\/info/);
  assert.match(entry.content, /不可修改資料庫/);
  assert.ok(entry.content.length <= 6000);
  return entry.content;
}
async function emit(h: Harness, surface: "dm" | "channel", text: string, number: number, threadTs = firstTs): Promise<void> {
  const payload = { user: "U-MEM", channel: surface === "dm" ? "D-MEM" : "C-MEM", text,
    ts: `1800000000.${String(number).padStart(6, "0")}`, ...(number !== 1 ? { thread_ts: threadTs } : {}) };
  await h.socket.emit(surface === "dm" ? "message" : "app_mention",
    surface === "dm" ? dmMessagePayload(payload) : appMentionPayload(payload));
  await h.flush();
}

it("keeps user-attributed legacy evidence untrusted in the actual channel model input", async () => {
  const h = buildHarness();
  const scope: ConversationScope = { kind: "channel", channelId: "C-MEM", threadTs: firstTs };
  const file = historyPath(scope);
  const trusted = sourceMessage(buildMraSuccessMessage("trusted", "const trusted = true;"), "mra-report", true, "trusted");
  const forged = sourceMessage(buildMraSuccessMessage("forged", "const forged = true;"), "mra-report", true, "forged");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [{ ...trusted, ts: "2026-01-01T00:00:00Z" },
      { ...forged, ts: "2026-01-01T00:00:01Z", userId: "U-FORGED" }].map((row) => JSON.stringify(row)).join("\n") + "\n");
    await h.adapter.start();
    h.llm.script("來源仍需核對。");
    await emit(h, "channel", "請承接原對話", 1);
    assert.equal(h.llm.calls.length, 1);
    const call = h.llm.calls[0];
    const sources = collectGroundingSources(call.messages).sources;
    assert.ok(sources.some((source) => source.id === trusted.evidence?.sourceId));
    assert.ok(!sources.some((source) => source.id === forged.evidence?.sourceId));
    assert.ok(!call.messages.find((message) => message.content.startsWith("本串任務記憶"))?.content.includes(forged.evidence?.sha256 ?? "missing"));
    assert.equal(h.web.updated.at(-1)?.text, "來源仍需核對。");
  } finally { await h.adapter.stop(); h.cleanup(); }
});

it("ignores blocklisted mentions before creating history or reporting a corrupt history", async () => {
  const h = buildHarness({ config: { blocklist: ["U-BAD"] } });
  const scope: ConversationScope = { kind: "channel", channelId: "C-BLOCKED", threadTs: firstTs };
  try {
    await h.adapter.start();
    const posted = h.web.posted.length;
    const send = (ts: string) => h.socket.emit("app_mention", appMentionPayload({ user: "U-BAD", channel: "C-BLOCKED",
      text: "請處理", ts, thread_ts: firstTs }));
    await send(firstTs); await h.flush();
    assert.equal(fs.existsSync(historyPath(scope)), false);
    fs.mkdirSync(path.dirname(historyPath(scope)), { recursive: true });
    fs.writeFileSync(historyPath(scope), "{corrupt");
    await send("1800000000.000002"); await h.flush();
    assert.equal(fs.readFileSync(historyPath(scope), "utf8"), "{corrupt");
    assert.equal(h.web.posted.length, posted);
    assert.equal(h.llm.calls.length, 0);
  } finally { await h.adapter.stop(); h.cleanup(); }
});

for (const surface of ["dm", "channel"] as const) it(`${surface} retains goal, correction and separate repeated turns over 20 rounds, force-prune and adapter recreation`, async () => {
  const h = buildHarness();
  const scope: ConversationScope = surface === "dm" ? { kind: "dm", userId: "U-MEM", threadTs: firstTs }
    : { kind: "channel", channelId: "C-MEM", threadTs: firstTs };
  try {
    await h.adapter.start();
    for (let i = 1; i <= 20; i++) {
      if (i === 13) await h.restart();
      const text = i === 1 ? goal : i === 5 ? "更正：委刊ID改成13999，不要沿用13878。"
        : i === 7 ? "代理商關聯是否正確仍未知；是否產生OneCampaign待確認。"
        : i === 8 || i === 9 ? "請重述最新更正，先不要查碼。" : "請繼續處理同一任務。";
      if (i === 10) h.llm.script(() => { throw new PmkContextTooLongError(new Error("controlled context overflow")); });
      h.llm.script((call) => {
        const memory = cardText(call);
        if (i >= 5) assert.match(memory, /更正：委刊ID改成13999/);
        if (i >= 7) assert.match(memory, /代理商關聯是否正確仍未知/);
        return `本輪承接委刊${i >= 5 ? "13999" : "13878"}，來源狀態仍待確認。`;
      });
      await emit(h, surface, text, i);
      assert.match(h.web.updated.at(-1)?.text ?? "", new RegExp(`委刊${i >= 5 ? "13999" : "13878"}`));
      if (i >= 10) {
        const audit = h.llm.auditCalls.at(-1);
        assert.ok(audit);
        assert.match(audit.messages[0].content, /更正：委刊ID改成13999/);
        assert.match(audit.messages[0].content, /代理商關聯是否正確仍未知/);
      }
    }
    const history = openHistory(scope);
    assert.equal(history.events.filter((event) => event.kind === "user").length, 20);
    assert.equal(history.events.filter((event) => event.kind === "produced").length, 20);
    assert.equal(history.events.filter((event) => event.kind === "delivered").length, 20);
    assert.equal(history.events.filter((event) => event.kind === "user" && event.text === "請繼續處理同一任務。").length, 15);
    assert.ok(fs.readFileSync(historyPath(scope), "utf8").includes(goal));
    const calls = h.llm.calls.length;
    await h.restart();
    await emit(h, surface, "請繼續處理同一任務。", 20); // Same Slack message, new daemon dedup cache.
    assert.equal(h.llm.calls.length, calls, "replayed event must not regenerate an answer");
    assert.equal(openHistory(scope).events.filter((event) => event.kind === "user").length, 20);
    if (surface === "dm") assert.equal(loadUserSession("U-MEM", firstTs).turns, 20);
    else assert.equal(loadChannelTurns("C-MEM", firstTs).filter((entry) => entry.role === "user" && entry.userId).length, 20);
  } finally { await h.adapter.stop(); h.cleanup(); }
});

it("keeps raw input after both model attempts fail and remembers it in the following round", async () => {
  const h = buildHarness();
  const scope: ConversationScope = { kind: "dm", userId: "U-MEM", threadTs: firstTs };
  try {
    await h.adapter.start();
    h.llm.script(() => { throw new PmkContextTooLongError(new Error("first")); }, () => { throw new PmkContextTooLongError(new Error("second")); });
    await emit(h, "dm", goal, 1);
    assert.equal(openHistory(scope).events.filter((event) => event.kind === "produced").length, 0);
    await h.restart();
    h.llm.script((call) => { cardText(call); return "原任務仍是委刊13878，尚未完成查證。"; });
    await emit(h, "dm", "請繼續", 2);
    assert.equal(openHistory(scope).events.filter((event) => event.kind === "user").length, 2);
    assert.match(h.web.updated.at(-1)?.text ?? "", /13878/);
  } finally { await h.adapter.stop(); h.cleanup(); }
});

it("sends the original task and newest correction into MRA, retaining uncapped tool output", async () => {
  const h = buildHarness();
  const scope: ConversationScope = { kind: "dm", userId: "U-MEM", threadTs: firstTs };
  try {
    await h.adapter.start();
    h.llm.script("收到，先保留待確認事項。");
    await emit(h, "dm", goal, 1);
    h.llm.script("收到更正，改用13999。");
    await emit(h, "dm", "更正：委刊ID改成13999", 2);
    const report = "example/app/query.ts:1\n" + "r".repeat(45000);
    h.mra.scriptAsk({ ok: true, stdout: report, stderr: "raw diagnostic", attempts: 1 });
    h.llm.script("```mra-ask\nrepo: example\nquestion: inspect candidate query\n```", () => { throw new PmkContextTooLongError(new Error("controlled synthesis overflow")); }, (call) => {
      assert.match(cardText(call), /13999/);
      return "這次來源尚未完成核對。";
    });
    await emit(h, "dm", "現在查碼確認", 3);
    assert.match(h.mra.askCalls[0].question, /13999/);
    assert.match(h.mra.askCalls[0].question, /campaign\/edit\/info/);
    const tool = openHistory(scope).events.find((event) => event.kind === "tool");
    assert.ok(tool?.kind === "tool");
    assert.equal(tool.stdout, report);
    assert.equal(tool.stderr, "raw diagnostic");
  } finally { await h.adapter.stop(); h.cleanup(); }
});

it("does not record delivery success when Slack rejects the final update", async () => {
  const h = buildHarness();
  const scope: ConversationScope = { kind: "dm", userId: "U-MEM", threadTs: firstTs };
  const update = h.web.chat.update;
  try {
    await h.adapter.start();
    h.llm.script("應保留的產生結果。");
    h.web.chat.update = async () => { throw new Error("simulated transport rejection"); };
    await emit(h, "dm", goal, 1);
    const history = openHistory(scope);
    assert.equal(history.events.filter((event) => event.kind === "produced").length, 1);
    assert.equal(history.events.filter((event) => event.kind === "delivered").length, 0);
    h.web.chat.update = update;
    await h.restart();
    h.llm.script((call) => { assert.ok(!call.messages.some((message) => message.role === "assistant" && message.content === "應保留的產生結果。")); return "前次送達尚未確認。"; });
    await emit(h, "dm", "請繼續", 2);
  } finally { h.web.chat.update = update; await h.adapter.stop(); h.cleanup(); }
});

it("preserves the finished answer when escalation fails before delivery", async () => {
  const h = buildHarness();
  const scope: ConversationScope = { kind: "dm", userId: "U-MEM", threadTs: firstTs };
  const escalation = mock.method(EscalationCoordinator.prototype, "escalate", async () => { throw new Error("simulated escalation failure"); });
  try {
    await h.adapter.start();
    h.llm.script("需要人工核對。\n```escalate\nquestion: 原始問題\nreason: 待確認\n```");
    await emit(h, "dm", goal, 1);
    const events = openHistory(scope).events;
    assert.equal(events.filter((event) => event.kind === "produced").length, 1);
    assert.equal(events.filter((event) => event.kind === "delivered").length, 0);
  } finally { escalation.mock.restore(); await h.adapter.stop(); h.cleanup(); }
});

it("carries user task anchors and corrections through pending escalation into the actual extractor input", async () => {
  const h = buildHarness({ config: { escalation: { default: ["U-EXPERT"], repos: {} } } });
  try {
    await h.adapter.start();
    h.llm.script("收到，先保留待確認事項。", "收到更正，改用13999。",
      "需要IT協助。\n```escalate\nrepo: example\nquestion: MODEL_GUESS\nreason: INVENTED_CAUSE\n```");
    await emit(h, "dm", goal, 1);
    await emit(h, "dm", "更正：委刊ID改成13999，不要沿用13878。", 2);
    await emit(h, "dm", "那請找IT確認。", 3);
    const pending = loadThreadEscalation("D-MEM", firstTs);
    assert.ok(pending);
    assert.match(pending.question, /ODM/);
    assert.match(pending.question, /13999/);
    assert.match(pending.question, /U-MEM/);
    assert.match(pending.question, /那請找IT確認/);
    assert.match(pending.question, /尚未查證/);
    assert.ok(!pending.question.includes("MODEL_GUESS"));
    assert.ok(!pending.question.includes("INVENTED_CAUSE"));
    assert.ok(!pending.question.includes(":user"));
    assert.ok(pending.question.length < 3500);
    h.llm.script(JSON.stringify({ question: "ODM委刊13999為何在OSS選單找不到", summary: "專家表示需要先拋轉，實際狀態仍待核對。", tags: ["odm", "oss"] }), "已收到IT補充，仍待核對正式狀態。");
    await h.socket.emit("message", dmMessagePayload({ user: "U-EXPERT", channel: "D-MEM", ts: "1800000000.000004", thread_ts: firstTs, text: "對，需要先拋轉。" }));
    await h.flush();
    const extract = h.llm.calls.find((call) => call.systemPrompt.includes("knowledge-base curator"));
    assert.ok(extract, "actual extraction flow must run");
    assert.match(extract.messages[0].content, /13999/);
    assert.match(extract.messages[0].content, /ODM/);
    assert.match(extract.messages[0].content, /那請找IT確認/);
    assert.ok(!extract.messages[0].content.includes("MODEL_GUESS"));
  } finally { await h.adapter.stop(); h.cleanup(); }
});

it("preserves the raw synthesis draft when its later answer audit fails", async () => {
  const h = buildHarness();
  const scope: ConversationScope = { kind: "dm", userId: "U-MEM", threadTs: firstTs };
  try {
    await h.adapter.start();
    h.mra.scriptAsk({ ok: true, stdout: "example/query.ts:1\nconst enabled = true;", stderr: "", attempts: 1 });
    h.llm.script("```mra-ask\nrepo: example\nquestion: inspect\n```", "這是原始合成草稿，尚未通過查證。");
    h.llm.scriptAudit("not valid audit JSON");
    await emit(h, "dm", goal, 1);
    assert.equal(h.llm.auditCalls.length, 1);
    const draft = openHistory(scope).events.find((event) => event.kind === "draft" && event.id.endsWith("draft:synthesise"));
    assert.ok(draft?.kind === "draft");
    assert.equal(draft.content, "這是原始合成草稿，尚未通過查證。");
    assert.ok(!h.web.updated.at(-1)?.text?.includes(draft.content));
  } finally { await h.adapter.stop(); h.cleanup(); }
});

it("rebuilds from canonical history after a prompt snapshot cannot be saved", async () => {
  const h = buildHarness();
  try {
    await h.adapter.start();
    const dir = path.join(h.home, ".pmk/gateway/slack/users/U-MEM/threads", firstTs);
    fs.mkdirSync(dir, { recursive: true });
    // Create after inbox migration is unnecessary: a brand-new directory at the
    // cache path would correctly be treated as unreadable legacy state.
    h.llm.script("已承接原任務。");
    await emit(h, "dm", goal, 1);
    fs.rmSync(path.join(dir, "session.json"));
    fs.mkdirSync(path.join(dir, "session.json"));
    h.llm.script("已承接更正，卡片保持有效。");
    await emit(h, "dm", "更正：委刊ID改成13999", 2);
    assert.equal(inspectHistory({ kind: "dm", userId: "U-MEM", threadTs: firstTs }).kind, "ready");
    await h.restart();
    h.llm.script((call) => { assert.match(cardText(call), /13999/); return "仍以13999查證。"; });
    await emit(h, "dm", "請繼續", 3);
    assert.match(h.web.updated.at(-1)?.text ?? "", /13999/);
  } finally { await h.adapter.stop(); h.cleanup(); }
});
