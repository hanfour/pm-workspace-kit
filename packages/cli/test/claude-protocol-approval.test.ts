// A claude review that runs on the protocol path carries the same artifact as a
// codex one, so `canConfirmApproveFromReview` would offer approve on it. Phase 1
// of claude as a protocol provider is about isolation, not about trusting
// claude's judgement for an approval: that stays off until the operator opts in
// with review.approval.allowClaudeProvider.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { FakeWebClient } from "./harness/slack-fakes";
import { ReviewCoordinator, type ReviewGateway } from "../src/gateway/slack/review";
import { peekApprovalOffer } from "../src/gateway/review/approval";
import { normaliseRawConfigForTest, resolveReviewConfig } from "../src/gateway/config";

const SAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = SAFE_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-claude-proto-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = SAFE_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const HEAD = "a".repeat(40);
const trigger = { channelId: "C1", threadTs: "1.1", userId: "U1", text: ":cr: <https://github.com/acme/widgets/pull/1|#1>" };
const protocolResult = {
  ok: true, status: "COMMENT", commentCount: 0, blockerCount: 0,
  protocolVersion: "1.0" as const, artifactSha256: "b".repeat(64), analyzedHeadSha: HEAD, stdout: "", stderr: "",
};
const legacyResult = { ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "" };

function run(opts: { providerMode: "codex" | "claude"; allowClaude?: boolean; claudePath?: "protocol" | "legacy" }) {
  const gateway = {
    resolveProjectByRemote: () => "widgets",
    resolveRepoSlug: async () => "acme/widgets",
    listPrDiscussion: async () => [],
    getPrHead: async () => ({ sha: HEAD, baseRef: "main" }),
    repoVisibility: async () => "private",
    getAuthUser: async () => "review-bot",
    createPullRequestReview: async (a: { event: string }) => ({ reviewId: 98, state: a.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED" }),
    resolveReviewPath: (mode?: string) => (mode === "claude" ? (opts.claudePath ?? "protocol") : "protocol"),
    findMraReviewOnCommit: async () => null,
    findReviewByRunId: async () => null,
    ensureReviewWorkspaceMeta: () => {},
    prepareReviewClone: async () => ({ ok: true, cloneDir: path.join(tmp, "widgets"), baseRef: "main" }),
    runMraWhyCapture: async () => ({ ok: true, captured: 0, prs: 0, stopped: null, ms: 1 }),
    runMraReview: async () => (opts.providerMode === "claude" && opts.claudePath === "legacy" ? legacyResult : protocolResult),
    runMraAnalyze: async () => ({ ok: true, stdout: "", stderr: "" }),
    readMraPkbStatus: async () => ({ state: "fresh", reason: "r" }),
  } as unknown as ReviewGateway;
  const config = {
    version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
    escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
    review: {
      enabled: true, providerMode: opts.providerMode, expectedGhUser: "review-bot",
      approval: { enabled: true, ...(opts.allowClaude === undefined ? {} : { allowClaudeProvider: opts.allowClaude }) },
    },
  } as never;
  const web = new FakeWebClient();
  const coordinator = new ReviewCoordinator({ web: web as never, config, onLog: () => {}, gateway, sleep: async () => {} });
  const text = (): string => [...web.posted, ...web.updated].map((m) => m.text ?? "").join("\n");
  return { coordinator, text };
}

describe("review.approval.allowClaudeProvider", () => {
  const load = (review: unknown) => resolveReviewConfig(normaliseRawConfigForTest({ version: 1, review }).review);

  it("is off unless the operator turns it on", () => {
    assert.equal(resolveReviewConfig(undefined).approval.allowClaudeProvider, false);
    assert.equal(load({ approval: { enabled: true } }).approval.allowClaudeProvider, false);
    assert.equal(load({ approval: { enabled: true, allowClaudeProvider: "yes" } }).approval.allowClaudeProvider, false);
    assert.equal(load({ approval: { enabled: true, allowClaudeProvider: true } }).approval.allowClaudeProvider, true);
  });
});

describe("a claude review on the protocol path", () => {
  it("offers no approve by default, and the result line does not promise one", async () => {
    const { coordinator, text } = run({ providerMode: "claude" });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length ?? 0, 0, "no offer is saved");
    assert.ok(!text().includes("可進一步 approve"), text());
    assert.ok(text().includes("allowClaudeProvider"), "the note names the setting that would change it");
  });

  it("offers approve once the operator opts in", async () => {
    const { coordinator, text } = run({ providerMode: "claude", allowClaude: true });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length, 1, "the offer is saved");
    assert.ok(text().includes("可進一步 approve"), text());
    assert.ok(!text().includes("這次由 claude 審查"), "no no-approve note when approve is on offer");
  });

  it("a codex review is not affected by the claude setting", async () => {
    const { coordinator, text } = run({ providerMode: "codex" });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length, 1);
    assert.ok(text().includes("可進一步 approve"), text());
  });

  it("on an mra without claude protocol support it stays legacy and offers nothing, even when opted in", async () => {
    const { coordinator, text } = run({ providerMode: "claude", allowClaude: true, claudePath: "legacy" });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length ?? 0, 0);
    assert.ok(text().includes("不能用來 approve"), text());
  });
});
