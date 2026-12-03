import { it, mock } from "node:test";
import * as assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "@pmk/shared";
import { AnthropicApiKeyProvider } from "@pmk/llm";
import { AUDIT_CATEGORIES, groundAnswer } from "../src/gateway/answer-grounding";
import { isRecord } from "../src/gateway/json-store";

for (const inventedId of [false, true]) it(`uses an Anthropic-compatible empty-catalog schema and rejects invented IDs=${inventedId}`, async (t) => {
  const requests: unknown[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    assert.equal(typeof init?.body, "string");
    const body: unknown = JSON.parse(String(init?.body));
    requests.push(body);
    assert.ok(isRecord(body) && Array.isArray(body.messages));
    const message: unknown = body.messages[0];
    assert.ok(isRecord(message) && typeof message.content === "string");
    const payload: unknown = JSON.parse(message.content);
    assert.ok(isRecord(payload) && typeof payload.contextHash === "string");
    const answer = JSON.stringify({ verdict: "pass", scope: "general", issues: [], contextHash: payload.contextHash,
      evidenceIds: inventedId ? ["INVENTED_SOURCE"] : [],
      checks: Object.fromEntries(AUDIT_CATEGORIES.map((category) => [category, "no-material-error"])) });
    const events = [
      ["message_start", { type: "message_start", message: { id: "fixture", type: "message", role: "assistant", model: "fixture",
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 17, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
      { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  t.after(() => fetchMock.mock.restore());
  const usage: unknown[] = [];
  const provider = new AnthropicApiKeyProvider({ ...DEFAULT_CONFIG, apiKey: "fixture-only" }, (event) => usage.push(event));
  const args = { llm: provider, actor: "U-FIXTURE", question: "重述我提供的單號", candidate: "你提供的單號為13999，尚未查證。",
    observations: ["使用者提供13999"], messages: [], requiresWorkspaceEvidence: false };
  const result = await groundAnswer(args);
  assert.equal(requests.length, 1);
  const wire = JSON.stringify(requests[0]);
  assert.ok(!wire.includes('"maxItems"'));
  assert.ok(!wire.includes("NO_EVIDENCE_AVAILABLE"));
  assert.equal(usage.length, 1);
  assert.equal(result.status, inventedId ? "withheld" : "accepted");
  assert.equal(result.reason, inventedId ? "invalid-audit" : "supported");
  assert.equal((await groundAnswer({ ...args, requiresWorkspaceEvidence: true })).reason, "no-trusted-source");
  assert.equal(requests.length, 1, "workspace facts still require sources before calling the audit");
});
