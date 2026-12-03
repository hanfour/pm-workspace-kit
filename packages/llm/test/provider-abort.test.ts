import { it } from "node:test";
import * as assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "@pmk/shared";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAgentSdkProvider } from "../src/claude-agent";
import { AnthropicApiKeyProvider } from "../src/anthropic-api";

it("a caller abort cancels the actual SDK controller", async () => {
  let sdkSignal: AbortSignal | undefined;
  const fakeQuery = ((args: Parameters<typeof query>[0]) => {
    sdkSignal = args.options!.abortController!.signal;
    return (async function* () {
      await new Promise((_resolve, reject) => sdkSignal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      yield { type: "result", subtype: "success" };
    })();
  }) as unknown as typeof query;
  const provider = new ClaudeAgentSdkProvider(DEFAULT_CONFIG, undefined, fakeQuery);
  const controller = new AbortController();
  const result = provider.chat("check", [{ role: "user", content: "q" }], { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, /aborted/);
  assert.equal(sdkSignal?.aborted, true);
});

it("an already aborted caller signal reaches SDK startup", async () => {
  let aborted = false;
  const fakeQuery = ((args: Parameters<typeof query>[0]) => {
    aborted = args.options!.abortController!.signal.aborted;
    return (async function* () { yield { type: "result", subtype: "success" }; })();
  }) as unknown as typeof query;
  const controller = new AbortController();
  controller.abort();
  await new ClaudeAgentSdkProvider(DEFAULT_CONFIG, undefined, fakeQuery)
    .chat("check", [{ role: "user", content: "q" }], { signal: controller.signal });
  assert.equal(aborted, true);
});

it("the Anthropic request receives the caller signal and can stop while pending", async () => {
  const provider = new AnthropicApiKeyProvider({ ...DEFAULT_CONFIG, apiKey: "test-only" });
  let requestSignal: AbortSignal | undefined;
  Object.defineProperty(provider, "client", { value: { messages: {
    stream: async (_body: unknown, options: { signal: AbortSignal }) => {
      requestSignal = options.signal;
      return await new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    },
  } } });
  const controller = new AbortController();
  const result = provider.chat("check", [{ role: "user", content: "q" }], { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, /aborted/);
  assert.equal(requestSignal, controller.signal);
});
