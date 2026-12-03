import { it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { sourceWorkspace } from "./harness/source-workspace";


it("reads actual tracked code with exact range provenance and exposes missing coverage", async () => {
  const h = sourceWorkspace();
  try {
    const result = await h.read("example/app/query.ts:1-2 and app/missing.rb:4");
    assert.deepEqual(result.coverage, { references: 2, loaded: 1, unavailable: 1, omitted: 0 });
    assert.match(result.content, /example\/app\/query.ts:1-2; fileSha256=[a-f0-9]{64}/);
    assert.match(result.content, /const result = \[current, ...candidates\];\nreturn result;/);
    assert.doesNotMatch(result.content, /missing|OTHER_PRIVATE_MARKER|ARCHIVED_PRIVATE_MARKER/);
  } finally { h.cleanup(); }
});

it("never expands an explicit repository and refuses unknown or archived roots", async () => {
  const h = sourceWorkspace();
  try {
    assert.equal((await h.read("other/app/other.ts:1")).content, "");
    await assert.rejects(h.read("old.ts:1", "old"), /unregistered or archived/);
    await assert.rejects(h.read("query.ts:1", "../example"), /unregistered or archived/);
    const result = await h.read("duplicate.rb:1", "--all");
    assert.equal(result.content, "");
    assert.equal(result.coverage.unavailable, 1);
    assert.match((await h.read("duplicate.rb:1")).content, /example_duplicate/);
  } finally { h.cleanup(); }
});

it("excludes untracked, sensitive, traversal, binary and symlink source", async () => {
  const h = sourceWorkspace();
  try {
    fs.writeFileSync(path.join(h.root, "credentials.ts"), "const SECRET_CREDENTIAL_MARKER = true;");
    fs.writeFileSync(path.join(h.root, "binary.ts"), "const BINARY_MARKER = '\0';");
    fs.writeFileSync(path.join(h.root, "untracked.ts"), "const UNTRACKED_MARKER = true;");
    fs.symlinkSync(path.join(h.workspace, "other/app/other.ts"), path.join(h.root, "linked.ts"));
    fs.symlinkSync(path.join(h.root, "app/query.ts"), path.join(h.root, "internal-link.ts"));
    execFileSync("git", ["-C", h.root, "add", "credentials.ts", "binary.ts", "linked.ts", "internal-link.ts"]);
    const result = await h.read(`credentials.ts:1 binary.ts:1 linked.ts:1 internal-link.ts:1 untracked.ts:1 ../other/app/other.ts:1 ${h.root}/app/query.ts:1`);
    assert.equal(result.content, "");
    assert.equal(result.coverage.loaded, 0);
    assert.equal(result.coverage.unavailable, 7);
  } finally { h.cleanup(); }
});

it("does not expose a registered repository or registry symlinked outside the workspace", async () => {
  const h = sourceWorkspace();
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-external-source-"));
  try {
    fs.renameSync(h.root, path.join(external, "example"));
    fs.symlinkSync(path.join(external, "example"), h.root);
    assert.equal((await h.read("query.ts:1")).content, "");
    fs.copyFileSync(h.registry, path.join(external, "repos.json"));
    fs.unlinkSync(h.registry);
    fs.symlinkSync(path.join(external, "repos.json"), h.registry);
    await assert.rejects(h.read("query.ts:1"), /registry outside/);
  } finally { h.cleanup(); fs.rmSync(external, { recursive: true, force: true }); }
});

it("bounds ranges and bundle size without silently clipping source", async () => {
  const h = sourceWorkspace();
  try {
    fs.writeFileSync(path.join(h.root, "large.ts"), Array.from({ length: 500 }, (_, i) => `const line${i} = '${"a".repeat(150)}';`).join("\n"));
    execFileSync("git", ["-C", h.root, "add", "large.ts"]);
    const result = await h.read("large.ts large.ts:1-200 large.ts:499-501 app/query.ts:2-1 app/query.ts#L1-L2");
    assert.deepEqual(result.coverage, { references: 5, loaded: 1, unavailable: 2, omitted: 2 });
    assert.doesNotMatch(result.content, /line499/);
    assert.match(result.content, /return result/);
    const omitted = await h.read("large.ts:100-240");
    assert.equal(omitted.content, "");
    assert.equal(omitted.coverage.omitted, 1);
  } finally { h.cleanup(); }
});

it("honors cancellation before opening a source and rejects excessive report input", async () => {
  const h = sourceWorkspace();
  try {
    const controller = new AbortController(); controller.abort();
    await assert.rejects(h.read("query.ts:1", "example", controller.signal), { name: "AbortError" });
    await assert.rejects(h.read("x".repeat(60_001)), /input limit/);
  } finally { h.cleanup(); }
});

it("hashes original bytes and refuses malformed UTF-8 instead of replacing source characters", async () => {
  const h = sourceWorkspace();
  try {
    const valid = Buffer.from("\uFEFFconst label = '目前';\r\nreturn label;\r\n");
    fs.writeFileSync(path.join(h.root, "unicode.ts"), valid);
    fs.writeFileSync(path.join(h.root, "legacy.ts"), Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0xff]));
    execFileSync("git", ["-C", h.root, "add", "unicode.ts", "legacy.ts"]);
    const result = await h.read("unicode.ts:1-2 legacy.ts:1");
    assert.equal(result.coverage.loaded, 1);
    assert.equal(result.coverage.unavailable, 1);
    assert.ok(result.content.includes(`fileSha256=${createHash("sha256").update(valid).digest("hex")}`));
    assert.ok(result.content.includes(valid.toString("utf8")));
    assert.doesNotMatch(result.content, /legacy|�/);
  } finally { h.cleanup(); }
});
