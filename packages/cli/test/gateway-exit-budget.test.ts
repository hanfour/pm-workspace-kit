import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { SERVICE_EXIT_TIMEOUT_S } from "../src/gateway/run-state";
import { GRACEFUL_DRAIN_MS, TERMINATE_DEADLINE_MS } from "../src/gateway/terminate";
import { buildPlist } from "../src/commands/gateway/service";

/**
 * Measured on macOS with `launchctl print` after a real bootstrap: an unset
 * ExitTimeOut loads as 5 s, and any value above 60 loads as 60. Before these
 * were checked, the plist said 95 and the drain was 90 s, so launchd killed
 * the gateway mid-drain however the plist was written.
 */
const LAUNCHD_EXIT_TIMEOUT_MAX_S = 60;

describe("the gateway's exit fits inside what launchd allows", () => {
  it("the plist asks for no more than launchd grants", () => {
    assert.ok(SERVICE_EXIT_TIMEOUT_S <= LAUNCHD_EXIT_TIMEOUT_MAX_S, `${SERVICE_EXIT_TIMEOUT_S} s > ${LAUNCHD_EXIT_TIMEOUT_MAX_S} s`);
  });

  it("the process is gone before launchd kills it", () => {
    assert.ok(GRACEFUL_DRAIN_MS < TERMINATE_DEADLINE_MS);
    assert.ok(TERMINATE_DEADLINE_MS < SERVICE_EXIT_TIMEOUT_S * 1000, `${TERMINATE_DEADLINE_MS} ms ≥ ${SERVICE_EXIT_TIMEOUT_S} s`);
  });

  it("install-service writes that ExitTimeOut", () => {
    const xml = buildPlist({ nodePath: "/usr/bin/node", distEntry: "/r/current/index.js", home: "/Users/x", workingDir: "/ws" });
    assert.match(xml, new RegExp(`<key>ExitTimeOut</key><integer>${SERVICE_EXIT_TIMEOUT_S}</integer>`));
  });
});
