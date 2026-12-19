// `review.history`: a gateway review first captures the history of the lines
// it changes, then reviews with that history. A capture that fails costs the
// review nothing and tells Slack nothing.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { FakeWebClient } from "./harness/slack-fakes";
import { ReviewCoordinator, type ReviewGateway } from "../src/gateway/slack/review";
import { normaliseRawConfigForTest, resolveReviewConfig } from "../src/gateway/config";
import { readGatewayEvents } from "../src/gateway/events";

const SAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = SAFE_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-history-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = SAFE_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const HEAD = "a".repeat(40);
const TRIGGER = { channelId: "C1", threadTs: "1.1", userId: "U1", text: ":cr: <https://github.com/acme/widgets/pull/7|#7>" };
const CAPTURE_STDERR = "gh: HTTP 502 from api.github.com token=ghp_0123456789abcdefghijABCD";

type Capture = ReviewGateway["runMraWhyCapture"];
type CaptureArgs = Parameters<Capture>[0];
type ReviewArgs = Parameters<ReviewGateway["runMraReview"]>[0];

/** Every capture and review call, in the order they were made. */
function recorder() {
  const calls: Array<{ kind: "capture"; args: CaptureArgs } | { kind: "review"; args: ReviewArgs }> = [];
  return {
    calls,
    captures: () => calls.flatMap((c) => (c.kind === "capture" ? [c.args] : [])),
    reviews: () => calls.flatMap((c) => (c.kind === "review" ? [c.args] : [])),
  };
}

function gw(rec: ReturnType<typeof recorder>, over: {
  capture?: Capture;
  review?: ReviewGateway["runMraReview"];
  path?: "protocol" | "legacy";
} = {}): ReviewGateway {
  const capture: Capture = over.capture ?? (async () => ({ ok: true, captured: 3, prs: 2, stopped: null, ms: 1234 }));
  const review: ReviewGateway["runMraReview"] = over.review ??
    (async () => ({ ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "" }));
  return {
    resolveProjectByRemote: () => "widgets",
    resolveRepoSlug: async () => "acme/widgets",
    listPrDiscussion: async () => [],
    getPrHead: async () => ({ sha: HEAD, baseRef: "main" }),
    repoVisibility: async () => "private",
    getAuthUser: async () => "review-bot",
    resolveReviewPath: () => over.path ?? "protocol",
    findMraReviewOnCommit: async () => null,
    findReviewByRunId: async () => null,
    ensureReviewWorkspaceMeta: () => {},
    prepareReviewClone: async () => ({ ok: true, cloneDir: path.join(tmp, "widgets"), baseRef: "main" }),
    runMraWhyCapture: (async (args: CaptureArgs) => {
      rec.calls.push({ kind: "capture", args });
      return capture(args);
    }) as Capture,
    runMraReview: (async (args: ReviewArgs, opts: never) => {
      rec.calls.push({ kind: "review", args });
      return review(args, opts);
    }) as ReviewGateway["runMraReview"],
    runMraAnalyze: async () => ({ ok: true, stdout: "", stderr: "" }),
    readMraPkbStatus: async () => ({ state: "fresh", reason: "r" }),
  } as unknown as ReviewGateway;
}

function coord(web: FakeWebClient, gateway: ReviewGateway, review: Record<string, unknown>, logs: string[] = []): ReviewCoordinator {
  const config = {
    version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
    escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
    review: { enabled: true, approval: { enabled: false }, ...review },
  } as never;
  return new ReviewCoordinator({ web: web as never, config, onLog: (m) => logs.push(m), gateway, sleep: async () => {} });
}

const slackText = (web: FakeWebClient): string =>
  [...web.posted.map((p) => p.text ?? ""), ...web.updated.map((u) => u.text ?? "")].join("\n");
const eventsOf = (type: string) => readGatewayEvents().filter((e) => e.type === type) as unknown as Array<Record<string, unknown>>;

describe("review.history on", () => {
  it("captures first, in the review's workspace, for the PR's head against its base branch, then reviews with history", async () => {
    const rec = recorder();
    const web = new FakeWebClient();
    await coord(web, gw(rec), { history: true, ghToken: "pinned-token" }).fromMessage(TRIGGER);
    assert.deepEqual(rec.calls.map((c) => c.kind), ["capture", "review"]);
    const [cap] = rec.captures();
    const [rev] = rec.reviews();
    assert.equal(cap.project, "widgets");
    assert.equal(cap.cwd, rev.cwd, "the capture runs where the review runs");
    assert.equal(cap.headSha, HEAD);
    assert.equal(cap.baseRef, "main");
    assert.equal(cap.token, "pinned-token");
    assert.ok(cap.signal, "a shutdown stops the capture too");
    assert.equal(rev.history, true);
  });

  it("records the capture on review.posted", async () => {
    const rec = recorder();
    await coord(new FakeWebClient(), gw(rec), { history: true }).fromMessage(TRIGGER);
    const [posted] = eventsOf("review.posted");
    assert.deepEqual(posted.history, { captured: 3, prs: 2, stopped: null, ms: 1234 });
  });

  it("shows the capture as its own step on the progress bar", async () => {
    const rec = recorder();
    const web = new FakeWebClient();
    await coord(web, gw(rec), { history: true }).fromMessage(TRIGGER);
    assert.ok(web.updated.some((u) => (u.text ?? "").includes("讀取相關 PR 歷史")), slackText(web));
  });

  for (const [name, capture] of [
    ["fails", (async () => ({ ok: false, reason: `mra exited with code=2: ${CAPTURE_STDERR}`, ms: 80 })) as Capture],
    ["throws", (async () => { throw new Error(CAPTURE_STDERR); }) as Capture],
  ] as const) {
    it(`a capture that ${name} still reviews with history, logs one line and tells Slack nothing`, async () => {
      const rec = recorder();
      const web = new FakeWebClient();
      const logs: string[] = [];
      await coord(web, gw(rec, { capture }), { history: true }, logs).fromMessage(TRIGGER);
      assert.deepEqual(rec.calls.map((c) => c.kind), ["capture", "review"]);
      assert.equal(rec.reviews()[0].history, true);
      assert.ok(!slackText(web).includes("502"), slackText(web));
      assert.ok(!/capture|歷史.*失敗/.test(web.posted.map((p) => p.text ?? "").join("\n")));
      assert.equal(logs.filter((l) => /history/.test(l)).length, 1, logs.join("\n"));
      assert.ok(!logs.join("\n").includes("ghp_0123456789abcdefghijABCD"), "the log line is redacted");
      assert.equal(eventsOf("review.posted")[0].history, "failed");
    });
  }

  it("records the capture on review.skipped when the review then fails", async () => {
    const rec = recorder();
    const review = (async () => ({ ok: false, stdout: "", stderr: "", reason: "mra exited with code=1" })) as ReviewGateway["runMraReview"];
    await coord(new FakeWebClient(), gw(rec, { review }), { history: true }).fromMessage(TRIGGER);
    const skipped = eventsOf("review.skipped");
    assert.equal(skipped.length, 1);
    assert.deepEqual(skipped[0].history, { captured: 3, prs: 2, stopped: null, ms: 1234 });
  });

  it("a shutdown during the review records the capture that had finished on its review.skipped", async () => {
    const rec = recorder();
    let started!: () => void;
    const reviewStarted = new Promise<void>((r) => (started = r));
    const review = ((args: ReviewArgs) => {
      started();
      return new Promise((resolve) => args.signal?.addEventListener("abort", () =>
        resolve({ ok: false, stdout: "", stderr: "", reason: "aborted" })));
    }) as ReviewGateway["runMraReview"];
    const c = coord(new FakeWebClient(), gw(rec, { review }), { history: true });
    const run = c.fromMessage(TRIGGER);
    await reviewStarted;
    await Promise.all(c.drainOnShutdown(() => {}));
    await run;
    const skipped = eventsOf("review.skipped");
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].reason, "shutdown");
    assert.deepEqual(skipped[0].history, { captured: 3, prs: 2, stopped: null, ms: 1234 });
  });

  it("on the legacy path, mra reads the history itself: no capture step, the review still gets the flag", async () => {
    const rec = recorder();
    await coord(new FakeWebClient(), gw(rec, { path: "legacy" }), { history: true, providerMode: "claude" }).fromMessage(TRIGGER);
    assert.deepEqual(rec.calls.map((c) => c.kind), ["review"]);
    assert.equal(rec.reviews()[0].history, true);
    assert.equal(eventsOf("review.posted")[0].history, undefined);
  });
});

describe("review.history off", () => {
  for (const [name, review] of [["absent", {}], ["false", { history: false }]] as const) {
    it(`${name}: no capture, and the review runs without history`, async () => {
      const rec = recorder();
      const web = new FakeWebClient();
      await coord(web, gw(rec), review).fromMessage(TRIGGER);
      assert.deepEqual(rec.calls.map((c) => c.kind), ["review"]);
      assert.notEqual(rec.reviews()[0].history, true);
      assert.equal(eventsOf("review.posted")[0].history, undefined);
      assert.ok(!slackText(web).includes("讀取相關 PR 歷史"));
    });
  }
});

describe("review.history in gateway.json", () => {
  const load = (review: unknown) => resolveReviewConfig(normaliseRawConfigForTest({ version: 1, review }).review);

  it("is off when absent", () => {
    assert.equal(load({ enabled: true }).history, false);
    assert.equal(resolveReviewConfig(undefined).history, false);
  });

  it("takes a boolean", () => {
    assert.equal(load({ history: true }).history, true);
    assert.equal(load({ history: false }).history, false);
  });

  it("ignores anything that is not a boolean, like its neighbours", () => {
    assert.equal(load({ history: "true" }).history, false);
    assert.equal(load({ history: 1 }).history, false);
  });
});
