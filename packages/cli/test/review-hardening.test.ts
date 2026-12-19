import { ConversationMemory } from "../src/gateway/conversation/memory";
import { it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import matter from "gray-matter";
import { useIsolatedHome } from "./helpers/isolated-home";
import { saveAtom, loadAtoms, type KnowledgeAtom } from "../src/gateway/knowledge/atoms";
import { appendAttachment, upsertAttachment, loadAttachments } from "../src/gateway/attachments/store";
import { readJsonFile, writeJsonFile, type JsonReadDiagnostic } from "../src/gateway/json-store";
import { makeAtomAccessChecker } from "../src/gateway/slack/atom-access";
import { FreeChatTurnRunner } from "../src/gateway/slack/free-chat-turn";
import { ANSWER_AUDIT_PROMPT, AUDIT_CATEGORIES } from "../src/gateway/answer-grounding";

const home = useIsolatedHome("pmk-hardening-");
const atom: KnowledgeAtom = {
  id: "fixture", scope: "general", createdAt: 1, question: "Decision", tags: [],
  answer: "Intro\n\n## Decision\nKeep this\n\n## Summary\nThis belongs to the answer",
  summary: "Metadata summary", status: "approved",
  source: { threadKey: "CPRIV:1.1", contributorUserId: "U1" },
};

it("round-trips arbitrary Markdown headings in new and legacy atoms, including promotion", () => {
  const file = saveAtom(atom);
  assert.equal(loadAtoms()[0].answer, atom.answer);
  const legacy = { ...atom, status: "pending", expiresAt: 1 };
  fs.writeFileSync(file, matter.stringify(`# Decision\n\n## Answer\n\n${atom.answer}\n\n## Summary\n\n${atom.summary}\n`, legacy));
  assert.equal(loadAtoms()[0].answer, atom.answer);
  assert.equal(loadAtoms()[0].status, "approved");
  assert.equal(loadAtoms()[0].answer, atom.answer, "promotion must preserve the complete answer on disk");
});

it("replaces partial audio transcripts while normal attachment appends remain idempotent", () => {
  const key = { kind: "dm" as const, userId: "U1", threadTs: "1.1" };
  const attachment = { fileId: "F1", name: "audio", mimetype: "audio/mp4", at: 1, text: "partial" };
  appendAttachment(key, attachment);
  appendAttachment(key, { ...attachment, text: "ignored duplicate" });
  assert.equal(loadAttachments(key)[0].text, "partial");
  upsertAttachment(key, { ...attachment, text: "complete transcript", at: 2 });
  assert.equal(loadAttachments(key).length, 1);
  assert.equal(loadAttachments(key)[0].text, "complete transcript");
});

it("keeps corrupted state evidence before a subsequent normal write", () => {
  const file = path.join(home.dir(), "state.json");
  const diagnostics: JsonReadDiagnostic[] = [];
  const validate = (v: unknown): v is { ok: true } => !!v && (v as { ok?: boolean }).ok === true;
  assert.equal(readJsonFile(file, validate, (d) => diagnostics.push(d)), undefined);
  assert.equal(diagnostics.length, 0, "a missing state is normal");
  fs.writeFileSync(file, "{broken-secret-content");
  assert.equal(readJsonFile(file, validate, (d) => diagnostics.push(d)), undefined);
  assert.equal(diagnostics[0].reason, "parse");
  assert.ok(diagnostics[0].backup);
  writeJsonFile(file, { ok: true });
  assert.equal(fs.readFileSync(diagnostics[0].backup!, "utf8"), "{broken-secret-content");
  assert.equal(fs.statSync(diagnostics[0].backup!).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(diagnostics).includes("broken-secret-content"), false);
});

it("does not send a private atom to a broader channel audience", async () => {
  const checker = makeAtomAccessChecker({ conversations: {
    info: async () => ({ channel: { is_channel: true, is_private: true } }),
    members: async () => ({ members: ["U1"] }),
  } } as never);
  assert.equal(await checker.canUserAccessAtom("U1", atom, "CPUBLIC"), false);
  assert.equal(await checker.canUserAccessAtom("U1", atom, "GOTHER"), false);
  assert.equal(await checker.canUserAccessAtom("U1", atom, "CPRIV"), true);
  assert.equal(await checker.canUserAccessAtom("U1", atom, "D1"), true);
  assert.equal(await checker.canUserAccessAtom("U2", atom, "D2"), false);
});

it("free-chat keeps private knowledge out of a public-channel model context", async () => {
  saveAtom({ ...atom, answer: "PRIVATE_DECISION_MARKER" });
  const prompts: Record<string, Array<{ phase: string; text: string }>> = { CPUBLIC: [], D1: [] };
  let currentChannel = "CPUBLIC";
  const runner = new FreeChatTurnRunner({
    config: { audience: { default: "tech", users: {}, channels: {} } } as never,
    onLog: () => {}, mraDoctor: (() => {}) as never, runMraAsk: (() => {}) as never, escalation: {} as never,
    web: { conversations: {
      info: async () => ({ channel: { is_channel: true, is_private: true } }),
      members: async () => ({ members: ["U1"] }),
    }, chat: { postMessage: async () => ({ ts: "1.2" }), update: async () => ({ ok: true }) } } as never,
    llm: { name: "anthropic-api", displayName: "fixture", chat: async (_system, messages) => {
      const audit = _system === ANSWER_AUDIT_PROMPT;
      prompts[currentChannel].push({ phase: audit ? "audit" : "primary", text: messages.map((m) => m.content).join("\n") });
      if (audit) {
        const data = JSON.parse(messages[0].content);
        const source = data.sources[0];
        return JSON.stringify({ verdict: "pass", scope: source ? "workspace" : "general", issues: [], checks: Object.fromEntries(AUDIT_CATEGORIES.map((key) => [key, "no-material-error"])),
          contextHash: data.contextHash, evidenceIds: source?.evidenceIds.slice(0, 1) ?? [] });
      }
      return "answer";
    } },
  });
  for (const channelId of ["CPUBLIC", "D1"]) {
    currentChannel = channelId;
    await runner.run({ channelId, threadTs: "1.1", userId: "U1", text: "Decision",
      session: { messages: [], turns: 0, approxTokens: 0 }, memory: new ConversationMemory({ kind: "dm", userId: "U1", threadTs: channelId }, "test:1", "U1", false) });
  }
  for (const phase of ["primary", "audit"]) {
    assert.ok(prompts.CPUBLIC.some((p) => p.phase === phase));
    assert.ok(prompts.D1.some((p) => p.phase === phase && p.text.includes("PRIVATE_DECISION_MARKER")));
  }
  assert.ok(prompts.CPUBLIC.every((p) => !p.text.includes("PRIVATE_DECISION_MARKER")));
});
