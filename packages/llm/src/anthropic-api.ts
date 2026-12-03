import Anthropic from "@anthropic-ai/sdk";
import type { ChatMessage, PmkConfig } from "@pmk/shared";
import type { ChatOptions, LlmProvider, TokenUsageReporter } from "./provider";

/** Uses a raw Anthropic API key. */
export class AnthropicApiKeyProvider implements LlmProvider {
  readonly name = "anthropic-api" as const;
  readonly displayName = "Anthropic API (api key)";
  private readonly client: Anthropic;
  private readonly config: PmkConfig;
  private readonly onUsage?: TokenUsageReporter;

  constructor(
    config: PmkConfig & { apiKey: string },
    onUsage?: TokenUsageReporter,
  ) {
    this.client = new Anthropic({ apiKey: config.apiKey });
    this.config = config;
    this.onUsage = onUsage;
  }

  async chat(
    systemPrompt: string,
    messages: ChatMessage[],
    opts: ChatOptions = {},
  ): Promise<string> {
    const stream = await this.client.messages.stream({
      model: this.config.model,
      max_tokens: this.config.maxTokens,
      system: systemPrompt,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      ...(opts.jsonSchema ? { output_config: { format: { type: "json_schema" as const, schema: opts.jsonSchema } } } : {}),
    }, { signal: opts.signal });

    let full = "";
    for await (const event of stream) {
      if (
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta"
      ) {
        const chunk = event.delta.text;
        full += chunk;
        if (!opts.jsonSchema) opts.onToken?.(chunk);
      }
    }

    if (opts.jsonSchema) {
      const completed = await stream.finalMessage();
      this.reportUsage(completed.usage, opts.actor);
      if (completed.stop_reason !== "end_turn") throw new Error("[pmk] structured model result incomplete");
      try { JSON.parse(full); } catch { throw new Error("[pmk] invalid structured model result"); }
      opts.onToken?.(full);
    } else if (opts.actor && this.onUsage) {
      try {
        const final = await stream.finalMessage();
        this.reportUsage(final.usage, opts.actor);
      } catch {
        // Usage reporting must never turn a completed chat into an error.
      }
    }

    return full;
  }

  private reportUsage(usage: Anthropic.Usage, actor?: string): void {
    if (!actor || !this.onUsage) return;
    try {
      this.onUsage({
        type: "token.usage",
        actor,
        provider: "anthropic-api",
        model: this.config.model,
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        ...(usage.cache_read_input_tokens !== undefined &&
        usage.cache_read_input_tokens !== null
          ? { cacheReadTokens: usage.cache_read_input_tokens }
          : {}),
        ...(usage.cache_creation_input_tokens !== undefined &&
        usage.cache_creation_input_tokens !== null
          ? { cacheCreationTokens: usage.cache_creation_input_tokens }
          : {}),
      });
    } catch { /* telemetry must not fail a completed model request */ }
  }

  async describeImage(
    image: { data: Buffer; mimetype: string },
    prompt: string,
    opts: ChatOptions = {},
  ): Promise<string> {
    if (opts.jsonSchema) throw new Error("[pmk] structured output is only supported for chat");
    const res = await this.client.messages.create({
      model: this.config.model,
      max_tokens: this.config.maxTokens,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: image.mimetype as
                  | "image/png"
                  | "image/jpeg"
                  | "image/gif"
                  | "image/webp",
                data: image.data.toString("base64"),
              },
            },
            { type: "text", text: prompt },
          ],
        },
      ],
    });
    this.reportUsage(res.usage, opts.actor);
    return res.content
      .filter((b) => b.type === "text")
      .map((b) => (b as { type: "text"; text: string }).text)
      .join("\n");
  }
}
