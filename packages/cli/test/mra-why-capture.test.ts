// The history capture a review runs first (`mra why --capture-diff`), and the
// flag that tells the review to read what it captured (`MRA_REVIEW_WHY=1`).
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runMraReview } from "../src/adapters/mra";
import { runMraWhyCapture } from "../src/adapters/mra-why-capture";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const CAPTURE_JSON = JSON.stringify({
  schema: "io.mra.why-capture/v1", ranges: 4, lookedUp: 4, commits: 3, prs: 2, captured: 2, stopped: null, errors: 0,
});
const DESCRIBE_JSON = JSON.stringify({
  protocolVersion: "1.0",
  capabilities: { analysisOnly: true, shaBinding: true, sanitizedContext: true, blockerUnion: true, resultArtifact: true },
  providers: ["codex"],
});

type WhyBehaviour = "json" | "bad-json" | "wrong-schema" | "exit-2" | "hang" | "needs-online";

describe("mra why --capture-diff before a review", () => {
  let tmp: string;
  let oldEnv: Record<string, string | undefined>;
  let installs = 0;
  let callsFile: string;
  let envFile: string;

  /**
   * A fake mra. `why --help` lists `--capture-diff` only when `capture` is set;
   * `why` itself behaves as `why` says. Every call is logged as
   * `cwd|MRA_WORKSPACE|GH_TOKEN|argv`, and a review writes its env to envFile.
   * A new path per install, so no capability cache answers for an earlier fake.
   */
  function installMra(opts: { capture?: boolean; why?: WhyBehaviour; topHelpHasWhy?: boolean; topHelpFails?: boolean } = {}): string {
    const bin = path.join(tmp, `bin-${(installs += 1)}`);
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "capture.json"), CAPTURE_JSON);
    fs.writeFileSync(path.join(bin, "describe.json"), DESCRIBE_JSON);
    const why = opts.why ?? "json";
    const whyBody = {
      json: `cat "${bin}/capture.json"; exit 0`,
      "bad-json": "echo 'not json'; exit 0",
      "wrong-schema": `echo '{"schema":"io.mra.other/v1","captured":1,"prs":1,"stopped":null}'; exit 0`,
      "exit-2": "echo 'unknown project: secret-ish stderr' >&2; exit 2",
      hang: "exec sleep 60",
      "needs-online": `if [ -n "$MRA_WHY_OFFLINE" ]; then exit 3; fi; cat "${bin}/capture.json"; exit 0`,
    }[why];
    const topHelp = opts.topHelpFails ? "exit 1" : `echo "  review <project> --pr <n> --provider <p>"; ${opts.topHelpHasWhy === false ? "" : 'echo "  why <project> <path>[:<start>-<end>] [--json]";'} exit 0`;
    fs.writeFileSync(
      path.join(bin, "mra"),
      [
        "#!/bin/sh",
        `echo "$PWD|$MRA_WORKSPACE|$GH_TOKEN|$*" >> "${callsFile}"`,
        `if [ "$1" = --help ]; then ${topHelp}; fi`,
        `if [ "$1" = why ] && [ "$2" = --help ]; then echo "usage: mra why <project> <path> [--json]"; ${opts.capture === false ? "" : 'echo "       mra why <project> --capture-diff <base>...<head> --json";'} exit 0; fi`,
        `if [ "$1" = why ]; then ${whyBody}; fi`,
        `if [ "$1" = integration ] && [ "$2" = describe ]; then cat "${bin}/describe.json"; exit 0; fi`,
        `env > "${envFile}"`,
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${oldEnv.PATH ?? ""}`;
    return path.join(bin, "mra");
  }

  const calls = (): string[] => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split("\n") : []);
  const whyCalls = (): string[] => calls().filter((c) => / why \S+ --capture-diff /.test(` ${c.split("|")[3]}`));
  const reviewEnvVar = (name: string): string | undefined =>
    fs.readFileSync(envFile, "utf8").split("\n").find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1);

  beforeEach(() => {
    oldEnv = {
      PATH: process.env.PATH,
      PMK_SKIP_MRA_PROBE: process.env.PMK_SKIP_MRA_PROBE,
      MRA_REVIEW_WHY: process.env.MRA_REVIEW_WHY,
      MRA_WORKSPACE: process.env.MRA_WORKSPACE,
      MRA_WHY_OFFLINE: process.env.MRA_WHY_OFFLINE,
    };
    delete process.env.PMK_SKIP_MRA_PROBE;
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pmk-why-capture-")));
    callsFile = path.join(tmp, "calls.log");
    envFile = path.join(tmp, "review.env");
  });
  afterEach(() => {
    mock.timers.reset();
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const capture = (over: Partial<Parameters<typeof runMraWhyCapture>[0]> = {}) =>
    runMraWhyCapture({ project: "widgets", cwd: tmp, headSha: HEAD, baseSha: BASE, ...over });

  it("runs `mra why <project> --capture-diff <base>...<head> --json` in the review workspace and reads its counts", async () => {
    process.env.MRA_WORKSPACE = "/somewhere/else";
    installMra();
    const res = await capture({ token: "pinned-token" });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(res.ok);
    assert.deepEqual({ captured: res.captured, prs: res.prs, stopped: res.stopped }, { captured: 2, prs: 2, stopped: null });
    assert.ok(res.ms >= 0);
    const [call] = whyCalls();
    assert.ok(call, `a capture call was made: ${calls().join(" / ")}`);
    assert.equal(call, `${tmp}|${tmp}|pinned-token|why widgets --capture-diff ${BASE}...${HEAD} --json`);
  });

  it("captures online even when the gateway's own env says MRA_WHY_OFFLINE", async () => {
    process.env.MRA_WHY_OFFLINE = "1";
    installMra({ why: "needs-online" });
    const res = await capture({});
    assert.equal(res.ok, true, JSON.stringify(res));
  });

  it("reads a capture that stopped at its budget", async () => {
    installMra();
    fs.writeFileSync(path.join(tmp, `bin-${installs}`, "capture.json"), JSON.stringify({
      schema: "io.mra.why-capture/v1", ranges: 30, lookedUp: 12, commits: 9, prs: 7, captured: 6, stopped: "budget-seconds", errors: 1,
    }));
    const res = await capture();
    assert.ok(res.ok);
    assert.equal(res.stopped, "budget-seconds");
  });

  for (const [name, why] of [
    ["exits non-zero", "exit-2"],
    ["prints something that is not JSON", "bad-json"],
    ["prints another schema", "wrong-schema"],
  ] as const) {
    it(`fails when mra ${name}`, async () => {
      installMra({ why });
      const res = await capture();
      assert.equal(res.ok, false);
    });
  }

  it("never runs a capture on an mra whose `why` has no --capture-diff", async () => {
    installMra({ capture: false });
    const res = await capture();
    assert.equal(res.ok, false);
    assert.deepEqual(whyCalls(), []);
  });

  it("never asks `mra why --help` of an mra that has no `why` at all", async () => {
    // An mra older than `why` could read `why --help` as project names to launch.
    installMra({ topHelpHasWhy: false });
    const res = await capture();
    assert.equal(res.ok, false);
    assert.deepEqual(calls().map((c) => c.split("|")[3]), ["--help"]);
  });

  it("a probe that fails says nothing about the mra: no capture now, asked again next time", async () => {
    installMra({ topHelpFails: true });
    assert.equal((await capture()).ok, false);
    assert.deepEqual(whyCalls(), []);
    // Same binary path, now answering: the earlier failure was not cached as "no".
    const bin = path.join(tmp, `bin-${installs}`, "mra");
    fs.writeFileSync(bin, fs.readFileSync(bin, "utf8").replace(/if \[ "\$1" = --help \]; then exit 1; fi/, 'if [ "$1" = --help ]; then echo "  why <project>"; exit 0; fi'));
    assert.equal((await capture()).ok, true);
  });

  it("an mra upgraded in place to take --capture-diff is asked again", async () => {
    installMra({ capture: false });
    assert.equal((await capture()).ok, false);
    const bin = path.join(tmp, `bin-${installs}`, "mra");
    fs.writeFileSync(bin, fs.readFileSync(bin, "utf8").replace('"usage: mra why <project> <path> [--json]";', '"usage: mra why <project> <path> [--json]"; echo "  --capture-diff";'));
    const res = await capture();
    assert.equal(res.ok, true, JSON.stringify(res));
  });

  it("an mra behind an unchanged shim that gains --capture-diff is asked again after 60 seconds", async () => {
    installMra({ capture: false });
    const dir = path.join(tmp, `bin-${installs}`);
    fs.renameSync(path.join(dir, "mra"), path.join(dir, "mra-real"));
    fs.writeFileSync(path.join(dir, "mra"), `#!/bin/sh\nexec "${dir}/mra-real" "$@"\n`, { mode: 0o755 });
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    assert.equal((await capture()).ok, false);
    const real = path.join(dir, "mra-real");
    fs.writeFileSync(real, fs.readFileSync(real, "utf8").replace('"usage: mra why <project> <path> [--json]";', '"usage: mra why <project> <path> [--json]"; echo "  --capture-diff";'));
    mock.timers.tick(30_000);
    assert.equal((await capture()).ok, false, "a fresh no still answers within 60 s");
    mock.timers.tick(31_000);
    const res = await capture();
    assert.equal(res.ok, true, JSON.stringify(res));
  });

  it("an mra behind an unchanged shim rolled back to one without `why` is never asked to capture after 60 seconds", async () => {
    installMra();
    const dir = path.join(tmp, `bin-${installs}`);
    fs.renameSync(path.join(dir, "mra"), path.join(dir, "mra-real"));
    fs.writeFileSync(path.join(dir, "mra"), `#!/bin/sh\nexec "${dir}/mra-real" "$@"\n`, { mode: 0o755 });
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    assert.equal((await capture()).ok, true);
    const real = path.join(dir, "mra-real");
    fs.writeFileSync(real, fs.readFileSync(real, "utf8").replace('echo "  why <project> <path>[:<start>-<end>] [--json]";', ""));
    fs.writeFileSync(callsFile, "");
    mock.timers.tick(61_000);
    assert.equal((await capture()).ok, false);
    assert.deepEqual(whyCalls(), [], "an old mra could read `why ... --capture-diff` as projects to launch");
  });

  it("without a base SHA, captures from the merge base of the head and the base branch in the project's checkout", async () => {
    installMra();
    const repo = path.join(tmp, "widgets");
    const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
    fs.mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "feature");
    git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "change");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "main moved on");
    const res = await capture({ headSha: head, baseSha: undefined, baseRef: "main" });
    assert.ok(res.ok, JSON.stringify(res));
    assert.match(whyCalls()[0], new RegExp(`--capture-diff ${base}\\.\\.\\.${head} --json$`));
  });

  it("fails without running mra when no base can be resolved", async () => {
    installMra();
    const res = await capture({ baseSha: undefined, baseRef: "main" });
    assert.equal(res.ok, false);
    assert.deepEqual(whyCalls(), []);
  });

  it("is stopped at 150 seconds", { timeout: 60_000 }, async () => {
    installMra({ why: "hang" });
    mock.timers.enable({ apis: ["setTimeout"] });
    let ended: Awaited<ReturnType<typeof runMraWhyCapture>> | undefined;
    const run = capture().then((r) => (ended = r));
    const waitReal = () => new Promise((r) => setImmediate(r));
    const deadline = Date.now() + 10_000;
    while (whyCalls().length === 0 && Date.now() < deadline) await waitReal();
    assert.equal(whyCalls().length, 1, "the capture started before time moved");
    mock.timers.tick(149_000);
    for (let i = 0; i < 20; i += 1) await waitReal();
    assert.equal(ended, undefined, "still running at 149 s");
    // Real time bounds the wait: the stopped child exits on the OS's schedule.
    const stopDeadline = Date.now() + 30_000;
    while (ended === undefined && Date.now() < stopDeadline) {
      mock.timers.tick(5_000);
      await waitReal();
    }
    mock.timers.reset();
    const res = await run;
    assert.equal(res.ok, false);
  });

  describe("the review's MRA_REVIEW_WHY", () => {
    const review = (history: boolean | undefined, pathName: "protocol" | "legacy") =>
      runMraReview({
        workspace: tmp, project: "widgets", pr: 7, strategy: "standard", cwd: tmp,
        providerMode: pathName === "protocol" ? "codex" : "claude", path: pathName,
        expectedHeadSha: HEAD, baseSha: BASE, timeoutMs: 30_000,
        ...(history === undefined ? {} : { history }),
      });

    for (const pathName of ["protocol", "legacy"] as const) {
      it(`is 1 when history is on (${pathName})`, async () => {
        delete process.env.MRA_REVIEW_WHY;
        installMra();
        await review(true, pathName);
        assert.equal(reviewEnvVar("MRA_REVIEW_WHY"), "1");
      });

      it(`is absent when history is off, even when the gateway's own env sets it (${pathName})`, async () => {
        process.env.MRA_REVIEW_WHY = "1";
        installMra();
        await review(false, pathName);
        assert.equal(reviewEnvVar("MRA_REVIEW_WHY"), undefined);
        await review(undefined, pathName);
        assert.equal(reviewEnvVar("MRA_REVIEW_WHY"), undefined);
      });
    }
  });
});
