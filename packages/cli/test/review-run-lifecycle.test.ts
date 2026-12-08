// How a review run's claim follows what may be on GitHub: a stop, a crash, a
// failed child or a takeover never costs a review and never duplicates one.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { FakeWebClient } from "./harness/slack-fakes";
import { ReviewCoordinator, type ReviewGateway } from "../src/gateway/slack/review";
import { runMraAnalyze } from "../src/adapters/mra";
import { PROCESS_GROUP_KILL_GRACE_MS } from "../src/adapters/process-group";
import { readReviewClaimState } from "../src/gateway/review-claim";

// Never the operator's home: see review-coordinator.test.ts.
const SAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = SAFE_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-lifecycle-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = SAFE_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const REF = { owner: "acme", repo: "widgets", pr: 7, headSha: "a".repeat(40) };
const TRIGGER = { channelId: "C1", threadTs: "1.1", userId: "U1", text: ":cr: <https://github.com/acme/widgets/pull/7|#7>" };

function gw(over: Partial<ReviewGateway> = {}): ReviewGateway {
  return {
    resolveProjectByRemote: () => "widgets",
    resolveRepoSlug: async () => "acme/widgets",
    listPrDiscussion: async () => [],
    getPrHead: async () => ({ sha: REF.headSha, baseRef: "main" }),
    repoVisibility: async () => "private",
    getAuthUser: async () => "review-bot",
    resolveReviewPath: () => "protocol",
    findMraReviewOnCommit: async () => null,
    findReviewByRunId: async () => null,
    ensureReviewWorkspaceMeta: () => {},
    prepareReviewClone: async () => ({ ok: true, cloneDir: path.join(tmp, "widgets"), baseRef: "main" }),
    runMraReview: async () => ({ ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "" }),
    runMraAnalyze: async () => ({ ok: true, stdout: "", stderr: "" }),
    readMraPkbStatus: async () => ({ state: "fresh", reason: "r" }),
    ...over,
  } as unknown as ReviewGateway;
}

function coord(gateway: ReviewGateway, review: Record<string, unknown> = {}): ReviewCoordinator {
  const config = {
    version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
    escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
    review: { enabled: true, approval: { enabled: false }, ...review },
  } as never;
  return new ReviewCoordinator({ web: new FakeWebClient() as never, config, onLog: () => {}, gateway, sleep: async () => {} });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

describe("a stopped review settles only after everything it started is gone", () => {
  let pidFile: string;
  let oldPath: string | undefined;

  beforeEach(() => {
    oldPath = process.env.PATH;
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    pidFile = path.join(tmp, "grandchild.pid");
    // mra exits on SIGTERM; its grandchild ignores SIGTERM and holds none of
    // mra's pipes, so nothing the gateway reads tells it the grandchild lives.
    fs.writeFileSync(
      path.join(bin, "mra"),
      `#!/bin/sh\nsh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 60' </dev/null >/dev/null 2>&1 &\nwait\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
    } catch {
      /* never started */
    }
  });

  it("the claim stays held and the drain waits until the grandchild is gone", { timeout: PROCESS_GROUP_KILL_GRACE_MS + 15_000 }, async () => {
    const c = coord(gw({
      runMraReview: ((args: { signal?: AbortSignal }) =>
        runMraAnalyze({ project: "widgets", cwd: tmp, signal: args.signal })) as never,
    }));
    const run = c.fromMessage(TRIGGER);
    assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", 10_000), "grandchild started");
    const grandchild = Number(fs.readFileSync(pidFile, "utf8").trim());

    let drained = false;
    c.drainOnShutdown(() => {});
    const drain = Promise.all([run, c.whenRunsSettle()]).then(() => (drained = true));

    const heldWhileAlive: string[] = [];
    while (alive(grandchild)) {
      if (drained) assert.fail("the drain finished while the grandchild was still running");
      heldWhileAlive.push(readReviewClaimState(REF).kind);
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(heldWhileAlive.length > 0);
    assert.ok(heldWhileAlive.every((k) => k === "running"), `claim while the grandchild ran: ${[...new Set(heldWhileAlive)].join(",")}`);
    await drain;
    assert.equal(readReviewClaimState(REF).kind, "none", "released once the group is gone and GitHub holds nothing");
  });
});

/** Reviews on the PR as GitHub holds them, and the reconcile questions asked of it. */
function github() {
  const reviews: Array<{ actor: string; commitId: string; at: number; body: string }> = [];
  const asked: Array<{ actor: string; since: number; env?: NodeJS.ProcessEnv }> = [];
  return {
    reviews,
    asked,
    post(actor: string, body = "## MRA Code Review Summary"): void {
      reviews.push({ actor, commitId: REF.headSha, at: Date.now(), body });
    },
    findMraReviewOnCommit: async (a: { commitId: string; actor: string; since: number; env?: NodeJS.ProcessEnv }) => {
      asked.push({ actor: a.actor, since: a.since, env: a.env });
      return reviews.some((r) => r.commitId === a.commitId && r.actor === a.actor && r.at >= a.since)
        ? { reviewId: 1, state: "COMMENTED" }
        : null;
    },
    findReviewByRunId: async (a: { runId: string }) =>
      reviews.some((r) => r.body.includes(`<!-- pmk-review-run: ${a.runId} -->`)) ? { reviewId: 2, state: "COMMENTED" } : null,
    /** A protocol POST that GitHub accepts but whose answer never reaches the gateway. */
    createPullRequestReview: async (a: { body: string }) => {
      reviews.push({ actor: "review-bot", commitId: REF.headSha, at: Date.now(), body: a.body });
      throw new Error("GitHub review post failed (exit ?, timed out)");
    },
  };
}

const PROTOCOL_RESULT = {
  ok: true, status: "COMMENT", commentCount: 0, blockerCount: 0, protocolVersion: "1.0",
  artifactSha256: "b".repeat(64), analyzedHeadSha: REF.headSha, stdout: "", stderr: "",
};

async function runToEnd(c: ReviewCoordinator, trigger = TRIGGER): Promise<void> {
  await c.fromMessage(trigger);
  await c.whenRunsSettle();
}

describe("legacy path: a run asks GitHub, as the account mra posts as, before it lets a claim go", () => {
  let oldGhToken: string | undefined;
  beforeEach(() => {
    oldGhToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "gateway-process-token";
  });
  afterEach(() => {
    if (oldGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = oldGhToken;
  });

  // mra runs with GH_TOKEN/GITHUB_TOKEN stripped, so it posts as the host's
  // ambient gh account, not as the pinned review token.
  const whoAmI = async (o: { token?: string; env?: NodeJS.ProcessEnv }) =>
    o.token === "pinned-token" ? "pinned-bot" : (o.env ?? process.env).GH_TOKEN ? "env-token-bot" : "host-user";
  const legacy = (over: Partial<ReviewGateway> = {}) => gw({ resolveReviewPath: () => "legacy", ...over } as Partial<ReviewGateway>);

  it("a stopped run finds the review mra posted as the ambient account", async () => {
    const gh = github();
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const c = coord(legacy({
      getAuthUser: whoAmI as never,
      findMraReviewOnCommit: gh.findMraReviewOnCommit as never,
      runMraReview: ((args: { signal?: AbortSignal }) => new Promise((resolve) => {
        gh.post("host-user");
        started();
        args.signal?.addEventListener("abort", () => resolve({ ok: false, reason: "aborted (gateway shutdown)", stdout: "", stderr: "" }));
      })) as never,
    }), { ghToken: "pinned-token", expectedGhUser: "host-user" });
    const run = c.fromMessage(TRIGGER);
    await startedP;
    c.drainOnShutdown(() => {});
    await run;
    await c.whenRunsSettle();
    assert.equal(readReviewClaimState(REF).kind, "finalized", "the commit stays reviewed");
    assert.deepEqual(gh.asked.map((q) => q.actor), ["host-user"]);
    assert.equal(gh.asked[0].env?.GH_TOKEN, undefined, "asked with the child's environment, not the gateway's token");
  });

  // expectedGhUser guards the account the review is posted as. On the legacy
  // path that is the ambient account, whatever the pinned token says.
  it("expectedGhUser is checked against the account mra posts as, not the pinned token", async () => {
    let calls = 0;
    await runToEnd(coord(legacy({
      getAuthUser: whoAmI as never,
      runMraReview: (async () => { calls += 1; return { ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "" }; }) as never,
    }), { ghToken: "pinned-token", expectedGhUser: "pinned-bot" }));
    assert.equal(calls, 0, "mra would have posted as host-user");
    assert.equal(readReviewClaimState(REF).kind, "none");
  });

  it("a child that posted and then exited non-zero is not retried, and the commit stays reviewed", async () => {
    const gh = github();
    let calls = 0;
    await runToEnd(coord(legacy({
      findMraReviewOnCommit: gh.findMraReviewOnCommit as never,
      runMraReview: (async () => {
        calls += 1;
        gh.post("review-bot");
        return { ok: false, reason: "mra exited with code=1: lost the connection after posting", stdout: "", stderr: "" };
      }) as never,
    })));
    assert.equal(calls, 1, "no second review child");
    assert.equal(gh.reviews.length, 1);
    assert.equal(readReviewClaimState(REF).kind, "finalized");
  });

  it("a child that posted and then timed out keeps the commit reviewed", async () => {
    const gh = github();
    await runToEnd(coord(legacy({
      findMraReviewOnCommit: gh.findMraReviewOnCommit as never,
      runMraReview: (async () => {
        gh.post("review-bot");
        return { ok: false, timedOut: true, reason: "mra timed out after 1200000ms", stdout: "", stderr: "" };
      }) as never,
    })));
    assert.equal(readReviewClaimState(REF).kind, "finalized");
  });

  it("when GitHub has nothing, a failed run retries once and a second failure lets the claim go", async () => {
    let calls = 0;
    await runToEnd(coord(legacy({
      runMraReview: (async () => {
        calls += 1;
        return { ok: false, reason: "mra exited with code=1: boom", stdout: "", stderr: "" };
      }) as never,
    })));
    assert.equal(calls, 2);
    assert.equal(readReviewClaimState(REF).kind, "none");
  });
});

describe("protocol path: a run is found on GitHub by its run id, and by nothing else", () => {
  // An earlier review of the same commit by the same account, a minute old:
  // it says nothing about whether THIS run posted.
  it("a rerun stopped before it posted is released, whatever earlier reviews of the commit exist", async () => {
    const { claimReview, finalizeReview } = await import("../src/gateway/review-claim");
    claimReview(REF);
    finalizeReview(REF, { status: "COMMENTED" });
    const gh = github();
    gh.post("review-bot");
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const c = coord(gw({
      findMraReviewOnCommit: gh.findMraReviewOnCommit as never,
      findReviewByRunId: gh.findReviewByRunId as never,
      runMraReview: ((args: { signal?: AbortSignal }) => new Promise((resolve) => {
        started();
        args.signal?.addEventListener("abort", () => resolve({ ok: false, reason: "aborted (gateway shutdown)", stdout: "", stderr: "" }));
      })) as never,
    }));
    const run = c.rerunInThread({ ...TRIGGER, text: "rerun https://github.com/acme/widgets/pull/7" });
    await startedP;
    c.drainOnShutdown(() => {});
    await run;
    await c.whenRunsSettle();
    assert.equal(readReviewClaimState(REF).kind, "none", "this run posted nothing, so `retry` may run it");
  });

  it("a POST whose answer was lost is found by its marker, and the commit stays reviewed", async () => {
    const gh = github();
    await runToEnd(coord(gw({
      runMraReview: (async () => PROTOCOL_RESULT) as never,
      getPrDiffHunks: async () => undefined,
      createPullRequestReview: gh.createPullRequestReview as never,
      findReviewByRunId: gh.findReviewByRunId as never,
    } as never)));
    assert.equal(gh.reviews.length, 1);
    assert.match(gh.reviews[0].body, /<!-- pmk-review-run: [0-9a-f-]{36} -->$/);
    assert.equal(readReviewClaimState(REF).kind, "finalized");
  });
});

describe("a live run whose POST failed keeps its claim while that POST could still land", () => {
  // GitHub answered and refused the review: it cannot land later, so the
  // claim is released at once and a retry runs.
  for (const status of [422, 403, 429]) {
    it(`a POST GitHub refused with HTTP ${status} releases the claim, and the next trigger runs`, async () => {
      await runToEnd(coord(gw({
        runMraReview: (async () => PROTOCOL_RESULT) as never,
        getPrDiffHunks: async () => undefined,
        createPullRequestReview: async () => { throw new Error(`GitHub review post failed (exit 1, HTTP ${status})`); },
        findReviewByRunId: async () => assert.fail("a refused POST needs no GitHub lookup"),
      } as never)));
      assert.notEqual(readReviewClaimState(REF).kind, "unsettled");
      let calls = 0;
      const c = coord(gw({ runMraReview: (async () => { calls += 1; return PROTOCOL_RESULT; }) as never }));
      await runToEnd(c, { ...TRIGGER, threadTs: "2.3" });
      assert.equal(calls, 1);
    });
  }

  it("a POST that got HTTP 408 or a 5xx could still have landed and keeps its claim", async () => {
    for (const status of [408, 502]) {
      await runToEnd(coord(gw({
        runMraReview: (async () => PROTOCOL_RESULT) as never,
        getPrDiffHunks: async () => undefined,
        createPullRequestReview: async () => { throw new Error(`GitHub review post failed (exit 1, HTTP ${status})`); },
        findReviewByRunId: async () => null,
      } as never)));
      assert.equal(readReviewClaimState(REF).kind, "unsettled", String(status));
      const { reviewClaimKey } = await import("../src/gateway/review-claim");
      fs.rmSync(path.join(tmp, ".pmk", "gateway", "reviews", `${reviewClaimKey(REF)}.json`), { force: true });
    }
  });

  it("GitHub showing nothing right after a timed-out POST does not let a retry run", async () => {
    await runToEnd(coord(gw({
      runMraReview: (async () => PROTOCOL_RESULT) as never,
      getPrDiffHunks: async () => undefined,
      createPullRequestReview: async () => { throw new Error("GitHub review post failed (exit ?, timed out)"); },
      findReviewByRunId: async () => null,
    } as never)));
    assert.equal(readReviewClaimState(REF).kind, "unsettled");
    let calls = 0;
    const c = coord(gw({ runMraReview: (async () => { calls += 1; return PROTOCOL_RESULT; }) as never }));
    await runToEnd(c, { ...TRIGGER, threadTs: "2.2" });
    assert.equal(calls, 0);
  });
});

describe("a run whose outcome nobody could confirm is unconfirmed, not running", () => {
  const unconfirmedRun = async (): Promise<void> => {
    await runToEnd(coord(gw({
      runMraReview: (async () => PROTOCOL_RESULT) as never,
      getPrDiffHunks: async () => undefined,
      createPullRequestReview: async () => { throw new Error("GitHub review post failed (exit ?, timed out)"); },
      findReviewByRunId: async () => undefined,
    } as never)));
  };

  it("a review POST whose outcome GitHub cannot confirm leaves the claim unconfirmed", async () => {
    await unconfirmedRun();
    const state = readReviewClaimState(REF);
    assert.equal(state.kind, "unsettled");
    assert.equal(state.kind === "unsettled" && state.ready, true);
  });

  // Its POST timed out, so it could still land: GitHub's "nothing" is final
  // only once the settle window since posting has passed.
  it("the next trigger asks GitHub again and runs once GitHub holds nothing from that run after the settle window", async () => {
    await unconfirmedRun();
    const { reviewClaimKey, POST_SETTLE_MS } = await import("../src/gateway/review-claim");
    const p = path.join(tmp, ".pmk", "gateway", "reviews", `${reviewClaimKey(REF)}.json`);
    const record = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.equal(record.phase, "posting");
    fs.writeFileSync(p, JSON.stringify({ ...record, postingAt: new Date(Date.now() - POST_SETTLE_MS).toISOString() }));
    const web = new FakeWebClient();
    let calls = 0;
    const config = {
      version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
      escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
      review: { enabled: true, approval: { enabled: false } },
    } as never;
    const c = new ReviewCoordinator({
      web: web as never, config, onLog: () => {}, sleep: async () => {},
      gateway: gw({ runMraReview: (async () => { calls += 1; return { ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "" }; }) as never }),
    });
    await runToEnd(c, { ...TRIGGER, threadTs: "2.2" });
    assert.equal(calls, 1, web.posted.map((p) => p.text).join("\n"));
    assert.equal(readReviewClaimState(REF).kind, "finalized");
  });

  it("the next trigger reports the commit reviewed when GitHub finds that run's review", async () => {
    await unconfirmedRun();
    const web = new FakeWebClient();
    let calls = 0;
    const c = new ReviewCoordinator({
      web: web as never, onLog: () => {}, sleep: async () => {},
      config: {
        version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
        escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
        review: { enabled: true, approval: { enabled: false } },
      } as never,
      gateway: gw({
        findReviewByRunId: (async () => ({ reviewId: 5, state: "COMMENTED" })) as never,
        runMraReview: (async () => { calls += 1; return PROTOCOL_RESULT; }) as never,
      }),
    });
    await runToEnd(c, { ...TRIGGER, threadTs: "2.2" });
    assert.equal(calls, 0);
    assert.equal(readReviewClaimState(REF).kind, "finalized");
    assert.ok(web.posted.some((p) => /完成 review/.test(p.text ?? "")), web.posted.map((p) => p.text).join("\n"));
  });

  it("the next trigger does not run while GitHub still cannot answer, and says why", async () => {
    await unconfirmedRun();
    const web = new FakeWebClient();
    let calls = 0;
    const c = new ReviewCoordinator({
      web: web as never, onLog: () => {}, sleep: async () => {},
      config: {
        version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
        escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
        review: { enabled: true, approval: { enabled: false } },
      } as never,
      gateway: gw({
        findReviewByRunId: (async () => undefined) as never,
        runMraReview: (async () => { calls += 1; return PROTOCOL_RESULT; }) as never,
      }),
    });
    await runToEnd(c, { ...TRIGGER, threadTs: "2.2" });
    assert.equal(calls, 0);
    assert.ok(web.posted.some((p) => /無法向 GitHub 確認/.test(p.text ?? "")), web.posted.map((p) => p.text).join("\n"));
    assert.equal(readReviewClaimState(REF).kind, "unsettled");
  });
});

describe("a claim left by a dead gateway is settled by its run id", () => {
  const HOUR = 60 * 60 * 1000;
  const RERUN = { ...TRIGGER, threadTs: "2.2", text: "rerun https://github.com/acme/widgets/pull/7" };
  const RUN_ID = "0b6f3c1e-2d4a-4e8b-9c7d-1a2b3c4d5e6f";

  /** A claim whose gateway died `ago` ms ago, mid-run; one in posting began posting `postingAgo` ms ago. */
  async function orphanedClaim(path_: "protocol" | "legacy", phase: string, ago: number, postingAgo = ago): Promise<number> {
    const { claimReview, reviewClaimKey } = await import("../src/gateway/review-claim");
    claimReview(REF, { run: { runId: RUN_ID, path: path_, poster: "review-bot" } });
    const p = path.join(tmp, ".pmk", "gateway", "reviews", `${reviewClaimKey(REF)}.json`);
    const claimedAt = Date.now() - ago;
    const record = JSON.parse(fs.readFileSync(p, "utf8"));
    fs.writeFileSync(p, JSON.stringify({
      ...record, phase, ownerPid: 999_999_999, claimedAt: new Date(claimedAt).toISOString(),
      ...(phase === "posting" ? { postingAt: new Date(Date.now() - postingAgo).toISOString() } : {}),
    }));
    return claimedAt;
  }

  function reviewer(over: Partial<ReviewGateway> = {}) {
    const web = new FakeWebClient();
    let calls = 0;
    const config = {
      version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
      escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
      review: { enabled: true, approval: { enabled: false } },
    } as never;
    const c = new ReviewCoordinator({
      web: web as never, config, onLog: () => {}, sleep: async () => {},
      gateway: gw({ runMraReview: (async () => { calls += 1; return { ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "" }; }) as never, ...over }),
    });
    return { c, web, calls: () => calls };
  }

  // Only the gateway posts on the protocol path; with it gone, GitHub's
  // answer is final at once and there is nothing to wait out.
  it("a trigger right after a crash finds the protocol review the dead gateway posted", async () => {
    await orphanedClaim("protocol", "posting", 60_000);
    const gh = github();
    gh.post("another-account", `Summary\n\n<!-- pmk-review-run: ${RUN_ID} -->`);
    const { c, calls } = reviewer({ findReviewByRunId: gh.findReviewByRunId as never });
    await runToEnd(c);
    assert.equal(calls(), 0);
    assert.equal(readReviewClaimState(REF).kind, "finalized");
  });

  it("a forced rerun of an interrupted legacy run that had posted does not review again", async () => {
    const claimedAt = await orphanedClaim("legacy", "child-started", HOUR);
    const gh = github();
    gh.reviews.push({ actor: "review-bot", commitId: REF.headSha, at: claimedAt + 5 * 60 * 1000, body: "" });
    const { c, web, calls } = reviewer({ findMraReviewOnCommit: gh.findMraReviewOnCommit as never });
    await c.rerunInThread(RERUN);
    await c.whenRunsSettle();
    assert.equal(calls(), 0, "no second review child");
    assert.equal(readReviewClaimState(REF).kind, "finalized");
    assert.equal(gh.asked[0]?.actor, "review-bot");
    assert.ok(gh.asked[0].since <= claimedAt, "asked from the interrupted run's start");
    assert.ok(web.posted.some((p) => /完成 review/.test(p.text ?? "")), web.posted.map((p) => p.text).join("\n"));
  });

  it("a forced rerun does not run when GitHub cannot say whether the interrupted run posted", async () => {
    await orphanedClaim("legacy", "child-started", HOUR);
    const { c, calls } = reviewer({ findMraReviewOnCommit: async () => undefined });
    await c.rerunInThread(RERUN);
    await c.whenRunsSettle();
    assert.equal(calls(), 0);
    assert.equal(readReviewClaimState(REF).kind, "unsettled");
  });

  it("a forced rerun takes over when GitHub holds nothing from the interrupted run", async () => {
    await orphanedClaim("legacy", "child-started", HOUR);
    const { c, calls } = reviewer();
    await c.rerunInThread(RERUN);
    await c.whenRunsSettle();
    assert.equal(calls(), 1);
    assert.equal(readReviewClaimState(REF).kind, "finalized");
  });

  it("a recent legacy interruption waits: its orphaned mra could still post", async () => {
    await orphanedClaim("legacy", "child-started", 60_000);
    let asked = 0;
    const { c, web, calls } = reviewer({ findMraReviewOnCommit: (async () => { asked += 1; return null; }) as never });
    await c.rerunInThread(RERUN);
    await c.whenRunsSettle();
    assert.equal(calls(), 0);
    assert.equal(asked, 0);
    assert.ok(web.posted.some((p) => /20 分鐘/.test(p.text ?? "")), web.posted.map((p) => p.text).join("\n"));
  });
  // The dead gateway's POST may still be on its way to GitHub: one read that
  // misses it proves nothing until no request it opened could still land.
  it("a run that died while posting, with nothing on GitHub yet, blocks a trigger and says until when", async () => {
    await orphanedClaim("protocol", "posting", 2 * 60_000, 60_000);
    let asked = 0;
    const { c, web, calls } = reviewer({ findReviewByRunId: (async () => { asked += 1; return null; }) as never });
    await runToEnd(c);
    assert.equal(asked, 1);
    assert.equal(calls(), 0, "no second review while the first POST may land");
    assert.equal(readReviewClaimState(REF).kind, "unsettled");
    assert.ok(web.posted.some((p) => /還在途中/.test(p.text ?? "") && /\d{2}:\d{2}/.test(p.text ?? "")), web.posted.map((p) => p.text).join("\n"));
  });

  it("a run that died while posting longer ago than the settle window is released on none", async () => {
    await orphanedClaim("protocol", "posting", HOUR, 11 * 60_000);
    const { c, calls } = reviewer();
    await runToEnd(c);
    assert.equal(calls(), 1);
    assert.equal(readReviewClaimState(REF).kind, "finalized");
  });

  // A claim cut short by a crash mid-write lost its run id: nothing can ask
  // GitHub about it, so only an admin's rerun may run the commit again.
  async function unreadableClaim(): Promise<void> {
    const { claimReview, reviewClaimKey } = await import("../src/gateway/review-claim");
    claimReview(REF, { run: { runId: RUN_ID, path: "protocol" } });
    fs.writeFileSync(path.join(tmp, ".pmk", "gateway", "reviews", `${reviewClaimKey(REF)}.json`), '{"key":"acme__wid');
  }

  it("a trigger on a commit whose claim is unreadable does not run, and names rerun as the way past it", async () => {
    await unreadableClaim();
    const { c, web, calls } = reviewer();
    await runToEnd(c);
    assert.equal(calls(), 0);
    assert.equal(readReviewClaimState(REF).kind, "unreadable");
    assert.ok(
      web.posted.some((p) => /無法得知/.test(p.text ?? "") && /rerun https:\/\/github.com\/acme\/widgets\/pull\/7/.test(p.text ?? "")),
      web.posted.map((p) => p.text).join("\n"),
    );
  });

  it("an admin rerun overrides an unreadable claim", async () => {
    await unreadableClaim();
    const { c, calls } = reviewer();
    await c.rerunInThread(RERUN);
    await c.whenRunsSettle();
    assert.equal(calls(), 1);
    assert.equal(readReviewClaimState(REF).kind, "finalized");
  });
});
