import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { buildPlist, loadHintLines } from "../src/commands/gateway/service";
import { evaluateServiceDefinition } from "../src/gateway/service-definition";
import { activateRelease } from "../src/gateway/deploy/activate";
import { pointLink, releasesRoot, writeReleaseInfo } from "../src/gateway/deploy/paths";
import type { PrintResult } from "../src/gateway/launchctl";

/**
 * `launchctl bootout X && launchctl bootstrap Y` took the service down twice:
 * bootout returns while the job is still unloading, so the bootstrap fails.
 */
const RAW_SEQUENCE = /launchctl bootout[^\n]*(&&|;)[^\n]*launchctl bootstrap/;

const PLIST = "/Users/x/Library/LaunchAgents/com.pmk.gateway.plist";
const loadedText = [
  "gui/501/com.pmk.gateway = {",
  `\tpath = ${PLIST}`,
  "\tstate = running",
  "\targuments = {",
  "\t\t/usr/bin/node",
  "\t}",
  "\tenvironment = {",
  "\t}",
  "\texit timeout = 20",
  "}",
].join("\n");

const PRINTS: Record<string, PrintResult> = {
  "not listed": { kind: "not-listed" },
  loaded: { kind: "printed", text: loadedText },
  "no answer": { kind: "failed", reason: "launchctl print did not return within 5s" },
};

function assertNoRawSequence(lines: readonly string[], where: string): void {
  for (const line of lines) assert.doesNotMatch(line, RAW_SEQUENCE, `${where}: ${line}`);
}

describe("install-service: how to make launchd run the new plist", () => {
  for (const [name, printed] of Object.entries(PRINTS)) {
    it(`${name}: no line chains bootout and bootstrap`, () => {
      assertNoRawSequence(loadHintLines(501, PLIST, printed), name);
    });
  }

  it("not loaded: a plain bootstrap is safe", () => {
    const lines = loadHintLines(501, PLIST, PRINTS["not listed"]);
    assert.match(lines.join("\n"), /^Next: launchctl bootstrap gui\/501 \S+ && launchctl enable gui\/501\/com\.pmk\.gateway$/m);
    assert.doesNotMatch(lines.join("\n"), /bootout/);
  });

  it("loaded: says kickstart keeps the old definition, then the safe reload steps", () => {
    const text = loadHintLines(501, PLIST, PRINTS.loaded).join("\n");
    assert.match(text, /loaded/);
    assert.match(text, /kickstart/);
    assert.match(text, /launchctl bootout gui\/501\/com\.pmk\.gateway\n/);
    assert.match(text, /wait until `launchctl print gui\/501\/com\.pmk\.gateway` reports the service is not found/);
    assert.match(text, /launchctl bootstrap gui\/501 \/Users\/x\/Library\/LaunchAgents\/com\.pmk\.gateway\.plist/);
  });

  it("launchctl did not answer: says so and gives the safe reload steps", () => {
    const text = loadHintLines(501, PLIST, PRINTS["no answer"]).join("\n");
    assert.match(text, /could not tell whether/i);
    assert.match(text, /did not return within 5s/);
    assert.match(text, /reports the service is not found/);
  });
});

describe("doctor service-definition hints", () => {
  const plist = buildPlist({ nodePath: "/usr/bin/node", distEntry: "/r/current/index.js", home: "/Users/x", workingDir: "/ws" });
  const noExitTimeout = plist.replace(/\s*<!--[^>]*-->\s*<key>ExitTimeOut<\/key><integer>95<\/integer>/, "");

  it("no hint chains bootout and bootstrap", () => {
    for (const [name, printed] of Object.entries(PRINTS)) {
      for (const xml of [plist, noExitTimeout]) {
        const r = evaluateServiceDefinition({ plistXml: xml, print: printed, label: "com.pmk.gateway", uid: 501, plistPath: PLIST });
        assertNoRawSequence([r.message, r.hint ?? ""], name);
      }
    }
  });
});

describe("activate: a LaunchAgent that does not run current", () => {
  const home = useIsolatedHome("pmk-reload-hints-");

  it("says to reload the LaunchAgent after install-service, not to restart", async () => {
    const root = releasesRoot(home.dir());
    for (const name of ["0.44.0-2fa1497", "0.45.0-abcdef0"]) {
      fs.mkdirSync(path.join(root, name), { recursive: true });
      writeReleaseInfo(path.join(root, name), { ref: "HEAD", sha: "a".repeat(40), version: "0", builtAt: "x", nodeVersion: "v22" });
    }
    pointLink(root, "current", "0.44.0-2fa1497");
    const r = await activateRelease({ root, name: "0.45.0-abcdef0" }, {
      serviceRunsCurrent: () => false,
      restart: async () => assert.fail("links-only must not restart"),
      readReady: () => undefined,
      sleep: async () => {},
    });
    assert.equal(r.outcome, "links-only");
    assert.match(r.message, /install-service --force/);
    assert.match(r.message, /reload the LaunchAgent/);
    assert.doesNotMatch(r.message, /then restart/);
    assertNoRawSequence(r.message.split("\n"), "links-only");
  });
});

describe("no source or doc gives the raw bootout-then-bootstrap sequence on one line", () => {
  const repo = path.resolve(__dirname, "..", "..", "..");

  function files(dir: string, ext: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return files(p, ext);
      return e.name.endsWith(ext) ? [p] : [];
    });
  }

  it("packages/cli/src, the onboarding guide, and the design docs", () => {
    const targets = [
      ...files(path.join(repo, "packages", "cli", "src"), ".ts"),
      path.join(repo, "apps", "docs", "docs", "gateway", "onboarding.md"),
      ...files(path.join(repo, "docs", "superpowers"), ".md"),
    ];
    const hits = targets.flatMap((file) =>
      fs.readFileSync(file, "utf8").split("\n")
        .filter((line) => RAW_SEQUENCE.test(line))
        .map((line) => `${path.relative(repo, file)}: ${line.trim()}`),
    );
    assert.deepEqual(hits, []);
  });
});
