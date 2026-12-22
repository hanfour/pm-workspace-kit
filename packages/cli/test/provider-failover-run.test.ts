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
function harness(codexResults: Array<typeof rateLimited | typeof posted>, failover: boolean) {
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
      return args.providerMode === "claude" ? posted : codexResults[Math.min(i++, codexResults.length - 1)];
    },
    runMraAnalyze: async () => ({ ok: true, stdout: "", stderr: "" }),
    readMraPkbStatus: async () => ({ state: "fresh", reason: "r" }),
  } as unknown as ReviewGateway;
  const config = {
    version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
    escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
    review: {
      enabled: true, approval: { enabled: false }, providerMode: "codex",
      ...(failover ? { providerFailover: { to: "claude" } } : {}),
    },
  } as never;
  const logs: string[] = [];
  const coordinator = new ReviewCoordinator({
    web: new FakeWebClient() as never, config, onLog: (m) => logs.push(m), gateway, sleep: async () => {},
  });
  return { coordinator, modes, pathModes, logs };
}

/** The provider each run started on: its first mra call. */
const firstModeOfRun = (modes: Array<string | undefined>, attemptsPerRun: number[]) => {
  let at = 0;
  return attemptsPerRun.map((n) => { const m = modes[at]; at += n; return m; });
};

describe("review.providerFailover in a run", () => {
  it("moves the next review to claude on the legacy path after two rate-limited codex reviews", async () => {
    const { coordinator, modes, pathModes, logs } = harness([rateLimited], true);
    await coordinator.fromMessage(trigger(1));
    await coordinator.fromMessage(trigger(2));
    await coordinator.fromMessage(trigger(3));
    // Runs 1 and 2 each try codex twice (the retry); run 3 goes straight to claude.
    assert.deepEqual(modes, ["codex", "codex", "codex", "codex", "claude"]);
    assert.deepEqual(pathModes, ["codex", "codex", "claude"], "the path is chosen from the provider, before the claim");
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
