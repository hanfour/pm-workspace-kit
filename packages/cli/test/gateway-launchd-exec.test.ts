import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runLaunchctl } from "../src/gateway/launchd-exec";
import { realDeps } from "../src/commands/gateway/ops";

/**
 * On 2026-12-06 a test took the production gateway down. It called
 * `stopCmd(fakeDeps)` against an implementation whose `stopCmd()` took no
 * arguments; JavaScript dropped the fakes, the real deps ran, and
 * `launchctl bootout` reached the live service. A test process must not be
 * able to change launchd at all, whatever deps it ends up with.
 */
describe("runLaunchctl inside a test process", () => {
  it("runs under node --test (the guard keys on this)", () => {
    assert.ok(process.env.NODE_TEST_CONTEXT, "tests must run under node --test");
  });

  for (const sub of ["bootout", "bootstrap", "kickstart", "enable", "disable", "kill", "remove"]) {
    it(`refuses ${sub} before running anything`, () => {
      assert.throws(
        () => runLaunchctl([sub, "gui/0/com.example.never-loaded"]),
        new RegExp(`refused launchctl ${sub} inside a test process`),
      );
    });
  }

  it("lets print through (read-only)", () => {
    assert.throws(
      () => runLaunchctl(["print", "gui/0/com.example.never-loaded"]),
      (e: Error) => !/refused/.test(e.message),
    );
  });
});

describe("the incident: a test that ends up with the real ops deps", () => {
  // stop's bootout, restart's kickstart and bootstrap, and deploy's restart all
  // run through realDeps.execFile.
  for (const sub of ["bootout", "kickstart", "bootstrap"]) {
    it(`realDeps refuses ${sub}`, () => {
      assert.throws(
        () => realDeps.execFile("launchctl", [sub, "gui/0/com.example.never-loaded"]),
        new RegExp(`refused launchctl ${sub} inside a test process`),
      );
    });
  }
});

describe("every launchctl call that changes launchd goes through runLaunchctl", () => {
  const src = path.resolve(__dirname, "..", "src");
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });

  it("no other file runs launchctl with anything but print", () => {
    // `d.execFile(...)` is a call on injected deps; in production those are realDeps.
    const direct = /(?<![.\w])(?:execFileSync|execFile|spawnSync|spawn|exec|execSync)\(\s*["'`]launchctl["'`]\s*,\s*\[\s*(?!["'`]print["'`])/;
    const hits = files(src)
      .filter((f) => path.basename(f) !== "launchd-exec.ts")
      .filter((f) => direct.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(src, f));
    assert.deepEqual(hits, []);
  });
});
