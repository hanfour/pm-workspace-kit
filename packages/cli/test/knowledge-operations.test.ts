import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { fakeSlack, platformError, type FakeSlackOptions } from "./helpers/fake-slack";
import { gatewayConfigPath } from "../src/gateway/config";
import { readAdminLog } from "../src/gateway/admin-log";
import { forgetCapture } from "../src/gateway/knowledge-threads/store";
import {
  addChannel,
  captureLinks,
  forgetLink,
  listChannels,
  parseLinkFile,
  removeChannel,
  type KnowledgeOpsDeps,
} from "../src/gateway/knowledge-threads/operations";

const home = useIsolatedHome("pmk-knowledge-ops-");
const PARENT = "1700000000.000100";
const LINK = `https://acme.slack.com/archives/C0123ABCD/p1700000000000100`;
const REPLY_LINK = `https://acme.slack.com/archives/C0123ABCD/p1700000001000001?thread_ts=${PARENT}&cid=C0123ABCD`;

function writeConfig(knowledge?: unknown): void {
  fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
  fs.writeFileSync(gatewayConfigPath(), JSON.stringify({ version: 1, admins: ["U0ADMIN01"], slack: {}, ...(knowledge ? { knowledge } : {}) }, null, 2));
}

function allowlist(): unknown {
  return JSON.parse(fs.readFileSync(gatewayConfigPath(), "utf8")).knowledge?.threadChannels;
}

const incident = [
  { ts: PARENT, thread_ts: PARENT, reply_count: 2, user: "U0ALICE01", text: "campaign ran outside its region" },
  { ts: "1700000001.000001", thread_ts: PARENT, user: "U0BOB0001", text: "fixed by https://github.com/acme/ads-api/pull/42" },
  { ts: "1700000002.000002", thread_ts: PARENT, user: "U0ALICE01", text: "confirmed" },
];

function deps(opts: FakeSlackOptions = {}, surface: "cli" | "slack" = "cli") {
  const fake = fakeSlack({ threads: { [`C0123ABCD:${PARENT}`]: incident }, history: { C0123ABCD: incident }, ...opts });
  const d: KnowledgeOpsDeps = { client: fake.client, surface, actor: surface === "cli" ? "cli:tester" : "U0ADMIN01", sleep: async () => {}, now: () => new Date("2026-12-06T01:00:00.000Z") };
  return { d, calls: fake.calls };
}

const notInChannel: FakeSlackOptions["fail"] = (c) => (c.method === "auth.test" ? undefined : platformError("not_in_channel"));

describe("knowledge channel add", () => {
  it("saves the channel only after reading a thread there", async () => {
    writeConfig();
    const { d, calls } = deps();
    const out = await addChannel(d, "C0123ABCD", "acme-ads");
    assert.equal(out.ok, true);
    assert.equal(out.text, "added C0123ABCD (project acme-ads); the bot can read its threads");
    assert.deepEqual(allowlist(), [{ channel: "C0123ABCD", project: "acme-ads" }]);
    assert.deepEqual(calls.map((c) => c.method), ["auth.test", "conversations.history", "conversations.replies"]);
    assert.equal(readAdminLog(1)[0]?.action, "knowledge.channel.add");
  });

  it("accepts any message link in the channel", async () => {
    writeConfig();
    const out = await addChannel(deps().d, REPLY_LINK, "acme-ads");
    assert.equal(out.ok, true);
    assert.deepEqual(allowlist(), [{ channel: "C0123ABCD", project: "acme-ads" }]);
  });

  const blocked: Array<[string, FakeSlackOptions["fail"], RegExp]> = [
    ["bot not in channel", notInChannel, /^not added: the bot is not in C0123ABCD: invite this app's bot to that channel \(\/invite, then pick the app\)$/],
    ["scope missing", (c) => (c.method === "conversations.replies" ? platformError("missing_scope", { needed: "groups:history" }) : undefined),
      /^not added: the Slack app lacks the `groups:history` scope: add it at api\.slack\.com\/apps/],
    ["channel unknown", (c) => (c.method === "conversations.history" ? platformError("channel_not_found") : undefined),
      /^not added: Slack shows no channel C0123ABCD to the bot: check the id; for a private channel, invite this app's bot to that channel \(\/invite, then pick the app\) first$/],
  ];
  for (const [name, fail, expected] of blocked) {
    it(`refuses and names the one step when the read check fails: ${name}`, async () => {
      writeConfig();
      const out = await addChannel(deps({ fail }).d, "C0123ABCD", "acme-ads");
      assert.equal(out.ok, false);
      assert.match(out.text, expected);
      assert.equal(allowlist(), undefined, "nothing may be saved when the check fails");
    });
  }

  it("refuses input that is not a channel and a blank project before calling Slack", async () => {
    writeConfig();
    const { d, calls } = deps();
    assert.match((await addChannel(d, "general", "acme-ads")).text, /not a channel id \(C… or G…\) or a Slack message link/);
    assert.match((await addChannel(d, "C0123ABCD", "  ")).text, /project name/);
    assert.deepEqual(calls, []);
  });

  it("is idempotent and reports a project change", async () => {
    writeConfig();
    const { d } = deps();
    await addChannel(d, "C0123ABCD", "acme-ads");
    assert.match((await addChannel(d, "C0123ABCD", "acme-ads")).text, /already on the allowlist/);
    assert.match((await addChannel(d, "C0123ABCD", "acme-web")).text, /now belongs to project acme-web \(was acme-ads\)/);
    assert.deepEqual(allowlist(), [{ channel: "C0123ABCD", project: "acme-web" }]);
  });

  it("phrases channels the Slack way on the Slack surface", async () => {
    writeConfig();
    const out = await addChannel(deps({ fail: notInChannel }, "slack").d, "C0123ABCD", "acme-ads");
    assert.match(out.text, /the bot is not in <#C0123ABCD>/);
  });
});

describe("knowledge channel remove and list", () => {
  it("removes, says when there was nothing to remove, and lists what is left with any invalid entry", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }, { channel: "G0456EFGH", project: "acme-web" }, { channel: "bad", project: "x" }] });
    const d = deps().d;
    assert.equal((await removeChannel(d, "C0123ABCD")).text, "removed C0123ABCD from the allowlist; its captures stay until you forget them");
    assert.equal((await removeChannel(d, "C0123ABCD")).text, "C0123ABCD is not on the allowlist; nothing to do");
    assert.equal(listChannels(d).text, [
      "knowledge thread channels (1):",
      "  G0456EFGH  project acme-web",
      "not used (fix in gateway.json):",
      '  knowledge.threadChannels[1].channel is not a channel id (C… or G…): "bad"',
    ].join("\n"));
  });

  it("names only the position and reason of a rejected entry in Slack, and its value on the host", (t) => {
    const TOKEN = "xoxb-0000-FAKE-TOKEN";
    writeConfig({
      threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }, { channel: "C0456EFGH", project: [TOKEN] }, { channel: TOKEN, project: "acme-ads" }, TOKEN],
      identifierPatterns: [{ kind: "campaign", regex: `(${TOKEN}` }],
    });
    const warned: string[] = [];
    t.mock.method(console, "warn", (line: string) => warned.push(line));
    const positions = [
      "knowledge.threadChannels[1].project is not a project name",
      "knowledge.threadChannels[2].channel is not a channel id (C… or G…)",
      "knowledge.threadChannels[3] is not an object",
      "knowledge.identifierPatterns[0].regex is not a valid regular expression",
    ];
    const slack = listChannels(deps({}, "slack").d).text;
    assert.equal(slack, ["knowledge thread channels (1):", "  <#C0123ABCD>  project acme-ads", "not used (fix in gateway.json):", ...positions.map((p) => `  ${p}`)].join("\n"));
    assert.ok(warned.some((w) => w.includes(TOKEN)), "the detail is kept in the local log");
    const cli = listChannels(deps().d).text;
    for (const p of positions) assert.ok(cli.includes(`  ${p}: `), `${p} with its detail on the host:\n${cli}`);
    assert.ok(cli.includes(TOKEN));
  });

  it("says so when none are configured", () => {
    writeConfig();
    assert.match(listChannels(deps().d).text, /no knowledge thread channels yet/);
  });
});

describe("knowledge channel links are checked against the bot's workspace", () => {
  const foreign = LINK.replace("acme.slack.com", "other.slack.com");
  const step = "the link is from other.slack.com, a different Slack workspace than the bot token; the host's console log names the token's workspace";

  it("add refuses a link from another workspace and leaves the same-id entry alone", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const out = await addChannel(deps().d, foreign, "acme-web");
    assert.deepEqual(out, { ok: false, text: `not added: ${step}` });
    assert.deepEqual(allowlist(), [{ channel: "C0123ABCD", project: "acme-ads" }]);
  });

  it("remove refuses a link from another workspace; a link from the bot's workspace or a bare id removes", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }, { channel: "G0456EFGH", project: "acme-web" }] });
    assert.deepEqual(await removeChannel(deps().d, foreign), { ok: false, text: `not removed: ${step}` });
    assert.deepEqual(allowlist(), [{ channel: "C0123ABCD", project: "acme-ads" }, { channel: "G0456EFGH", project: "acme-web" }]);
    assert.equal((await removeChannel(deps().d, LINK)).ok, true);
    const bare = deps();
    assert.equal((await removeChannel(bare.d, "G0456EFGH")).ok, true);
    assert.deepEqual(bare.calls, [], "a bare channel id needs no Slack call");
    assert.deepEqual(allowlist(), []);
  });
});

describe("knowledge capture", () => {
  it("captures a thread from a listed channel and reports messages and status", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const out = await captureLinks(deps().d, [LINK]);
    assert.equal(out.failed, 0);
    assert.deepEqual(out.lines, [`captured C0123ABCD/${PARENT}: 3 messages, complete`]);
    const file = path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(doc.project, "acme-ads");
    assert.equal(doc.capturedBy, "cli:tester");
    assert.deepEqual(doc.mentions.map((m: { kind: string }) => m.kind), ["github-pr"]);
  });

  it("a link to a reply captures the whole thread, and a second run says it is unchanged", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    await captureLinks(deps().d, [LINK]);
    const again = await captureLinks(deps().d, [REPLY_LINK]);
    assert.deepEqual(again.lines, [`unchanged C0123ABCD/${PARENT}: 3 messages, complete (read again)`]);
  });

  it("gives one line per link, each with the single step that blocks it", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }, { channel: "C0999ZZZZ", project: "acme-ads" }, { channel: "G0777PRIV", project: "acme-ads" }] });
    const single = [{ ts: "1700000000.000500", user: "U0ALICE01", text: "hello" }];
    const { d } = deps({
      threads: { [`C0123ABCD:${PARENT}`]: incident, "C0123ABCD:1700000000.000500": single },
      fail: (c) => (c.channel === "C0999ZZZZ" ? platformError("not_in_channel")
        : c.channel === "G0777PRIV" ? platformError("missing_scope", { needed: "groups:history" }) : undefined),
    });
    const out = await captureLinks(d, [
      LINK,
      "https://acme.slack.com/archives/C0555NEW1/p1700000000000100",
      "https://acme.slack.com/archives/C0999ZZZZ/p1700000000000100",
      "https://acme.slack.com/archives/G0777PRIV/p1700000000000100",
      "https://acme.slack.com/archives/C0123ABCD/p1700000000000500",
      "not-a-link",
    ]);
    assert.equal(out.failed, 5);
    assert.deepEqual(out.lines, [
      `captured C0123ABCD/${PARENT}: 3 messages, complete`,
      `blocked C0555NEW1/${PARENT}: channel C0555NEW1 is not on the allowlist: run \`pmk knowledge channel add C0555NEW1 --project <project>\``,
      `blocked C0999ZZZZ/${PARENT}: the bot is not in C0999ZZZZ: invite this app's bot to that channel (/invite, then pick the app)`,
      `blocked G0777PRIV/${PARENT}: the Slack app lacks the \`groups:history\` scope: add it at api.slack.com/apps → OAuth & Permissions → Bot Token Scopes, then reinstall the app`,
      "blocked C0123ABCD/1700000000.000500: not a thread (the message has no replies)",
      "blocked not-a-link: not a Slack message link (https://<workspace>.slack.com/archives/<channel>/p<ts>)",
    ]);
  });

  it("names the Slack command for an unlisted channel on the Slack surface", async () => {
    writeConfig();
    const out = await captureLinks(deps({}, "slack").d, [LINK]);
    assert.deepEqual(out.lines, [
      `blocked C0123ABCD/${PARENT}: <#C0123ABCD> is not on the allowlist: invite the bot there and type \`/pmk admin knowledge channel <project>\` in it`,
    ]);
  });

  it("with a project, adds an unlisted channel after the read check and captures", async () => {
    writeConfig();
    const out = await captureLinks(deps().d, [LINK], "acme-ads");
    assert.deepEqual(out.lines, [
      "added C0123ABCD (project acme-ads); the bot can read its threads",
      `captured C0123ABCD/${PARENT}: 3 messages, complete`,
    ]);
    assert.deepEqual(allowlist(), [{ channel: "C0123ABCD", project: "acme-ads" }]);
  });

  it("with a project, does not add a channel the bot cannot read", async () => {
    writeConfig();
    const out = await captureLinks(deps({ fail: notInChannel }).d, [LINK], "acme-ads");
    assert.deepEqual(out.lines, [`blocked C0123ABCD/${PARENT}: the bot is not in C0123ABCD: invite this app's bot to that channel (/invite, then pick the app)`]);
    assert.equal(allowlist(), undefined);
  });

  it("stops every link with the token step when Slack refuses the token", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const out = await captureLinks(deps({ fail: () => platformError("invalid_auth") }).d, [LINK, LINK]);
    assert.equal(out.failed, 2);
    assert.match(out.lines[0], /Slack refused the bot token \(invalid_auth\)/);
  });
});

describe("knowledge forget", () => {
  it("deletes the capture and says so; a second forget says there was nothing", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    await captureLinks(deps().d, [LINK]);
    const out = await forgetLink(deps().d, REPLY_LINK);
    assert.equal(out.ok, true);
    assert.match(out.text, new RegExp(`^forgot C0123ABCD/${PARENT}: deleted .*threads/C0123ABCD/${PARENT}\\.json$`));
    assert.equal((await forgetLink(deps().d, LINK)).text, `nothing captured for C0123ABCD/${PARENT}`);
    assert.match((await forgetLink(deps().d, "nope")).text, /not a Slack message link/);
  });
});

/** A client from `opts` that runs `during` once, just before Slack answers its first replies read. */
function pauseFirstRead(during: () => Promise<unknown>, opts: FakeSlackOptions = {}): KnowledgeOpsDeps {
  const base = deps(opts);
  let ran = false;
  const replies = base.d.client.conversations.replies;
  const client = {
    ...base.d.client,
    conversations: {
      ...base.d.client.conversations,
      replies: async (a: Parameters<typeof replies>[0]) => {
        if (!ran) {
          ran = true;
          await during();
        }
        return replies(a);
      },
    },
  };
  return { ...base.d, client };
}

describe("knowledge capture against a newer command", () => {
  const listed = { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] };
  const captureFile = () => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);
  const BARE_REPLY_LINK = "https://acme.slack.com/archives/C0123ABCD/p1700000001000001";

  it("a reply link whose parent is forgotten while Slack names the parent does not bring the thread back", async () => {
    writeConfig(listed);
    await captureLinks(deps().d, [LINK]);
    let forgot: Awaited<ReturnType<typeof forgetLink>> | undefined;
    const d = pauseFirstRead(async () => {
      forgot = await forgetLink(deps().d, LINK);
    });
    const out = await captureLinks(d, [BARE_REPLY_LINK]);
    assert.match(forgot?.text ?? "", /^forgot /);
    assert.equal(fs.existsSync(captureFile()), false, JSON.stringify(out.lines));
    assert.deepEqual(out.lines, [`not saved C0123ABCD/${PARENT}: forgotten after this capture started`]);
    assert.equal(out.failed, 1);
  });

  it("an older read finishing last does not replace a newer read already stored", async () => {
    writeConfig(listed);
    const before = [{ ...incident[0], reply_count: 1 }, incident[1]];
    const correction = { ts: "1700000003.000003", thread_ts: PARENT, user: "U0BOB0001", text: "correction: the region list was wrong too" };
    const after = [{ ...incident[0], reply_count: 2 }, incident[1], correction];
    let newer: Awaited<ReturnType<typeof captureLinks>> | undefined;
    const older = pauseFirstRead(async () => {
      newer = await captureLinks(deps({ threads: { [`C0123ABCD:${PARENT}`]: after } }).d, [LINK]);
    }, { threads: { [`C0123ABCD:${PARENT}`]: before } });
    const out = await captureLinks(older, [LINK]);
    assert.deepEqual(newer?.lines, [`captured C0123ABCD/${PARENT}: 3 messages, complete`]);
    assert.deepEqual(out.lines, [`not saved C0123ABCD/${PARENT}: a newer read is already stored (3 messages, complete)`]);
    assert.equal(out.failed, 1);
    const stored = JSON.parse(fs.readFileSync(captureFile(), "utf8"));
    assert.deepEqual(stored.messages.map((m: { ts: string }) => m.ts), [PARENT, incident[1].ts, correction.ts]);
  });
});

describe("knowledge capture racing forget", () => {
  it("a capture still reading when the thread is forgotten does not bring it back", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    await captureLinks(deps().d, [LINK]);
    let forgotten = false;
    const { d } = deps({
      fail: (c) => {
        if (c.method === "conversations.replies" && !forgotten) {
          forgotten = true;
          forgetCapture("C0123ABCD", PARENT);
        }
        return undefined;
      },
    });
    const out = await captureLinks(d, [LINK]);
    assert.deepEqual(out.lines, [`not saved C0123ABCD/${PARENT}: forgotten after this capture started`]);
    assert.equal(fs.existsSync(path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`)), false);
  });
});

describe("knowledge links are checked against Slack", () => {
  const listed = { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] };
  const captureFile = () => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);

  it("blocks a link from a workspace other than the bot token's", async () => {
    writeConfig(listed);
    const out = await captureLinks(deps().d, [LINK.replace("acme.slack.com", "other.slack.com")]);
    assert.deepEqual(out.lines, [`blocked C0123ABCD/${PARENT}: the link is from other.slack.com, a different Slack workspace than the bot token; the host's console log names the token's workspace`]);
    assert.equal(fs.existsSync(captureFile()), false);
  });

  it("stores the permalink of the token's workspace", async () => {
    writeConfig(listed);
    await captureLinks(deps().d, [REPLY_LINK]);
    assert.equal(JSON.parse(fs.readFileSync(captureFile(), "utf8")).permalink, `https://acme.slack.com/archives/C0123ABCD/p1700000000000100`);
  });

  it("blocks a link whose thread_ts is not the parent of the linked message", async () => {
    writeConfig(listed);
    const out = await captureLinks(deps().d, [`https://acme.slack.com/archives/C0123ABCD/p1700000009000009?thread_ts=${PARENT}`]);
    assert.deepEqual(out.lines, [`blocked C0123ABCD/${PARENT}: the linked message 1700000009.000009 is not a reply in thread ${PARENT}; copy the link again from Slack`]);
    assert.equal(fs.existsSync(captureFile()), false);
  });

  it("blocks a link whose thread_ts is not a Slack ts", async () => {
    writeConfig(listed);
    const out = await captureLinks(deps().d, [`https://acme.slack.com/archives/C0123ABCD/p1700000001000001?thread_ts=17000x`]);
    assert.equal(out.failed, 1);
    assert.match(out.lines[0], /^blocked .*not a Slack message link/);
  });

  it("reports a write error for its link and goes on with the batch", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const OTHER = "1700000100.000100";
    const other = incident.map((m) => ({ ...m, ts: m.ts === PARENT ? OTHER : m.ts.replace("17000000", "17000001"), thread_ts: OTHER }));
    fs.mkdirSync(captureFile(), { recursive: true });
    const out = await captureLinks(deps({ threads: { [`C0123ABCD:${PARENT}`]: incident, [`C0123ABCD:${OTHER}`]: other } }).d,
      [LINK, `https://acme.slack.com/archives/C0123ABCD/p1700000100000100`]);
    assert.equal(out.failed, 1);
    assert.match(out.lines[0], new RegExp(`^failed C0123ABCD/${PARENT}: could not save: EISDIR \\(the host's console log names the file\\); check that ~/\\.pmk/knowledge is writable`));
    assert.doesNotMatch(out.lines[0], /\.json/);
    assert.equal(out.lines[1], `captured C0123ABCD/${OTHER}: 3 messages, complete`);
  });

  it("forget resolves a reply link without thread_ts to its parent through Slack", async () => {
    writeConfig(listed);
    await captureLinks(deps().d, [LINK]);
    const out = await forgetLink(deps().d, "https://acme.slack.com/archives/C0123ABCD/p1700000001000001");
    assert.match(out.text, new RegExp(`^forgot C0123ABCD/${PARENT}: deleted `));
    assert.equal(fs.existsSync(captureFile()), false);
  });

  it("forget blocks a link from another workspace", async () => {
    writeConfig(listed);
    await captureLinks(deps().d, [LINK]);
    const foreign = await forgetLink(deps().d, LINK.replace("acme.slack.com", "other.slack.com"));
    assert.equal(foreign.ok, false);
    assert.match(foreign.text, /a different Slack workspace than the bot token/);
    assert.equal(fs.existsSync(captureFile()), true);
  });

  it("forget by a link naming its thread_ts deletes that thread without reading it from Slack", async () => {
    writeConfig(listed);
    await captureLinks(deps().d, [LINK]);
    const { d, calls } = deps({ fail: (c) => (c.method === "auth.test" ? undefined : platformError("thread_not_found")) });
    const out = await forgetLink(d, `https://acme.slack.com/archives/C0123ABCD/p1700000009000009?thread_ts=${PARENT}`);
    assert.match(out.text, new RegExp(`^forgot C0123ABCD/${PARENT}: deleted .*${PARENT}\\.json$`));
    assert.deepEqual(calls.map((c) => c.method), ["auth.test"]);
    assert.equal(fs.existsSync(captureFile()), false);
  });

  it("forget by a parent link deletes a copy an earlier build left when Slack no longer has the thread", async () => {
    writeConfig(listed);
    const copy = `${captureFile()}.corrupt-0b1c2d3e`;
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, '{"schema":1,"messages":[{"text":"campaign ran outsi');
    const out = await forgetLink(deps({ fail: (c) => (c.method === "auth.test" ? undefined : platformError("thread_not_found")) }).d, LINK);
    assert.deepEqual(out, { ok: true, text: `forgot C0123ABCD/${PARENT}: deleted ${copy}` });
    assert.equal(fs.existsSync(copy), false);
  });

  it("forget by a bare reply link with nothing stored under it still asks Slack for the parent", async () => {
    writeConfig(listed);
    await captureLinks(deps().d, [LINK]);
    const out = await forgetLink(deps({ fail: (c) => (c.method === "auth.test" ? undefined : platformError("thread_not_found")) }).d,
      "https://acme.slack.com/archives/C0123ABCD/p1700000001000001");
    assert.equal(out.ok, false);
    assert.equal(fs.existsSync(captureFile()), true);
  });
});

describe("a forget link whose message and thread_ts name different threads", () => {
  const listed = { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] };
  const threadFile = (ts: string) => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${ts}.json`);
  const OTHER = "1700000100.000100";
  const OTHER_LINK = "https://acme.slack.com/archives/C0123ABCD/p1700000100000100";
  const other = incident.map((m) => ({ ...m, ts: m.ts === PARENT ? OTHER : m.ts.replace("17000000", "17000001"), thread_ts: OTHER }));
  const both = { threads: { [`C0123ABCD:${PARENT}`]: incident, [`C0123ABCD:${OTHER}`]: other } };
  const crossed = `${LINK}?thread_ts=${OTHER}&cid=C0123ABCD`;
  const twoThreads = {
    ok: false,
    text: `not forgotten: the link names two threads, C0123ABCD/${PARENT} (the linked message) and C0123ABCD/${OTHER} (its thread_ts); forget each by its own parent link`,
  };

  it("refuses when both threads are stored, and deletes neither", async () => {
    writeConfig(listed);
    await captureLinks(deps(both).d, [LINK, OTHER_LINK]);
    assert.deepEqual(await forgetLink(deps(both).d, crossed), twoThreads);
    assert.equal(fs.existsSync(threadFile(PARENT)), true);
    assert.equal(fs.existsSync(threadFile(OTHER)), true);
  });

  it("refuses when only the linked message's thread is stored, instead of answering that nothing was captured", async () => {
    writeConfig(listed);
    await captureLinks(deps(both).d, [LINK]);
    assert.deepEqual(await forgetLink(deps(both).d, crossed), twoThreads);
    assert.equal(fs.existsSync(threadFile(PARENT)), true);
  });

  it("refuses when the linked message's thread was forgotten before", async () => {
    writeConfig(listed);
    await captureLinks(deps(both).d, [LINK, OTHER_LINK]);
    await forgetLink(deps(both).d, LINK);
    assert.deepEqual(await forgetLink(deps(both).d, crossed), twoThreads);
    assert.equal(fs.existsSync(threadFile(OTHER)), true);
  });
});

describe("link files", () => {
  it("reads one link per line and skips blanks and # comments", () => {
    assert.deepEqual(parseLinkFile(`# eval set\n${LINK}\n\n  ${REPLY_LINK}   # second\n#${LINK}\n`), [LINK, REPLY_LINK]);
  });
});

describe("knowledge capture and forget under a moving clock", () => {
  const captureFile = () => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);

  it("a forget while the clock reads earlier than the capture's start still keeps the thread forgotten", async (t) => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T09:00:00.000Z") });
    await captureLinks(deps().d, [LINK]);
    const d = pauseFirstRead(async () => {
      t.mock.timers.setTime(Date.parse("2026-12-06T08:00:00.000Z"));
      await forgetLink(deps().d, LINK);
    });
    const out = await captureLinks(d, [LINK]);
    assert.equal(fs.existsSync(captureFile()), false, JSON.stringify(out.lines));
    assert.equal(out.failed, 1);
  });

  it("a forget stamped by a clock running ahead does not block a capture that starts after it", async (t) => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T10:00:00.000Z") });
    await captureLinks(deps().d, [LINK]);
    await forgetLink(deps().d, LINK);
    t.mock.timers.setTime(Date.parse("2026-12-06T09:00:00.000Z"));
    const out = await captureLinks(deps().d, [LINK]);
    assert.deepEqual(out.lines, [`captured C0123ABCD/${PARENT}: 3 messages, complete`]);
    assert.equal(fs.existsSync(captureFile()), true);
  });
});

describe("knowledge thread lock left by a stopped command", () => {
  const captureFile = () => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);
  const DEAD_PID = 2 ** 22 + 7;

  function leaveDeadLock(): string {
    const lock = `${captureFile()}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, startMs: Date.now() - 60_000, at: Date.now() - 60_000 }));
    return lock;
  }

  it("blocks capture and forget for that thread, names the lock, and never removes it", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const lock = leaveDeadLock();
    const first = await captureLinks(deps().d, [LINK]);
    const second = await captureLinks(deps().d, [LINK]);
    const forgot = await forgetLink(deps().d, LINK);
    assert.equal(fs.existsSync(captureFile()), false, "no capture was written");
    assert.equal(fs.existsSync(lock), true, "the lock is left for the operator");
    for (const line of [first.lines[0], second.lines[0], forgot.text]) {
      assert.match(line, new RegExp(`a previous capture of C0123ABCD/${PARENT} stopped while holding .*\\.lock .*remove it if no pmk knowledge command runs`));
    }
    assert.equal(forgot.ok, false);
  });
});

/** `d` with its client running `during` once, just before Slack answers its first auth.test. */
function pauseFirstAuth(d: KnowledgeOpsDeps, during: () => Promise<unknown>): KnowledgeOpsDeps {
  let ran = false;
  const test = d.client.auth.test;
  const client = {
    ...d.client,
    auth: {
      test: async () => {
        if (!ran) {
          ran = true;
          await during();
        }
        return test();
      },
    },
  };
  return { ...d, client };
}

describe("one capture command takes its place in the order before its first Slack call", () => {
  const listed = { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] };
  const threadFile = (ts: string) => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${ts}.json`);
  const OTHER = "1700000100.000100";
  const OTHER_LINK = "https://acme.slack.com/archives/C0123ABCD/p1700000100000100";
  const other = incident.map((m) => ({ ...m, ts: m.ts === PARENT ? OTHER : m.ts.replace("17000000", "17000001"), thread_ts: OTHER }));
  const both = { threads: { [`C0123ABCD:${PARENT}`]: incident, [`C0123ABCD:${OTHER}`]: other } };

  it("a forget that finishes while auth.test is answered keeps the thread forgotten", async () => {
    writeConfig(listed);
    await captureLinks(deps().d, [LINK]);
    let forgot: Awaited<ReturnType<typeof forgetLink>> | undefined;
    const d = pauseFirstAuth(deps().d, async () => {
      forgot = await forgetLink(deps().d, LINK);
    });
    const out = await captureLinks(d, [LINK]);
    assert.match(forgot?.text ?? "", /^forgot /);
    assert.deepEqual(out.lines, [`not saved C0123ABCD/${PARENT}: forgotten after this capture started`]);
    assert.equal(fs.existsSync(threadFile(PARENT)), false);
  });

  it("in a batch, a forget of the second thread while the first is read keeps the second forgotten", async () => {
    writeConfig(listed);
    await captureLinks(deps(both).d, [OTHER_LINK]);
    let forgot: Awaited<ReturnType<typeof forgetLink>> | undefined;
    const d = pauseFirstRead(async () => {
      forgot = await forgetLink(deps(both).d, OTHER_LINK);
    }, both);
    const out = await captureLinks(d, [LINK, OTHER_LINK]);
    assert.match(forgot?.text ?? "", /^forgot /);
    assert.deepEqual(out.lines, [
      `captured C0123ABCD/${PARENT}: 3 messages, complete`,
      `not saved C0123ABCD/${OTHER}: forgotten after this capture started`,
    ]);
    assert.equal(fs.existsSync(threadFile(OTHER)), false);
  });
});

describe("a damaged capture on disk", () => {
  const listed = { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] };
  const threadFile = () => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);
  const threadFiles = () => fs.readdirSync(path.dirname(threadFile())).filter((f) => f.includes(PARENT)).sort();

  function writeDamaged(text: string): void {
    fs.mkdirSync(path.dirname(threadFile()), { recursive: true });
    fs.writeFileSync(threadFile(), text);
  }

  const refused = () => `not saved C0123ABCD/${PARENT}: a damaged capture is stored at ${threadFile()}; run \`pmk knowledge forget-thread ${LINK}\` to remove it, then capture again`;

  it("is never replaced by a capture, and never copied aside", async () => {
    writeConfig(listed);
    const damaged = '{"schema":1,"messages":[{"text":"campaign ran outsi';
    writeDamaged(damaged);
    const out = await captureLinks(deps().d, [LINK]);
    assert.deepEqual(out.lines, [refused()]);
    assert.equal(out.failed, 1);
    assert.deepEqual(threadFiles(), [`${PARENT}.json`]);
    assert.equal(fs.readFileSync(threadFile(), "utf8"), damaged);
  });

  for (const [name, change] of [
    ["without messages", (doc: Record<string, unknown>) => { delete doc.messages; }],
    ["with a message that is not an object", (doc: Record<string, unknown>) => { doc.messages = [null]; }],
    ["with a message without a ts", (doc: Record<string, unknown>) => { doc.messages = [{ text: "x" }]; }],
  ] as const) {
    it(`${name} counts as damaged, and neither a complete nor an older partial read replaces it`, async () => {
      writeConfig(listed);
      await captureLinks(deps().d, [LINK]);
      const doc = JSON.parse(fs.readFileSync(threadFile(), "utf8"));
      change(doc);
      doc.ticket = 1_000_000;
      fs.writeFileSync(threadFile(), JSON.stringify(doc));
      const before = fs.readFileSync(threadFile(), "utf8");
      const partial = [{ ...incident[0], reply_count: 5 }, ...incident.slice(1)];
      const complete = await captureLinks(deps().d, [LINK]);
      const older = await captureLinks(deps({ threads: { [`C0123ABCD:${PARENT}`]: partial } }).d, [LINK]);
      assert.deepEqual([...complete.lines, ...older.lines], [refused(), refused()]);
      assert.equal(fs.readFileSync(threadFile(), "utf8"), before);
    });
  }

  it("names the Slack forget command on the Slack surface", async () => {
    writeConfig(listed);
    writeDamaged("{");
    const out = await captureLinks(deps({}, "slack").d, [LINK]);
    assert.deepEqual(out.lines, [
      `not saved C0123ABCD/${PARENT}: a damaged capture is stored at ${threadFile()}; run \`/pmk admin knowledge forget ${LINK}\` to remove it, then capture again`,
    ]);
  });

  it("is deleted by a forget, after which a capture saves", async () => {
    writeConfig(listed);
    writeDamaged('{"schema":1,"messages":[{"text":"campaign ran outsi');
    assert.match((await forgetLink(deps().d, LINK)).text, new RegExp(`^forgot C0123ABCD/${PARENT}: deleted ${threadFile()}$`));
    const out = await captureLinks(deps().d, [LINK]);
    assert.deepEqual(out.lines, [`captured C0123ABCD/${PARENT}: 3 messages, complete`]);
  });

  it("is left as it is, and not copied, by a forget of a bare reply link that Slack refuses", async () => {
    writeConfig(listed);
    const damaged = '{"schema":1,"messages":[{"text":"campaign ran outsi';
    writeDamaged(damaged);
    const { d, calls } = deps({ fail: (c) => (c.method === "auth.test" ? undefined : platformError("not_in_channel")) });
    const out = await forgetLink(d, "https://acme.slack.com/archives/C0123ABCD/p1700000001000001");
    assert.deepEqual(out, { ok: false, text: "not forgotten: the bot is not in C0123ABCD: invite this app's bot to that channel (/invite, then pick the app)" });
    assert.deepEqual(calls.map((c) => c.method), ["auth.test", "conversations.replies"]);
    assert.deepEqual(threadFiles(), [`${PARENT}.json`]);
    assert.equal(fs.readFileSync(threadFile(), "utf8"), damaged);
  });
});

describe("a capture written before tickets existed", () => {
  const listed = { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] };
  const threadFile = () => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);
  const corruptCopies = () => fs.readdirSync(path.dirname(threadFile())).filter((f) => f.includes(".corrupt-"));

  async function writeLegacyCapture(): Promise<void> {
    writeConfig(listed);
    await captureLinks(deps().d, [LINK]);
    const { ticket: _ticket, ...legacy } = JSON.parse(fs.readFileSync(threadFile(), "utf8"));
    fs.writeFileSync(threadFile(), JSON.stringify(legacy, null, 2));
  }

  it("is kept against a partial read, and never copied aside as corrupt", async () => {
    await writeLegacyCapture();
    const partial = [{ ...incident[0], reply_count: 5 }, ...incident.slice(1)];
    const out = await captureLinks(deps({ threads: { [`C0123ABCD:${PARENT}`]: partial } }).d, [LINK]);
    assert.deepEqual(out.lines, [
      `kept C0123ABCD/${PARENT}: the earlier complete capture stays; this read was partial (missing: 3 of 5 replies the parent counts were not returned)`,
    ]);
    assert.equal(JSON.parse(fs.readFileSync(threadFile(), "utf8")).ticket, undefined, "the stored capture is the old one");
    assert.deepEqual(corruptCopies(), []);
  });

  it("is replaced by a later complete read", async () => {
    await writeLegacyCapture();
    const correction = { ts: "1700000003.000003", thread_ts: PARENT, user: "U0BOB0001", text: "correction" };
    const after = [{ ...incident[0], reply_count: 3 }, ...incident.slice(1), correction];
    const out = await captureLinks(deps({ threads: { [`C0123ABCD:${PARENT}`]: after } }).d, [LINK]);
    assert.deepEqual(out.lines, [`captured C0123ABCD/${PARENT}: 4 messages, complete`]);
    assert.deepEqual(corruptCopies(), []);
  });

  it("forget deletes it and every corrupt copy of it, so no thread text stays on disk", async () => {
    await writeLegacyCapture();
    const copy = `${threadFile()}.corrupt-0b1c2d3e`;
    const stoppedWrite = path.join(path.dirname(threadFile()), `.${PARENT}.json.tmp.4242.abcd`);
    fs.copyFileSync(threadFile(), copy);
    fs.copyFileSync(threadFile(), stoppedWrite);
    const out = await forgetLink(deps().d, LINK);
    assert.match(out.text, /^forgot /);
    const left = fs.readdirSync(path.dirname(threadFile())).filter((f) => f.includes(PARENT) && !f.endsWith(".forgotten"));
    assert.deepEqual(left, []);
  });
});

describe("values from auth.test never reach a reply or admin.log", () => {
  const BOT_MARKER = "BOTNAME-MARKER-91c2";
  const HOST_MARKER = "host-marker-5d1e";

  async function observe<T>(op: () => Promise<T>): Promise<{ value: T; local: string; adminLog: string }> {
    const warn = mock.method(console, "warn", () => {});
    try {
      const value = await op();
      return { value, local: warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), adminLog: JSON.stringify(readAdminLog(-1)) };
    } finally {
      warn.mock.restore();
    }
  }

  it("the invite step names no bot handle from auth.test", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const auth = { user_id: "U0PMKBOT1", bot_id: "B0PMKBOT1", user: BOT_MARKER };
    const add = await observe(() => addChannel(deps({ auth, fail: notInChannel }, "slack").d, "C0999ZZZZ", "acme-ads"));
    const capture = await observe(() => captureLinks(deps({ auth, fail: notInChannel }, "slack").d, [LINK]));
    const forget = await observe(() => forgetLink(deps({ auth, fail: notInChannel }, "slack").d, "https://acme.slack.com/archives/C0123ABCD/p1700000001000001"));
    const replies = [add.value.text, ...capture.value.lines, forget.value.text];
    for (const text of replies) {
      assert.doesNotMatch(text, new RegExp(BOT_MARKER), text);
      assert.match(text, /invite this app's bot to that channel \(\/invite, then pick the app\)/, text);
    }
    for (const r of [add, capture, forget]) assert.doesNotMatch(r.adminLog, new RegExp(BOT_MARKER));
  });

  it("a workspace mismatch names the link's host and not the token's", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const auth = { user_id: "U0PMKBOT1", bot_id: "B0PMKBOT1", user: "pmk", url: `https://${HOST_MARKER}.slack.com/` };
    const ops = [
      () => addChannel(deps({ auth }, "slack").d, LINK, "acme-ads").then((r) => [r.text]),
      () => removeChannel(deps({ auth }, "slack").d, LINK).then((r) => [r.text]),
      () => captureLinks(deps({ auth }, "slack").d, [LINK]).then((r) => r.lines),
      () => forgetLink(deps({ auth }, "slack").d, LINK).then((r) => [r.text]),
    ];
    for (const op of ops) {
      const r = await observe(op);
      for (const text of r.value) {
        assert.doesNotMatch(text, new RegExp(HOST_MARKER), text);
        assert.match(text, /the link is from acme\.slack\.com, a different Slack workspace than the bot token/, text);
      }
      assert.doesNotMatch(r.adminLog, new RegExp(HOST_MARKER));
      assert.match(r.local, new RegExp(HOST_MARKER), "the console log names the token's workspace for the operator");
    }
  });
});
