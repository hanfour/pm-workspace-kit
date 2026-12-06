import { describe, it, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildHarness, type Harness } from "./harness/slack-fakes";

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
});
