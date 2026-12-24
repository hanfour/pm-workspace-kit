// Approval by what mra has measured. When `mra integration describe` reports
// `approvalMethods` it is the whole rule: the provider's name and
// `allowClaudeProvider` no longer decide, at the offer and again at approve.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { FakeWebClient } from "./harness/slack-fakes";
import { ReviewCoordinator, type ReviewGateway } from "../src/gateway/slack/review";
import { ApproveFlow, type ApproveFlowDeps } from "../src/gateway/slack/review-approve-flow";
import { peekApprovalOffer, type ApprovalReservation } from "../src/gateway/review/approval";
import { appendGatewayEvent, readGatewayEvents } from "../src/gateway/events";
import type { ApprovalMethod } from "../src/gateway/review-approval-policy";

const SAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = SAFE_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-approval-qual-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = SAFE_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const HEAD = "a".repeat(40);
const ARTIFACT = "b".repeat(64);
const trigger = { channelId: "C1", threadTs: "1.1", userId: "U1", text: ":cr: <https://github.com/acme/widgets/pull/1|#1>" };
const protocolResult = {
  ok: true, status: "COMMENT", commentCount: 0, blockerCount: 0,
  protocolVersion: "1.0" as const, artifactSha256: ARTIFACT, analyzedHeadSha: HEAD, stdout: "", stderr: "",
};
const m = (primary: "codex" | "claude", confirm: "codex" | "claude" | null): ApprovalMethod => ({ primary, confirm });

type Rule = ApprovalMethod[] | "unreadable";
function run(opts: { providerMode: "codex" | "claude"; allowClaude?: boolean; methods?: Rule; path?: "protocol" | "legacy" }) {
  const gateway = {
    resolveProjectByRemote: () => "widgets",
    resolveRepoSlug: async () => "acme/widgets",
    listPrDiscussion: async () => [],
    getPrHead: async () => ({ sha: HEAD, baseRef: "main" }),
    repoVisibility: async () => "private",
    getAuthUser: async () => "review-bot",
    createPullRequestReview: async () => ({ reviewId: 98, state: "COMMENTED" }),
    resolveReviewPath: () => opts.path ?? "protocol",
    approvalMethods: () => opts.methods,
    findMraReviewOnCommit: async () => null,
    findReviewByRunId: async () => null,
    ensureReviewWorkspaceMeta: () => {},
    prepareReviewClone: async () => ({ ok: true, cloneDir: path.join(tmp, "widgets"), baseRef: "main" }),
    runMraWhyCapture: async () => ({ ok: true, captured: 0, prs: 0, stopped: null, ms: 1 }),
    runMraReview: async () => protocolResult,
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
  const text = (): string => [...web.posted, ...web.updated].map((x) => x.text ?? "").join("\n");
  return { coordinator, text };
}

describe("the review runner under measured approval methods", () => {
  it("offers approve to a codex review that has an outright method", async () => {
    const { coordinator, text } = run({ providerMode: "codex", methods: [m("codex", null)] });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length, 1);
    assert.equal(peekApprovalOffer("C1", "1.1")?.[0].provider, "codex", "the offer records the provider for the approve-time check");
    assert.ok(text().includes("可進一步 approve"), text());
  });

  it("offers approve to a qualified claude review with allowClaudeProvider off", async () => {
    const { coordinator } = run({ providerMode: "claude", allowClaude: false, methods: [m("claude", null)] });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length, 1);
  });

  it("refuses a codex review that has not passed measurement and says so", async () => {
    const { coordinator, text } = run({ providerMode: "codex", methods: [m("claude", null)] });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length ?? 0, 0);
    assert.ok(!text().includes("可進一步 approve"), text());
    assert.ok(text().includes("尚未通過量測"), text());
    assert.ok(!text().includes("allowClaudeProvider"), "the old switch is not named");
  });

  it("an empty list refuses, and allowClaudeProvider on does not rescue claude", async () => {
    const { coordinator, text } = run({ providerMode: "claude", allowClaude: true, methods: [] });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length ?? 0, 0);
    assert.ok(text().includes("尚未通過量測"), text());
    assert.ok(!text().includes("allowClaudeProvider"), text());
  });

  it("a method that needs confirmation offers approve only once the named provider has confirmed", async () => {
    const { coordinator, text } = run({ providerMode: "claude", methods: [m("codex", null), m("claude", "codex")] });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.[0].confirmation?.by, "codex");
    assert.ok(text().includes("要再由 codex 獨立複核"), text());
    assert.ok(!text().includes("allowClaudeProvider"), text());
  });

  it("a rule that cannot be read offers nothing and says to try again", async () => {
    const { coordinator, text } = run({ providerMode: "codex", methods: "unreadable", allowClaude: true });
    await coordinator.fromMessage(trigger);
    assert.equal(peekApprovalOffer("C1", "1.1")?.length ?? 0, 0);
    assert.ok(text().includes("讀不到 mra 回報的 approve 規則"), text());
  });

  it("a legacy-path codex review says nothing about a rule that cannot be read", async () => {
    const { coordinator, text } = run({ providerMode: "codex", methods: "unreadable", path: "legacy" });
    await coordinator.fromMessage(trigger);
    assert.ok(!text().includes("讀不到"), text());
  });

  it("a legacy-path claude review keeps its old note when the rule cannot be read", async () => {
    const { coordinator, text } = run({ providerMode: "claude", methods: "unreadable", path: "legacy" });
    await coordinator.fromMessage(trigger);
    assert.ok(!text().includes("讀不到"), text());
    assert.ok(text().includes("claude 的 review 不能用來 approve"), text());
  });
});

function reservation(provider: string | undefined, confirmedBy?: "codex" | "claude"): ApprovalReservation {
  const reservedPath = path.join(tmp, "reserved.json");
  fs.writeFileSync(reservedPath, JSON.stringify({ channelId: "C1", threadTs: "1.1" }));
  return {
    id: "res-1", channelId: "C1", threadTs: "1.1",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    reservedPath,
    refs: [{
      owner: "o", repo: "r", number: 7, url: "https://github.com/o/r/pull/7",
      headSha: HEAD, baseRef: "main", artifactSha256: ARTIFACT,
      ...(provider === undefined ? {} : { provider }),
      ...(confirmedBy === undefined ? {} : { confirmation: { by: confirmedBy, artifactSha256: "c".repeat(64) } }),
    }],
  };
}

function flow(opts: { methods?: Rule; allowClaude?: boolean; fetchText?: string }) {
  const posted: unknown[] = [];
  const replies: string[] = [];
  const deps: ApproveFlowDeps = {
    gateway: {
      approvalMethods: () => opts.methods,
      getAuthUser: async () => "pmk-bot",
      getPrHead: async () => ({ sha: HEAD, baseRef: "main", updatedAt: "2026-08-01T00:00:00Z" }),
      approvalProtectionReady: async () => true,
      reviewGateStatus: async () => false,
      createPullRequestApproval: async (a: unknown) => { posted.push(a); return { reviewId: 1, state: "APPROVED", commitId: HEAD }; },
      hasPullRequestApproval: async () => false,
    } as never,
    currentConfig: () => ({
      version: 3, admins: ["U_ADMIN"], blocklist: [],
      audience: { default: "biz", users: {}, channels: {}, domainExamples: { biz: [], pm: [] } },
      escalation: { default: [], repos: {} }, slack: {}, github: { token: "gh-token" },
      review: {
        enabled: true, providerMode: "codex",
        approval: { enabled: true, ...(opts.allowClaude === undefined ? {} : { allowClaudeProvider: opts.allowClaude }) },
      },
    }) as never,
    fetchMessageText: async () => opts.fetchText,
    reply: async (_c, _t, text) => { replies.push(text); },
  };
  return { flow: new ApproveFlow(deps), posted, replies };
}

describe("approve re-checks the policy at approve time", () => {
  it("approves an offer without a provider under the legacy rule", async () => {
    const { flow: f, posted } = flow({});
    await f.publishReservation(reservation(undefined), "U_ADMIN");
    assert.equal(posted.length, 1);
  });

  it("approves a codex offer under the legacy rule and a qualified one under the measured rule", async () => {
    const legacy = flow({});
    await legacy.flow.publishReservation(reservation("codex"), "U_ADMIN");
    assert.equal(legacy.posted.length, 1);
    const measured = flow({ methods: [m("claude", null)] });
    await measured.flow.publishReservation(reservation("claude"), "U_ADMIN");
    assert.equal(measured.posted.length, 1);
  });

  it("refuses a claude offer when the switch was turned off after the offer was saved (legacy rule)", async () => {
    const { flow: f, posted, replies } = flow({ allowClaude: false });
    await f.publishReservation(reservation("claude"), "U_ADMIN");
    assert.equal(posted.length, 0);
    assert.ok(replies.some((r) => r.includes("preflight 未通過")), replies.join("\n"));
  });

  it("refuses an offer made under the legacy rule once mra reports methods that exclude it", async () => {
    const { flow: f, posted, replies } = flow({ methods: [m("claude", null)], allowClaude: true });
    await f.publishReservation(reservation("codex"), "U_ADMIN");
    assert.equal(posted.length, 0, "no POST");
    assert.ok(replies.some((r) => r.includes("尚未通過量測")), replies.join("\n"));
  });

  it("refuses an offer that records no provider when mra reports methods", async () => {
    const { flow: f, posted } = flow({ methods: [m("codex", null)] });
    await f.publishReservation(reservation(undefined), "U_ADMIN");
    assert.equal(posted.length, 0);
  });

  it("refuses every offer while the rule cannot be read, whatever the switch says", async () => {
    for (const provider of ["codex", "claude", undefined]) {
      const { flow: f, posted, replies } = flow({ methods: "unreadable", allowClaude: true });
      await f.publishReservation(reservation(provider), "U_ADMIN");
      assert.equal(posted.length, 0, `no POST for ${provider}`);
      assert.ok(replies.some((r) => r.includes("讀不到 mra 回報的 approve 規則")), replies.join("\n"));
    }
  });

  it("approves an offer confirmed by the provider the rule names, and records the method", async () => {
    const { flow: f, posted } = flow({ methods: [m("claude", "codex")] });
    await f.publishReservation(reservation("claude", "codex"), "U_ADMIN");
    assert.equal(posted.length, 1);
    const approved = readGatewayEvents().find((e) => e.type === "review.approved");
    assert.deepEqual(approved && "method" in approved ? approved.method : undefined, { provider: "claude", confirmedBy: "codex" });
  });

  it("refuses an offer confirmed by a provider other than the one the rule now names", async () => {
    const { flow: f, posted, replies } = flow({ methods: [m("claude", "codex")] });
    await f.publishReservation(reservation("claude", "claude"), "U_ADMIN");
    assert.equal(posted.length, 0);
    assert.ok(replies.some((r) => r.includes("需要先由 codex 複核")), replies.join("\n"));
  });

  it("an outright method needs no confirmation, recorded or not", async () => {
    const { flow: f, posted } = flow({ methods: [m("claude", null)] });
    await f.publishReservation(reservation("claude", "codex"), "U_ADMIN");
    assert.equal(posted.length, 1);
  });

  it("refuses a confirm-only method and names the confirmer", async () => {
    const { flow: f, posted, replies } = flow({ methods: [m("claude", "codex")] });
    await f.publishReservation(reservation("claude"), "U_ADMIN");
    assert.equal(posted.length, 0);
    assert.ok(replies.some((r) => r.includes("需要先由 codex 複核")), replies.join("\n"));
  });
});

describe("approve with no offer explains a measured refusal", () => {
  function lastReview(providerMode: string): void {
    appendGatewayEvent({ type: "review.posted", actor: "U1", repo: "o/r", pr: 7, status: "COMMENT", commentCount: 0, blockerCount: 0, providerMode, durationMs: 1 });
  }
  const confirm = (f: ApproveFlow) => f.confirmInThread({ channelId: "C1", threadTs: "1.1", userId: "U_ADMIN" });

  it("says the method has not passed measurement, without naming the switch", async () => {
    lastReview("codex");
    const { flow: f, replies } = flow({ methods: [m("claude", null)], fetchText: "<https://github.com/o/r/pull/7|#7>" });
    await confirm(f);
    assert.ok(replies.some((r) => r.includes("尚未通過量測") && !r.includes("allowClaudeProvider")), replies.join("\n"));
  });

  it("keeps the legacy wording for a claude review under the name rule", async () => {
    lastReview("claude");
    const { flow: f, replies } = flow({ allowClaude: false, fetchText: "<https://github.com/o/r/pull/7|#7>" });
    await confirm(f);
    assert.ok(replies.some((r) => r.includes("claude 的 review 不能用來 approve")), replies.join("\n"));
  });

  it("stays generic when the policy would have approved", async () => {
    lastReview("codex");
    const { flow: f, replies } = flow({ methods: [m("codex", null)], fetchText: "<https://github.com/o/r/pull/7|#7>" });
    await confirm(f);
    assert.ok(replies.some((r) => r.includes("沒有有效、未使用的 approve offer")), replies.join("\n"));
  });
});
