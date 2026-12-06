import { describe, it, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildHarness, type Harness } from "./harness/slack-fakes";
import { AudioCoordinator } from "../src/gateway/audio/coordinator";

// Set before any harness exists, so the harness's cleanup can only ever
// restore HOME to this throwaway directory, never the operator's home.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));

describe("SlackAdapter.stop() and the interrupted-work notices", () => {
  let h: Harness | undefined;
  afterEach(() => h?.cleanup());

  // With only an audio job or an auto-fix in flight there are no queued turns,
  // so stop() used to return, and the process exit 0, while the "interrupted,
  // reply retry" notice was still being sent.
  it("waits for the notices of drained detached work before it returns", async () => {
    h = buildHarness();
    await h.adapter.start();
    let land!: () => void;
    const notice = new Promise<void>((res) => {
      land = res;
    });
    // The audio job itself needs a transcription stack; its drain is the
    // seam that hands stop() the notice it must wait for.
    (h.adapter as unknown as { audio: { drainOnShutdown: () => Promise<void>[] } }).audio.drainOnShutdown = () => [notice];

    let stopped = false;
    const stop = h.adapter.stop({ drainTimeoutMs: 2_000 }).then(() => {
      stopped = true;
    });
    try {
      await new Promise((res) => setTimeout(res, 50));
      assert.equal(stopped, false, "stop() must not return while a notice is still sending");
    } finally {
      land();
    }
    await stop;
    assert.equal(stopped, true);
  });

  it("does not wait past the drain budget for a notice that never lands", async () => {
    h = buildHarness();
    await h.adapter.start();
    (h.adapter as unknown as { audio: { drainOnShutdown: () => Promise<void>[] } }).audio.drainOnShutdown = () => [
      new Promise<void>(() => {}),
    ];
    const started = Date.now();
    await h.adapter.stop({ drainTimeoutMs: 100 });
    assert.ok(Date.now() - started < 1_000);
  });

  // The summary may be on its way to Slack. An exit that does not wait for it
  // can cut it off half-sent, after the notice said it may already be there.
  it("waits for an audio summary that is already being posted", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    h = buildHarness();
    await h.adapter.start();
    let posting!: () => void;
    const postingP = new Promise<void>((res) => (posting = res));
    let land!: () => void;
    const landed = new Promise<void>((res) => (land = res));
    const web = {
      chat: {
        postMessage: async () => ({ ts: "p1" }),
        update: async (a: { text?: string }) => {
          if ((a.text ?? "").includes("summary text")) {
            posting();
            await landed;
          }
          return {};
        },
      },
    } as never;
    const audio = new AudioCoordinator({
      web,
      config: { audio: { enabled: true, openaiApiKey: { env: "OPENAI_API_KEY" } } } as never,
      onLog: () => {},
      llm: { name: "anthropic-api" as const, displayName: "Test", chat: async () => "" },
      deps: {
        streamToTemp: async (_f: unknown, _t: string, dest: string) => {
          fs.writeFileSync(dest, "AUDIO");
          return { bytes: 5 };
        },
        probe: async () => ({ durationSec: 60, sizeBytes: 1024 }),
        transcribe: async () => ({ ok: true as const, transcript: "transcript", durationSec: 60, chunks: 1 }),
        summarize: async () => ({ text: "summary text", mode: "long" as const, title: "t", tags: [] as string[] }),
        reserveQuota: () => ({ ok: true as const }),
        makeTempDir: () => fs.mkdtempSync(path.join(os.tmpdir(), "pmk-job-")),
        now: () => 1,
      } as never,
    });
    (h.adapter as unknown as { audio: AudioCoordinator }).audio = audio;
    const job = audio.run({
      threadKey: { kind: "dm", userId: "U1", threadTs: "1.2" }, channelId: "C", threadTs: "1.2", userId: "U1",
      botToken: "t", tier: "pm", scope: "general",
      files: [{ id: "AF1", name: "m.m4a", mimetype: "audio/mp4", size: 1024, url_private_download: "https://files.slack.com/m.m4a" }],
    });
    await postingP;

    let stopped = false;
    const stop = h.adapter.stop({ drainTimeoutMs: 2_000 }).then(() => {
      stopped = true;
    });
    try {
      await new Promise((res) => setTimeout(res, 100));
      assert.equal(stopped, false, "stop() must not return while the summary post is in flight");
    } finally {
      land();
    }
    await stop;
    await job;
    assert.equal(stopped, true);
  });
});
