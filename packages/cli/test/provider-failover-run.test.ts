import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { FakeWebClient } from "./harness/slack-fakes";
import { ReviewCoordinator, type ReviewGateway } from "../src/gateway/slack/review";

const SAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = SAFE_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-failover-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = SAFE_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const HEAD = "a".repeat(40);
const trigger = (pr: number) => ({
  channelId: "C1", threadTs: `1.${pr}`, userId: "U1",
  text: `:cr: <https://github.com/acme/widgets/pull/${pr}|#${pr}>`,
});

type ReviewArgs = Parameters<ReviewGateway["runMraReview"]>[0];

const rateLimited = { ok: false, incomplete: true, failureCode: "provider_unavailable", stdout: "", stderr: "", reason: "429" };
const posted = { ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "" };

/** codex answers from `codexResults` in turn (one entry per attempt); claude always posts. */
function harness(
  codexResults: Array<typeof rateLimited | typeof posted>,
  failover: boolean | { afterFailures: number },
  claudeResult: typeof rateLimited | typeof posted = posted,
  approvalEnabled = false,
) {
  const modes: Array<string | undefined> = [];
  const pathModes: Array<string | undefined> = [];
  let i = 0;
  const gateway = {
    resolveProjectByRemote: () => "widgets",
    resolveRepoSlug: async () => "acme/widgets",
    listPrDiscussion: async () => [],
    getPrHead: async () => ({ sha: HEAD, baseRef: "main" }),
    repoVisibility: async () => "private",
    getAuthUser: async () => "review-bot",
    resolveReviewPath: (mode?: string) => { pathModes.push(mode); return mode === "claude" ? "legacy" : "protocol"; },
    findMraReviewOnCommit: async () => null,
    findReviewByRunId: async () => null,
    ensureReviewWorkspaceMeta: () => {},
    prepareReviewClone: async () => ({ ok: true, cloneDir: path.join(tmp, "widgets"), baseRef: "main" }),
    runMraWhyCapture: async () => ({ ok: true, captured: 0, prs: 0, stopped: null, ms: 1 }),
    runMraReview: async (args: ReviewArgs) => {
      modes.push(args.providerMode);
      return args.providerMode === "claude" ? claudeResult : codexResults[Math.min(i++, codexResults.length - 1)];
    },
    runMraAnalyze: async () => ({ ok: true, stdout: "", stderr: "" }),
    readMraPkbStatus: async () => ({ state: "fresh", reason: "r" }),
  } as unknown as ReviewGateway;
  const config = {
    version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
    escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
    review: {
      enabled: true, approval: { enabled: approvalEnabled }, providerMode: "codex",
      ...(failover ? { providerFailover: { to: "claude", ...(typeof failover === "object" ? failover : {}) } } : {}),
    },
  } as never;
  const logs: string[] = [];
  const web = new FakeWebClient();
  const coordinator = new ReviewCoordinator({
    web: web as never, config, onLog: (m) => logs.push(m), gateway, sleep: async () => {},
  });
  return { coordinator, modes, pathModes, logs, web };
}

/** The provider each run started on: its first mra call. */
const firstModeOfRun = (modes: Array<string | undefined>, attemptsPerRun: number[]) => {
  let at = 0;
  return attemptsPerRun.map((n) => { const m = modes[at]; at += n; return m; });
};

describe("review.providerFailover in a run", () => {
  it("moves new reviews to claude on the legacy path once the breaker has opened", async () => {
    const { coordinator, modes, pathModes, logs } = harness([rateLimited], true);
    await coordinator.fromMessage(trigger(1));
    await coordinator.fromMessage(trigger(2));
    // The second failure opens the breaker, so the gateway reruns #2 on claude by itself.
    await waitForCalls(modes, 4);
    await coordinator.fromMessage(trigger(3));
    await waitForCalls(modes, 5);
    // #1 tries codex twice (the retry). #2's failure opens the breaker, so codex is not
    // run a second time for it; its rerun and #3 go straight to claude.
    assert.deepEqual(modes, ["codex", "codex", "codex", "claude", "claude"]);
    assert.deepEqual(pathModes, ["codex", "codex", "claude", "claude"], "the path is chosen from the provider, before the claim");
    assert.ok(logs.some((l) => l.includes("providerFailover")), logs.join("\n"));
  });

  it("changes nothing when failover is not configured", async () => {
    const { coordinator, modes } = harness([rateLimited], false);
    for (const pr of [1, 2, 3]) await coordinator.fromMessage(trigger(pr));
    assert.deepEqual(firstModeOfRun(modes, [2, 2, 2]), ["codex", "codex", "codex"]);
  });

  it("a codex review that posts resets the count", async () => {
    // run 1 fails twice, run 2 posts, run 3 fails twice, run 4 is still codex.
    const { coordinator, modes } = harness([rateLimited, rateLimited, posted, rateLimited, rateLimited, rateLimited], true);
    for (const pr of [1, 2, 3, 4]) await coordinator.fromMessage(trigger(pr));
    assert.deepEqual(firstModeOfRun(modes, [2, 1, 2, 2]), ["codex", "codex", "codex", "codex"]);
  });
});

/** The automatic rerun is detached from the trigger; wait until it has made `n` mra calls. */
async function waitForCalls(modes: unknown[], n: number): Promise<void> {
  for (let waited = 0; modes.length < n && waited < 3000; waited += 20) {
    await new Promise((r) => setTimeout(r, 20));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 200));
const slackText = (web: FakeWebClient): string =>
  [...web.posted.map((p) => p.text ?? ""), ...web.updated.map((u) => u.text ?? "")].join("\n");

describe("the failed review that opens the breaker reruns itself on claude", () => {
  it("reruns once on claude and tells the thread, instead of asking for a retry", async () => {
    const { coordinator, modes, pathModes, web } = harness([rateLimited], { afterFailures: 1 });
    await coordinator.fromMessage(trigger(1));
    await waitForCalls(modes, 2);
    await settle();
    // codex once (claude takes over, so codex is not retried), then one run on claude, started by the gateway.
    assert.deepEqual(modes, ["codex", "claude"]);
    assert.deepEqual(pathModes, ["codex", "claude"], "the rerun picks its own path before its own claim");
    const text = slackText(web);
    assert.ok(text.includes("已自動改用 claude 重跑"), text);
    assert.ok(!text.includes("請重試"), "no retry is asked of the person when the gateway is already retrying");
  });

  it("does not rerun while the breaker is still closed", async () => {
    const { coordinator, modes, web } = harness([rateLimited], { afterFailures: 2 });
    await coordinator.fromMessage(trigger(1));
    await settle();
    assert.deepEqual(modes, ["codex", "codex"]);
    assert.ok(!slackText(web).includes("自動改用 claude"));
  });

  it("does not rerun without providerFailover", async () => {
    const { coordinator, modes } = harness([rateLimited], false);
    await coordinator.fromMessage(trigger(1));
    await settle();
    assert.deepEqual(modes, ["codex", "codex"]);
  });

  it("reruns only once: a claude run that fails is not run again", async () => {
    const { coordinator, modes } = harness([rateLimited], { afterFailures: 1 }, rateLimited);
    await coordinator.fromMessage(trigger(1));
    await waitForCalls(modes, 3);
    await settle();
    // codex once, claude twice (its own retry), and nothing after that.
    assert.deepEqual(modes, ["codex", "claude", "claude"]);
  });
});

describe("a review that ran on claude says why it cannot be approved", () => {
  const rootText = ":cr: https://github.com/acme/widgets/pull/1";
  const allText = (web: FakeWebClient): string => slackText(web);

  it("the result line says the claude review cannot be used to approve", async () => {
    const { coordinator, modes, web } = harness([rateLimited], { afterFailures: 1 }, posted, true);
    await coordinator.fromMessage(trigger(1));
    await waitForCalls(modes, 2);
    await settle();
    const text = allText(web);
    assert.ok(text.includes("這次由 claude 審查"), text);
    assert.ok(text.includes("不能用來 approve"), text);
    assert.ok(text.includes("codex 恢復後"), "a failed-over review says when approve works again");
  });

  it("replying approve names that reason, not 'run a review first'", async () => {
    const { coordinator, modes, web } = harness([rateLimited], { afterFailures: 1 }, posted, true);
    await coordinator.fromMessage(trigger(1));
    await waitForCalls(modes, 2);
    await settle();
    web.conversationsHistoryResponse = { ok: true, messages: [{ text: rootText }] };
    await coordinator.confirmApproveInThread({ channelId: "C1", threadTs: "1.1", userId: "U1" });
    const text = allText(web);
    assert.ok(text.includes("claude 審查"), text);
    assert.ok(!text.includes("請先完成"), "the review was just completed; do not tell them to run one");
  });

  it("a review that ran on codex does not carry the note", async () => {
    const { coordinator, modes, web } = harness([posted], { afterFailures: 1 }, posted, true);
    await coordinator.fromMessage(trigger(1));
    await waitForCalls(modes, 1);
    await settle();
    assert.deepEqual(modes, ["codex"]);
    assert.ok(!allText(web).includes("這次由 claude 審查"));
  });
});
