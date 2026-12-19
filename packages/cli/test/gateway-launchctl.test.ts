import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PRINT_TIMEOUT_MS, printService, reloadSteps } from "../src/gateway/service-control/launchctl";

/** A stand-in for launchctl: never touches the real one. */
function fakeBinary(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-fake-launchctl-"));
  const file = path.join(dir, "launchctl");
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

describe("launchctl print is read-only and never hangs", () => {
  it("asks only for print of the one label", () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pmk-fake-launchctl-log-")), "args");
    const r = printService("com.pmk.gateway", 501, { binary: fakeBinary(`echo "$@" > ${log}; echo "gui/501/com.pmk.gateway = {"`) });
    assert.deepEqual(r, { kind: "printed", text: "gui/501/com.pmk.gateway = {\n" });
    assert.equal(fs.readFileSync(log, "utf8").trim(), "print gui/501/com.pmk.gateway");
  });

  it("a print that never returns is 'failed' with the timeout, never 'not listed'", () => {
    const started = Date.now();
    const r = printService("com.pmk.gateway", 501, { binary: fakeBinary("sleep 30"), timeoutMs: 300 });
    assert.equal(r.kind, "failed");
    assert.match(r.kind === "failed" ? r.reason : "", /did not return within/);
    assert.ok(Date.now() - started < 5000);
  });

  it("exit 113 (Could not find service) means the label is not listed", () => {
    const r = printService("com.pmk.gateway", 501, { binary: fakeBinary('echo "Could not find service" >&2; exit 113') });
    assert.deepEqual(r, { kind: "not-listed" });
  });

  for (const [code, what] of [[112, "a missing domain"], [64, "a malformed argument"], [1, "any other exit"]] as const) {
    it(`exit ${code} (${what}) says nothing about the label: failed`, () => {
      const r = printService("com.pmk.gateway", 501, { binary: fakeBinary(`exit ${code}`) });
      assert.deepEqual(r, { kind: "failed", reason: `launchctl print exited ${code}` });
    });
  }

  it("a launchctl that cannot be run is 'failed', not 'not listed'", () => {
    const r = printService("com.pmk.gateway", 501, { binary: path.join(os.tmpdir(), "pmk-no-such-launchctl") });
    assert.equal(r.kind, "failed");
  });

  it("an unsafe label is refused without running anything", () => {
    const r = printService("../evil", 501, { binary: fakeBinary("exit 0") });
    assert.equal(r.kind, "failed");
  });

  it("the default timeout is a few seconds", () => {
    assert.ok(PRINT_TIMEOUT_MS > 0 && PRINT_TIMEOUT_MS <= 10_000);
  });
});

describe("reloadSteps", () => {
  it("bootout, wait until print reports not found, bootstrap with a retry note, and why", () => {
    const steps = reloadSteps(501, "/Users/x/Library/LaunchAgents/com.pmk.gateway.plist");
    const text = steps.join("\n");
    assert.match(steps[0], /^1\. launchctl bootout gui\/501\/com\.pmk\.gateway$/);
    assert.match(steps[1], /wait until `launchctl print gui\/501\/com\.pmk\.gateway` reports the service is not found/);
    assert.match(steps[2], /launchctl bootstrap gui\/501 \/Users\/x\/Library\/LaunchAgents\/com\.pmk\.gateway\.plist/);
    assert.match(steps[2], /retry if it says Input\/output error/);
    assert.match(text, /bootout returns while the job is still unloading/);
    assert.equal(steps.filter((l) => l.startsWith("Why")).length, 1);
    for (const line of steps) assert.doesNotMatch(line, /bootout.*&&.*bootstrap/);
  });
});
