// `approvalMethods` in `mra integration describe`: absent stays absent, a valid
// list is kept, anything malformed in a present field becomes an empty list.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mraApprovalMethods, mraIntegrationCapabilities } from "../src/adapters/mra";

function describeJson(extra: Record<string, unknown>): string {
  return JSON.stringify({
    protocolVersion: "1.0",
    capabilities: { analysisOnly: true, shaBinding: true, sanitizedContext: true, blockerUnion: true, resultArtifact: true },
    providers: ["codex", "claude"],
    ...extra,
  });
}

describe("approvalMethods from the mra probe", () => {
  let tmp: string;
  let oldEnv: Record<string, string | undefined>;
  let installs = 0;

  function installMra(json: string): string {
    const bin = path.join(tmp, `bin-${(installs += 1)}`);
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "describe.json"), json);
    const binary = path.join(bin, "mra");
    fs.writeFileSync(
      binary,
      `#!/bin/sh\nif [ "$1" = integration ] && [ "$2" = describe ]; then cat "${path.join(bin, "describe.json")}"; exit 0; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${oldEnv.PATH ?? ""}`;
    return binary;
  }

  const methodsOf = (extra: Record<string, unknown>) => mraIntegrationCapabilities(installMra(describeJson(extra)))?.approvalMethods;

  beforeEach(() => {
    oldEnv = { PATH: process.env.PATH, PMK_SKIP_MRA_PROBE: process.env.PMK_SKIP_MRA_PROBE };
    delete process.env.PMK_SKIP_MRA_PROBE;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-approval-methods-"));
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(oldEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("stays undefined when the field is absent", () => {
    assert.equal(methodsOf({}), undefined);
    assert.equal(methodsOf({ approvalMethods: undefined }), undefined);
  });

  it("keeps a valid list, including the reviewer block being ignored", () => {
    const methods = [{ primary: "codex", confirm: null }, { primary: "claude", confirm: "codex" }];
    assert.deepEqual(methodsOf({ approvalMethods: methods, reviewer: { fingerprint: "x", settings: {} } }), methods);
  });

  it("keeps an empty list as empty, not absent", () => {
    assert.deepEqual(methodsOf({ approvalMethods: [] }), []);
  });

  for (const [name, bad] of [
    ["null", null],
    ["an object", { primary: "codex", confirm: null }],
    ["a string", "codex"],
    ["a non-object entry", ["codex"]],
    ["a null entry", [null]],
    ["an unknown primary", [{ primary: "grok", confirm: null }]],
    ["a missing primary", [{ confirm: null }]],
    ["an unknown confirm", [{ primary: "codex", confirm: "grok" }]],
    ["a missing confirm", [{ primary: "codex" }]],
    ["a reviewer confirming itself", [{ primary: "codex", confirm: "codex" }]],
    ["one bad entry among good ones", [{ primary: "codex", confirm: null }, { primary: 3, confirm: null }]],
  ] as const) {
    it(`fails closed to an empty list on ${name}`, () => {
      assert.deepEqual(methodsOf({ approvalMethods: bad }), []);
    });
  }

  it("mraApprovalMethods says no rule when a readable mra states none", () => {
    installMra(describeJson({}));
    assert.equal(mraApprovalMethods(), undefined);
  });

  it("mraApprovalMethods is unreadable, not 'no rule', when the probe gives nothing", () => {
    installMra("not json");
    assert.equal(mraApprovalMethods(), "unreadable");
  });

  it("mraApprovalMethods reads the mra on PATH", () => {
    installMra(describeJson({ approvalMethods: [{ primary: "codex", confirm: null }] }));
    assert.deepEqual(mraApprovalMethods(), [{ primary: "codex", confirm: null }]);
  });
});
