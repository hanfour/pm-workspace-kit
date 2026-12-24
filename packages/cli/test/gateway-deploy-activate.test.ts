import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { activateRelease, rollbackRelease } from "../src/gateway/deploy/activate";
import { currentEntry, pointLink, readLink, releasesRoot, writeReleaseInfo } from "../src/gateway/deploy/paths";
import { restartService } from "../src/gateway/service-control/execute";
import { observe } from "../src/gateway/service-control/observe";
import { fakeService } from "./helpers/fake-activate";
import { FakeLaunchd } from "./helpers/fake-launchd";

const OLD = "0.44.0-2fa1497";
const NEW = "0.45.0-abcdef0";

function makeRelease(root: string, name: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  writeReleaseInfo(dir, { ref: "HEAD", sha: "a".repeat(40), version: "0", builtAt: "2026-09-21T00:00:00.000Z", nodeVersion: "v22" });
}

describe("activateRelease", () => {
  const home = useIsolatedHome("pmk-deploy-activate-");
  const setup = (current?: string, previous?: string): string => {
    const root = releasesRoot(home.dir());
    makeRelease(root, OLD);
    makeRelease(root, NEW);
    if (current) pointLink(root, "current", current);
    if (previous) pointLink(root, "previous", previous);
    return root;
  };

  it("refuses a release that was never built", async () => {
    const root = setup();
    await assert.rejects(activateRelease({ root, name: "0.46.0-1111111" }, fakeService(root, ["ready"]).deps), /is not built/);
    assert.equal(readLink(root, "current"), undefined);
  });

  it("already-current only when current names it and a ready gateway reports it: nothing restarts", async () => {
    const root = setup(NEW);
    const svc = fakeService(root, ["ready"], { running: NEW });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "already-current");
    assert.deepEqual(svc.restarts, []);
  });

  it("current names it but the gateway runs another release (a switch interrupted before its restart): restarts, activated", async () => {
    const root = setup(NEW, OLD);
    const svc = fakeService(root, ["ready"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "activated");
    assert.deepEqual(svc.restarts, [NEW]);
    assert.equal(readLink(root, "previous"), OLD, "links untouched");
  });

  it("current names it, nothing runs: restarts rather than already-current", async () => {
    const root = setup(NEW);
    const svc = fakeService(root, ["ready"]);
    assert.equal((await activateRelease({ root, name: NEW }, svc.deps)).outcome, "activated");
    assert.equal(svc.restarts.length, 1);
  });

  it("current names it, the restart fails: failed, links not changed, no recovery restart", async () => {
    const root = setup(NEW, OLD);
    const svc = fakeService(root, ["not-ready-down"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "failed");
    assert.equal(readLink(root, "current"), NEW);
    assert.equal(svc.restarts.length, 1);
  });

  it("flips current, records previous, restarts once with the new link in place: activated", async () => {
    const root = setup(OLD);
    const svc = fakeService(root, ["ready"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "activated");
    assert.equal(r.previous, OLD);
    assert.equal(readLink(root, "current"), NEW);
    assert.equal(readLink(root, "previous"), OLD);
    assert.deepEqual(svc.restarts, [NEW]);
  });

  it("first-ever deploy: no previous link is created", async () => {
    const root = setup();
    const r = await activateRelease({ root, name: NEW }, fakeService(root, ["ready"]).deps);
    assert.equal(r.outcome, "activated");
    assert.equal(readLink(root, "previous"), undefined);
  });

  it("restarted, but the new process reports another release: not activated, recovered", async () => {
    const root = setup(OLD);
    const svc = fakeService(root, ["ready-other-release", "ready"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "rolled-back");
    assert.match(r.message, /9\.9\.9-0000000/);
    assert.deepEqual(svc.restarts, [NEW, OLD]);
  });

  describe("links-only: what launchd would run decides, from the loaded job's arguments", () => {
    for (const [where, expected] of [
      ["loaded-other", "links-only"],
      ["loaded-current", "activated"],
      ["plist-other", "links-only"],
      ["plist-current", "activated"],
      ["no-plist", "links-only"],
    ] as const) {
      it(`${where}: ${expected}`, async () => {
        const root = setup(OLD);
        const svc = fakeService(root, ["ready"], { where, running: OLD });
        const r = await activateRelease({ root, name: NEW }, svc.deps);
        assert.equal(r.outcome, expected);
        assert.equal(readLink(root, "current"), NEW);
        assert.equal(svc.restarts.length, expected === "links-only" ? 0 : 1);
        if (expected === "links-only") assert.match(r.message, /install-service --force/);
      });
    }
  });

  describe("restart refused: links restored, nothing restarted", () => {
    for (const step of ["unknown", "foreign-job", "stopping", "standalone-running", "changed", "stale-definition"] as const) {
      it(step, async () => {
        const root = setup(OLD);
        const svc = fakeService(root, [step], { running: OLD });
        const r = await activateRelease({ root, name: NEW }, svc.deps);
        assert.equal(r.outcome, "refused");
        assert.equal(readLink(root, "current"), OLD);
        assert.equal(readLink(root, "previous"), undefined);
        assert.equal(svc.restarts.length, 1);
        assert.match(r.message, new RegExp(`refused: ${step}`));
      });
    }

    it("a foreign or unknown job is left to restart, which refuses it", async () => {
      for (const where of ["loaded-foreign", "job-unknown"] as const) {
        const root = setup(OLD);
        const svc = fakeService(root, [where === "loaded-foreign" ? "foreign-job" : "unknown"], { where, running: OLD });
        const r = await activateRelease({ root, name: NEW }, svc.deps);
        assert.equal(r.outcome, "refused");
        assert.equal(readLink(root, "current"), OLD);
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("not ready, the old release still running and ready: rolled-back without a restart", async () => {
    const root = setup(OLD, "0.43.0-0000000");
    makeRelease(root, "0.43.0-0000000");
    const svc = fakeService(root, ["not-ready-old-kept"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "rolled-back");
    assert.equal(readLink(root, "current"), OLD);
    assert.equal(readLink(root, "previous"), "0.43.0-0000000");
    assert.deepEqual(svc.restarts, [NEW]);
    assert.match(r.message, /not restarted/);
  });

  it("not ready and nothing runs: links restored, one recovery restart: rolled-back", async () => {
    const root = setup(OLD);
    const svc = fakeService(root, ["not-ready-down", "ready"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "rolled-back");
    assert.equal(readLink(root, "current"), OLD);
    assert.equal(readLink(root, "previous"), undefined);
    assert.deepEqual(svc.restarts, [NEW, OLD]);
  });

  it("recovery restart also fails: failed, links still restored", async () => {
    const root = setup(OLD);
    const svc = fakeService(root, ["not-ready-down", "not-ready-down"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "failed");
    assert.equal(readLink(root, "current"), OLD);
    assert.match(r.message, /gateway\.err\.log/);
    assert.equal(svc.restarts.length, 2);
  });

  it("the recovered process reports another release: failed, not rolled-back", async () => {
    const root = setup(OLD);
    const svc = fakeService(root, ["not-ready-down", "ready-other-release"], { running: OLD });
    assert.equal((await activateRelease({ root, name: NEW }, svc.deps)).outcome, "failed");
  });

  it("links changed by someone else meanwhile are left as they are", async () => {
    const root = setup(OLD);
    makeRelease(root, "0.46.0-1111111");
    const svc = fakeService(root, ["not-ready-down", "ready"], { running: OLD });
    const restart = svc.deps.restart;
    let first = true;
    svc.deps.restart = async () => {
      const r = await restart();
      if (first) pointLink(root, "current", "0.46.0-1111111");
      first = false;
      return r;
    };
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(readLink(root, "current"), "0.46.0-1111111");
    assert.match(r.message, /left as they are/);
  });

  it("the restart throws after the links flipped: links restored, observed, one recovery restart: rolled-back", async () => {
    const root = setup(OLD);
    const svc = fakeService(root, ["throws", "ready"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "rolled-back");
    assert.equal(readLink(root, "current"), OLD);
    assert.deepEqual(svc.restarts, [NEW, OLD]);
    assert.match(r.message, /EAGAIN/);
  });

  it("the restart throws and so does the recovery: failed, with both errors, links restored", async () => {
    const root = setup(OLD);
    const svc = fakeService(root, ["throws", "throws"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "failed");
    assert.equal(r.message.match(/EAGAIN/g)?.length, 2);
    assert.equal(readLink(root, "current"), OLD);
    assert.equal(svc.restarts.length, 2);
  });

  it("current already names it and the restart throws: failed, links untouched", async () => {
    const root = setup(NEW, OLD);
    const svc = fakeService(root, ["throws"], { running: OLD });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "failed");
    assert.equal(readLink(root, "current"), NEW);
    assert.match(r.message, /EAGAIN/);
  });

  it("first-ever deploy, restart refused: the current link it created is removed", async () => {
    const root = setup();
    const svc = fakeService(root, ["unknown"], { where: "plist-current" });
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "refused");
    assert.equal(readLink(root, "current"), undefined);
    assert.equal(readLink(root, "previous"), undefined);
    assert.match(r.message, /removed the current link/);
  });

  it("first-ever deploy, restart refused, current repointed meanwhile: left as it is", async () => {
    const root = setup();
    const svc = fakeService(root, ["unknown"], { where: "plist-current" });
    const restart = svc.deps.restart;
    svc.deps.restart = async () => {
      pointLink(root, "current", OLD);
      return restart();
    };
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "refused");
    assert.equal(readLink(root, "current"), OLD);
  });

  it("first-ever deploy that never becomes ready: failed, nothing to roll back to", async () => {
    const root = setup();
    const svc = fakeService(root, ["not-ready-down"]);
    const r = await activateRelease({ root, name: NEW }, svc.deps);
    assert.equal(r.outcome, "failed");
    assert.equal(svc.restarts.length, 1);
  });
});

describe("rollbackRelease", () => {
  const home = useIsolatedHome("pmk-deploy-rollback-");

  it("activates previous", async () => {
    const root = releasesRoot(home.dir());
    makeRelease(root, OLD);
    makeRelease(root, NEW);
    pointLink(root, "current", NEW);
    pointLink(root, "previous", OLD);
    const r = await rollbackRelease(root, fakeService(root, ["ready"], { running: NEW }).deps);
    assert.equal(r.outcome, "activated");
    assert.equal(readLink(root, "current"), OLD);
    assert.equal(readLink(root, "previous"), NEW);
  });

  it("to an older build that stamps startedAt 20 s late, through launchd: activated once it reports ready", async () => {
    const root = releasesRoot(home.dir());
    makeRelease(root, OLD);
    makeRelease(root, NEW);
    pointLink(root, "current", NEW);
    pointLink(root, "previous", OLD);
    const w = new FakeLaunchd({ readyMs: 22_000 });
    w.launchdRunning({ release: NEW, args: ["/usr/bin/node", currentEntry(root), "gateway", "start"] });
    const sd = w.deps();
    const r = await rollbackRelease(root, {
      observe: () => observe(sd),
      plistEntry: () => currentEntry(root),
      restart: () => {
        w.o.release = readLink(root, "current");
        w.o.stampLateMs = w.o.release === OLD ? 20_000 : 0;
        return restartService(sd);
      },
    });
    assert.equal(r.outcome, "activated", r.message);
    assert.equal(readLink(root, "current"), OLD);
  });

  it("throws when there is no previous release", async () => {
    const root = releasesRoot(home.dir());
    fs.mkdirSync(root, { recursive: true });
    await assert.rejects(rollbackRelease(root, fakeService(root, ["ready"]).deps), /no previous release/);
  });
});
