// Who posts a review is decided once, before the run claims, and the run
// never falls back to the other path: a protocol run's review carries PMK's
// run marker, a review mra posts by itself does not.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveReviewPath, runMraReview } from "../src/adapters/mra";

const capabilities = (providers: string[]): string => JSON.stringify({
  protocolVersion: "1.0",
  capabilities: { analysisOnly: true, shaBinding: true, sanitizedContext: true, blockerUnion: true, resultArtifact: true },
  providers,
});

describe("the review path", () => {
  let tmp: string;
  let log: string;
  let oldPath: string | undefined;

  /** A fake mra that records each command it is asked to run. */
  function installMra(offersProtocol: boolean, providers: string[] = ["codex"]): void {
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const describe = offersProtocol ? `printf '%s' '${capabilities(providers)}'; exit 0` : "exit 1";
    fs.writeFileSync(
      path.join(bin, "mra"),
      `#!/bin/sh\necho "$1 $2" >> "${log}"\nif [ "$1" = integration ] && [ "$2" = describe ]; then ${describe}; fi\nif [ "$1" = --help ]; then echo "--provider"; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
  }

  const commands = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-review-path-"));
    log = path.join(tmp, "calls.log");
    oldPath = process.env.PATH;
  });
  afterEach(() => {
    process.env.PATH = oldPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("is protocol only when the installed mra offers it for codex", () => {
    installMra(true);
    assert.equal(resolveReviewPath("codex"), "protocol");
    assert.equal(resolveReviewPath(undefined), "protocol");
    assert.equal(resolveReviewPath("claude"), "legacy");
  });

  it("is protocol for claude only when the installed mra lists claude", () => {
    installMra(true, ["codex", "claude"]);
    assert.equal(resolveReviewPath("claude"), "protocol");
    assert.equal(resolveReviewPath("codex"), "protocol");
  });

  it("fallback and dual stay legacy even when mra lists claude", () => {
    installMra(true, ["codex", "claude"]);
    assert.equal(resolveReviewPath("fallback"), "legacy");
    assert.equal(resolveReviewPath("dual"), "legacy");
  });

  it("refuses a capability list that omits codex or names a provider it does not know", () => {
    installMra(true, ["claude"]);
    assert.equal(resolveReviewPath("claude"), "legacy");
    assert.equal(resolveReviewPath("codex"), "legacy");
    installMra(true, ["codex", "gemini"]);
    assert.equal(resolveReviewPath("codex"), "legacy");
  });

  it("is legacy when the installed mra does not offer the protocol", () => {
    installMra(false);
    assert.equal(resolveReviewPath("codex"), "legacy");
  });

  it("a run claimed as protocol fails instead of letting mra post by itself", async () => {
    installMra(false);
    const res = await runMraReview({ workspace: tmp, project: "widgets", pr: 7, strategy: "standard", cwd: tmp, providerMode: "codex", path: "protocol" });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? "", /review protocol/);
    assert.ok(!commands().some((c) => c.startsWith("review ")), commands().join("\n"));
  });
});
