import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runLaunchctl } from "../src/gateway/service-control/launchd-exec";
import { spawn } from "node:child_process";
import { realServiceDeps } from "../src/gateway/service-control/real-deps";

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

describe("the incident: a test that ends up with the real service deps", () => {
  // stop, restart, activate and install-service change launchd only through realServiceDeps().launchctl.
  const realDeps = realServiceDeps();
  for (const sub of ["bootout", "kickstart", "bootstrap", "enable"]) {
    it(`realServiceDeps refuses ${sub}`, () => {
      assert.throws(
        () => realDeps.launchctl([sub, "gui/0/com.example.never-loaded"]),
        new RegExp(`refused launchctl ${sub} inside a test process`),
      );
    });
  }

  it("realServiceDeps refuses to start a detached gateway", () => {
    assert.throws(() => realDeps.spawn(), /refused starting a detached gateway inside a test process/);
  });
});

describe("realServiceDeps().kill inside a test process", () => {
  const realDeps = realServiceDeps();
  it("refuses a signal that ends a process", async () => {
    // A child of our own, so a missing guard kills it instead of anything else.
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      assert.throws(() => realDeps.kill(child.pid!, "SIGTERM"), /refused kill SIGTERM inside a test process/);
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
    } finally {
      child.kill("SIGKILL");
    }
  });

});

describe("only listed files name launchctl as a command", () => {
  const src = path.resolve(__dirname, "..", "src");
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  // A whole string literal that is the command: "launchctl", '/bin/launchctl'.
  // Hint text ("run launchctl bootout ...") is a longer literal and passes.
  const commandLiteral = /(["'`])(?:\/bin\/)?launchctl\1/;
  // launchd-exec.ts runs it; launchctl.ts runs `print` only. Everything else
  // passes subcommands to injected deps, which are realServiceDeps in production.
  const printOnly = ["gateway/service-control/launchctl.ts"];
  const allowed = new Set(["gateway/service-control/launchd-exec.ts", ...printOnly]);

  it("launchd-exec.ts and the print-only file", () => {
    const hits = files(src)
      .map((f) => path.relative(src, f))
      .filter((rel) => !allowed.has(rel))
      .filter((rel) => commandLiteral.test(fs.readFileSync(path.join(src, rel), "utf8")));
    assert.deepEqual(hits, []);
  });

  for (const rel of printOnly) {
    it(`${rel} runs launchctl print and nothing else`, () => {
      const text = fs.readFileSync(path.join(src, rel), "utf8");
      const calls = [...text.matchAll(/["'`]launchctl["'`]\s*,\s*\[\s*["'`](\w+)["'`]/g)].map((m) => m[1]);
      assert.deepEqual([...new Set(calls)], ["print"]);
    });
  }
});
