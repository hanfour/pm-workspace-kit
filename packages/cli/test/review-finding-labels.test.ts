import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createPullRequestReview, markPriorReviewComments } from "../src/adapters/github";
import { evaluateProtocolArtifact } from "../src/adapters/mra-review-protocol";

// The pattern multi-repo-agent's scripts/review-feedback.sh uses to read a
// comment's severity. Every precision number it reports depends on it.
const MRA_FEEDBACK_SEVERITY_RE = /^\[(?<severity>CRITICAL|HIGH|MEDIUM|LOW)\]/;

type Finding = { path: string; line: number; body: string; severity?: string };

async function postedBodies(findings: Finding[]): Promise<string[]> {
  let bodies: string[] = [];
  await createPullRequestReview({
    slug: "o/r", pr: 1, commitId: "abc", event: "COMMENT", body: "summary", comments: findings,
  }, {
    findBinary: () => "gh",
    exec: async (_file, args) => {
      const payload = JSON.parse(readFileSync(args.at(-1)!, "utf8")) as { comments: Array<{ body: string }> };
      bodies = payload.comments.map((c) => c.body);
      return { stdout: JSON.stringify({ id: 1, state: "COMMENTED", commit_id: "abc" }) };
    },
  });
  return bodies;
}

const at = (severity: string | undefined, body: string): Finding => ({ path: "a.ts", line: 1, body, severity });

describe("inline review comments carry a Conventional Comments label", () => {
  it("labels each severity with its intent", async () => {
    assert.deepEqual(await postedBodies([
      at("CRITICAL", "leaks the token"),
      at("HIGH", "drops the last page"),
      at("MEDIUM", "a map would avoid the scan"),
      at("LOW", "rename tmp"),
    ]), [
      "[CRITICAL] issue (blocking): leaks the token",
      "[HIGH] issue (blocking): drops the last page",
      "[MEDIUM] suggestion (non-blocking): a map would avoid the scan",
      "[LOW] nitpick (non-blocking): rename tmp",
    ]);
  });

  it("keeps the severity first, where mra's feedback measurement and our own prior-review detection read it", async () => {
    const bodies = await postedBodies([at("CRITICAL", "x"), at("HIGH", "x"), at("MEDIUM", "x"), at("LOW", "x")]);
    assert.deepEqual(bodies.map((b) => MRA_FEEDBACK_SEVERITY_RE.exec(b)?.groups?.severity), ["CRITICAL", "HIGH", "MEDIUM", "LOW"]);
    const prior = markPriorReviewComments(
      bodies.map((body, i) => ({ id: i, inReplyToId: null, author: "bot", kind: "inline" as const, path: "a.ts", line: 1, body, createdAt: "" })),
      "bot",
    );
    assert.ok(prior.every((item) => item.isPriorReview), "a labeled comment must still read as our own earlier finding");
  });

  it("does not add a second label when the model already wrote one", async () => {
    assert.deepEqual(await postedBodies([
      at("MEDIUM", "suggestion: a map would avoid the scan"),
      at("HIGH", "issue (blocking): drops the last page"),
      at("MEDIUM", "Question: is the retry needed?"),
    ]), [
      "[MEDIUM] suggestion (non-blocking): a map would avoid the scan",
      "[HIGH] issue (blocking): drops the last page",
      "[MEDIUM] question (non-blocking): is the retry needed?",
    ]);
  });

  it("states blocking from the severity even when the model's own label says otherwise", async () => {
    assert.deepEqual(await postedBodies([
      at("LOW", "issue (blocking): rename tmp"),
      at("HIGH", "nit: drops the last page"),
    ]), [
      "[LOW] issue (non-blocking): rename tmp",
      "[HIGH] nit (blocking): drops the last page",
    ]);
  });

  it("leaves a body that has no severity, or one it does not know, as before", async () => {
    assert.deepEqual(await postedBodies([at(undefined, "plain"), at("INFO", "odd")]), ["plain", "[INFO] odd"]);
  });
});

describe("the blocking label agrees with the verdict PMK acts on", () => {
  const expected = { requestId: "req-1", requestSha256: "r".repeat(64), headSha: "h".repeat(40), baseSha: "b".repeat(40) };
  // mra's contract: the blocker ledger holds exactly the CRITICAL and HIGH findings.
  const mraBlocks = (severity: string) => severity === "CRITICAL" || severity === "HIGH";
  const artifactFor = (finding: Finding) => {
    const blocks = mraBlocks(finding.severity!);
    const body = {
      schema: "io.mra.integration.review-result/v1", protocolVersion: "1.0",
      requestId: expected.requestId, requestSha256: expected.requestSha256,
      subject: { headSha: expected.headSha, baseSha: expected.baseSha },
      producer: { product: "multi-repo-agent" },
      context: { mode: "sanitized-untrusted", nativeRepositoryInstructions: false },
      providers: [{ provider: "codex", status: "complete" }],
      analysis: { status: "complete", verdict: blocks ? "block" : "pass" },
      findings: [finding], blockerLedger: blocks ? [finding] : [], summary: "s", errors: [],
    };
    return { ...body, artifactSha256: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
  };

  for (const severity of ["CRITICAL", "HIGH", "MEDIUM", "LOW"]) {
    it(`${severity}: "(blocking)" appears exactly when the finding counts as a blocker`, async () => {
      const finding = at(severity, "body");
      const res = evaluateProtocolArtifact({ ok: true, stdout: "", stderr: "" }, artifactFor(finding), expected);
      assert.equal(res.ok, true, res.reason);
      const [posted] = await postedBodies(res.findings!);
      assert.equal(res.blockerCount === 1, /\(blocking\):/.test(posted!));
      assert.equal(res.status === "CHANGES_REQUESTED", /\(blocking\):/.test(posted!));
    });
  }
});
