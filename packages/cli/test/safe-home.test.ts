import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { scanHomeRestores, scanTree } from "./helpers/home-restore-scan";

/**
 * Every test process starts with HOME pointing at a throwaway directory (the
 * preload in test/helpers/safe-home.mjs runs before any test file; run single
 * files with `npm run test:file -- <file>` to keep it). No test file saves the
 * HOME it started with and restores it later: on 2026-08-04 a cancelled test
 * resumed after such a restore pointed HOME back at the operator's home, and
 * it overwrote the live gateway config. The scan below keeps that pattern out.
 *
 * The limit: this guarantees that HOME and os.homedir() name a temp directory.
 * A test that writes to an absolute path it builds itself, without going
 * through HOME, is not prevented.
 */
describe("test processes never see the real home", () => {
  it("HOME is not the account's home directory", () => {
    assert.notEqual(path.resolve(process.env.HOME ?? ""), path.resolve(os.userInfo().homedir));
  });

  it("os.homedir() follows it", () => {
    assert.notEqual(path.resolve(os.homedir()), path.resolve(os.userInfo().homedir));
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
