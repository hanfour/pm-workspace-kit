import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { buildPlist, loadHintLines } from "../src/commands/gateway/service";
import { evaluateServiceDefinition } from "../src/gateway/service-control/service-definition";
import { activateRelease } from "../src/gateway/deploy/activate";
import { pointLink, releasesRoot, writeReleaseInfo } from "../src/gateway/deploy/paths";
import type { PrintResult } from "../src/gateway/service-control/launchctl";
import { loadService, restartService, stopService, uninstallService } from "../src/gateway/service-control/execute";
import { FakeLaunchd, OTHER_PLIST } from "./helpers/fake-launchd";
import { fakeService } from "./helpers/fake-activate";

/**
 * `launchctl bootout X && launchctl bootstrap Y` took the service down twice:
 * bootout returns while the job is still unloading, so the bootstrap fails.
 */
const BOOTOUT = /launchctl\s+bootout\b/g;
const BOOTSTRAP = /launchctl\s+bootstrap\b/;
/** A wait, not a mention: a while/until loop or instruction on `launchctl print`. */
const WAIT = /\b(?:while|until)\b[^\n]*launchctl\s+print\b/;

/**
 * The units a bootout-then-bootstrap sequence is judged in. A fenced code
 * block is one unit whatever its comments or blank lines; elsewhere a blank
 * line ends the unit, so separate paragraphs (stop here, restart there) are
 * not a sequence.
 */
function units(text: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let fence: { char: string; length: number } | null = null;
  const flush = () => { if (current.length > 0) out.push(current.join("\n")); current = []; };
  for (const line of text.replace(/\\\r?\n/g, " ").split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null && marker !== undefined) {
      flush();
      fence = { char: marker[0], length: marker.length };
      current.push(line);
    } else if (fence !== null) {
      current.push(line);
      if (marker !== undefined && marker[0] === fence.char && marker.length >= fence.length && /^\s*(`+|~+)\s*$/.test(line)) {
        flush();
        fence = null;
      }
    } else if (line.trim() === "") {
      flush();
    } else {
      current.push(line);
    }
  }
  flush();
  return out;
}

/** Every bootout followed, in the same unit, by a bootstrap with no wait between. */
function rawSequences(text: string): string[] {
  const hits: string[] = [];
  for (const unit of units(text)) {
    for (const m of unit.matchAll(BOOTOUT)) {
      const rest = unit.slice(m.index + m[0].length);
      const next = BOOTSTRAP.exec(rest);
      if (next === null || WAIT.test(rest.slice(0, next.index))) continue;
      const end = m.index + m[0].length + next.index + next[0].length;
      hits.push(unit.slice(m.index, end).replace(/\s+/g, " "));
    }
  }
  return hits;
}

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
  assert.deepEqual(rawSequences(lines.join("\n")), [], where);
}

describe("the raw-sequence detector", () => {
  const caught = {
    "one line with &&": "launchctl bootout gui/501/x && launchctl bootstrap gui/501 /p",
    "one line with ;": "launchctl bootout gui/501/x; launchctl bootstrap gui/501 /p",
    "shell continuation": "launchctl bootout gui/501/x && \\\n  launchctl bootstrap gui/501 /p",
    "adjacent lines": "launchctl bootout gui/501/x\nlaunchctl bootstrap gui/501 /p",
    "extra spaces": "launchctl   bootout gui/501/x\nlaunchctl\tbootstrap gui/501 /p",
    "comment lines between, in a code block": "```sh\nlaunchctl bootout gui/501/x\n# one\n# two\n# three\n# four\nlaunchctl bootstrap gui/501 /p\n```",
    "a blank line between, in a code block": "```sh\nlaunchctl bootout gui/501/x\n\nlaunchctl bootstrap gui/501 /p\n```",
    "a blank line between, in a ~~~ block": "~~~sh\nlaunchctl bootout gui/501/x\n\nlaunchctl bootstrap gui/501 /p\n~~~",
    "an indented fence": "  ```sh\n  launchctl bootout gui/501/x\n\n  launchctl bootstrap gui/501 /p\n  ```",
    "a shorter fence inside a longer one": "````sh\nlaunchctl bootout gui/501/x\n```\n\nlaunchctl bootstrap gui/501 /p\n````",
    "a mixed line that does not close the fence": "```sh\nlaunchctl bootout X\n```~~~\n\nlaunchctl bootstrap Y\n```",
    "print only mentioned": "launchctl bootout X && echo 'launchctl print' && launchctl bootstrap Y",
  };
  for (const [name, text] of Object.entries(caught)) {
    it(`catches ${name}`, () => assert.equal(rawSequences(text).length, 1));
  }
  it("passes two separate paragraphs", () => {
    assert.deepEqual(rawSequences("stop runs launchctl bootout.\n\nrestart runs launchctl bootstrap."), []);
  });
  it("passes a bootout, a print wait, then a bootstrap", () => {
    const text = "launchctl bootout gui/501/x\nwhile launchctl print gui/501/x >/dev/null 2>&1; do sleep 1; done\nlaunchctl bootstrap gui/501 /p";
    assert.deepEqual(rawSequences(text), []);
  });
});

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

describe("service command messages", () => {
  const worlds: [string, () => FakeLaunchd][] = [
    ["nothing runs", () => new FakeLaunchd()],
    ["launchd runs it", () => { const w = new FakeLaunchd(); w.launchdRunning(); return w; }],
    ["a foreign job", () => { const w = new FakeLaunchd(); w.launchdRunning({ path: OTHER_PLIST }); return w; }],
    ["launchctl does not answer", () => new FakeLaunchd({ printFails: true })],
    ["a standalone gateway", () => { const w = new FakeLaunchd(); w.standaloneRunning(); return w; }],
    ["bootstrap refused", () => { const w = new FakeLaunchd({ bootstrapRefusedMs: 5_000 }); w.justUnloaded(); return w; }],
  ];
  for (const [name, world] of worlds) {
    it(`${name}: no line chains bootout and bootstrap`, async () => {
      for (const run of [stopService, restartService, loadService, uninstallService]) {
        const w = world();
        const r = await run(w.deps());
        assertNoRawSequence([...w.said, ...r.lines], `${run.name}: ${name}`);
      }
    });
  }
});

describe("doctor service-definition hints", () => {
  const plist = buildPlist({ nodePath: "/usr/bin/node", distEntry: "/r/current/index.js", home: "/Users/x", workingDir: "/ws" });
  const noExitTimeout = plist.replace(/\s*<!--[^>]*-->\s*<key>ExitTimeOut<\/key><integer>60<\/integer>/, "");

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
    const svc = fakeService(root, [], { where: "loaded-other" });
    const r = await activateRelease({ root, name: "0.45.0-abcdef0" }, svc.deps);
    assert.deepEqual(svc.restarts, [], "links-only must not restart");
    assert.equal(r.outcome, "links-only");
    assert.match(r.message, /install-service --force/);
    assert.match(r.message, /reload the LaunchAgent/);
    assert.doesNotMatch(r.message, /then restart/);
    assertNoRawSequence(r.message.split("\n"), "links-only");
  });
});

describe("no source or doc gives bootout then bootstrap without a wait", () => {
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
      rawSequences(fs.readFileSync(file, "utf8")).map((hit) => `${path.relative(repo, file)}: ${hit}`),
    );
    assert.deepEqual(hits, []);
  });
});
