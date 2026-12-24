import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOnPath, missingReviewTools, missingReviewToolsNotice, reviewProviderTools } from "../src/gateway/review-tools";

const failover = { to: "claude" as const, afterFailures: 1, windowMinutes: 30 };

describe("reviewProviderTools", () => {
  it("names the CLI of the configured provider", () => {
    assert.deepEqual(reviewProviderTools({ providerMode: "codex" }), ["codex"]);
    assert.deepEqual(reviewProviderTools({ providerMode: "claude" }), ["claude"]);
  });

  it("names both for a mode that uses both, and for a failover", () => {
    assert.deepEqual(reviewProviderTools({ providerMode: "fallback" }), ["codex", "claude"]);
    assert.deepEqual(reviewProviderTools({ providerMode: "dual" }), ["codex", "claude"]);
    assert.deepEqual(reviewProviderTools({ providerMode: "codex", providerFailover: failover }), ["codex", "claude"]);
  });
});

describe("isOnPath", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-tools-"));
  fs.writeFileSync(path.join(dir, "tool"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "notexec"), "", { mode: 0o644 });
  fs.mkdirSync(path.join(dir, "adir"));

  it("finds an executable file in a PATH directory", () => {
    assert.equal(isOnPath("tool", `/nonexistent-dir${path.delimiter}${dir}`), true);
  });

  it("does not count a missing file, a file that cannot be run, or a directory", () => {
    assert.equal(isOnPath("absent", dir), false);
    assert.equal(isOnPath("notexec", dir), false);
    assert.equal(isOnPath("adir", dir), false);
  });

  it("finds nothing on an empty or unset PATH", () => {
    assert.equal(isOnPath("tool", ""), false);
    assert.equal(isOnPath("tool", undefined), false);
  });
});

describe("missingReviewTools", () => {
  it("lists only the tools the process cannot find", () => {
    const review = { providerMode: "codex" as const, providerFailover: failover };
    assert.deepEqual(missingReviewTools(review, (name) => name === "claude"), ["codex"]);
    assert.deepEqual(missingReviewTools(review, () => true), []);
    assert.deepEqual(missingReviewTools(review, () => false), ["codex", "claude"]);
  });
});

describe("missingReviewToolsNotice", () => {
  it("says which CLI is missing and what happens to a review", () => {
    const text = missingReviewToolsNotice(["codex"], { providerMode: "codex", providerFailover: failover });
    assert.match(text, /codex/);
    assert.match(text, /PATH/);
    assert.match(text, /claude/);
  });

  it("says reviews fail when no provider is left", () => {
    const text = missingReviewToolsNotice(["codex"], { providerMode: "codex" });
    assert.match(text, /失敗/);
  });
});
