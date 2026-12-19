import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AudioCoordinator, isAudioMessage } from "../src/gateway/audio/coordinator";
import { loadAttachments } from "../src/gateway/attachments/store";
import { transcribeAudio } from "../src/gateway/audio/transcribe";
import { claimAudio } from "../src/gateway/audio/claim";
import type { ThreadKey, SlackFile } from "../src/gateway/attachments/types";

const ORIG = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-audio-safe-home-"));
process.env.HOME = ORIG;
const KEY: ThreadKey = { kind: "dm", userId: "U1", threadTs: "1.2" };
const af = (over: Partial<SlackFile> = {}): SlackFile => ({
  id: "AF1",
  name: "m.m4a",
  mimetype: "audio/mp4",
  size: 1024,
  url_private_download: "https://files.slack.com/m.m4a",
  ...over,
});

function makeWeb(posted: string[], updated: string[]) {
  return {
    chat: {
      postMessage: async (a: { text?: string }) => {
        posted.push(a.text ?? "");
        return { ts: "p1" };
      },
      update: async (a: { text?: string }) => {
        updated.push(a.text ?? "");
        return {};
      },
    },
  } as never;
}

/** makeWeb variant that also stubs conversations.history for retryInThread tests. */
function makeRetryWeb(
  posted: string[],
  updated: string[],
  rootFiles: Partial<SlackFile>[],
) {
  return {
    chat: {
      postMessage: async (a: { text?: string }) => {
        posted.push(a.text ?? "");
        return { ts: "p1" };
      },
      update: async (a: { text?: string }) => {
        updated.push(a.text ?? "");
        return {};
      },
    },
    conversations: {
      history: async () => ({ messages: [{ files: rootFiles }] }),
    },
  } as never;
}

const cfg = {
  audio: {
    enabled: true,
    openaiApiKey: { env: "OPENAI_API_KEY" },
    model: "gpt-4o-mini-transcribe",
    language: "zh",
  },
} as never;

const llmStub = {
  name: "anthropic-api" as const,
  displayName: "Test",
  chat: async () => "",
};

function deps(over: Record<string, unknown> = {}) {
  return {
    streamToTemp: async (_f: SlackFile, _t: string, dest: string) => {
      fs.writeFileSync(dest, "AUDIO");
      return { bytes: 5 };
    },
    probe: async () => ({ durationSec: 600, sizeBytes: 1024 }),
    transcribe: async () => ({
      ok: true as const,
      transcript: "逐字稿內容",
      durationSec: 600,
      chunks: 1,
    }),
    summarize: async () => ({ text: "摘要內容", mode: "long" as const, title: "摘要標題", tags: [] as string[] }),
    reserveQuota: () => ({ ok: true as const }),
    makeTempDir: () => fs.mkdtempSync(path.join(os.tmpdir(), "pmk-job-")),
    now: () => 1,
    ...over,
  };
}

describe("AudioCoordinator", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-co-"));
    process.env.HOME = tmp;
    process.env.OPENAI_API_KEY = "sk-x";
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (ORIG) process.env.HOME = ORIG;
    delete process.env.OPENAI_API_KEY;
  });

  it("retry while the acknowledgement is pending cannot release the active claim", async () => {
    let ackStarted!: () => void;
    const started = new Promise<void>((resolve) => { ackStarted = resolve; });
    let finishAck!: () => void;
    const pending = new Promise<void>((resolve) => { finishAck = resolve; });
    let calls = 0;
    let first = true;
    const posted: string[] = [], updated: string[] = [];
    const web = makeRetryWeb(posted, updated, [af()]) as unknown as { chat: { postMessage: (args: { text?: string }) => Promise<{ ts: string }> } };
    const originalPost = web.chat.postMessage;
    web.chat.postMessage = async (args) => {
      if (first) { first = false; ackStarted(); await pending; }
      return originalPost(args);
    };
    const co = new AudioCoordinator({ web: web as never, config: cfg, onLog: () => {}, llm: llmStub,
      deps: deps({ transcribe: async () => { calls++; return { ok: true, transcript: "complete", durationSec: 600, chunks: 1 }; } }) as never });
    const work = co.run({ threadKey: KEY, channelId: "D1", threadTs: "1.2", userId: "U1", botToken: "t", files: [af()], tier: "pm", scope: "general" });
    await started;
    try {
      assert.equal(await co.retryInThread({ channelId: "D1", threadTs: "1.2", userId: "U1", botToken: "t", tier: "pm" }), true);
      assert.ok(posted.some((text) => text.includes("仍在處理")));
      assert.equal(claimAudio("AF1"), false, "retry must leave the running claim intact");
    } finally { finishAck(); await work; }
    assert.equal(calls, 1);
  });

  it("isAudioMessage detects audio files", () => {
    assert.equal(isAudioMessage([af()]), true);
    assert.equal(isAudioMessage([{ id: "T", mimetype: "text/markdown" }]), false);
  });

  it("transcribes, stores transcript as attachment, posts summary", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    const co = new AudioCoordinator({
      web: makeWeb(posted, updated),
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps() as never,
    });
    await co.run({
      threadKey: KEY,
      channelId: "C",
      threadTs: "1.2",
      userId: "U1",
      botToken: "t",
      files: [af()],
      tier: "pm",
      scope: "general",
    });
    assert.equal(loadAttachments(KEY)[0].text, "逐字稿內容");
    assert.ok([...posted, ...updated].some((m) => m.includes("摘要內容")));
  });

  it("on quota denial: no transcription, posts the reason", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    let transcribed = false;
    const co = new AudioCoordinator({
      web: makeWeb(posted, updated),
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps({
        reserveQuota: () => ({ ok: false, reason: "已達每日上限" }),
        transcribe: async () => {
          transcribed = true;
          return { ok: true, transcript: "x", durationSec: 1, chunks: 1 };
        },
      }) as never,
    });
    await co.run({
      threadKey: KEY,
      channelId: "C",
      threadTs: "1.2",
      userId: "U1",
      botToken: "t",
      files: [af()],
      tier: "pm",
      scope: "general",
    });
    assert.equal(transcribed, false);
    assert.equal(loadAttachments(KEY).length, 0);
    assert.ok([...posted, ...updated].some((m) => m.includes("上限")));
  });

  it("retryInThread: audio thread (channel) → releases claim, runs pipeline with channel key, returns true", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    const audioFile = af();
    const web = makeRetryWeb(posted, updated, [audioFile]);
    const co = new AudioCoordinator({
      web,
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps() as never,
    });
    const result = await co.retryInThread({
      channelId: "C123",
      threadTs: "1.2",
      userId: "U1",
      botToken: "t",
      tier: "pm",
    });
    assert.equal(result, true);
    // run() is detached — drain the microtask queue before checking side effects.
    await new Promise((r) => setImmediate(r));
    // transcript stored under channel key (channelId starts with "C")
    const stored = loadAttachments({ kind: "channel", channelId: "C123", threadTs: "1.2" });
    assert.equal(stored[0]?.text, "逐字稿內容");
  });

  it("retryInThread: audio thread (DM) → uses dm thread key so transcript is retrievable", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    const audioFile = af();
    const web = makeRetryWeb(posted, updated, [audioFile]);
    const co = new AudioCoordinator({
      web,
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps() as never,
    });
    const result = await co.retryInThread({
      channelId: "D123",  // DM channel id starts with "D"
      threadTs: "1.2",
      userId: "U1",
      botToken: "t",
      tier: "pm",
    });
    assert.equal(result, true);
    // run() is detached — drain the microtask queue before checking side effects.
    await new Promise((r) => setImmediate(r));
    // transcript stored under dm key (channelId starts with "D")
    const stored = loadAttachments({ kind: "dm", userId: "U1", threadTs: "1.2" });
    assert.equal(stored[0]?.text, "逐字稿內容");
  });

  it("retryInThread ignores audio without a file id before releasing claims", async () => {
    const posted: string[] = [];
    const co = new AudioCoordinator({
      web: makeRetryWeb(posted, [], [af({ id: undefined }), af({ id: "" })]),
      config: cfg, onLog: () => {}, llm: llmStub,
    });
    assert.equal(await co.retryInThread({
      channelId: "C", threadTs: "1.2", userId: "U1", botToken: "t", tier: "pm",
    }), false);
    assert.deepEqual(posted, []);
  });

  it("retryInThread: non-audio thread → returns false, posts nothing", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    const textFile: SlackFile = {
      id: "TF1",
      name: "notes.txt",
      mimetype: "text/plain",
      size: 100,
    };
    const web = makeRetryWeb(posted, updated, [textFile]);
    const co = new AudioCoordinator({
      web,
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps() as never,
    });
    const result = await co.retryInThread({
      channelId: "C",
      threadTs: "1.2",
      userId: "U1",
      botToken: "t",
      tier: "pm",
    });
    assert.equal(result, false);
    // no postMessage, no update — retryInThread posted nothing
    assert.equal(posted.length, 0);
    assert.equal(updated.length, 0);
  });

  it("total transcription failure (no partial): refunds reserved quota", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    let releaseQuotaCalled = false;
    const co = new AudioCoordinator({
      web: makeWeb(posted, updated),
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps({
        transcribe: async () => ({ ok: false as const, reason: "transcribe-failed" as const }),
        releaseQuota: (_args: unknown) => { releaseQuotaCalled = true; },
      }) as never,
    });
    await co.run({
      threadKey: KEY,
      channelId: "C",
      threadTs: "1.2",
      userId: "U1",
      botToken: "t",
      files: [af()],
      tier: "pm",
      scope: "general",
    });
    assert.equal(releaseQuotaCalled, true, "releaseQuota should be called on total failure");
    assert.equal(loadAttachments(KEY).length, 0, "no transcript stored on total failure");
  });

  const job = { threadKey: KEY, channelId: "C", threadTs: "1.2", userId: "U1",
    botToken: "t", files: [af()], tier: "pm", scope: "general" };

  it("pins the quota clock across a UTC month change", async () => {
    let reads = 0;
    let charged: number | undefined;
    let refunded: number | undefined;
    const co = new AudioCoordinator({
      web: makeWeb([], []), config: cfg, onLog: () => {}, llm: llmStub,
      deps: deps({
        now: () => Date.parse("2026-06-30T23:59:59.998Z") + ++reads,
        reserveQuota: ({ now }: { now: () => number }) => { charged = now(); return { ok: true }; },
        releaseQuota: ({ reservedAt }: { reservedAt: number }) => { refunded = reservedAt; },
        transcribe: async () => { throw new Error("failed"); },
      }) as never,
    });
    await co.run(job);
    assert.ok(charged);
    assert.equal(refunded, charged);
  });

  it("does not refund a completed segment if the next one aborts", async () => {
    let refunds = 0;
    let calls = 0;
    const transcribe: typeof transcribeAudio = (input, config, options) =>
      transcribeAudio(input, config, {
        ...options,
        prepare: async () => ["first", "second"],
        transcribeFile: async () => {
          if (++calls === 1) return "first segment";
          throw Object.assign(new Error("stopped"), { name: "AbortError" });
        },
      });
    const co = new AudioCoordinator({
      web: makeWeb([], []), config: cfg, onLog: () => {}, llm: llmStub,
      deps: deps({ transcribe, releaseQuota: () => { refunds++; } }) as never,
    });
    await co.run(job);
    assert.equal(calls, 2);
    assert.equal(refunds, 0);
  });

  it("reports an unavailable quota store without sending local errors to Slack", async () => {
    const updated: string[] = [];
    let transcribed = false;
    const co = new AudioCoordinator({
      web: makeWeb([], updated), config: cfg, onLog: () => {}, llm: llmStub,
      deps: deps({
        reserveQuota: () => { throw new Error("/private/internal-path"); },
        transcribe: async () => { transcribed = true; },
      }) as never,
    });
    await co.run(job);
    assert.equal(transcribed, false);
    assert.match(updated.join(""), /配額/);
    assert.doesNotMatch(updated.join(""), /internal-path/);
    assert.equal(claimAudio("AF1"), true);
  });

  it("attempts a failed refund only once and reports it without leaking paths", async () => {
    const updated: string[] = [];
    let attempts = 0;
    const co = new AudioCoordinator({
      web: makeWeb([], updated), config: cfg, onLog: () => {}, llm: llmStub,
      deps: deps({
        releaseQuota: () => { attempts++; throw new Error("/private/refund-path"); },
        transcribe: async () => ({ ok: false, reason: "transcribe-failed" }),
      }) as never,
    });
    await co.run(job);
    assert.equal(attempts, 1);
    assert.match(updated.join(""), /配額/);
    assert.doesNotMatch(updated.join(""), /refund-path/);
  });

  it("already-claimed file: posts hint and returns without transcribing", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    // Pre-claim the file so claimAudio returns false inside run()
    claimAudio("AF1");
    let transcribed = false;
    const co = new AudioCoordinator({
      web: makeWeb(posted, updated),
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps({
        transcribe: async () => {
          transcribed = true;
          return { ok: true as const, transcript: "x", durationSec: 1, chunks: 1 };
        },
      }) as never,
    });
    await co.run({
      threadKey: KEY,
      channelId: "C",
      threadTs: "1.2",
      userId: "U1",
      botToken: "t",
      files: [af()],
      tier: "pm",
      scope: "general",
    });
    assert.equal(transcribed, false, "transcription should not run for already-claimed file");
    assert.ok(
      [...posted, ...updated].some((m) => m.includes("retry")),
      "should post a hint mentioning retry",
    );
  });

  it("drainOnShutdown aborts an in-flight job and posts the retry notice", async () => {
    const posted: string[] = [];
    let resolveHang!: () => void;
    const hang = new Promise<{
      ok: true;
      transcript: string;
      durationSec: number;
      chunks: number;
    }>((r) => {
      resolveHang = () => r({ ok: true, transcript: "x", durationSec: 1, chunks: 1 });
    });
    const co = new AudioCoordinator({
      web: makeWeb(posted, []),
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps({ transcribe: () => hang }) as never,
    });
    const p = co.run({
      threadKey: KEY,
      channelId: "C",
      threadTs: "1.2",
      userId: "U1",
      botToken: "t",
      files: [af()],
      tier: "pm",
      scope: "general",
    });
    await new Promise((r) => setTimeout(r, 10));
    const notices = co.drainOnShutdown(() => {});
    assert.equal(notices.length, 1);
    await Promise.all(notices);
    assert.ok(posted.some((m) => m.includes("retry")));
    resolveHang();
    await p;
  });

  // The final post may already be on Slack when the drain runs; a notice that
  // invites `retry` there leads to a second summary of the same file.
  it("a drain during the final summary post does not invite a retry", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    let drainNotices: Promise<void>[] = [];
    let co!: AudioCoordinator;
    const web = {
      chat: {
        postMessage: async (a: { text?: string }) => {
          posted.push(a.text ?? "");
          return { ts: "p1" };
        },
        update: async (a: { text?: string }) => {
          if ((a.text ?? "").includes("摘要內容")) drainNotices = co.drainOnShutdown(() => {});
          updated.push(a.text ?? "");
          return {};
        },
      },
    } as never;
    co = new AudioCoordinator({
      web,
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps({
        summarize: async () => ({ text: "摘要內容", mode: "long" as const, title: "摘要標題", tags: [] as string[] }),
      }) as never,
    });
    await co.run({ threadKey: KEY, channelId: "C", threadTs: "1.2", userId: "U1", botToken: "t", files: [af()], tier: "pm", scope: "general" });
    await Promise.all(drainNotices);
    assert.equal(drainNotices.length, 1, "the drain saw the job");
    const notice = posted.at(-1) ?? "";
    assert.ok(updated.some((m) => m.includes("摘要內容")), "the summary was posted");
    assert.doesNotMatch(notice, /retry/, notice);
    assert.match(notice, /摘要/, notice);
  });

  // Past transcription the job can still post a summary. A claim released by
  // the drain at that point lets a retry produce a second one.
  it("a job stopped after transcription posts no summary and holds its claim until it has stopped", async () => {
    const posted: string[] = [];
    const updated: string[] = [];
    let summarizing!: () => void;
    const summarizingP = new Promise<void>((r) => (summarizing = r));
    let finishSummary!: () => void;
    const summaryGate = new Promise<void>((r) => (finishSummary = r));
    const co = new AudioCoordinator({
      web: makeWeb(posted, updated),
      config: cfg,
      onLog: () => {},
      llm: llmStub,
      deps: deps({
        summarize: async () => {
          summarizing();
          await summaryGate;
          return { text: "摘要內容", mode: "long" as const, title: "摘要標題", tags: [] as string[] };
        },
      }) as never,
    });
    const job = co.run({ threadKey: KEY, channelId: "C", threadTs: "1.2", userId: "U1", botToken: "t", files: [af()], tier: "pm", scope: "general" });
    await summarizingP;

    await Promise.all(co.drainOnShutdown(() => {}));
    assert.equal(claimAudio("AF1"), false, "the claim is held while the job can still post");

    finishSummary();
    await job;
    assert.ok(![...posted, ...updated].some((m) => m.includes("摘要內容")), "no summary after the stop");
    assert.equal(claimAudio("AF1"), true, "released once the job has stopped, so a retry runs it once");
  });
});
