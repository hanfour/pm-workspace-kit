import { it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "@pmk/shared";
import { AnthropicApiKeyProvider } from "../src/anthropic-api";
import type { TokenUsageEvent } from "../src/provider";

it("attributes image usage and tolerates telemetry failures", async () => {
  const events: TokenUsageEvent[] = [];
  const provider = new AnthropicApiKeyProvider({ ...DEFAULT_CONFIG, apiKey: "fixture" }, (event) => {
    events.push(event);
    throw new Error("reporter offline");
  });
  (provider as unknown as { client: unknown }).client = {
    messages: { create: async () => ({
      content: [{ type: "text", text: "an image" }],
      usage: { input_tokens: 120, output_tokens: 12 },
    }) },
  };
  assert.equal(await provider.describeImage({ data: Buffer.from("image"), mimetype: "image/png" }, "describe", { actor: "U1" }), "an image");
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, "U1");
  assert.equal(events[0].inputTokens, 120);
  await provider.describeImage({ data: Buffer.from("image"), mimetype: "image/png" }, "describe");
  assert.equal(events.length, 1);
});
