// The confirming review: when mra reports a method `{primary, confirm}`, a
// clean review by `primary` is approved only after `confirm` reviews the same
// commit independently and also finds no blocker.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { FakeWebClient } from "./harness/slack-fakes";
import { ReviewCoordinator, type ReviewGateway } from "../src/gateway/slack/review";
import { peekApprovalOffer, saveApprovalOffer } from "../src/gateway/review/approval";
import { readGatewayEvents, type ReviewConfirmationEvent } from "../src/gateway/events";
import type { ApprovalMethod } from "../src/gateway/review-approval-policy";
import type { MraReviewResult } from "../src/adapters/mra-review-protocol";

const SAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = SAFE_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-confirming-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = SAFE_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Provider = "codex" | "claude";
type ReviewArgs = Parameters<ReviewGateway["runMraReview"]>[0];
type ReviewPost = Parameters<ReviewGateway["createPullRequestReview"]>[0];

const HEAD = "a".repeat(40);
const MOVED = "d".repeat(40);
const PRIMARY_ARTIFACT = "b".repeat(64);
const CONFIRM_ARTIFACT = "c".repeat(64);
const trigger = { channelId: "C1", threadTs: "1.1", userId: "U1", text: ":cr: <https://github.com/acme/widgets/pull/1|#1>" };
const m = (primary: Provider, confirm: Provider | null): ApprovalMethod => ({ primary, confirm });

const clean = (artifactSha256: string): MraReviewResult => ({
  ok: true, status: "COMMENT", commentCount: 0, blockerCount: 0,
  protocolVersion: "1.0", artifactSha256, analyzedHeadSha: HEAD, stdout: "", stderr: "",
});
const blocking = (artifactSha256: string): MraReviewResult => ({
  ...clean(artifactSha256), status: "CHANGES_REQUESTED", blockerCount: 1, commentCount: 1,
  summary: "The query builder concatenates user input into SQL.",
  findings: [{ path: "src/db.ts", line: 3, body: "SQL injection", severity: "HIGH" }],
});
const failed = (extra: Partial<MraReviewResult>): MraReviewResult => ({ ok: false, stdout: "", stderr: "", ...extra });

interface HarnessOptions {
  primary: Provider;
  methods?: ApprovalMethod[];
  allowClaude?: boolean;
  approvalEnabled?: boolean;
  /** Per provider, one result per call; the last one repeats. */
  results: Partial<Record<Provider, MraReviewResult[]>>;
  cliOnPath?: boolean;
  /** The head GitHub reports once the confirming review has started. */
  headAfterConfirm?: string;
  /** GitHub cannot be asked for the head once the confirming review has started. */
  headUnreadable?: boolean;
  /** The confirming review's COMMENT post throws. */
  confirmPostFails?: boolean;
  failover?: { afterFailures: number };
}

function harness(opts: HarnessOptions) {
  const calls: ReviewArgs[] = [];
  const posts: ReviewPost[] = [];
  const used: Record<Provider, number> = { codex: 0, claude: 0 };
  const gateway = {
    resolveProjectByRemote: () => "widgets",
    resolveRepoSlug: async () => "acme/widgets",
    listPrDiscussion: async () => [{ kind: "comment", author: "dev", body: "context", createdAt: "2026-12-01T00:00:00Z" }],
    getPrHead: async () => {
      if (opts.headUnreadable && calls.length >= 2) throw new Error("ECONNRESET");
      return { sha: opts.headAfterConfirm && calls.length >= 2 ? opts.headAfterConfirm : HEAD, baseRef: "main" };
    },
    repoVisibility: async () => "private",
    getAuthUser: async () => "review-bot",
    createPullRequestReview: async (args: ReviewPost) => {
      posts.push(args);
      if (opts.confirmPostFails && posts.length === 2) throw new Error("socket hang up");
      return { reviewId: 90 + posts.length, state: args.event === "COMMENT" ? "COMMENTED" : "CHANGES_REQUESTED" };
    },
    resolveReviewPath: () => "protocol",
    approvalMethods: () => opts.methods,
    modelCliOnPath: () => opts.cliOnPath ?? true,
    findMraReviewOnCommit: async () => null,
    findReviewByRunId: async () => null,
    ensureReviewWorkspaceMeta: () => {},
    prepareReviewClone: async () => ({ ok: true, cloneDir: path.join(tmp, "widgets"), baseRef: "main" }),
    runMraWhyCapture: async () => ({ ok: true, captured: 0, prs: 0, stopped: null, ms: 1 }),
    runMraReview: async (args: ReviewArgs) => {
      calls.push(args);
      const provider = args.providerMode as Provider;
      const list = opts.results[provider] ?? [clean(PRIMARY_ARTIFACT)];
      return list[Math.min(used[provider]++, list.length - 1)];
    },
    runMraAnalyze: async () => ({ ok: true, stdout: "", stderr: "" }),
    readMraPkbStatus: async () => ({ state: "fresh", reason: "r" }),
  } as unknown as ReviewGateway;
  const config = {
    version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
    escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
    review: {
      enabled: true, providerMode: opts.primary, expectedGhUser: "review-bot",
      approval: { enabled: opts.approvalEnabled ?? true, ...(opts.allowClaude === undefined ? {} : { allowClaudeProvider: opts.allowClaude }) },
      ...(opts.failover ? { providerFailover: { to: "claude", ...opts.failover } } : {}),
    },
  } as never;
  const web = new FakeWebClient();
  const coordinator = new ReviewCoordinator({ web: web as never, config, onLog: () => {}, gateway, sleep: async () => {} });
  const text = (): string => [...web.posted, ...web.updated].map((x) => x.text ?? "").join("\n");
  const providers = (): string[] => calls.map((c) => c.providerMode ?? "?");
  return { coordinator, calls, posts, text, providers };
}

const offer = () => peekApprovalOffer("C1", "1.1") ?? [];
const confirmations = () => readGatewayEvents().filter((e): e is ReviewConfirmationEvent & { at: string } => e.type === "review.confirmation");
const skips = () => readGatewayEvents().filter((e) => e.type === "review.skipped");

const NEEDS_CODEX = [m("codex", null), m("claude", "codex")];

describe("a review whose method needs confirmation", () => {
  it("both clean: offers approve, recording the primary provider and the confirmation", async () => {
    const h = harness({ primary: "claude", methods: NEEDS_CODEX, results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [clean(CONFIRM_ARTIFACT)] } });
    await h.coordinator.fromMessage(trigger);
    assert.deepEqual(h.providers(), ["claude", "codex"]);
    assert.equal(h.posts.length, 1, "a clean confirming review is not posted");
    const offers = offer();
    assert.equal(offers.length, 1);
    assert.equal(offers[0].provider, "claude");
    assert.equal(offers[0].artifactSha256, PRIMARY_ARTIFACT);
    assert.deepEqual(offers[0].confirmation, { by: "codex", artifactSha256: CONFIRM_ARTIFACT });
    assert.ok(h.text().includes("已經過 codex 複核"), h.text());
    assert.ok(h.text().includes("可進一步 approve"), h.text());
    const [event] = confirmations();
    assert.equal(event.outcome, "confirmed");
    assert.equal(event.primary, "claude");
    assert.equal(event.provider, "codex");
    assert.equal(event.headSha, HEAD);
  });

  it("sends the confirming review the primary's own request: same head, same discussion, no findings", async () => {
    const c = harness({ primary: "claude", methods: NEEDS_CODEX, results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [clean(CONFIRM_ARTIFACT)] } });
    await c.coordinator.fromMessage(trigger);
    const [primary, confirming] = c.calls;
    assert.equal(confirming.expectedHeadSha, HEAD);
    assert.equal(confirming.path, "protocol");
    assert.deepEqual(confirming.prContext, primary.prContext, "the posted review is not in what the confirming review reads");
  });

  it("confirm blocks: no offer, its findings posted as a COMMENT marked as the confirming review", async () => {
    const h = harness({ primary: "claude", methods: NEEDS_CODEX, results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [blocking(CONFIRM_ARTIFACT)] } });
    await h.coordinator.fromMessage(trigger);
    assert.equal(offer().length, 0);
    assert.equal(h.posts.length, 2);
    const confirmPost = h.posts[1];
    assert.equal(confirmPost.event, "COMMENT", "never REQUEST_CHANGES");
    assert.equal(confirmPost.commitId, HEAD);
    assert.ok(confirmPost.body.includes("Confirming review by codex"), confirmPost.body);
    assert.ok(confirmPost.body.includes(CONFIRM_ARTIFACT), confirmPost.body);
    assert.equal(confirmPost.comments.length, 1);
    assert.ok(h.text().includes("codex 複核 acme/widgets#1 發現 1 個 blocker，複核方不同意 approve"), h.text());
    assert.ok(!h.text().includes("可進一步 approve"), h.text());
    const [event] = confirmations();
    assert.equal(event.outcome, "blocked");
    assert.equal(event.blockerCount, 1);
    assert.equal(event.posted, true);
  });

  it("confirm blocks and its post fails: Slack carries the findings' summary", async () => {
    const h = harness({
      primary: "claude", methods: NEEDS_CODEX, confirmPostFails: true,
      results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [blocking(CONFIRM_ARTIFACT)] },
    });
    await h.coordinator.fromMessage(trigger);
    assert.equal(offer().length, 0);
    assert.ok(h.text().includes("沒能貼到 PR"), h.text());
    assert.ok(h.text().includes("concatenates user input"), h.text());
    assert.equal(confirmations()[0].posted, false);
  });

  const unfinished: Array<[string, Partial<HarnessOptions>, string, number]> = [
    ["provider unavailable", { results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [failed({ failureCode: "provider_unavailable", incomplete: true })] } }, "codex 目前無法使用", 3],
    ["out of time", { results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [failed({ timedOut: true })] } }, "超過時間上限", 2],
    ["incomplete artifact", { results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [{ ...clean(CONFIRM_ARTIFACT), incomplete: true }] } }, "REVIEW_INCOMPLETE", 3],
    ["mra failure", { results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [failed({ failureCode: "provider_account", retryable: false })] } }, "mra 沒有正常結束，代碼 `provider_account`", 2],
    ["artifact bound to another commit", { results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [{ ...clean(CONFIRM_ARTIFACT), analyzedHeadSha: MOVED }] } }, "結果檔沒有通過檢查", 2],
    ["missing CLI", { cliOnPath: false, results: { claude: [clean(PRIMARY_ARTIFACT)] } }, "找不到 codex 的執行檔", 1],
  ];
  for (const [name, extra, says, mraCalls] of unfinished) {
    it(`confirm unfinished (${name}): no offer, the primary stands, Slack says approve is withheld`, async () => {
      const h = harness({ primary: "claude", methods: NEEDS_CODEX, results: {}, ...extra });
      await h.coordinator.fromMessage(trigger);
      assert.equal(h.calls.length, mraCalls, h.providers().join(","));
      assert.equal(offer().length, 0);
      assert.equal(h.posts.length, 1, "only the primary review is on GitHub");
      assert.ok(h.text().includes(says), h.text());
      assert.ok(h.text().includes("這次不提供 approve。原本的 review 已貼出"), h.text());
      assert.ok(h.text().includes("rerun https://github.com/acme/widgets/pull/1"), h.text());
      assert.equal(skips().length, 0, "not reported as a failed review");
      assert.equal(confirmations()[0].outcome, "unfinished");
    });
  }

  it("the head moved between the two reviews: nothing is offered", async () => {
    const h = harness({
      primary: "claude", methods: NEEDS_CODEX, headAfterConfirm: MOVED,
      results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [clean(CONFIRM_ARTIFACT)] },
    });
    await h.coordinator.fromMessage(trigger);
    assert.equal(offer().length, 0);
    assert.ok(h.text().includes("PR 在複核期間有新的 commit"), h.text());
    assert.equal(confirmations()[0].cause, "head-moved");
  });

  it("a head GitHub cannot confirm after the second review: nothing is offered", async () => {
    const h = harness({
      primary: "claude", methods: NEEDS_CODEX, headUnreadable: true,
      results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [clean(CONFIRM_ARTIFACT)] },
    });
    await h.coordinator.fromMessage(trigger);
    assert.equal(offer().length, 0);
    assert.equal(confirmations()[0].cause, "head-unreadable");
  });

  it("a primary review with blockers never starts a confirming review", async () => {
    const h = harness({ primary: "claude", methods: NEEDS_CODEX, results: { claude: [blocking(PRIMARY_ARTIFACT)] } });
    await h.coordinator.fromMessage(trigger);
    assert.equal(h.calls.length, 1);
    assert.equal(confirmations().length, 0);
  });

  it("approval off never starts a confirming review", async () => {
    const h = harness({ primary: "claude", methods: NEEDS_CODEX, approvalEnabled: false, results: {} });
    await h.coordinator.fromMessage(trigger);
    assert.equal(h.calls.length, 1);
  });

  it("a confirming review is never itself confirmed", async () => {
    const h = harness({
      primary: "claude", methods: [m("claude", "codex"), m("codex", "claude")],
      results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [clean(CONFIRM_ARTIFACT)] },
    });
    await h.coordinator.fromMessage(trigger);
    await settle();
    assert.deepEqual(h.providers(), ["claude", "codex"]);
    assert.equal(offer()[0].confirmation?.by, "codex");
  });
});

describe("a new review replaces what an earlier review of the pull request earned", () => {
  const earlier = (channelId: string, threadTs: string, number = 1): void => {
    saveApprovalOffer(channelId, threadTs, {
      owner: "acme", repo: "widgets", number, url: `https://github.com/acme/widgets/pull/${number}`,
      headSha: HEAD, baseRef: "main", artifactSha256: PRIMARY_ARTIFACT, provider: "claude",
      confirmation: { by: "codex", artifactSha256: CONFIRM_ARTIFACT },
    });
  };
  const offersLeft = (): number =>
    (peekApprovalOffer("C1", "1.1") ?? []).length + (peekApprovalOffer("C2", "9.9") ?? []).length;

  it("the confirming review now blocks: the earlier offers are gone, in this thread and another", async () => {
    earlier("C1", "1.1"); earlier("C2", "9.9");
    const h = harness({
      primary: "claude", methods: NEEDS_CODEX,
      results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [blocking(CONFIRM_ARTIFACT)] },
    });
    await h.coordinator.fromMessage(trigger);
    assert.equal(offersLeft(), 0);
  });

  it("the confirming review now cannot finish: the earlier offers are gone", async () => {
    earlier("C1", "1.1"); earlier("C2", "9.9");
    const h = harness({
      primary: "claude", methods: NEEDS_CODEX,
      results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [failed({ incomplete: true })] },
    });
    await h.coordinator.fromMessage(trigger);
    assert.equal(offersLeft(), 0);
  });

  it("the review now finds a blocker under the name rule: the earlier offers are gone", async () => {
    earlier("C1", "1.1"); earlier("C2", "9.9");
    const h = harness({ primary: "codex", results: { codex: [blocking(PRIMARY_ARTIFACT)] } });
    await h.coordinator.fromMessage(trigger);
    assert.equal(offersLeft(), 0);
  });

  it("an offer for another pull request in the same thread is kept", async () => {
    earlier("C1", "1.1"); earlier("C1", "1.1", 2);
    const h = harness({ primary: "codex", results: { codex: [blocking(PRIMARY_ARTIFACT)] } });
    await h.coordinator.fromMessage(trigger);
    assert.deepEqual((peekApprovalOffer("C1", "1.1") ?? []).map((r) => r.number), [2]);
  });

  it("a clean review that earns its own offer leaves exactly that one", async () => {
    earlier("C1", "1.1"); earlier("C2", "9.9");
    const h = harness({
      primary: "claude", methods: NEEDS_CODEX,
      results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [clean(CONFIRM_ARTIFACT)] },
    });
    await h.coordinator.fromMessage(trigger);
    assert.equal(offersLeft(), 1);
    assert.equal(offer()[0].confirmation?.by, "codex");
  });
});

describe("no confirming review where none is asked for", () => {
  const cases: Array<[string, Partial<HarnessOptions>]> = [
    ["legacy rule, codex", { primary: "codex" }],
    ["legacy rule, claude with the switch on", { primary: "claude", allowClaude: true }],
    ["legacy rule, claude with the switch off", { primary: "claude", allowClaude: false }],
    ["an outright method", { primary: "claude", methods: [m("claude", null), m("claude", "codex")] }],
    ["not qualified", { primary: "codex", methods: [m("claude", "codex")] }],
  ];
  for (const [name, extra] of cases) {
    it(name, async () => {
      const h = harness({ primary: "codex", results: {}, ...extra });
      await h.coordinator.fromMessage(trigger);
      assert.equal(h.calls.length, 1);
      assert.equal(confirmations().length, 0);
      assert.equal(offer()[0]?.confirmation, undefined);
    });
  }
});

describe("confirmation and provider failover", () => {
  it("a failover rerun's clean result is confirmed with the provider that reviewed it as primary, and a failed confirmation starts no rerun", async () => {
    const h = harness({
      primary: "codex", methods: [m("claude", "codex")], failover: { afterFailures: 1 },
      results: { codex: [failed({ failureCode: "provider_unavailable", incomplete: true })], claude: [clean(PRIMARY_ARTIFACT)] },
    });
    await h.coordinator.fromMessage(trigger);
    await waitFor(() => confirmations().length > 0);
    await settle();
    // codex fails and opens the breaker; claude reruns; codex is not asked to confirm while it is open.
    assert.deepEqual(h.providers(), ["codex", "claude"]);
    const [event] = confirmations();
    assert.equal(event.primary, "claude");
    assert.equal(event.outcome, "unfinished");
    assert.equal(event.cause, "provider-unavailable");
    assert.equal(offer().length, 0);
  });

  it("a confirming run that hits a rate limit starts neither a failover rerun nor a second confirmation", async () => {
    const h = harness({
      primary: "claude", methods: NEEDS_CODEX, failover: { afterFailures: 1 },
      results: { claude: [clean(PRIMARY_ARTIFACT)], codex: [failed({ failureCode: "provider_unavailable", incomplete: true })] },
    });
    await h.coordinator.fromMessage(trigger);
    await settle();
    assert.deepEqual(h.providers(), ["claude", "codex", "codex"], "the confirming run's one retry, then nothing");
    assert.equal(confirmations().length, 1);
  });
});

async function waitFor(done: () => boolean): Promise<void> {
  for (let waited = 0; !done() && waited < 3000; waited += 20) {
    await new Promise((r) => setTimeout(r, 20));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 200));
