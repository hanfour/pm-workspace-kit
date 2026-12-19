import { it } from "node:test";
import * as assert from "node:assert/strict";
import { appMentionPayload, buildHarness, dmMessagePayload } from "./harness/slack-fakes";
import { sourceWorkspace } from "./harness/source-workspace";
import { SOURCE_ANSWER_PROMPT } from "../src/gateway/source-answer";
import { ANSWER_AUDIT_PROMPT, AUDIT_CATEGORIES, UNVERIFIED_ANSWER, sourceMessage } from "../src/gateway/answer-grounding";
import { GATEWAY_CONFIG_VERSION, normaliseRawConfigForTest } from "../src/gateway/config";
import { loadUserSession, saveUserSession } from "../src/gateway/conversation/session-store";
import { appendChannelTurns, loadChannelTurns } from "../src/gateway/conversation/channel-log";
import { PmkContextTooLongError } from "../src/llm/claude-agent";
import type { LlmProvider } from "../src/llm";

const routing = "```mra-ask\nrepo: example\nquestion: inspect the actual candidate query\n```";
const code = "const result = [current, ...candidates];";

it("keeps raw source reading and model selection opt-in when loading config", () => {
  assert.equal(normaliseRawConfigForTest({ version: GATEWAY_CONFIG_VERSION }).answerGrounding, undefined);
  assert.deepEqual(normaliseRawConfigForTest({ version: GATEWAY_CONFIG_VERSION, answerGrounding: { sourceFirst: "true", model: "" } }).answerGrounding, { sourceFirst: false });
  assert.deepEqual(normaliseRawConfigForTest({ version: GATEWAY_CONFIG_VERSION, answerGrounding: { sourceFirst: true, model: "provider-model-1", unexpected: true } }).answerGrounding,
    { sourceFirst: true, model: "provider-model-1" });
  assert.deepEqual(normaliseRawConfigForTest({ version: GATEWAY_CONFIG_VERSION, answerGrounding: { sourceFirst: true, model: 1 } }).answerGrounding, { sourceFirst: true });
});

it("SlackAdapter reads a registered Git source, shares coverage with generation/audit and persists only the final answer", async () => {
  const source = sourceWorkspace();
  const calls: Array<{ system: string; data: any; actor?: string }> = [];
  const grounding: LlmProvider = {
    name: "claude-agent", displayName: "synthetic grounding mock",
    chat: async (system, messages, options) => {
      const data = JSON.parse(messages[0].content); calls.push({ system, data, actor: options?.actor });
      if (system === SOURCE_ANSWER_PROMPT) return JSON.stringify({ answer: "目前的項目會額外加入候選清單。", requiresHuman: false });
      assert.equal(system, ANSWER_AUDIT_PROMPT);
      const raw = data.sources.find((s: any) => s.kind === "source-code-excerpt");
      return JSON.stringify({ verdict: "pass", scope: "workspace", issues: [],
        checks: Object.fromEntries(AUDIT_CATEGORIES.map((key) => [key, "no-material-error"])),
        contextHash: data.contextHash, evidenceIds: [raw.evidenceIds[0]],
      });
    },
  };
  const h = buildHarness({ config: { answerGrounding: { sourceFirst: true } }, groundingLlm: grounding });
  try {
    h.mra.doctorResponse.workspace = source.workspace;
    h.llm.script(routing);
    h.mra.scriptAsk({ ok: true, stdout: "app/query.ts:1-2 app/missing.rb:4", stderr: "", attempts: 1 });
    await h.adapter.start();
    const openingTs = "1700000100.000100";
    let sequence = 0;
    const emit = async (text: string) => {
      const ts = `1700000100.${String(100 + sequence).padStart(6, "0")}`;
      await h.socket.emit("message", dmMessagePayload({ user: "U-USER", channel: "D-USER-DM", text,
        ts, envelope_id: `grounding-${sequence}`, ...(sequence ? { thread_ts: openingTs } : {}) }));
      sequence++;
      await h.flush();
    };
    await emit("請查候選清單包含目前項目的規則。");
    assert.equal(h.llm.calls.length, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].data.sources, calls[1].data.sources);
    assert.ok(calls.every((c) => c.actor === "U-USER"));
    const raw = calls[0].data.sources.find((s: any) => s.kind === "source-code-excerpt");
    assert.match(raw.content, /"references":2,"loaded":1,"unavailable":1,"omitted":0/);
    assert.match(raw.content, /example\/app\/query.ts:1-2; fileSha256=[a-f0-9]{64}/);
    assert.match(raw.content, /const result = \[current, ...candidates\]/);
    assert.equal(h.web.updated.at(-1)?.text, "目前的項目會額外加入候選清單。");
    const saved = loadUserSession("U-USER", openingTs);
    assert.ok(saved.messages.some((m) => m.evidence?.kind === "source-code-excerpt"));
    assert.equal(saved.messages.at(-1)?.requiresWorkspaceEvidence, true);

    h.llm.script(routing, "An unsupported old-source claim");
    h.mra.scriptAsk({ ok: true, stdout: "app/missing.rb:4", stderr: "", attempts: 1 });
    await emit("重新查碼，但檔案已不可用。");
    assert.equal(h.web.updated.at(-1)?.text, UNVERIFIED_ANSWER);
    assert.equal(calls.length, 2);
    await emit("再說明剛才的程式。");
    assert.equal(h.web.updated.at(-1)?.text, UNVERIFIED_ANSWER);
    assert.equal(calls.length, 2);
    assert.ok(loadUserSession("U-USER", openingTs).messages.some((m) => m.evidence?.kind === "code-acquisition-failed"));
  } finally { h.cleanup(); source.cleanup(); }
});

it("SlackAdapter does not invoke the raw reader or send local source when the switch is off", async () => {
  let reads = 0;
  const h = buildHarness({ config: { answerGrounding: { sourceFirst: false } }, codeSourceProvider: async () => {
    reads++; throw new Error("must not read local source without opt-in");
  } });
  try {
    h.llm.script(routing, "Only the report was available.");
    h.mra.scriptAsk({ ok: true, stdout: "app/query.ts:1-2", stderr: "", attempts: 1 });
    await h.adapter.start();
    await h.socket.emit("message", dmMessagePayload({ user: "U-USER", channel: "D-USER-DM", text: "Inspect query" }));
    await h.flush();
    assert.equal(reads, 0);
    assert.equal(h.llm.calls.length, 2);
    assert.equal(h.llm.auditCalls.length, 1);
    assert.ok(h.llm.calls.every((c) => c.messages.every((m) => m.evidence?.kind !== "source-code-excerpt")));
    assert.ok(h.llm.auditCalls.every((c) => JSON.parse(c.messages[0].content).sources.every((s: any) => s.kind !== "source-code-excerpt")));
    const saved = loadUserSession("U-USER", "1700000100.000100");
    assert.ok(saved.messages.some((m) => m.role === "user" && m.content === "Inspect query"));
    assert.ok(saved.messages.some((m) => m.role === "assistant" && m.content === "Only the report was available."));
    assert.ok(saved.messages.every((m) => m.evidence?.kind !== "source-code-excerpt"));
  } finally { h.cleanup(); }
});

for (const surface of ["dm", "channel"] as const) it(`does not send persisted raw source after ${surface} reload with source-first disabled, including retry and MRA`, async () => {
  const marker = "PERSISTED_RAW_SOURCE_TOGGLE_MARKER";
  const h = buildHarness({ config: { answerGrounding: { sourceFirst: false } } });
  const threadTs = "1700000100.000100";
  const channelId = surface === "dm" ? "D-USER-DM" : "C-CHANNEL";
  try {
    const raw = sourceMessage(`const ${marker} = true;`, "source-code-excerpt", true, "example");
    const messages = [{ role: "user" as const, content: "Earlier code question" }, raw,
      { role: "assistant" as const, content: "Previous verified answer.", requiresWorkspaceEvidence: true as const }];
    if (surface === "dm") saveUserSession({ ...loadUserSession("U-USER", threadTs), messages, turns: 1, approxTokens: 100 }, threadTs);
    else appendChannelTurns(channelId, threadTs, messages.map((m) => ({ ...m, ts: new Date().toISOString() })));
    h.llm.script(() => { throw new PmkContextTooLongError(new Error("fixture context limit")); }, routing, "Only fresh report facts are available.");
    h.mra.scriptAsk({ ok: true, stdout: "app/query.ts:1-2", stderr: "", attempts: 1 });
    await h.adapter.start();
    const payload = { user: "U-USER", channel: channelId, text: "Read the query again", ts: "1700000100.000200", thread_ts: threadTs };
    if (surface === "dm") await h.socket.emit("message", dmMessagePayload(payload));
    else await h.socket.emit("app_mention", appMentionPayload(payload));
    await h.flush();
    assert.equal(h.llm.calls.length, 3);
    assert.equal(h.llm.auditCalls.length, 1);
    assert.equal(h.mra.askCalls.length, 1);
    assert.ok([...h.llm.calls, ...h.llm.auditCalls].every((call) => !JSON.stringify(call).includes(marker)));
    assert.ok(h.mra.askCalls.every((call) => !call.question.includes(marker)));
    assert.match(h.web.updated.at(-1)?.text ?? "", /Only fresh report facts are available/);
    const saved = surface === "dm" ? loadUserSession("U-USER", threadTs).messages : loadChannelTurns(channelId, threadTs);
    assert.ok(saved.some((m) => m.evidence?.kind === "source-code-excerpt" && m.content.includes(marker)));
    assert.ok(saved.some((m) => m.role === "assistant" && m.requiresWorkspaceEvidence));
  } finally { h.cleanup(); }
});
