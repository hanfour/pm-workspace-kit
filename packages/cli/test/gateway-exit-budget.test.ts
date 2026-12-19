import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { exitBudget, SERVICE_EXIT_TIMEOUT_S, STANDALONE_STOP_WAIT_S, standaloneEnv, supervisorFromEnv } from "../src/gateway/service-control/run-state";
import { buildPlist } from "../src/commands/gateway/service";

/**
 * Measured on macOS with `launchctl print` after a real bootstrap: an unset
 * ExitTimeOut loads as 5 s, and any value above 60 loads as 60. Before these
 * were checked, the plist said 95 and the drain was 90 s, so launchd killed
 * the gateway mid-drain however the plist was written.
 */
const LAUNCHD_EXIT_TIMEOUT_MAX_S = 60;

describe("under launchd, the exit fits inside what launchd allows", () => {
  const b = exitBudget("launchd");

  it("the plist asks for no more than launchd grants", () => {
    assert.ok(SERVICE_EXIT_TIMEOUT_S <= LAUNCHD_EXIT_TIMEOUT_MAX_S, `${SERVICE_EXIT_TIMEOUT_S} s > ${LAUNCHD_EXIT_TIMEOUT_MAX_S} s`);
  });

  it("the process is gone before launchd kills it", () => {
    assert.ok(b.drainMs < b.deadlineMs);
    assert.ok(b.deadlineMs < SERVICE_EXIT_TIMEOUT_S * 1000, `${b.deadlineMs} ms ≥ ${SERVICE_EXIT_TIMEOUT_S} s`);
  });

  it("install-service writes that ExitTimeOut", () => {
    const xml = buildPlist({ nodePath: "/usr/bin/node", distEntry: "/r/current/index.js", home: "/Users/x", workingDir: "/ws" });
    assert.match(xml, new RegExp(`<key>ExitTimeOut</key><integer>${SERVICE_EXIT_TIMEOUT_S}</integer>`));
  });
});

describe("a standalone gateway keeps the drain it always had", () => {
  // Nothing kills a standalone process early, so shortening its drain would
  // only cut work it used to finish.
  const b = exitBudget(null);

  it("90 s drain, gone by 94 s", () => {
    assert.deepEqual(b, { drainMs: 90_000, deadlineMs: 94_000 });
  });

  it("stop and restart wait past its deadline, so a restart never starts a second gateway beside it", () => {
    assert.ok(STANDALONE_STOP_WAIT_S * 1000 > b.deadlineMs, `${STANDALONE_STOP_WAIT_S} s ≤ ${b.deadlineMs} ms`);
  });
});

describe("which budget a process takes", () => {
  it("the generated plist's PMK_SERVICE=launchd means launchd; anything else is standalone", () => {
    assert.equal(supervisorFromEnv({ PMK_SERVICE: "launchd" }), "launchd");
    assert.equal(supervisorFromEnv({}), null);
    assert.equal(supervisorFromEnv({ PMK_SERVICE: "other" }), null);
  });

  it("a gateway restart starts outside launchd is standalone even when launched from a launchd process", () => {
    const fromLaunchd = { PMK_SERVICE: "launchd", PMK_SERVICE_LABEL: "com.pmk.gateway", XPC_SERVICE_NAME: "com.pmk.gateway", PATH: "/bin", HOME: "/h" };
    const env = standaloneEnv(fromLaunchd);
    assert.equal(supervisorFromEnv(env), null);
    assert.deepEqual(env, { PATH: "/bin", HOME: "/h" });
    assert.equal(fromLaunchd.PMK_SERVICE, "launchd", "the caller's environment is not changed");
  });
});
