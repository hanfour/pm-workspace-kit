import { ConversationMemory } from "../src/gateway/conversation-memory";
import { useIsolatedHome } from "./helpers/isolated-home";
import { it } from "node:test";
import * as assert from "node:assert/strict";
import { FreeChatTurnRunner } from "../src/gateway/slack/free-chat-turn";
import { ANSWER_AUDIT_PROMPT, AUDIT_CATEGORIES, UNVERIFIED_ANSWER, sourceMessage, collectGroundingSources } from "../src/gateway/answer-grounding";
import { SOURCE_ANSWER_PROMPT } from "../src/gateway/source-answer";

useIsolatedHome("pmk-source-first-");

const code = "const result = [current, ...candidates];";
const request = "```mra-ask\nrepo: example\nquestion: inspect query\n```";
function setup(provider: NonNullable<import("../src/gateway/slack/free-chat-turn").FreeChatTurnRunnerOptions["codeSourceProvider"]>) {
  const primary: string[] = [];
  const strongCalls: Array<{ system: string; data: any }> = [];
  const updates: string[] = [];
  const primaryLlm = { name: "claude-agent" as const, displayName: "routing mock", chat: async () => primary.shift()! };
  const strongLlm = { name: "claude-agent" as const, displayName: "source/audit mock", chat: async (system: string, messages: any[]) => {
    const data = JSON.parse(messages[0].content); strongCalls.push({ system, data });
    if (system === SOURCE_ANSWER_PROMPT) return JSON.stringify({ answer: "The current record is included.", requiresHuman: false });
    assert.equal(system, ANSWER_AUDIT_PROMPT);
    const source = data.sources.find((s: any) => s.kind === "source-code-excerpt");
    return JSON.stringify({ verdict: "pass", scope: "workspace", issues: [],
      checks: Object.fromEntries(AUDIT_CATEGORIES.map((key) => [key, "no-material-error"])),
      contextHash: data.contextHash, evidenceIds: [source.evidenceIds[0]],
    });
  } };
  const runner = new FreeChatTurnRunner({
    llm: primaryLlm, auditLlm: strongLlm, synthesisLlm: strongLlm, sourceFirstSynthesis: true,
    codeSourceProvider: provider, codeSourceTimeoutMs: 20,
    config: { audience: { default: "tech", users: {}, channels: {} }, slack: {} } as never,
    web: { chat: { postMessage: async () => ({ ts: "1.1" }), update: async (a: { text: string }) => { updates.push(a.text); return { ok: true }; } } } as never,
    mraDoctor: (() => ({ ok: true, workspace: "/unused", binaryPath: "/unused/mra" })) as never,
    runMraAsk: (async () => ({ ok: true, stdout: "unverified report lead", stderr: "", attempts: 1 })) as never,
    escalation: { escalate: async () => {} } as never,
    searchKnowledge: () => [], onEvent: () => {}, onLog: () => {},
  });
  const session = { messages: [] as any[], turns: 0, approxTokens: 0 };
  const run = async (text: string) => await runner.run({ channelId: "D-TEST", threadTs: "1.1", userId: "U-TEST", text, session, memory: new ConversationMemory({ kind: "dm", userId: "U-TEST", threadTs: "1.1" }, `test:${session.turns}`, "U-TEST", true) });
  return { primary, strongCalls, updates, session, run };
}

it("uses the same frozen sources for clean generation and verification", async () => {
  const h = setup(async () => ({ content: code, coverage: { references: 1, loaded: 1, unavailable: 0, omitted: 0 } }));
  h.primary.push(request);
  await h.run("Explain the candidate query.");
  assert.equal(h.strongCalls.length, 2);
  assert.deepEqual(h.strongCalls[0].data.sources, h.strongCalls[1].data.sources);
  assert.equal(h.updates.at(-1), "The current record is included.");
  assert.equal(h.session.messages.at(-1).requiresWorkspaceEvidence, true);
});

it("never uses stale raw code after reader failure, including a later direct follow-up", async () => {
  let attempts = 0;
  const h = setup(async () => {
    attempts++;
    if (attempts === 2) throw new Error("reader unavailable");
    return { content: code, coverage: { references: 1, loaded: 1, unavailable: 0, omitted: 0 } };
  });
  h.primary.push(request, request, "STALE_UNVERIFIED_ANSWER", request);
  await h.run("First query");
  assert.equal(h.strongCalls.length, 2);
  await h.run("Fresh query whose reader fails");
  assert.equal(h.updates.at(-1), UNVERIFIED_ANSWER);
  assert.equal(h.strongCalls.length, 2);
  await h.run("Please explain the result");
  assert.equal(h.updates.at(-1), UNVERIFIED_ANSWER);
  assert.equal(h.strongCalls.length, 2);
  assert.ok(h.session.messages.some((m) => m.evidence?.kind === "code-acquisition-failed"));
  await h.run("Read fresh code again");
  assert.equal(h.updates.at(-1), "The current record is included.");
  assert.equal(h.strongCalls.length, 4);
});

it("cancels an unavailable reader and records an acquisition failure", async () => {
  let aborted = false;
  const h = setup(async ({ signal }) => await new Promise((_resolve, reject) => {
    assert.ok(signal);
    signal.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); }, { once: true });
  }));
  h.primary.push(request);
  await h.run("Fresh read");
  assert.equal(aborted, true);
  assert.equal(h.updates.at(-1), UNVERIFIED_ANSWER);
  assert.equal(h.strongCalls.length, 0);
});

it("can acknowledge thanks without authorizing stale workspace claims after failure", async () => {
  const h = setup(async () => ({ content: "", coverage: { references: 0, loaded: 0, unavailable: 0, omitted: 0 } }));
  h.session.messages.push(sourceMessage(code, "source-code-excerpt", true),
    sourceMessage("failed", "code-acquisition-failed", true),
    { role: "assistant", content: "unavailable", requiresWorkspaceEvidence: true });
  h.primary.push("UNEXPECTED_PRIMARY_CALL");
  await h.run("謝謝！");
  assert.equal(h.updates.at(-1), "不客氣，有需要再告訴我。");
  assert.equal(h.strongCalls.length, 0);
  assert.equal(h.primary.length, 1);
  assert.equal(collectGroundingSources(h.session.messages).invalidLatestReport, true);
});
