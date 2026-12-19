// packages/cli/test/authorization-lock.test.ts
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  withAuthorizationLock,
  acquireAuthorizationLockSync,
  releaseAuthorizationLock,
  authorizationLockPath,
  AuthorizationLockBusyError,
} from "../src/gateway/authorization-lock";

// Never point HOME back at the operator's home. Test files run in separate
// processes, so restoring buys nothing — and it opens a window that has
// already caused an outage: a cancelled test's abandoned continuation resumes
// AFTER afterEach, sees the real HOME, and writes to the live ~/.pmk. On
// 2026-08-04 that overwrote the gateway config with test fixtures and took
// the bot down. ORIG_HOME is a throwaway directory, never the real one.
const ORIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = ORIG_HOME; // gatewayDir() is HOME-based
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-authlock-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = ORIG_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("authorization-lock (#90)", () => {
  it("withAuthorizationLock runs the section and releases the lock", async () => {
    let ran = false;
    const out = await withAuthorizationLock(async () => {
      ran = true;
      assert.ok(fs.existsSync(authorizationLockPath()), "lock dir held during section");
      return 42;
    });
    assert.equal(out, 42);
    assert.equal(ran, true);
    assert.equal(fs.existsSync(authorizationLockPath()), false, "released after section");
  });

  it("releases the lock when the section throws", async () => {
    await assert.rejects(
      () => withAuthorizationLock(async () => { throw new Error("boom"); }),
      /boom/,
    );
    assert.equal(fs.existsSync(authorizationLockPath()), false);
  });

  it("serializes two concurrent async sections (mutual exclusion)", async () => {
    const events: string[] = [];
    const a = withAuthorizationLock(async () => {
      events.push("a-start");
      await sleep(120);
      events.push("a-end");
    });
    await sleep(20); // let A acquire first
    const b = withAuthorizationLock(async () => {
      events.push("b-start");
      await sleep(10);
      events.push("b-end");
    });
    await Promise.all([a, b]);
    assert.deepEqual(events, ["a-start", "a-end", "b-start", "b-end"]);
  });

  it("sync acquire during a SAME-PROCESS async hold fails fast (no event-loop starvation)", async () => {
    const holder = withAuthorizationLock(async () => { await sleep(300); });
    await sleep(20);
    // Spinning here would starve the async holder on our own event loop —
    // the design mandates an immediate, honest Busy error instead.
    const t0 = Date.now();
    assert.throws(
      () => acquireAuthorizationLockSync({ acquireTimeoutMs: 5_000 }),
      AuthorizationLockBusyError,
    );
    assert.ok(Date.now() - t0 < 200, "must fail fast, not wait out the timeout");
    await holder;
  });

  it("sync acquire spins for a FOREIGN live holder and throws after the timeout", () => {
    // Forge a fresh lock owned by another live process (our parent shell).
    const lock = authorizationLockPath();
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(path.join(lock, "owner"), JSON.stringify({ pid: process.ppid, acquiredAt: Date.now() }), { mode: 0o600 });
    const t0 = Date.now();
    assert.throws(
      () => acquireAuthorizationLockSync({ acquireTimeoutMs: 150, pollMs: 25 }),
      AuthorizationLockBusyError,
    );
    assert.ok(Date.now() - t0 >= 140, "must have spun until the deadline");
    fs.rmSync(lock, { recursive: true, force: true });
  });

  it("takes over a lock whose owner pid is dead", async () => {
    // Forge a lock owned by a dead pid.
    const lock = authorizationLockPath();
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(path.join(lock, "owner"), JSON.stringify({ pid: 999999999, acquiredAt: Date.now() }), { mode: 0o600 });
    let ran = false;
    await withAuthorizationLock(async () => { ran = true; }, { acquireTimeoutMs: 2_000 });
    assert.equal(ran, true, "dead-owner lock must be taken over");
  });

  it("never takes over a live legacy owner based on elapsed time", async () => {
    const lock = authorizationLockPath();
    fs.mkdirSync(lock, { recursive: true });
    const owner = JSON.stringify({ pid: process.ppid, acquiredAt: Date.now() - 600_000 });
    fs.writeFileSync(path.join(lock, "owner"), owner);
    const opts = { acquireTimeoutMs: 50, staleMs: 10, pollMs: 5 };
    await assert.rejects(withAuthorizationLock(() => assert.fail("entered"), opts), AuthorizationLockBusyError);
    assert.throws(() => acquireAuthorizationLockSync(opts), AuthorizationLockBusyError);
    assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8"), owner);
  });

  it("a delayed release cannot delete a successor even with the same pid", () => {
    const first = acquireAuthorizationLockSync();
    releaseAuthorizationLock(first);
    const next = acquireAuthorizationLockSync();
    releaseAuthorizationLock(first);
    assert.throws(() => acquireAuthorizationLockSync({ acquireTimeoutMs: 0 }), AuthorizationLockBusyError);
    releaseAuthorizationLock(next);
    assert.equal(fs.existsSync(authorizationLockPath()), false);
  });

  it("an async finally cannot delete a replacement after the old lock was moved", async () => {
    const lock = authorizationLockPath();
    const next = await withAuthorizationLock(() => {
      fs.renameSync(lock, lock + ".retired");
      return acquireAuthorizationLockSync();
    });
    assert.throws(() => acquireAuthorizationLockSync({ acquireTimeoutMs: 0 }), AuthorizationLockBusyError);
    releaseAuthorizationLock(next);
  });

  it("a second process cannot steal a live lock, even after its grace period", () => {
    const held = acquireAuthorizationLockSync();
    try {
      execFileSync(process.execPath, ["--import", "tsx", "-e", `
        const assert = require("node:assert/strict");
        const lock = require(process.argv[1]);
        assert.throws(() => lock.acquireAuthorizationLockSync({
          acquireTimeoutMs: 50, staleMs: 0, pollMs: 5,
        }), lock.AuthorizationLockBusyError);
      `, require.resolve("../src/gateway/authorization-lock")],
      { cwd: path.resolve(__dirname, ".."), env: { ...process.env, HOME: tmp }, timeout: 15_000 });
    } finally {
      releaseAuthorizationLock(held);
    }
  });

  it("recovers an abandoned acquisition after a real child exits", () => {
    const modulePath = require.resolve("../src/gateway/authorization-lock");
    execFileSync(process.execPath, ["--import", "tsx", "-e",
      "require(process.argv[1]).acquireAuthorizationLockSync()", modulePath],
      { cwd: path.resolve(__dirname, ".."), env: { ...process.env, HOME: tmp }, timeout: 15_000 });
    assert.ok(fs.existsSync(authorizationLockPath()));
    const next = acquireAuthorizationLockSync({ acquireTimeoutMs: 1000, pollMs: 5 });
    releaseAuthorizationLock(next);
    assert.equal(fs.existsSync(authorizationLockPath()), false);
  });

  it("leaves fresh empty directories alone but recovers abandoned empty ones", () => {
    const lock = authorizationLockPath();
    fs.mkdirSync(lock, { recursive: true });
    assert.throws(() => acquireAuthorizationLockSync({ acquireTimeoutMs: 0 }), AuthorizationLockBusyError);
    fs.utimesSync(lock, new Date(0), new Date(0));
    const next = acquireAuthorizationLockSync({ acquireTimeoutMs: 500, pollMs: 5 });
    releaseAuthorizationLock(next);
    assert.equal(fs.existsSync(lock), false);
  });

  it("keeps an unreadable owner even past the age limit", () => {
    const lock = authorizationLockPath();
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "owner"), "{");
    fs.utimesSync(lock, new Date(0), new Date(0));
    assert.throws(() => acquireAuthorizationLockSync({ acquireTimeoutMs: 50, pollMs: 5 }), AuthorizationLockBusyError);
    assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8"), "{");
  });

  it("does not treat a denied process probe as a dead owner", (t) => {
    const lock = authorizationLockPath();
    fs.mkdirSync(lock, { recursive: true });
    const owner = JSON.stringify({ pid: process.ppid, acquiredAt: 1 });
    fs.writeFileSync(path.join(lock, "owner"), owner);
    t.mock.method(process, "kill", () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    assert.throws(() => acquireAuthorizationLockSync({ acquireTimeoutMs: 0 }), AuthorizationLockBusyError);
    assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8"), owner);
  });
});
