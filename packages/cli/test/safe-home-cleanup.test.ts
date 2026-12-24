import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A test process leaves nothing behind in the temp directory.
 *
 * The preload gave every test process a throwaway HOME and never removed it,
 * and 79 test files make temp directories of their own, most without removing
 * them. On 2026-12-24 the operator's temp directory held 16,997
 * `pmk-test-home-*` and 9,640 `pmk-safe-home-*` directories, about 200 more
 * after every run of this suite.
 *
 * So the preload owns one directory per test process, puts both HOME and the
 * temp directory inside it, and removes it when the process ends. A test file
 * that forgets to clean up no longer matters.
 */
const PRELOAD = path.join(__dirname, "helpers", "safe-home.mjs");

const CHILD = `
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const [mode, outside] = process.argv.slice(1);
const made = fs.mkdtempSync(path.join(os.tmpdir(), "made-by-a-test-"));
fs.writeFileSync(path.join(made, "file"), "x");
fs.mkdirSync(path.join(process.env.HOME, ".pmk"), { recursive: true });
fs.writeFileSync(path.join(process.env.HOME, ".pmk", "gateway.json"), "{}");
if (outside) fs.symlinkSync(outside, path.join(os.tmpdir(), "link-out"));
console.log(JSON.stringify({ home: process.env.HOME, tmp: os.tmpdir(), made }));
if (mode === "exit-3") process.exit(3);
if (mode === "throw") throw new Error("a test file that crashed");
`;

function run(mode: string, opts: { inTest: boolean; outside?: string }) {
  // The parent's temp directory for this one child: what the child leaves
  // behind is whatever is still in it afterwards.
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-parent-")));
  const { NODE_TEST_CONTEXT: _dropped, ...env } = process.env;
  const r = spawnSync(
    process.execPath,
    ["--import", PRELOAD, "-e", CHILD, mode, ...(opts.outside ? [opts.outside] : [])],
    { env: { ...env, TMPDIR: parent, ...(opts.inTest ? { NODE_TEST_CONTEXT: "child-v8" } : {}) }, encoding: "utf8" },
  );
  const seen = JSON.parse(r.stdout.trim().split("\n")[0] ?? "{}") as { home: string; tmp: string; made: string };
  return { parent, status: r.status, seen, left: fs.readdirSync(parent) };
}

describe("a test process cleans up after itself", () => {
  it("HOME and the temp directory are two directories inside one that belongs to the process", () => {
    const r = run("ok", { inTest: true });
    const home = r.seen.home;
    assert.notEqual(home, r.seen.tmp);
    assert.equal(path.dirname(home), path.dirname(r.seen.tmp), "one owner directory");
    assert.equal(path.dirname(path.dirname(home)), r.parent, "made inside the temp directory it was given");
    assert.ok(r.seen.made.startsWith(r.seen.tmp + path.sep), "what a test makes lands in its own temp directory");
  });

  it("nothing is left when the process ends normally", () => {
    const r = run("ok", { inTest: true });
    assert.equal(r.status, 0);
    assert.deepEqual(r.left, []);
  });

  it("nothing is left when the process calls process.exit", () => {
    const r = run("exit-3", { inTest: true });
    assert.equal(r.status, 3);
    assert.deepEqual(r.left, []);
  });

  it("nothing is left when the process dies of an uncaught error", () => {
    const r = run("throw", { inTest: true });
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.left, []);
  });

  it("a link out of the temp directory is removed, what it points at is not", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-outside-"));
    fs.writeFileSync(path.join(outside, "keep"), "still here");
    const r = run("ok", { inTest: true, outside });
    assert.deepEqual(r.left, []);
    assert.equal(fs.readFileSync(path.join(outside, "keep"), "utf8"), "still here");
  });

  it("outside a test process nothing is redirected and nothing is removed", () => {
    const r = run("ok", { inTest: false });
    assert.equal(r.seen.home, process.env.HOME);
    assert.equal(fs.realpathSync(r.seen.tmp), r.parent);
    assert.equal(r.left.length, 1, "the directory the script made is still there");
  });
});
