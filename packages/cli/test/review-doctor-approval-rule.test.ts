// `gateway doctor` says which approval rule is in force: the measured methods
// mra reports, or the provider-name rule when it reports none.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { reviewDoctorCheck } from "../src/gateway/doctor-checks/review";

function describeJson(extra: Record<string, unknown>): string {
  return JSON.stringify({
    protocolVersion: "1.0",
    capabilities: { analysisOnly: true, shaBinding: true, sanitizedContext: true, blockerUnion: true, resultArtifact: true },
    providers: ["codex", "claude"],
    ...extra,
  });
}

describe("doctor, approval rule", () => {
  let tmp: string;
  let oldEnv: Record<string, string | undefined>;

  function installMra(json: string): void {
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "describe.json"), json);
    fs.writeFileSync(
      path.join(bin, "mra"),
      `#!/bin/sh\nif [ "$1" = integration ] && [ "$2" = describe ]; then cat "${path.join(bin, "describe.json")}"; exit 0; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${oldEnv.PATH ?? ""}`;
  }

  const check = (approval: Record<string, unknown>) => reviewDoctorCheck({
    configPath: "/nonexistent/gateway.json",
    config: { review: { enabled: true, approval: { enabled: true, ...approval } } },
  } as never);

  beforeEach(() => {
    oldEnv = { PATH: process.env.PATH, PMK_SKIP_MRA_PROBE: process.env.PMK_SKIP_MRA_PROBE };
    delete process.env.PMK_SKIP_MRA_PROBE;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-doctor-rule-"));
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(oldEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("reports the legacy rule when mra states no methods, and keeps the switch warning", async () => {
    installMra(describeJson({}));
    const res = await check({ allowClaudeProvider: true });
    assert.match(res.message, /approvalRule=legacy/);
    assert.match(res.message, /allowClaudeProvider=on — an approve may rest on a review that ran on claude/);
  });

  it("lists the measured methods, with their confirmers", async () => {
    installMra(describeJson({ approvalMethods: [{ primary: "codex", confirm: null }, { primary: "claude", confirm: "codex" }] }));
    const res = await check({});
    assert.match(res.message, /approvalRule=measured \(codex, claude confirmed by codex\)/);
  });

  it("says no method has passed when the list is empty, and that the switch has no effect", async () => {
    installMra(describeJson({ approvalMethods: [] }));
    const res = await check({ allowClaudeProvider: true });
    assert.match(res.message, /approvalRule=measured \(no method has passed measurement\)/);
    assert.match(res.message, /allowClaudeProvider=on has no effect/);
    assert.ok(!/may rest on a review that ran on claude/.test(res.message));
  });
});
