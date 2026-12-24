import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildReviewMraArgs,
  runMraReviewWithRetry,
  MRA_RETRY_BACKOFF_MS,
  MRA_PROVIDER_BACKOFF_MS,
  postProtocolV1Review,
  reviewRanOutOfTime,
} from "../src/gateway/slack/review-backend";
import type { MraReviewResult } from "../src/adapters/mra";

const okRes = (over: Partial<MraReviewResult> = {}): MraReviewResult => ({
  ok: true,
  status: "COMMENT",
  stdout: "",
  stderr: "",
  ...over,
});
const failRes = (over: Partial<MraReviewResult> = {}): MraReviewResult => ({
  ok: false,
  reason: "exited with code=1",
  stdout: "",
  stderr: "boom",
  ...over,
});
const noopBackoff = async () => {};
const RUN_ID = "0b6f3c1e-2d4a-4e8b-9c7d-1a2b3c4d5e6f";
const liveSignal = { aborted: false } as AbortSignal;
const abortedSignal = { aborted: true } as AbortSignal;
const retryOpts = (signal: AbortSignal) => ({
  onProgress: () => {},
  onLog: () => {},
  backoff: noopBackoff,
  signal,
  label: "review o/r#1",
});

describe("buildReviewMraArgs", () => {
  it("maps params into the mra review args (baseRef from prep, sha/baseSha from head)", () => {
    const signal = liveSignal;
    const args = buildReviewMraArgs({
      reviewWorkspace: "/ws",
      project: "proj",
      pr: 7,
      strategy: "standard",
      providerMode: "codex",
      path: "protocol",
      head: { sha: "abc", baseSha: "base", title: "T", body: "B", updatedAt: "u" },
      baseRef: "release/x",
      signal,
    });
    assert.equal(args.workspace, "/ws");
    assert.equal(args.cwd, "/ws");
    assert.equal(args.project, "proj");
    assert.equal(args.pr, 7);
    assert.equal(args.strategy, "standard");
    assert.equal(args.providerMode, "codex");
    assert.equal(args.expectedHeadSha, "abc");
    assert.equal(args.baseRef, "release/x");
    assert.equal(args.baseSha, "base");
    assert.deepEqual(args.prContext, { title: "T", body: "B", updatedAt: "u" });
    assert.equal(args.signal, signal);
  });
});

describe("runMraReviewWithRetry", () => {
  const gw = (results: MraReviewResult[]) => {
    let i = 0;
    const calls: unknown[] = [];
    return {
      calls,
      gateway: {
        runMraReview: async (a: unknown) => {
          calls.push(a);
          return results[Math.min(i++, results.length - 1)];
        },
      },
    };
  };

  it("does not retry a clean first result", async () => {
    const { gateway, calls } = gw([okRes()]);
    const { res, retried } = await runMraReviewWithRetry(gateway, {} as never, retryOpts(liveSignal));
    assert.equal(calls.length, 1);
    assert.equal(retried, false);
    assert.equal(res.ok, true);
  });

  it("retries once on a transient failure and recovers", async () => {
    const { gateway, calls } = gw([failRes(), okRes()]);
    const { res, retried } = await runMraReviewWithRetry(gateway, {} as never, retryOpts(liveSignal));
    assert.equal(calls.length, 2);
    assert.equal(retried, true);
    assert.equal(res.ok, true);
  });

  it("retries once on REVIEW_INCOMPLETE (exit-0) and recovers", async () => {
    const { gateway, calls } = gw([okRes({ incomplete: true }), okRes()]);
    const { res, retried } = await runMraReviewWithRetry(gateway, {} as never, retryOpts(liveSignal));
    assert.equal(calls.length, 2);
    assert.equal(retried, true);
    assert.equal(res.incomplete, undefined);
  });

  it("returns the still-failing result after a retry", async () => {
    const { gateway, calls } = gw([failRes(), failRes({ reason: "still bad" })]);
    const { res, retried } = await runMraReviewWithRetry(gateway, {} as never, retryOpts(liveSignal));
    assert.equal(calls.length, 2);
    assert.equal(retried, true);
    assert.equal(res.ok, false);
  });

  it("does not retry when the signal is already aborted (shutdown drain)", async () => {
    const { gateway, calls } = gw([failRes(), okRes()]);
    const { retried } = await runMraReviewWithRetry(gateway, {} as never, retryOpts(abortedSignal));
    assert.equal(calls.length, 1);
    assert.equal(retried, false);
  });
});

describe("runMraReviewWithRetry backoff by failure code", () => {
  const waits = async (first: Partial<MraReviewResult>) => {
    const seen: number[] = [];
    let i = 0;
    const results = [failRes(first), okRes()];
    await runMraReviewWithRetry(
      { runMraReview: async () => results[Math.min(i++, 1)] },
      {} as never,
      { ...retryOpts(liveSignal), backoff: async (ms: number) => { seen.push(ms); } },
    );
    return seen;
  };

  it("waits a minute after the provider rate-limited the review", async () => {
    assert.deepEqual(await waits({ failureCode: "provider_unavailable" }), [MRA_PROVIDER_BACKOFF_MS]);
    assert.ok(MRA_PROVIDER_BACKOFF_MS >= 60_000);
  });

  it("keeps the short wait for other failures", async () => {
    assert.deepEqual(await waits({}), [MRA_RETRY_BACKOFF_MS]);
  });
});

describe("runMraReviewWithRetry when another provider takes over", () => {
  const run = async (first: Partial<MraReviewResult>, anotherProviderTakesOver: boolean) => {
    const results = [failRes(first), okRes()];
    const logs: string[] = [];
    let calls = 0;
    const out = await runMraReviewWithRetry(
      { runMraReview: async () => results[Math.min(calls++, 1)] },
      {} as never,
      { ...retryOpts(liveSignal), onLog: (m: string) => { logs.push(m); }, anotherProviderTakesOver },
    );
    return { ...out, calls, logs };
  };

  it("does not run the unavailable provider a second time", async () => {
    const { res, retried, calls, logs } = await run({ failureCode: "provider_unavailable" }, true);
    assert.equal(calls, 1);
    assert.equal(retried, false);
    assert.equal(res.failureCode, "provider_unavailable");
    assert.ok(logs.some((l) => l.includes("不重試")), logs.join("\n"));
  });

  it("still retries the same provider when nothing takes over", async () => {
    const { retried, calls } = await run({ failureCode: "provider_unavailable" }, false);
    assert.equal(calls, 2);
    assert.equal(retried, true);
  });

  it("still retries a failure that is not the provider being unavailable", async () => {
    const { retried, calls } = await run({}, true);
    assert.equal(calls, 2);
    assert.equal(retried, true);
  });
});

describe("runMraReviewWithRetry and timeouts", () => {
  it("does not run a second full review after the first one timed out", async () => {
    let calls = 0;
    const gateway = { runMraReview: async () => { calls++; return failRes({ timedOut: true, reason: "mra timed out after 1200000ms" }); } } as never;
    const { res, retried } = await runMraReviewWithRetry(gateway, {} as never, {
      onProgress: () => {}, onLog: () => {}, backoff: async () => {}, signal: new AbortController().signal, label: "review o/r#1",
    });
    assert.equal(calls, 1);
    assert.equal(retried, false);
    assert.equal(res.ok, false);
  });
});

describe("reviewRanOutOfTime", () => {
  it("is true when the gateway stopped the run at its limit", () => {
    assert.equal(reviewRanOutOfTime(failRes({ timedOut: true, reason: "mra timed out after 1200000ms" })), true);
  });
  it("is false when mra's own failure text says that something timed out", () => {
    assert.equal(reviewRanOutOfTime(failRes({ reason: "mra exited with code=1: provider request timed out after 10s" })), false);
  });
  it("is true when mra says the run used its whole allowance", () => {
    assert.equal(reviewRanOutOfTime(failRes({ retryable: false, failureCode: "out_of_time", reason: "codex ran out of time" })), true);
  });
  it("is false for any other failure, and for a review that finished", () => {
    assert.equal(reviewRanOutOfTime(failRes()), false);
    assert.equal(reviewRanOutOfTime(failRes({ retryable: false, failureCode: "input_too_large" })), false);
    assert.equal(reviewRanOutOfTime(okRes()), false);
  });
});

describe("postProtocolV1Review", () => {
  const makeConfig = (reviewOver: Record<string, unknown> = {}, blocklist: string[] = []) =>
    ({
      version: 1,
      admins: [],
      blocklist,
      audience: {},
      escalation: {},
      slack: {},
      github: {},
      review: { enabled: true, expectedGhUser: "bot", ...reviewOver },
    }) as never;

  const ref = { owner: "o", repo: "r", number: 3, url: "https://x/3" } as never;

  const gw = (over: Record<string, unknown> = {}) => ({
    getAuthUser: async () => "bot",
    getPrHead: async () => ({ sha: "HEAD", baseRef: "main" }),
    createPullRequestReview: async (a: { event: string }) => ({
      reviewId: 1,
      state: a.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED",
      commitId: "HEAD",
      actor: "bot",
    }),
    ...over,
  }) as never;

  it("skips (policy-revoked) when review has been disabled", async () => {
    const r = await postProtocolV1Review(gw(), {
      config: makeConfig({ enabled: false }),
      slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes(),
    });
    assert.deepEqual(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "policy-revoked");
  });

  it("skips (policy-revoked) when the actor is on the blocklist", async () => {
    const r = await postProtocolV1Review(gw(), {
      config: makeConfig({}, ["U1"]),
      slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes(),
    });
    assert.equal(r.ok, false);
  });

  it("skips (policy-revoked) when the repo left the allowlist", async () => {
    const r = await postProtocolV1Review(gw(), {
      config: makeConfig({ repoAllowlist: ["other/repo"] }),
      slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes(),
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "policy-revoked");
  });

  it("skips (gh-actor-revoked) when the posting identity changed", async () => {
    const r = await postProtocolV1Review(gw({ getAuthUser: async () => "someone-else" }), {
      config: makeConfig(),
      slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes(),
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "gh-actor-revoked");
  });

  it("skips (review-head-changed) when the head moved during analysis", async () => {
    const r = await postProtocolV1Review(gw({ getPrHead: async () => ({ sha: "NEWHEAD" }) }), {
      config: makeConfig(),
      slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes(),
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "review-head-changed");
  });

  it("posts a COMMENT review and returns the GitHub state on success", async () => {
    let posted: { event: string } | undefined;
    const r = await postProtocolV1Review(
      gw({ createPullRequestReview: async (a: { event: string }) => { posted = a; return { reviewId: 1, state: "COMMENTED", commitId: "HEAD", actor: "bot" }; } }),
      { config: makeConfig(), slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes({ status: "COMMENT" }) },
    );
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.status, "COMMENTED");
    assert.equal(posted?.event, "COMMENT");
  });

  it("ends the review body with the run's hidden marker", async () => {
    let posted: { body: string } | undefined;
    await postProtocolV1Review(
      gw({ createPullRequestReview: async (a: { body: string }) => { posted = a; return { reviewId: 1, state: "COMMENTED", commitId: "HEAD", actor: "bot" }; } }),
      { config: makeConfig(), slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes({ status: "COMMENT", summary: "Clean." }) },
    );
    assert.ok(posted!.body.endsWith(`\n\n<!-- pmk-review-run: ${RUN_ID} -->`), posted!.body);
  });

  it("adds no label legend to a review that has no findings", async () => {
    let posted: { body: string } | undefined;
    await postProtocolV1Review(
      gw({ createPullRequestReview: async (a: { body: string }) => { posted = a; return { reviewId: 1, state: "COMMENTED", commitId: "HEAD", actor: "bot" }; } }),
      { config: makeConfig(), slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes({ status: "COMMENT", summary: "Clean.", findings: [] }) },
    );
    assert.match(posted!.body, /^Clean\./);
    assert.doesNotMatch(posted!.body, /non-blocking/);
  });

  it("maps a CHANGES_REQUESTED result to a REQUEST_CHANGES event", async () => {
    let posted: { event: string } | undefined;
    const r = await postProtocolV1Review(
      gw({ createPullRequestReview: async (a: { event: string }) => { posted = a; return { reviewId: 1, state: "CHANGES_REQUESTED", commitId: "HEAD", actor: "bot" }; } }),
      { config: makeConfig(), slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID, res: okRes({ status: "CHANGES_REQUESTED" }) },
    );
    assert.equal(r.ok, true);
    assert.equal(posted?.event, "REQUEST_CHANGES");
  });

  describe("a POST that failed on our side", () => {
    const failingPost = { createPullRequestReview: async () => { throw new Error("GitHub review post failed (exit ?, timed out)"); } };
    const params = () => ({
      config: makeConfig(), slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID,
      res: okRes({ status: "CHANGES_REQUESTED", artifactSha256: "b".repeat(64) }),
    });

    it("counts as posted when GitHub holds a review carrying this run's marker", async () => {
      let asked: Record<string, unknown> | undefined;
      const r = await postProtocolV1Review(gw({
        ...failingPost,
        findReviewByRunId: async (a: Record<string, unknown>) => { asked = a; return { reviewId: 7, state: "CHANGES_REQUESTED" }; },
      }), params());
      assert.deepEqual(r, { ok: true, status: "CHANGES_REQUESTED", recovered: true });
      assert.deepEqual({ slug: asked?.slug, pr: asked?.pr, runId: asked?.runId }, { slug: "o/r", pr: 3, runId: RUN_ID });
    });

    it("still fails when GitHub does not have it", async () => {
      await assert.rejects(
        postProtocolV1Review(gw({ ...failingPost, findReviewByRunId: async () => null }), params()),
        /timed out/,
      );
    });

    // A released claim would let a retry post a second review if the first one landed.
    it("is unconfirmed, not failed, when the lookup itself cannot answer", async () => {
      for (const findReviewByRunId of [async () => undefined, async () => { throw new Error("lookup down"); }]) {
        const r = await postProtocolV1Review(gw({ ...failingPost, findReviewByRunId }), params());
        assert.equal(r.ok, false);
        assert.equal(!r.ok && r.reason, "post-unconfirmed");
        assert.match(!r.ok ? r.message : "", /timed out/);
      }
    });
  });

  describe("findings whose line is not part of the diff", () => {
    const findings = [
      { path: "a.ts", line: 12, body: "inside the hunk", severity: "HIGH" },
      { path: "a.ts", line: 90, body: "outside the hunk", severity: "MEDIUM" },
      { path: "gone.ts", line: 3, body: "file not in the diff", severity: "LOW" },
    ];
    const post = async (over: Record<string, unknown>) => {
      let sent: { body: string; comments: Array<{ path: string; line: number }> } | undefined;
      const r = await postProtocolV1Review(gw({
        createPullRequestReview: async (a: never) => { sent = a; return { reviewId: 1, state: "CHANGES_REQUESTED", commitId: "HEAD", actor: "bot" }; },
        ...over,
      }), {
        config: makeConfig(), slug: "o/r", ref, headSha: "HEAD", reactorUserId: "U1", runId: RUN_ID,
        res: okRes({ status: "CHANGES_REQUESTED", artifactSha256: "b".repeat(64), summary: "Summary.", findings }),
      });
      return { r, sent: sent! };
    };

    it("stay in the review as text instead of sinking the whole post", async () => {
      const { r, sent } = await post({ getPrDiffHunks: async () => [{ file: "a.ts", start: 10, end: 20 }] });
      assert.equal(r.ok, true);
      assert.deepEqual(sent.comments.map((c) => `${c.path}:${c.line}`), ["a.ts:12"]);
      assert.match(sent.body, /^Summary\./);
      assert.match(sent.body, /`a\.ts:90` \[MEDIUM\] suggestion \(non-blocking\): outside the hunk/);
      assert.match(sent.body, /`gone\.ts:3` \[LOW\] nitpick \(non-blocking\): file not in the diff/);
      assert.match(sent.body, new RegExp(`MRA artifact: ${"b".repeat(64)}`), "the artifact digest must stay findable");
    });

    it("explain the labels once in the review body", async () => {
      const { sent } = await post({ getPrDiffHunks: async () => [{ file: "a.ts", start: 10, end: 20 }] });
      assert.equal(sent.body.match(/blocking 必須處理；non-blocking 由作者決定/g)?.length, 1);
    });

    it("are posted unchanged when the diff cannot be read", async () => {
      const { sent } = await post({ getPrDiffHunks: async () => undefined });
      assert.equal(sent.comments.length, 3);
      assert.doesNotMatch(sent.body, /outside the hunk/);
    });
  });
});


describe("runMraReviewWithRetry and failures marked not retryable", () => {
  it("runs once when mra says a retry cannot help", async () => {
    let calls = 0;
    const gateway = { runMraReview: async () => { calls++; return failRes({ reason: "diff 太大", retryable: false }); } } as never;
    const { retried } = await runMraReviewWithRetry(gateway, {} as never, {
      onProgress: () => {}, onLog: () => {}, backoff: async () => {}, signal: new AbortController().signal, label: "review o/r#1",
    });
    assert.equal(calls, 1);
    assert.equal(retried, false);
  });
});
