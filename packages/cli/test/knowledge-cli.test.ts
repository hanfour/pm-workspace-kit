import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { useIsolatedHome } from "./helpers/isolated-home";
import { fakeSlack, platformError, type FakeSlackOptions } from "./helpers/fake-slack";
import { gatewayConfigPath } from "../src/gateway/config";
import { resolveInvocation, type GatewayAction } from "../src/commands/gateway/actions";
import { dispatchGateway } from "../src/commands/gateway";
import { KNOWLEDGE_ACTIONS } from "../src/commands/knowledge/actions";
import { captureCmd, channelCmd, forgetCmd, type KnowledgeCliIo } from "../src/commands/knowledge/handlers";

const home = useIsolatedHome("pmk-knowledge-cli-");
const PARENT = "1700000000.000100";
const LINK = "https://acme.slack.com/archives/C0123ABCD/p1700000000000100";
const incident = [
  { ts: PARENT, thread_ts: PARENT, reply_count: 1, user: "U0ALICE01", text: "ad ran outside its region" },
  { ts: "1700000001.000001", thread_ts: PARENT, user: "U0BOB0001", text: "fixed in the new version" },
];

function writeConfig(knowledge?: unknown): void {
  fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
  fs.writeFileSync(gatewayConfigPath(), JSON.stringify({ version: 1, admins: [], slack: {}, ...(knowledge ? { knowledge } : {}) }, null, 2));
}

function io(fail?: FakeSlackOptions["fail"]): KnowledgeCliIo & { out: string[]; code: () => number } {
  const out: string[] = [];
  let code = 0;
  const slack = fakeSlack({ threads: { [`C0123ABCD:${PARENT}`]: incident }, history: { C0123ABCD: incident }, fail });
  return {
    out,
    code: () => code,
    print: (line) => { out.push(line); },
    fail: () => { code = 1; },
    ops: () => ({ client: slack.client, surface: "cli", actor: "cli:tester", sleep: async () => {} }),
  };
}

describe("pmk knowledge argument rules", () => {
  async function dispatch(action: string, rest: string[]) {
    const out: string[] = [];
    const calls: string[][] = [];
    const table: GatewayAction[] = KNOWLEDGE_ACTIONS.map((a) => ({ ...a, run: (r: string[]) => { calls.push(r); } }));
    const code = await dispatchGateway(action, rest, { table, print: (l) => { out.push(l); }, command: "pmk knowledge" });
    return { code, out: out.join("\n"), calls };
  }

  it("refuses unknown flags and a value flag without its value, naming `pmk knowledge`", async () => {
    assert.match((await dispatch("channel", ["add", "C0123ABCD", "--bogus"])).out, /pmk knowledge channel add: unexpected argument '--bogus'/);
    assert.match((await dispatch("capture-thread", ["--from"])).out, /pmk knowledge capture-thread: --from needs a value/);
    assert.match((await dispatch("forget-thread", [LINK, LINK])).out, /unexpected argument/);
    assert.match((await dispatch("nope", [])).out, /pmk knowledge: unknown action 'nope'\. Actions: channel, capture-thread, forget-thread\./);
  });

  it("passes many links and both value flags to capture-thread", async () => {
    const r = await dispatch("capture-thread", [LINK, LINK, "--from", "links.txt", "--project", "acme-ads"]);
    assert.equal(r.code, undefined);
    assert.equal(r.calls.length, 1);
  });

  it("--help prints the usage", () => {
    const inv = resolveInvocation("channel", ["--help"], KNOWLEDGE_ACTIONS, "pmk knowledge");
    assert.equal(inv.kind, "help");
    assert.match(inv.kind === "help" ? inv.text : "", /pmk knowledge channel add <channel id\|message link> --project <project>/);
  });
});

describe("pmk knowledge handlers", () => {
  it("channel add / list / remove", async () => {
    writeConfig();
    const t = io();
    await channelCmd(["add", LINK, "--project", "acme-ads"], t);
    await channelCmd(["list"], t);
    await channelCmd(["remove", "C0123ABCD"], t);
    assert.deepEqual(t.out, [
      "added C0123ABCD (project acme-ads); the bot can read its threads",
      "knowledge thread channels (1):\n  C0123ABCD  project acme-ads",
      "removed C0123ABCD from the allowlist; its captures stay until you forget them",
    ]);
    assert.equal(t.code(), 0);
  });

  it("channel add without --project prints usage and fails", async () => {
    writeConfig();
    const t = io();
    await channelCmd(["add", "C0123ABCD"], t);
    assert.match(t.out[0], /usage:[\s\S]*pmk knowledge channel add/);
    assert.equal(t.code(), 1);
  });

  it("channel add that fails the read check exits 1 with the step", async () => {
    writeConfig();
    const t = io((c) => (c.method === "auth.test" ? undefined : platformError("not_in_channel")));
    await channelCmd(["add", "C0123ABCD", "--project", "acme-ads"], t);
    assert.deepEqual(t.out, ["not added: the bot is not in C0123ABCD: invite this app's bot to that channel (/invite, then pick the app)"]);
    assert.equal(t.code(), 1);
  });

  it("capture-thread reads links from arguments and --from, one line each, exit 1 when any is blocked", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const file = path.join(home.dir(), "links.txt");
    fs.writeFileSync(file, `# eval sources\n${LINK}\n\nhttps://acme.slack.com/archives/C0555NEW1/p1700000000000100\n`);
    const t = io();
    await captureCmd(["not-a-link", "--from", file], t);
    assert.deepEqual(t.out, [
      "blocked not-a-link: not a Slack message link (https://<workspace>.slack.com/archives/<channel>/p<ts>)",
      `captured C0123ABCD/${PARENT}: 2 messages, complete`,
      `blocked C0555NEW1/${PARENT}: channel C0555NEW1 is not on the allowlist: run \`pmk knowledge channel add C0555NEW1 --project <project>\``,
      "1 captured, 2 blocked",
    ]);
    assert.equal(t.code(), 1);
  });

  it("capture-thread with no links prints usage; an unreadable --from says so", async () => {
    writeConfig();
    const t = io();
    await captureCmd([], t);
    await captureCmd(["--from", path.join(home.dir(), "missing.txt")], t);
    assert.match(t.out[0], /usage: pmk knowledge capture-thread/);
    assert.match(t.out[1], /cannot read .*missing\.txt/);
    assert.equal(t.code(), 1);
  });

  it("forget-thread deletes the capture", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const t = io();
    await captureCmd([LINK], t);
    await forgetCmd([LINK], t);
    assert.match(t.out.at(-1) ?? "", new RegExp(`^forgot C0123ABCD/${PARENT}: deleted `));
  });
});

describe("pmk knowledge from the command line", () => {
  function pmk(args: string[]) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => !/TOKEN|SECRET|API_KEY|^PMK_|^ANTHROPIC_|^CLAUDE_/i.test(n)));
    Object.assign(env, { HOME: home.dir(), USERPROFILE: home.dir(), NO_COLOR: "1" });
    return spawnSync(process.execPath, ["--import", require.resolve("tsx"), path.join(__dirname, "../src/index.ts"), ...args],
      { cwd: home.dir(), env, encoding: "utf8", timeout: 30_000 });
  }

  it("`pmk knowledge --help` lists the actions", () => {
    const r = pmk(["knowledge", "--help"]);
    assert.equal(r.status, 0, r.stderr);
    for (const name of ["channel", "capture-thread", "forget-thread"]) assert.match(r.stdout, new RegExp(`^\\s+${name}\\s`, "m"));
  });

  const unloadable: Array<[string, string, RegExp]> = [
    ["a reference with both {env} and {cmd}", JSON.stringify({ version: 1, slack: { botToken: { env: "BOT", cmd: "echo x" } } }), /reference cannot have both \{env\} and \{cmd\}/],
    ["broken JSON", '{"version": 1,\n "slack": {', jsonParseDetail('{"version": 1,\n "slack": {')],
  ];
  for (const [name, text, detail] of unloadable) {
    it(`a gateway.json it cannot use is reported with its detail: ${name}`, () => {
      fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
      fs.writeFileSync(gatewayConfigPath(), text);
      const r = pmk(["knowledge", "channel", "list"]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout + r.stderr, /gateway\.json/);
      assert.match(r.stdout + r.stderr, detail, r.stdout + r.stderr);
    });
  }
});

/** The message this Node version's JSON parser gives for `text`, as a literal pattern. */
function jsonParseDetail(text: string): RegExp {
  try {
    JSON.parse(text);
  } catch (err) {
    return new RegExp((err as Error).message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  }
  throw new Error("expected broken JSON");
}
