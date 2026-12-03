import { it } from "node:test";
import * as assert from "node:assert/strict";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_CONFIG } from "@pmk/shared";
import { ClaudeAgentSdkProvider, PmkContextTooLongError } from "../src/claude-agent";
import { AnthropicApiKeyProvider } from "../src/anthropic-api";
import type { TokenUsageReporter } from "../src/provider";

const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
const input = [{ role: "user" as const, content: "check" }];
function sdk(events: unknown[], inspect?: (args: Parameters<typeof query>[0]) => void) {
  const fake = ((args: Parameters<typeof query>[0]) => {
    inspect?.(args);
    return (async function* () { for (const event of events) yield event; })();
  }) as unknown as typeof query;
  return new ClaudeAgentSdkProvider(DEFAULT_CONFIG, undefined, fake);
}
const delta = (text: string) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });

it("returns only the SDK's native structure, never preceding commentary", async () => {
  let options: Parameters<typeof query>[0]["options"];
  const tokens: string[] = [];
  const provider = sdk([delta("UNREVIEWED_PROSE"), { type: "result", subtype: "success", is_error: false, structured_output: { answer: "checked" } }], (args) => { options = args.options; });
  assert.equal(await provider.chat("system", input, { jsonSchema: schema, onToken: (t) => tokens.push(t) }), '{"answer":"checked"}');
  assert.deepEqual(tokens, ['{"answer":"checked"}']);
  assert.deepEqual(options?.outputFormat, { type: "json_schema", schema });
  assert.deepEqual(options?.tools, []);
  const permissionArgs = { signal: new AbortController().signal, toolUseID: "fixture" };
  assert.equal((await options!.canUseTool!("Read", { file_path: "/secret" }, permissionArgs)).behavior, "deny");
  assert.equal((await options!.canUseTool!("StructuredOutput", { answer: "checked" }, permissionArgs)).behavior, "allow");
});

for (const [name, events] of [
  ["success with an error flag", [{ type: "result", subtype: "success", is_error: true, result: "quota exhausted", structured_output: { answer: "must not publish" } }]],
  ["missing native result", [delta('{"answer":"do not parse prose"}'), { type: "result", subtype: "success", is_error: false }]],
  ["unfinished stream", [delta('{"answer":"partial"}')]],
  ["structured retries exhausted", [{ type: "result", subtype: "error_max_structured_output_retries", is_error: true }]],
] as const) it(`rejects SDK ${name}`, async () => {
  await assert.rejects(sdk([...events]).chat("system", input, { jsonSchema: schema }));
});

it("checks success error flags for ordinary chat too", async () => {
  await assert.rejects(sdk([delta("quota"), { type: "result", subtype: "success", is_error: true }]).chat("system", input));
});

it("preserves the context-limit retry signal when SDK marks a result as errored", async () => {
  await assert.rejects(sdk([{ type: "result", subtype: "success", is_error: true, result: "Prompt is too long for the model" }])
    .chat("system", input), PmkContextTooLongError);
});

function api(text: string, stopReason: string, inspect?: (body: any, opts: any) => void, onUsage?: TokenUsageReporter) {
  const provider = new AnthropicApiKeyProvider({ ...DEFAULT_CONFIG, apiKey: "fixture-only" }, onUsage);
  const stream = {
    async *[Symbol.asyncIterator]() { yield { type: "content_block_delta", delta: { type: "text_delta", text } }; },
    finalMessage: async () => ({ stop_reason: stopReason, usage: { input_tokens: 1, output_tokens: 1 } }),
  };
  Object.defineProperty(provider, "client", { value: { messages: { stream: async (body: any, opts: any) => { inspect?.(body, opts); return stream; } } } });
  return provider;
}

it("API uses native output_config and emits JSON only after completion", async () => {
  let body: any; let options: any; const tokens: string[] = [];
  const signal = new AbortController().signal;
  const provider = api('{"answer":"checked"}', "end_turn", (b, o) => { body = b; options = o; });
  assert.equal(await provider.chat("system", input, { jsonSchema: schema, signal, onToken: (t) => tokens.push(t) }), '{"answer":"checked"}');
  assert.deepEqual(body.output_config, { format: { type: "json_schema", schema } });
  assert.equal(options.signal, signal);
  assert.deepEqual(tokens, ['{"answer":"checked"}']);
});

for (const stop of ["max_tokens", "refusal", "tool_use"]) it(`API rejects structured stop_reason=${stop}`, async () => {
  const tokens: string[] = [];
  await assert.rejects(api('{"answer":"partial"}', stop).chat("system", input, { jsonSchema: schema, onToken: (t) => tokens.push(t) }));
  assert.equal(tokens.length, 0);
});

for (const fixture of [
  { stop: "max_tokens", text: '{"answer":"partial"}' },
  { stop: "refusal", text: "refused" },
  { stop: "end_turn", text: "invalid JSON" },
]) it(`reports available usage once before rejecting structured ${fixture.stop}/${fixture.text}`, async () => {
  const events: Parameters<TokenUsageReporter>[0][] = [];
  const tokens: string[] = [];
  const provider = api(fixture.text, fixture.stop, undefined, (event) => events.push(event));
  await assert.rejects(provider.chat("system", input, { actor: "U-FIXTURE", jsonSchema: schema, onToken: (text) => tokens.push(text) }));
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, "U-FIXTURE");
  assert.equal(events[0].inputTokens, 1);
  assert.equal(events[0].outputTokens, 1);
  assert.deepEqual(tokens, []);
});

it("isolates structured usage reporter failures and reports a successful response once", async () => {
  let calls = 0;
  const provider = api('{"answer":"checked"}', "end_turn", undefined, () => { calls++; throw new Error("telemetry unavailable"); });
  assert.equal(await provider.chat("system", input, { actor: "U-FIXTURE", jsonSchema: schema }), '{"answer":"checked"}');
  assert.equal(calls, 1);
});

it("API does not repair commentary into a structured answer", async () => {
  await assert.rejects(api('Here: {"answer":"checked"}', "end_turn").chat("system", input, { jsonSchema: schema }));
});
