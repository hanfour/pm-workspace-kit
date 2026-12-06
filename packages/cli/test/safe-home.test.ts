import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Every test process starts with HOME pointing at a throwaway directory (the
 * preload in test/helpers/safe-home.mjs runs before any test file). A test
 * that saves `process.env.HOME` at load and restores it in afterEach then
 * restores the throwaway, never the operator's home: on 2026-08-04 a cancelled
 * test resumed after such a restore and overwrote the live gateway config.
 */
describe("test processes never see the real home", () => {
  it("HOME is not the account's home directory", () => {
    assert.notEqual(path.resolve(process.env.HOME ?? ""), path.resolve(os.userInfo().homedir));
  });

  it("os.homedir() follows it", () => {
    assert.notEqual(path.resolve(os.homedir()), path.resolve(os.userInfo().homedir));
  });
});
