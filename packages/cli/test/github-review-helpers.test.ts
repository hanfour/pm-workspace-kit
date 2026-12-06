// packages/cli/test/github-review-helpers.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  approvalProtectionReady,
  buildGhArgs_createPullRequestApproval,
  buildGhArgs_getApprovalProtection,
  buildGhArgs_getBranchRules,
  buildGhArgs_getPrHead,
  buildGhArgs_getReviewGate,
  buildGhArgs_hasPullRequestApproval,
  buildGhArgs_getAuthUser,
  createPullRequestApproval,
  createPullRequestReview,
  ghRequestRefused,
  reviewGateStatus,
} from "../src/adapters/github";

describe("github review helper argv", () => {
  it("getAuthUser argv", () => {
    assert.deepEqual(buildGhArgs_getAuthUser(), ["api", "user", "--jq", ".login"]);
  });
  it("getPrHead argv", () => {
    assert.deepEqual(buildGhArgs_getPrHead("o/r", 12), [
      "api", "repos/o/r/pulls/12", "--jq", "{sha:.head.sha,base:.base.ref,baseSha:.base.sha,title:.title,body:.body,updatedAt:.updated_at}",
    ]);
  });
  it("builds a SHA-bound APPROVE request", () => {
    assert.deepEqual(buildGhArgs_createPullRequestApproval({ slug: "o/r", pr: 12, commitId: "abc", body: "artifact d" }), [
      "api", "--method", "POST", "repos/o/r/pulls/12/reviews",
      "-f", "event=APPROVE", "-f", "commit_id=abc", "-f", "body=artifact d",
    ]);
  });
  it("builds a commit, artifact, and actor-bound reconciliation query", () => {
    const args = buildGhArgs_hasPullRequestApproval({ slug: "o/r", pr: 12, commitId: "a".repeat(40), artifactSha256: "b".repeat(64), actor: "pmk-bot" });
    assert.match(args.at(-1)!, /commit_id.*user\.login.*contains/);
  });
  it("requires both stale-review protection controls", async () => {
    assert.deepEqual(buildGhArgs_getApprovalProtection("o/r", "main"), [
      "api", "repos/o/r/branches/main/protection", "--jq",
      "{dismissStale:.required_pull_request_reviews.dismiss_stale_reviews,requireLastPush:.required_pull_request_reviews.require_last_push_approval}",
    ]);
    const ready = await approvalProtectionReady({ slug: "o/r", branch: "main", token: "secret" }, {
      findBinary: () => "gh",
      exec: async (_file, _args, opts) => {
        assert.equal(opts.env?.GH_TOKEN, "secret");
        return { stdout: JSON.stringify({ dismissStale: true, requireLastPush: true }) };
      },
    });
    assert.equal(ready, true);
  });
  it("branch-rules argv extracts pull_request rule controls", () => {
    assert.deepEqual(buildGhArgs_getBranchRules("o/r", "main"), [
      "api", "repos/o/r/rules/branches/main", "--jq",
      '[.[] | select(.type == "pull_request") | {dismissStale: .parameters.dismiss_stale_reviews_on_push, requireLastPush: .parameters.require_last_push_approval}]',
    ]);
  });

  it("approvalProtectionReady passes on a satisfying RULESET without touching the admin endpoint (#90)", async () => {
    const endpoints: string[] = [];
    const ready = await approvalProtectionReady({ slug: "o/r", branch: "main", token: "secret" }, {
      findBinary: () => "gh",
      exec: async (_file, args, opts) => {
        endpoints.push(args[1] ?? "");
        assert.equal(opts.env?.GH_TOKEN, "secret");
        return { stdout: JSON.stringify([{ dismissStale: true, requireLastPush: true }]) };
      },
    });
    assert.equal(ready, true);
    assert.deepEqual(endpoints, ["repos/o/r/rules/branches/main"], "rulesets are read-accessible — must be tried first, alone");
  });

  it("approvalProtectionReady falls back to classic protection when no ruleset applies", async () => {
    const endpoints: string[] = [];
    const ready = await approvalProtectionReady({ slug: "o/r", branch: "main", token: "secret" }, {
      findBinary: () => "gh",
      exec: async (_file, args) => {
        endpoints.push(args[1] ?? "");
        if (args[1]?.includes("/rules/")) return { stdout: "[]" };
        return { stdout: JSON.stringify({ dismissStale: true, requireLastPush: true }) };
      },
    });
    assert.equal(ready, true);
    assert.deepEqual(endpoints, ["repos/o/r/rules/branches/main", "repos/o/r/branches/main/protection"]);
  });

  it("approvalProtectionReady is false when rules are empty and classic protection is unreadable (read-only token)", async () => {
    const ready = await approvalProtectionReady({ slug: "o/r", branch: "main", token: "secret" }, {
      findBinary: () => "gh",
      exec: async (_file, args) => {
        if (args[1]?.includes("/rules/")) return { stdout: "[]" };
        throw new Error("HTTP 404"); // admin-only endpoint, read-only token
      },
    });
    assert.equal(ready, false);
  });

  it("approvalProtectionReady is false when the ruleset lacks one of the two controls", async () => {
    const ready = await approvalProtectionReady({ slug: "o/r", branch: "main", token: "secret" }, {
      findBinary: () => "gh",
      exec: async (_file, args) => {
        if (args[1]?.includes("/rules/")) return { stdout: JSON.stringify([{ dismissStale: true, requireLastPush: false }]) };
        throw new Error("HTTP 404");
      },
    });
    assert.equal(ready, false);
  });

  it("accepts only a matching GitHub APPROVED response", async () => {
    const result = await createPullRequestApproval({ slug: "o/r", pr: 12, commitId: "abc", body: "artifact", token: "secret" }, {
      findBinary: () => "gh",
      exec: async () => ({ stdout: JSON.stringify({ id: 9, state: "APPROVED", commit_id: "abc", user: { login: "bot" } }) }),
    });
    assert.deepEqual(result, { reviewId: 9, state: "APPROVED", commitId: "abc", actor: "bot", htmlUrl: undefined });
  });
  it("posts inline findings from a private JSON input file", async () => {
    let argv: string[] = [];
    const result = await createPullRequestReview({
      slug: "o/r", pr: 12, commitId: "abc", event: "REQUEST_CHANGES", body: "summary",
      comments: [{ path: "src/a.ts", line: 7, severity: "HIGH", body: "fix it" }], token: "secret",
    }, {
      findBinary: () => "gh",
      exec: async (_file, args, opts) => {
        argv = args;
        assert.equal(opts.env?.GH_TOKEN, "secret");
        const input = args.at(-1)!;
        const payload = JSON.parse((await import("node:fs")).readFileSync(input, "utf8"));
        assert.equal(payload.commit_id, "abc");
        assert.equal(payload.event, "REQUEST_CHANGES");
        assert.deepEqual(payload.comments, [{ path: "src/a.ts", line: 7, side: "RIGHT", body: "[HIGH] issue (blocking): fix it" }]);
        return { stdout: JSON.stringify({ id: 10, state: "CHANGES_REQUESTED", commit_id: "abc" }) };
      },
    });
    assert.deepEqual(argv.slice(0, 4), ["api", "--method", "POST", "repos/o/r/pulls/12/reviews"]);
    assert.equal(result.state, "CHANGES_REQUESTED");
  });

  describe("through a real gh process", () => {
    const fakeGh = (script: string): string => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-fake-gh-"));
      const gh = path.join(dir, "gh");
      fs.writeFileSync(gh, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return gh;
    };
    const post = (gh: string) => createPullRequestReview(
      { slug: "o/r", pr: 12, commitId: "abc", event: "COMMENT", body: "summary", comments: [] },
      { findBinary: () => gh },
    );

    it("returns the review gh printed", async () => {
      const result = await post(fakeGh(`echo '{"id":10,"state":"COMMENTED","commit_id":"abc"}'`));
      assert.equal(result.reviewId, 10);
    });

    it("a refusal names its exit code and HTTP status, and reads as refused", async () => {
      const err = await post(fakeGh(`echo 'gh: Validation Failed (HTTP 422)' >&2\nexit 1`)).then(() => undefined, (e: unknown) => e);
      assert.ok(err instanceof Error);
      assert.equal(err.message, "GitHub review post failed (exit 1, HTTP 422)");
      assert.equal(ghRequestRefused(err), true);
    });
  });
});

describe("reviewGateStatus (three-state review-gate probe)", () => {
  const okExec = (stdout: string) => async () => ({ stdout, stderr: "" });
  const deps = (stdout: string) => ({ exec: okExec(stdout), findBinary: () => "/usr/bin/gh" });

  it("gated: a pull_request rule requiring >=1 review → true", async () => {
    assert.equal(await reviewGateStatus({ slug: "o/r", branch: "main" }, deps("[1]") as never), true);
    assert.equal(await reviewGateStatus({ slug: "o/r", branch: "main" }, deps("[3]") as never), true);
  });

  it("ungated: empty ruleset → false", async () => {
    assert.equal(await reviewGateStatus({ slug: "o/r", branch: "main" }, deps("[]") as never), false);
  });

  it("ungated: a rule with count 0 or absent (null) → false", async () => {
    assert.equal(await reviewGateStatus({ slug: "o/r", branch: "main" }, deps("[0]") as never), false);
    assert.equal(await reviewGateStatus({ slug: "o/r", branch: "main" }, deps("[null]") as never), false);
  });

  it("unknown: an exec that throws → undefined (caller must fail closed)", async () => {
    const throwing = { exec: async () => { throw new Error("404"); }, findBinary: () => "/usr/bin/gh" };
    assert.equal(await reviewGateStatus({ slug: "o/r", branch: "main" }, throwing as never), undefined);
  });

  it("unknown: no gh binary → undefined", async () => {
    assert.equal(await reviewGateStatus({ slug: "o/r", branch: "main" }, { findBinary: () => undefined } as never), undefined);
  });

  /** gh exits 1 on a 404; the body lands on stdout and a summary on stderr. */
  const ghFailure = (stderr: string, stdout = "") => ({
    exec: async () => {
      throw Object.assign(new Error("Command failed"), { stderr, stdout });
    },
    findBinary: () => "/usr/bin/gh",
  });

  // A branch with no ruleset 404s instead of returning []. Both express the
  // same fact — no pull_request rule — so both mean "ungated".
  it("ungated: the Rules API 404s (branch has no ruleset) → false", async () => {
    const deps404 = ghFailure(
      "gh: Not Found (HTTP 404)",
      '{"message":"Not Found","documentation_url":"https://docs.github.com/rest/repos/rules","status":"404"}',
    );
    assert.equal(await reviewGateStatus({ slug: "o/r", branch: "main" }, deps404 as never), false);
  });

  // Load-bearing: "cannot see the protection" must never read as "there is no
  // protection". Only a literal 404 may downgrade to ungated.
  it("unknown: auth/transport failures stay undefined, never false", async () => {
    for (const stderr of [
      "gh: Bad credentials (HTTP 401)",
      "gh: Resource not accessible by integration (HTTP 403)",
      "gh: Internal Server Error (HTTP 500)",
      "error connecting to api.github.com",
    ]) {
      assert.equal(
        await reviewGateStatus({ slug: "o/r", branch: "main" }, ghFailure(stderr) as never),
        undefined,
        stderr,
      );
    }
  });

  it("buildGhArgs_getReviewGate targets the Rules API and extracts the review count", () => {
    const args = buildGhArgs_getReviewGate("o/r", "main");
    assert.deepEqual(args.slice(0, 2), ["api", "repos/o/r/rules/branches/main"]);
    assert.ok(args.join(" ").includes("required_approving_review_count"));
    assert.ok(args.join(" ").includes("pull_request"));
  });
});

describe("describeGhFailure", () => {
  it("names the exit code, a timeout and the HTTP status, and nothing else from stderr", async () => {
    const { describeGhFailure } = await import("../src/adapters/github");
    assert.equal(describeGhFailure({ code: 1, stderr: "gh: Validation Failed (HTTP 422)\nline must be part of the diff token=abc" }), "exit 1, HTTP 422");
    assert.equal(describeGhFailure({ code: null, killed: true, signal: "SIGTERM", stderr: "" }), "exit ?, timed out");
    assert.equal(describeGhFailure(new Error("spawn ENOENT")), "exit ?");
  });
});

describe("findReviewByRunId", () => {
  const RUN_ID = "0b6f3c1e-2d4a-4e8b-9c7d-1a2b3c4d5e6f";
  const args = { slug: "o/r", pr: 12, runId: RUN_ID };
  const deps = (stdout: string | Error) => ({
    findBinary: () => "/usr/bin/gh",
    exec: async () => { if (stdout instanceof Error) throw stdout; return { stdout }; },
  });

  it("returns null when GitHub has none, undefined when it cannot tell", async () => {
    const { findReviewByRunId } = await import("../src/adapters/github");
    assert.deepEqual(await findReviewByRunId(args, deps("9 CHANGES_REQUESTED\n")), { reviewId: 9, state: "CHANGES_REQUESTED" });
    assert.equal(await findReviewByRunId(args, deps("")), null);
    assert.equal(await findReviewByRunId(args, deps(new Error("gh down"))), undefined);
    assert.equal(await findReviewByRunId({ ...args, runId: "not-a-uuid" }, deps("5 COMMENTED\n")), undefined);
  });

  it("reads every page of the PR's reviews", async () => {
    const { buildGhArgs_findReviewByRunId } = await import("../src/adapters/github");
    const argv = buildGhArgs_findReviewByRunId(args);
    assert.ok(argv.includes("--paginate"));
    assert.ok(argv.includes("repos/o/r/pulls/12/reviews"));
  });
});

describe("getPrDiffHunks", () => {
  it("parses one range per hunk on the new-file side", async () => {
    const { getPrDiffHunks } = await import("../src/adapters/github");
    const stdout = [
      JSON.stringify({ file: "a.ts", start: 10, end: 20 }),
      JSON.stringify({ file: "b.ts", start: 1, end: 1 }),
    ].join("\n");
    const hunks = await getPrDiffHunks({ slug: "o/r", pr: 3 }, { findBinary: () => "/usr/bin/gh", exec: async () => ({ stdout }) });
    assert.deepEqual(hunks, [{ file: "a.ts", start: 10, end: 20 }, { file: "b.ts", start: 1, end: 1 }]);
  });

  it("answers undefined, never an empty list, when the diff cannot be read", async () => {
    const { getPrDiffHunks } = await import("../src/adapters/github");
    const failing = { findBinary: () => "/usr/bin/gh", exec: async () => { throw new Error("gh down"); } };
    assert.equal(await getPrDiffHunks({ slug: "o/r", pr: 3 }, failing), undefined);
    assert.equal(await getPrDiffHunks({ slug: "o/r", pr: 3 }, { findBinary: () => "/usr/bin/gh", exec: async () => ({ stdout: "not json" }) }), undefined);
  });
});

// The filters above are jq programs built inside TypeScript strings, where one
// wrong backslash yields a program that does not compile. A fake `exec` cannot
// see that, so these run the real program through the real jq.
describe("jq filters compile and select what they claim (real jq)", () => {
  const jqAvailable = (() => {
    try { execFileSync("jq", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
  })();
  const viaJq = (input: unknown) => async (_file: string, args: string[]) =>
    ({ stdout: execFileSync("jq", ["-r", args.at(-1) ?? ""], { input: JSON.stringify(input), encoding: "utf8" }) });

  it("getPrDiffHunks", { skip: !jqAvailable }, async () => {
    const { getPrDiffHunks } = await import("../src/adapters/github");
    const files = [
      { filename: "a.ts", patch: "@@ -1,3 +10,11 @@ ctx\n line\n+add\n@@ -40 +55 @@\n+one" },
      { filename: "bin.png" },
      { filename: "c.ts", patch: "@@ -0,0 +1,2 @@\n+x\n+y" },
    ];
    assert.deepEqual(
      await getPrDiffHunks({ slug: "o/r", pr: 1 }, { findBinary: () => "gh", exec: viaJq(files) as never }),
      [{ file: "a.ts", start: 10, end: 20 }, { file: "a.ts", start: 55, end: 55 }, { file: "c.ts", start: 1, end: 2 }],
    );
  });

  // The run id is the whole identity: no account, commit or time is compared.
  it("findReviewByRunId", { skip: !jqAvailable }, async () => {
    const { findReviewByRunId, reviewRunMarker } = await import("../src/adapters/github");
    const runId = "0b6f3c1e-2d4a-4e8b-9c7d-1a2b3c4d5e6f";
    const other = "11111111-2222-4333-8444-555555555555";
    const reviews = [
      { id: 1, state: "COMMENTED", user: { login: "pmk-bot" }, body: `Summary\n\n${reviewRunMarker(other)}` },
      { id: 2, state: "COMMENTED", user: { login: "pmk-bot" }, body: null },
      { id: 3, state: "CHANGES_REQUESTED", user: { login: "someone-else" }, body: `Summary\n\nMRA artifact: x\n\n${reviewRunMarker(runId)}` },
    ];
    const lookup = (input: unknown[]) =>
      findReviewByRunId({ slug: "o/r", pr: 1, runId }, { findBinary: () => "gh", exec: viaJq(input) as never });
    assert.deepEqual(await lookup(reviews), { reviewId: 3, state: "CHANGES_REQUESTED" });
    assert.equal(await lookup(reviews.slice(0, 2)), null);
  });

  it("findMraReviewOnCommit counts only mra's own complete review from this run", { skip: !jqAvailable }, async () => {
    const { findMraReviewOnCommit } = await import("../src/adapters/github");
    const a = "a".repeat(40);
    const since = Date.parse("2026-12-06T05:00:00Z");
    const args = { slug: "o/r", pr: 1, commitId: a, actor: "pmk-bot", since };
    const lookup = (reviews: unknown[]) => findMraReviewOnCommit(args, { findBinary: () => "gh", exec: viaJq(reviews) as never });
    const after = "2026-12-06T05:03:00Z";
    const summary = "## MRA Code Review Summary";
    const notCounted = [
      { id: 1, state: "COMMENTED", commit_id: a, user: { login: "pmk-bot" }, body: "", submitted_at: "2026-12-06T04:10:00Z" },
      { id: 2, state: "COMMENTED", commit_id: a, user: { login: "pmk-bot" }, body: null, submitted_at: after },
      { id: 3, state: "COMMENTED", commit_id: a, user: { login: "pmk-bot" }, body: `${summary}\n\nfrom an earlier run`, submitted_at: "2026-12-06T04:59:59Z" },
      { id: 4, state: "COMMENTED", commit_id: a, user: { login: "pmk-bot" }, body: `${summary}\n\n⚠️ REVIEW_INCOMPLETE — no verdict. This is NOT an approval; re-run or review manually.`, submitted_at: after },
      { id: 5, state: "APPROVED", commit_id: a, user: { login: "pmk-bot" }, body: `${summary}\n\nok`, submitted_at: after },
      { id: 6, state: "COMMENTED", commit_id: a, user: { login: "someone" }, body: `${summary}\n\nok`, submitted_at: after },
      { id: 7, state: "COMMENTED", commit_id: "c".repeat(40), user: { login: "pmk-bot" }, body: `${summary}\n\nok`, submitted_at: after },
      { id: 8, state: "COMMENTED", commit_id: a, user: { login: "pmk-bot" }, body: `Thanks!\n${summary}`, submitted_at: after },
      { id: 9, state: "PENDING", commit_id: a, user: { login: "pmk-bot" }, body: `${summary}\n\nok`, submitted_at: null },
    ];
    assert.equal(await lookup(notCounted), null, "a human review by the same account, a placeholder and older runs do not count");
    const complete = {
      id: 10, state: "CHANGES_REQUESTED", commit_id: a, user: { login: "pmk-bot" }, submitted_at: after,
      body: `${summary}\n\nOne blocker. The previous run ended in REVIEW_INCOMPLETE; this one finished.`,
    };
    assert.deepEqual(await lookup([...notCounted, complete]), { reviewId: 10, state: "CHANGES_REQUESTED" }, "a complete review that mentions REVIEW_INCOMPLETE counts");
    assert.equal(await findMraReviewOnCommit(args, { findBinary: () => "gh", exec: async () => { throw new Error("gh down"); } }), undefined);
  });

  it("findMraReviewOnCommit asks with the environment it is given", async () => {
    const { findMraReviewOnCommit } = await import("../src/adapters/github");
    let seen: NodeJS.ProcessEnv | undefined;
    await findMraReviewOnCommit(
      { slug: "o/r", pr: 1, commitId: "a".repeat(40), actor: "host-user", since: Date.now(), env: { PATH: "/usr/bin", HOME: "/h" } },
      { findBinary: () => "gh", exec: (async (_f: string, _a: string[], o: { env?: NodeJS.ProcessEnv }) => { seen = o.env; return { stdout: "" }; }) as never },
    );
    assert.deepEqual(seen, { PATH: "/usr/bin", HOME: "/h" });
  });
});
