// How long the gateway lets one review run. mra states its own bound
// (`limits.reviewMaxRunSeconds`); the gateway waits that long plus a margin,
// so it never stops a run mra itself still considers on time.
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mraIntegrationCapabilities, reviewRunTimeoutMs, runMraReview } from "../src/adapters/mra";

const DEFAULT_MS = 1_200_000;
const SHA = "a".repeat(40);
const BASE = "b".repeat(40);

function describeJson(limits?: unknown): string {
  return JSON.stringify({
    protocolVersion: "1.0",
    capabilities: { analysisOnly: true, shaBinding: true, sanitizedContext: true, blockerUnion: true, resultArtifact: true },
    providers: ["codex"],
    ...(limits === undefined ? {} : { limits }),
  });
}

describe("the gateway's time limit for a review run", () => {
  let tmp: string;
  let oldEnv: Record<string, string | undefined>;
  let installs = 0;

  /**
   * A fake mra whose `integration describe` prints `describe`, and whose
   * review commands never finish by themselves. A new path per install, so
   * the adapter's capability cache never answers for an earlier fake.
   */
  function installMra(describe: string | undefined): string {
    const bin = path.join(tmp, `bin-${(installs += 1)}`);
    fs.mkdirSync(bin, { recursive: true });
    const describeFile = path.join(bin, "describe.json");
    if (describe !== undefined) fs.writeFileSync(describeFile, describe);
    const binary = path.join(bin, "mra");
    fs.writeFileSync(
      binary,
      [
        "#!/bin/sh",
        `if [ "$1" = integration ] && [ "$2" = describe ]; then ${describe === undefined ? "exit 1" : `cat "${describeFile}"; exit 0`}; fi`,
        'if [ "$1" = --help ]; then echo "--provider"; exit 0; fi',
        "exec sleep 60",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${oldEnv.PATH ?? ""}`;
    return binary;
  }

  beforeEach(() => {
    oldEnv = { PATH: process.env.PATH, PMK_SKIP_MRA_PROBE: process.env.PMK_SKIP_MRA_PROBE };
    delete process.env.PMK_SKIP_MRA_PROBE;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-review-limit-"));
  });
  afterEach(() => {
    mock.timers.reset();
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("reads the bound mra states", () => {
    const binary = installMra(describeJson({ reviewMaxRunSeconds: 5409 }));
    assert.deepEqual(mraIntegrationCapabilities(binary)?.limits, { reviewMaxRunSeconds: 5409 });
    assert.equal(reviewRunTimeoutMs(binary), (5409 + 120) * 1000);
  });

  it("keeps today's limit for an mra that states no bound", () => {
    const binary = installMra(describeJson());
    assert.ok(mraIntegrationCapabilities(binary), "the capabilities are still accepted");
    assert.equal(mraIntegrationCapabilities(binary)?.limits, undefined);
    assert.equal(reviewRunTimeoutMs(binary), DEFAULT_MS);
  });

  it("keeps today's limit for an mra without `integration describe`", () => {
    assert.equal(reviewRunTimeoutMs(installMra(undefined)), DEFAULT_MS);
  });

  for (const [name, limits] of [
    ["a fraction", { reviewMaxRunSeconds: 1800.5 }],
    ["zero", { reviewMaxRunSeconds: 0 }],
    ["a negative number", { reviewMaxRunSeconds: -5 }],
    ["a string", { reviewMaxRunSeconds: "1800" }],
    ["null (mra's watchdog is off)", { reviewMaxRunSeconds: null }],
    ["more than six hours", { reviewMaxRunSeconds: 6 * 60 * 60 + 1 }],
    ["not an object", 1800],
  ] as const) {
    it(`ignores a bound that is ${name}, and still accepts the capabilities`, () => {
      const binary = installMra(describeJson(limits));
      const capabilities = mraIntegrationCapabilities(binary);
      assert.ok(capabilities, "an unusable bound does not cost the protocol");
      assert.equal(capabilities.limits, undefined);
      assert.equal(reviewRunTimeoutMs(binary), DEFAULT_MS);
    });
  }

  it("accepts a bound of exactly six hours", () => {
    assert.equal(reviewRunTimeoutMs(installMra(describeJson({ reviewMaxRunSeconds: 21_600 }))), (21_600 + 120) * 1000);
  });

  it("an explicit limit wins over the bound mra states", () => {
    assert.equal(reviewRunTimeoutMs(installMra(describeJson({ reviewMaxRunSeconds: 5409 })), 30_000), 30_000);
  });

  /** Runs a review against a fake mra that never finishes, and returns how it ended. */
  async function whenStopped(args: Partial<Parameters<typeof runMraReview>[0]>): Promise<Awaited<ReturnType<typeof runMraReview>>> {
    // Only setTimeout is faked: the run's own limit and the stop that follows
    // it fire by ticking, while the child process runs for real.
    mock.timers.enable({ apis: ["setTimeout"] });
    let ended: Awaited<ReturnType<typeof runMraReview>> | undefined;
    const run = runMraReview({ workspace: tmp, project: "widgets", pr: 7, strategy: "standard", cwd: tmp, ...args })
      .then((res) => (ended = res));
    for (let i = 0; i < 2000 && ended === undefined; i += 1) {
      mock.timers.tick(30_000);
      await new Promise((r) => setImmediate(r));
    }
    mock.timers.reset();
    return run;
  }
  const reasonWhenStopped = async (args: Partial<Parameters<typeof runMraReview>[0]>): Promise<string> =>
    (await whenStopped(args)).reason ?? "(no reason)";

  it("a run the gateway stopped at its limit says so in a flag, on both paths", { timeout: 60_000 }, async () => {
    installMra(describeJson());
    for (const args of [
      { providerMode: "codex", path: "protocol", expectedHeadSha: SHA, baseSha: BASE, timeoutMs: 45_000 },
      { providerMode: "claude", path: "legacy", expectedHeadSha: SHA, timeoutMs: 45_000 },
    ] as const) {
      const res = await whenStopped(args);
      assert.deepEqual([res.ok, res.timedOut], [false, true], args.path);
    }
  });

  it("a protocol run is stopped at mra's bound plus the margin", { timeout: 60_000 }, async () => {
    installMra(describeJson({ reviewMaxRunSeconds: 5409 }));
    const reason = await reasonWhenStopped({ providerMode: "codex", path: "protocol", expectedHeadSha: SHA, baseSha: BASE });
    assert.equal(reason, `mra timed out after ${(5409 + 120) * 1000}ms`);
  });

  it("a run where mra posts by itself is stopped at the same bound", { timeout: 60_000 }, async () => {
    installMra(describeJson({ reviewMaxRunSeconds: 5409 }));
    const reason = await reasonWhenStopped({ providerMode: "claude", path: "legacy", expectedHeadSha: SHA });
    assert.equal(reason, `mra timed out after ${(5409 + 120) * 1000}ms`);
  });

  it("both kinds of run keep today's limit when mra states no bound", { timeout: 60_000 }, async () => {
    installMra(describeJson());
    assert.equal(
      await reasonWhenStopped({ providerMode: "codex", path: "protocol", expectedHeadSha: SHA, baseSha: BASE }),
      `mra timed out after ${DEFAULT_MS}ms`,
    );
    assert.equal(
      await reasonWhenStopped({ providerMode: "claude", path: "legacy", expectedHeadSha: SHA }),
      `mra timed out after ${DEFAULT_MS}ms`,
    );
  });

  it("an explicit limit on the run wins at both", { timeout: 60_000 }, async () => {
    installMra(describeJson({ reviewMaxRunSeconds: 5409 }));
    assert.equal(
      await reasonWhenStopped({ providerMode: "codex", path: "protocol", expectedHeadSha: SHA, baseSha: BASE, timeoutMs: 45_000 }),
      "mra timed out after 45000ms",
    );
    assert.equal(
      await reasonWhenStopped({ providerMode: "claude", path: "legacy", expectedHeadSha: SHA, timeoutMs: 45_000 }),
      "mra timed out after 45000ms",
    );
  });

  it("an mra too old to take a provider is reported as outdated and not retryable, without starting a review", async () => {
    const bin = path.join(tmp, `bin-old-${(installs += 1)}`);
    fs.mkdirSync(bin, { recursive: true });
    const binary = path.join(bin, "mra");
    fs.writeFileSync(binary, ["#!/bin/sh", 'if [ "$1" = integration ]; then exit 1; fi', 'echo "review --pr N"', "exit 0", ""].join("\n"), { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${oldEnv.PATH ?? ""}`;
    const res = await runMraReview({ workspace: tmp, project: "widgets", pr: 7, strategy: "standard", cwd: tmp, providerMode: "codex", path: "legacy" });
    assert.equal(res.ok, false);
    assert.equal(res.mraOutdated, true);
    assert.equal(res.retryable, false);
  });

  it("an mra whose capability check fails is not called outdated", async () => {
    const bin = path.join(tmp, `bin-broken-${(installs += 1)}`);
    fs.mkdirSync(bin, { recursive: true });
    const binary = path.join(bin, "mra");
    fs.writeFileSync(binary, ["#!/bin/sh", 'if [ "$1" = integration ]; then exit 1; fi', 'if [ "$1" = --help ]; then exit 3; fi', "exit 1", ""].join("\n"), { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${oldEnv.PATH ?? ""}`;
    const res = await runMraReview({ workspace: tmp, project: "widgets", pr: 7, strategy: "standard", cwd: tmp, providerMode: "codex", path: "legacy" });
    assert.equal(res.ok, false);
    assert.equal(res.mraOutdated, undefined);
    assert.equal(res.retryable, undefined);
  });
});
