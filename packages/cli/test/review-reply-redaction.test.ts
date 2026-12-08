// A review reply that quotes a failing step's own message never carries a
// credential that message held.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { FakeWebClient } from "./harness/slack-fakes";
import { ReviewCoordinator, type ReviewGateway } from "../src/gateway/slack/review";

// Never the operator's home: see review-coordinator.test.ts.
const SAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = SAFE_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-redaction-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = SAFE_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const HEAD_SHA = "a".repeat(40);
const TRIGGER = { channelId: "C1", threadTs: "1.1", userId: "U1", text: ":cr: <https://github.com/acme/widgets/pull/7|#7>" };
const TOKEN = `github_pat_${"A".repeat(22)}_${"B".repeat(59)}`;
const PROTOCOL_RESULT = {
  ok: true, status: "COMMENT", commentCount: 0, blockerCount: 0, protocolVersion: "1.0",
  artifactSha256: "b".repeat(64), analyzedHeadSha: HEAD_SHA, stdout: "", stderr: "",
};

function gw(over: Record<string, unknown> = {}): ReviewGateway {
  return {
    resolveProjectByRemote: () => "widgets",
    resolveRepoSlug: async () => "acme/widgets",
    listPrDiscussion: async () => [],
    getPrHead: async () => ({ sha: HEAD_SHA, baseRef: "main" }),
    repoVisibility: async () => "private",
    getAuthUser: async () => "review-bot",
    resolveReviewPath: () => "protocol",
    findMraReviewOnCommit: async () => null,
    findReviewByRunId: async () => null,
    getPrDiffHunks: async () => undefined,
    createPullRequestReview: async (a: { commitId: string }) => ({ reviewId: 98, state: "COMMENTED", commitId: a.commitId, actor: "review-bot" }),
    ensureReviewWorkspaceMeta: () => {},
    prepareReviewClone: async () => ({ ok: true, cloneDir: path.join(tmp, "widgets"), baseRef: "main" }),
    runMraReview: async () => PROTOCOL_RESULT,
    runMraAnalyze: async () => ({ ok: true, stdout: "", stderr: "" }),
    readMraPkbStatus: async () => ({ state: "fresh", reason: "r" }),
    ...over,
  } as unknown as ReviewGateway;
}

/** Runs one review to its end and returns every text the thread was shown. */
async function repliesOf(over: Record<string, unknown>): Promise<string[]> {
  const web = new FakeWebClient();
  const config = {
    version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
    escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
    review: { enabled: true, approval: { enabled: false } },
  } as never;
  const c = new ReviewCoordinator({ web: web as never, config, onLog: () => {}, gateway: gw(over), sleep: async () => {} });
  await c.fromMessage(TRIGGER);
  await c.whenRunsSettle();
  return [...web.posted, ...web.updated].map((m) => m.text ?? "");
}

describe("no review reply carries a credential the failing step quoted", () => {
  const leaks = (texts: string[]): boolean => texts.some((t) => t.includes("github_pat_"));

  it("a checkout that could not be prepared", async () => {
    const texts = await repliesOf({ prepareReviewClone: async () => ({ ok: false, reason: `git fetch failed for https://x:${TOKEN}@example.invalid` }) });
    assert.ok(texts.some((t) => /準備失敗/.test(t)), texts.join("\n"));
    assert.equal(leaks(texts), false, texts.join("\n"));
  });

  it("a POST that failed while GitHub could not say whether it landed", async () => {
    const texts = await repliesOf({
      createPullRequestReview: async () => { throw new Error(`gh api failed with header ${TOKEN}`); },
      findReviewByRunId: async () => undefined,
    });
    assert.ok(texts.some((t) => /送出時出錯/.test(t)), texts.join("\n"));
    assert.equal(leaks(texts), false, texts.join("\n"));
  });

  it("bookkeeping that failed after the review was posted", async () => {
    const texts = await repliesOf({
      runMraReview: async () => ({
        ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "",
        get blockerCount(): number { throw new Error(`could not read counts with ${TOKEN}`); },
      }),
    });
    assert.ok(texts.some((t) => /已貼到 GitHub/.test(t)), texts.join("\n"));
    assert.equal(leaks(texts), false, texts.join("\n"));
  });
});
