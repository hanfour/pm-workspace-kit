import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import {
  GATEWAY_ACTIONS,
  gatewayActionList,
  resolveInvocation,
  usageText,
  type GatewayAction,
} from "../src/commands/gateway/actions";
import { dispatchGateway } from "../src/commands/gateway";
import { GatewayConfigError } from "../src/gateway/config-error";

const home = useIsolatedHome("pmk-gateway-actions-");

const ALL_ACTIONS = [
  "init", "start", "stop", "restart", "status", "stats", "audience", "escalation", "atoms",
  "admin", "audit", "doctor", "demo", "install-service", "deploy", "activate", "rollback",
];

/** The real table with every handler replaced by a recorder: nothing here can touch the service. */
function spied(): { table: GatewayAction[]; calls: Array<{ name: string; rest: string[] }>; out: string[] } {
  const calls: Array<{ name: string; rest: string[] }> = [];
  const table = GATEWAY_ACTIONS.map((a) => ({ ...a, run: (rest: string[]) => { calls.push({ name: a.name, rest }); } }));
  return { table, calls, out: [] };
}

async function dispatch(action: string, rest: string[]) {
  const s = spied();
  const code = await dispatchGateway(action, rest, { table: s.table, print: (l) => { s.out.push(l); } });
  return { code, calls: s.calls, out: s.out.join("\n") };
}

describe("gateway action table", () => {
  it("has one entry per action, each with a summary and usage", () => {
    assert.deepEqual(GATEWAY_ACTIONS.map((a) => a.name).sort(), [...ALL_ACTIONS].sort());
    for (const a of GATEWAY_ACTIONS) {
      assert.ok(a.summary.length > 0, a.name);
      assert.ok(a.usage.length > 0, a.name);
      for (const line of a.usage) assert.ok(line === a.name || line.startsWith(`${a.name} `), `${a.name}: ${line}`);
    }
  });

  it("the action list names every action", () => {
    const list = gatewayActionList();
    for (const name of ALL_ACTIONS) assert.match(list, new RegExp(`^\\s+${name}\\s`, "m"));
  });
});

describe("gateway --help on an action", () => {
  for (const name of ALL_ACTIONS) {
    for (const flag of ["--help", "-h"]) {
      it(`${name} ${flag} prints usage, exits 0 and runs nothing`, async () => {
        const r = await dispatch(name, [flag]);
        assert.equal(r.code, 0);
        assert.deepEqual(r.calls, []);
        assert.match(r.out, new RegExp(`pmk gateway ${name}`));
      });
    }
  }

  it("finds the flag after other arguments", async () => {
    for (const [name, rest] of [
      ["deploy", ["v1.2.3", "--help"]],
      ["install-service", ["--uninstall", "--help"]],
      ["escalation", ["add", "--help"]],
      ["atoms", ["search", "-h"]],
    ] as const) {
      const r = await dispatch(name, [...rest]);
      assert.equal(r.code, 0, name);
      assert.deepEqual(r.calls, [], name);
    }
  });

  it("deploy help carries the note about accepted refs", async () => {
    assert.match((await dispatch("deploy", ["--help"])).out, /branch, tag or full\/short sha/);
  });

  it("prints help even after `--`, where handlers used to ignore the rest and act", async () => {
    for (const [name, rest] of [
      ["audience", ["default", "tech", "--", "--help"]],
      ["demo", ["seed", "--", "-h"]],
      ["atoms", ["search", "--", "--help"]],
      ["stop", ["--", "--help"]],
      ["deploy", ["main", "--", "-h"]],
    ] as const) {
      const r = await dispatch(name, [...rest]);
      assert.equal(r.code, 0, `${name} ${rest.join(" ")}`);
      assert.deepEqual(r.calls, [], name);
      assert.match(r.out, new RegExp(`usage:[\\s\\S]*pmk gateway ${name}`), name);
    }
  });
});

describe("gateway argument checks", () => {
  const rejected: Array<[string, string[], RegExp]> = [
    ["stop", ["--force"], /pmk gateway stop: unexpected argument '--force'/],
    ["stop", ["now"], /pmk gateway stop: unexpected argument 'now'/],
    ["restart", ["--hard"], /unexpected argument '--hard'/],
    ["rollback", ["0.45.0-abcdef0"], /unexpected argument '0\.45\.0-abcdef0'/],
    ["rollback", ["--yes"], /unexpected argument '--yes'/],
    ["init", ["--force"], /unexpected argument '--force'/],
    ["status", ["--jsno"], /unexpected argument '--jsno'/],
    ["start", ["--dryrun"], /unexpected argument '--dryrun'/],
    ["doctor", ["--jsno"], /unexpected argument '--jsno'/],
    ["doctor", ["extra"], /unexpected argument 'extra'/],
    ["install-service", ["--laod"], /unexpected argument '--laod'/],
    ["install-service", ["--load", "plist"], /unexpected argument 'plist'/],
    ["deploy", ["v1", "--no-activte"], /unexpected argument '--no-activte'/],
    ["deploy", ["v1", "v2"], /unexpected argument 'v2'/],
    ["activate", ["a", "b"], /unexpected argument 'b'/],
    ["activate", ["a", "--force"], /unexpected argument '--force'/],
    ["audit", ["--days=7"], /unexpected argument '--days=7'/],
    ["audit", ["7"], /unexpected argument '7'/],
    ["stats", ["24", "48"], /unexpected argument '48'/],
    ["stats", ["-1", "-2"], /unexpected argument '-2'/],
    ["admin", ["add", "U0B05XYZ", "--bogus"], /pmk gateway admin add: unexpected argument '--bogus'/],
    ["admin", ["add", "U0B05XYZ", "U0B05ABC"], /pmk gateway admin add: unexpected argument 'U0B05ABC'/],
    ["admin", ["remove", "U0B05XYZ", "--force"], /unexpected argument '--force'/],
    ["admin", ["list", "--json"], /unexpected argument '--json'/],
    ["admin", ["audit", "5", "6"], /unexpected argument '6'/],
    ["audience", ["default", "tech", "extra"], /pmk gateway audience default: unexpected argument 'extra'/],
    ["audience", ["set", "U0B05XYZ", "tech", "--bogus"], /unexpected argument '--bogus'/],
    ["audience", ["unset", "U0B05XYZ", "more"], /unexpected argument 'more'/],
    ["audience", ["set-channel", "C0AVD1XD946", "exec", "x"], /unexpected argument 'x'/],
    ["audience", ["unset-channel", "C0AVD1XD946", "--all"], /unexpected argument '--all'/],
    ["audience", ["list", "--json"], /unexpected argument '--json'/],
    ["audience", ["example", "remove", "biz", "SKU", "extra"], /pmk gateway audience example remove: unexpected argument 'extra'/],
    ["audience", ["example", "list", "biz", "pm"], /unexpected argument 'pm'/],
    ["escalation", ["add", "default", "U0B05XYZ", "--bogus"], /pmk gateway escalation add: unexpected argument '--bogus'/],
    ["escalation", ["add", "--default", "U0B05XYZ", "U0B05ABC"], /unexpected argument 'U0B05ABC'/],
    ["escalation", ["remove", "some-repo", "U0B05XYZ", "x"], /unexpected argument 'x'/],
    ["escalation", ["list", "--all"], /unexpected argument '--all'/],
    ["atoms", ["reject", "abc123", "--bogus"], /pmk gateway atoms reject: unexpected argument '--bogus'/],
    ["atoms", ["approve", "abc123", "def456"], /unexpected argument 'def456'/],
    ["atoms", ["show", "abc123", "--json"], /unexpected argument '--json'/],
    ["atoms", ["edit", "abc123", "x"], /unexpected argument 'x'/],
    ["atoms", ["list", "--pendng"], /unexpected argument '--pendng'/],
    ["atoms", ["list", "extra"], /unexpected argument 'extra'/],
    ["atoms", ["reindex", "--all"], /unexpected argument '--all'/],
    ["atoms", ["telemetry", "--jsno"], /unexpected argument '--jsno'/],
    ["demo", ["seed", "--bogus"], /pmk gateway demo seed: unexpected argument '--bogus'/],
    ["demo", ["unseed", "all"], /unexpected argument 'all'/],
    // A `--` is read by index where positionals are allowed, so it counts as one.
    ["escalation", ["add", "--", "U0B05XYZ", "junk"], /pmk gateway escalation add: unexpected argument 'junk'/],
    ["escalation", ["remove", "--", "U0B05XYZ", "junk"], /unexpected argument 'junk'/],
    ["escalation", ["add", "--", "--default", "U0B05XYZ"], /unexpected argument 'U0B05XYZ'/],
    ["audience", ["example", "remove", "biz", "--", "junk"], /unexpected argument 'junk'/],
    ["audience", ["default", "tech", "--"], /unexpected argument '--'/],
    ["deploy", ["--", "main"], /unexpected argument 'main'/],
    ["activate", ["--", "rel"], /unexpected argument 'rel'/],
    ["stats", ["--", "24"], /unexpected argument '24'/],
    // A value flag must be followed by its value.
    ["atoms", ["reindex", "--scope"], /pmk gateway atoms reindex: --scope needs a value/],
    ["atoms", ["telemetry", "--scope"], /--scope needs a value/],
    ["atoms", ["list", "--pending", "--scope"], /--scope needs a value/],
    ["atoms", ["search", "refund", "--limit"], /--limit needs a value/],
    ["audit", ["--days"], /pmk gateway audit: --days needs a value/],
    ["deploy", ["main", "--repo"], /--repo needs a value/],
  ];
  for (const [name, rest, message] of rejected) {
    it(`rejects ${name} ${rest.join(" ")} before running it`, async () => {
      const r = await dispatch(name, rest);
      assert.equal(r.code, 1);
      assert.deepEqual(r.calls, []);
      assert.match(r.out, message);
      assert.equal(r.out.split("\n").length, 1);
    });
  }

  const accepted: Array<[string, string[]]> = [
    ["init", []], ["status", []], ["stop", []], ["restart", []], ["rollback", []],
    ["start", []], ["start", ["--dry-run"]],
    ["stats", []], ["stats", ["24"]],
    ["doctor", []], ["doctor", ["--json"]],
    ["audit", []], ["audit", ["--days", "14"]],
    ["install-service", []], ["install-service", ["--load"]], ["install-service", ["--uninstall"]],
    ["install-service", ["--force"]], ["install-service", ["--force", "--load"]],
    ["deploy", ["v0.46.3"]], ["deploy", ["main", "--repo", "/some/path"]],
    ["deploy", ["--no-activate", "abcdef0"]], ["deploy", ["main", "--repo", "/p", "--no-activate"]],
    ["deploy", []],
    ["activate", ["0.45.0-abcdef0"]], ["activate", []], ["status", ["--json"]],
    ["escalation", []], ["escalation", ["list"]], ["escalation", ["add", "default", "U0B05XYZ"]],
    ["escalation", ["add", "--default", "U0B05XYZ"]],
    ["escalation", ["remove", "some-repo", "U0B05XYZ"]],
    ["audience", ["example", "add", "biz", "SKU", "item", "number"]], ["audience", ["set", "U0B05XYZ", "tech"]],
    ["atoms", ["list", "--pending", "--scope", "x"]], ["atoms", ["list", "--", "--pending"]],
    ["atoms", ["search", "refund", "policy", "--limit", "5"]], ["atoms", ["telemetry", "--json"]],
    ["admin", ["audit", "50"]], ["admin", ["add", "U0B05XYZ"]],
    ["demo", ["seed"]], ["demo", ["unseed"]], ["demo", []],
    // A positional is any string, whatever it starts with: the handlers read it by index.
    ["stats", ["-1"]], ["stats", ["-"]], ["stats", ["--hours"]], ["stats", ["--"]],
    ["admin", ["audit", "-5"]], ["admin", ["audit", "-"]], ["audit", ["--days", "-3"]], ["deploy", ["-1"]],
    ["audience", ["example", "remove", "biz", "--cache"]], ["audience", ["example", "remove", "biz", "-"]],
    ["audience", ["example", "list", "--all"]],
    ["escalation", ["add", "--ops", "U0B05XYZ"]], ["escalation", ["remove", "--ops", "U0B05XYZ"]],
    ["atoms", ["show", "-legacy"]], ["atoms", ["edit", "-legacy"]], ["atoms", ["approve", "-legacy"]],
    ["atoms", ["reject", "-legacy"]],
    // A bare `--` is skipped where no positional is allowed: those handlers look flags up by name.
    ["start", ["--", "--dry-run"]], ["doctor", ["--", "--json"]], ["audit", ["--", "--days", "3"]],
    ["install-service", ["--", "--load"]], ["stop", ["--"]], ["demo", ["seed", "--"]],
    // Unknown or missing sub-actions still reach the handler, which prints usage and exits 1.
    ["audience", ["bogus"]], ["atoms", ["bogus", "--x"]], ["admin", ["--", "add"]], ["audience", ["example", "bogus", "x"]],
    // Free text: every token is part of the query or the target form.
    ["atoms", ["search", "-foo", "--bar", "baz"]], ["atoms", ["search", "--scope", "x", "refund"]],
    ["audience", ["example", "add", "pm", "SKU", "-", "item", "--id"]],
    ["audience", ["example"]], ["audience", ["example", "list"]], ["audience", ["example", "list", "biz"]],
    ["audience", ["example", "remove", "biz", "SKU"]], ["audience", ["list"]], ["audience", ["unset", "U0B05XYZ"]],
    ["audience", ["set-channel", "C0AVD1XD946", "exec"]], ["audience", ["unset-channel", "C0AVD1XD946"]],
    ["audience", ["default", "pm"]], ["audience", []],
    ["atoms", []], ["atoms", ["list"]], ["atoms", ["list", "--all"]], ["atoms", ["list", "--approved"]],
    ["atoms", ["show", "abc123"]], ["atoms", ["edit", "abc123"]], ["atoms", ["approve", "abc123"]],
    ["atoms", ["reject", "abc123"]], ["atoms", ["reindex"]], ["atoms", ["reindex", "--scope", "x"]],
    ["atoms", ["telemetry"]], ["atoms", ["telemetry", "--scope", "x", "--json"]],
    ["admin", []], ["admin", ["list"]], ["admin", ["remove", "U0B05XYZ"]], ["admin", ["audit"]],
    ["escalation", ["remove", "--default", "U0B05XYZ"]], ["escalation", ["add", "some-repo", "U0B05XYZ"]],
  ];
  for (const [name, rest] of accepted) {
    it(`passes ${name} ${rest.join(" ")} to its handler unchanged`, async () => {
      const r = await dispatch(name, rest);
      assert.equal(r.code, undefined);
      assert.deepEqual(r.calls, [{ name, rest }]);
      assert.equal(r.out, "");
    });
  }

  it("an unknown action lists the actions and exits 1", async () => {
    const r = await dispatch("logs", []);
    assert.equal(r.code, 1);
    assert.match(r.out, /unknown action 'logs'/);
    for (const name of ALL_ACTIONS) assert.match(r.out, new RegExp(`\\b${name}\\b`));
  });

  it("resolveInvocation reports the reason without running anything", () => {
    assert.equal(resolveInvocation("stop", ["--help"]).kind, "help");
    assert.equal(resolveInvocation("stop", ["-x"]).kind, "error");
    assert.equal(resolveInvocation("stop", []).kind, "run");
  });
});

describe("gateway handler failures", () => {
  it("a thrown error prints one line and exits 1", async () => {
    const out: string[] = [];
    const table = GATEWAY_ACTIONS.map((a) => ({ ...a, run: async () => { throw new Error("launchctl exploded"); } }));
    const code = await dispatchGateway("restart", [], { table, print: (l) => { out.push(l); } });
    assert.equal(code, 1);
    assert.equal(out.length, 1);
    assert.match(out[0], /pmk gateway restart: launchctl exploded/);
    assert.doesNotMatch(out[0], /\n|at .*\(/);
  });

  it("a gateway.json error prints its whole local detail, newlines shown, on one line", async () => {
    const out: string[] = [];
    const detail = '{"version":1,\n"slack": SECRET_TOKEN}';
    const table = GATEWAY_ACTIONS.map((a) => ({ ...a, run: async () => { throw new GatewayConfigError("~/.pmk/gateway.json is not valid JSON", detail); } }));
    const code = await dispatchGateway("restart", [], { table, print: (l) => { out.push(l); } });
    assert.equal(code, 1);
    assert.equal(out.length, 1);
    assert.match(out[0], /is not valid JSON/);
    assert.match(out[0], /\{"version":1,\\n"slack": SECRET_TOKEN\}/);
    assert.doesNotMatch(out[0], /\n/);
  });

  it("waits for an async handler before returning", async () => {
    let finished = false;
    const table = GATEWAY_ACTIONS.map((a) => ({
      ...a,
      run: async () => { await new Promise((r) => setTimeout(r, 20)); finished = true; },
    }));
    assert.equal(await dispatchGateway("status", [], { table, print: () => {} }), undefined);
    assert.equal(finished, true);
  });
});

describe("usage text has one source", () => {
  it("renders a single-line and a multi-line form", () => {
    assert.equal(usageText("demo"), "usage: pmk gateway demo <seed|unseed>");
    assert.match(usageText("atoms"), /atoms telemetry \[--json\] \[--scope <name>\]/);
    assert.match(usageText("escalation"), /^usage:\n {2}pmk gateway escalation list\n {2}pmk gateway escalation add <repo\|default> <userId>\n/);
  });
});

describe("pmk gateway from the command line", () => {
  // Only read-only invocations are spawned: `--help`, and `status`, which reads files under HOME.
  function pmk(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => !/TOKEN|SECRET|API_KEY|^PMK_|^ANTHROPIC_|^CLAUDE_/i.test(n)));
    Object.assign(env, { HOME: home.dir(), USERPROFILE: home.dir(), NO_COLOR: "1" });
    const r = spawnSync(process.execPath, ["--import", require.resolve("tsx"), join(__dirname, "../src/index.ts"), ...args], { cwd: home.dir(), env, encoding: "utf8", timeout: 30_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it("`pmk gateway --help` lists every action", () => {
    const r = pmk(["gateway", "--help"]);
    assert.equal(r.status, 0);
    for (const name of ALL_ACTIONS) assert.match(r.stdout, new RegExp(`^\\s+${name}\\s`, "m"));
  });

  it("`pmk gateway status --help` prints usage instead of the status report", () => {
    const r = pmk(["gateway", "status", "--help"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /usage: pmk gateway status/);
    assert.doesNotMatch(r.stdout, /heartbeat/);
  });

  it("`pmk gateway status --bogus` exits 1 with one line", () => {
    const r = pmk(["gateway", "status", "--bogus"]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout.trim().split("\n").length, 1);
    assert.match(r.stdout, /unexpected argument '--bogus'/);
  });
});
