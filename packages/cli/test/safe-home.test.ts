import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { homeDir } from "../src/home";
import { listSourceFiles, scanHomeRestores, scanTree } from "./helpers/home-restore-scan";

/**
 * Every test process starts with HOME pointing at a throwaway directory (the
 * preload in test/helpers/safe-home.mjs runs before any test file; run single
 * files with `npm run test:file -- <file>` to keep it). On 2026-08-04 a
 * cancelled test resumed after restoring the HOME it started with, and it
 * overwrote the live gateway config.
 *
 * The guarantee is the sink: every path PMK builds under the home comes from
 * homeDir() in src/home.ts, which throws inside a test process when the home
 * is the account's real one, however HOME got there. The scan of test/ below
 * is only an early signal for the restore patterns it recognises; JavaScript
 * has more ways to set HOME than any scan can list.
 *
 * The limit: a test that writes to an absolute path it builds itself, without
 * going through homeDir(), is not prevented.
 */
describe("test processes never see the real home", () => {
  it("HOME is not the account's home directory", () => {
    assert.notEqual(path.resolve(process.env.HOME ?? ""), path.resolve(os.userInfo().homedir));
  });

  it("os.homedir() follows it", () => {
    assert.notEqual(path.resolve(os.homedir()), path.resolve(os.userInfo().homedir));
  });
});

describe("the home guard refuses the real home inside tests", () => {
  const realHome = os.userInfo().homedir;
  const child = (mode: "assign" | "delete" | "keep", env: NodeJS.ProcessEnv, home = "") => {
    const out = execFileSync(
      process.execPath,
      ["--import", "tsx", path.join(__dirname, "fixtures", "home-guard-child.ts"), mode, home],
      { env, encoding: "utf8" },
    );
    return JSON.parse(out) as {
      homeDir: { value?: string; error?: string };
      knowledgeRoot: { value?: string; error?: string };
      writes: string[];
    };
  };
  const insideTests = { ...process.env, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "child-v8" };
  const { NODE_TEST_CONTEXT: _dropped, ...outsideTests } = process.env;

  it("returns the throwaway HOME in this process", () => {
    assert.equal(homeDir(), process.env.HOME);
  });

  it("HOME set to the real home through Object.assign: knowledgeRoot() throws from the guard, no fs write", () => {
    const r = child("assign", insideTests, realHome);
    assert.match(r.homeDir.error ?? "", /^home guard \(src\/home\.ts\)/);
    assert.match(r.knowledgeRoot.error ?? "", /^home guard \(src\/home\.ts\)/);
    assert.deepEqual(r.writes, []);
  });

  it("HOME deleted, so the OS falls back to the account's home: refused", () => {
    const r = child("delete", insideTests);
    assert.match(r.knowledgeRoot.error ?? "", /^home guard \(src\/home\.ts\)/);
  });

  it("outside a test process the real home is returned unchanged", () => {
    const r = child("assign", outsideTests, realHome);
    assert.deepEqual(r, {
      homeDir: { value: realHome },
      knowledgeRoot: { value: path.join(realHome, ".pmk", "knowledge") },
      writes: [],
    });
  });

  it("outside a test process a non-default HOME is returned unchanged", () => {
    const r = child("keep", outsideTests);
    assert.equal(r.homeDir.value, process.env.HOME);
  });

  it("no file under src/ asks for the home directory except src/home.ts", () => {
    const srcRoot = path.join(__dirname, "..", "src");
    const homeReads = /\bhomedir\s*\(|process\.env\.HOME\b|process\.env\[\s*["'`]HOME["'`]\s*\]/;
    const offenders = listSourceFiles(srcRoot)
      .filter((file) => path.resolve(file) !== path.join(srcRoot, "home.ts"))
      .flatMap((file) =>
        fs.readFileSync(file, "utf8")
          .split("\n")
          .flatMap((text, i) => (homeReads.test(text) ? [`${path.relative(srcRoot, file)}:${i + 1} ${text.trim()}`] : [])),
      );
    assert.deepEqual(offenders, [], "build paths under the home from homeDir() in src/home.ts");
  });
});

describe("no test file can point HOME back at the real home", () => {
  it("no file under test/ restores a saved HOME, deletes HOME or reads the account's home", () => {
    const findings = scanTree(__dirname, new Set([path.resolve(__filename)]));
    assert.deepEqual(
      findings.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.text}`),
      [],
      "restore HOME to a throwaway fs.mkdtempSync directory instead (see test/gateway-ops.test.ts)",
    );
  });

  const rulesIn = (source: string) => scanHomeRestores("fixture.ts", source).map((f) => f.rule);

  it("catches a module-level save restored in afterEach", () => {
    assert.deepEqual(
      rulesIn(`const ORIG = process.env.HOME;\nafterEach(() => { if (ORIG) process.env.HOME = ORIG; });`),
      ["restores-saved-home"],
    );
  });

  it("catches a save inside a describe or a test", () => {
    assert.deepEqual(
      rulesIn(`  const orig = process.env.HOME;\n  if (orig !== undefined) process.env.HOME = orig;`),
      ["restores-saved-home"],
    );
  });

  it("catches a save in beforeEach restored with a delete fallback", () => {
    assert.deepEqual(
      rulesIn(
        `let savedHome: string | undefined;\n  savedHome = process.env.HOME;\n` +
          `  if (savedHome === undefined) delete process.env.HOME;\n  else process.env.HOME = savedHome;`,
      ),
      ["deletes-home", "restores-saved-home"],
    );
  });

  it("catches a destructured save", () => {
    assert.deepEqual(rulesIn(`const { HOME: h } = process.env;\nprocess.env.HOME = h;`), ["restores-saved-home"]);
  });

  it("catches a replaced process.env and a read of the account's home", () => {
    assert.deepEqual(rulesIn(`process.env = saved;\nconst h = os.userInfo().homedir;`), [
      "reassigns-env",
      "reads-account-home",
    ]);
  });

  it("allows a throwaway resting HOME and passing HOME to a child", () => {
    assert.deepEqual(
      rulesIn(
        `const ORIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "x-"));\nprocess.env.HOME = ORIG_HOME;\n` +
          `spawn("x", { env: { HOME: process.env.HOME } });\nif (h === process.env.HOME) {}`,
      ),
      [],
    );
  });
});
