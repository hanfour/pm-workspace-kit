import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { fakeSlack, platformError, type FakeSlackOptions } from "./helpers/fake-slack";
import { gatewayConfigPath, type GatewayConfig } from "../src/gateway/config";
import { SlashCommandHandler } from "../src/gateway/slack/slash-command";
import { handleAdminSlash } from "../src/gateway/slack/admin";
import { readAdminLog } from "../src/gateway/admin-log";
import { captureLinks } from "../src/gateway/knowledge-threads/operations";

const home = useIsolatedHome("pmk-admin-knowledge-");
const PARENT = "1700000000.000100";
const LINK = "https://acme.slack.com/archives/C0123ABCD/p1700000000000100";
const incident = [
  { ts: PARENT, thread_ts: PARENT, reply_count: 1, user: "U0ALICE01", text: "report shows 120%" },
  { ts: "1700000001.000001", thread_ts: PARENT, user: "U0BOB0001", text: "fixed, reports from 07/14 are correct" },
];

function writeConfig(knowledge?: unknown): void {
  fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
  fs.writeFileSync(gatewayConfigPath(), JSON.stringify({ version: 1, admins: ["U0ADMIN01"], slack: {}, ...(knowledge ? { knowledge } : {}) }, null, 2));
}

function allowlist(): unknown {
  return JSON.parse(fs.readFileSync(gatewayConfigPath(), "utf8")).knowledge?.threadChannels;
}

function handler(opts: { fail?: FakeSlackOptions["fail"]; knowledgeClient?: () => never } = {}) {
  const posts: Array<{ channel: string; text: string }> = [];
  const slack = fakeSlack({ threads: { [`C0123ABCD:${PARENT}`]: incident }, history: { C0123ABCD: incident }, fail: opts.fail });
  const h = new SlashCommandHandler({
    web: { chat: { postMessage: async (o: { channel: string; text: string }) => { posts.push(o); return { ok: true }; } } } as never,
    config: { admins: ["U0ADMIN01"], slack: {} } as unknown as GatewayConfig,
    knowledgeClient: opts.knowledgeClient ?? (() => slack.client),
  });
  const run = (channelId: string, userId: string, rest: string) =>
    h.run({ channelId, userId, rest, scope: channelId.startsWith("D") ? { kind: "user", userId } : { kind: "channel", channelId } });
  return { run, posts, calls: slack.calls };
}

describe("/pmk admin knowledge", () => {
  it("`channel <project>` typed in a channel adds that channel and answers the admin in DM", async () => {
    writeConfig();
    const { run, posts } = handler();
    await run("C0123ABCD", "U0ADMIN01", "admin knowledge channel acme-ads");
    assert.deepEqual(allowlist(), [{ channel: "C0123ABCD", project: "acme-ads" }]);
    assert.deepEqual(posts, [{ channel: "U0ADMIN01", text: "added <#C0123ABCD> (project acme-ads); the bot can read its threads" }]);
  });

  it("refuses a non-admin in the channel without touching the config or Slack", async () => {
    writeConfig();
    const { run, posts, calls } = handler();
    await run("C0123ABCD", "U0OTHER01", "admin knowledge channel acme-ads");
    assert.equal(allowlist(), undefined);
    assert.deepEqual(calls, []);
    assert.equal(posts[0].channel, "U0OTHER01");
    assert.match(posts[0].text, /限管理員/);
  });

  it("keeps every other admin command DM-only", async () => {
    writeConfig();
    const { run, posts } = handler();
    await run("C0123ABCD", "U0ADMIN01", "admin knowledge channels");
    await run("C0123ABCD", "U0ADMIN01", "admin status");
    assert.ok(posts.every((p) => /只能在 DM 使用/.test(p.text)), JSON.stringify(posts));
  });

  it("`channel remove` in the channel removes it", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const { run, posts } = handler();
    await run("C0123ABCD", "U0ADMIN01", "admin knowledge channel remove");
    assert.deepEqual(allowlist(), []);
    assert.match(posts[0].text, /^removed <#C0123ABCD>/);
  });

  it("`channel <project>` in a DM says to run it in the channel", async () => {
    writeConfig();
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0ADMIN01", "admin knowledge channel acme-ads");
    assert.match(posts[0].text, /in the channel you want to add/);
    assert.equal(allowlist(), undefined);
  });

  it("`channels`, `capture` and `forget` work from a DM", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0ADMIN01", "admin knowledge channels");
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge capture <${LINK}> not-a-link`);
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge forget ${LINK}`);
    assert.equal(posts[0].text, "knowledge thread channels (1):\n  <#C0123ABCD>  project acme-ads");
    assert.equal(posts[1].text, [
      `captured C0123ABCD/${PARENT}: 2 messages, complete`,
      "blocked not-a-link: not a Slack message link (https://<workspace>.slack.com/archives/<channel>/p<ts>)",
    ].join("\n"));
    assert.match(posts[2].text, new RegExp(`^forgot C0123ABCD/${PARENT}: deleted `));
    const captured = path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);
    assert.equal(fs.existsSync(captured), false);
  });
});

describe("/pmk admin reads the admin list from gateway.json on every command", () => {
  function setAdmins(admins: string[]): void {
    const cfg = JSON.parse(fs.readFileSync(gatewayConfigPath(), "utf8"));
    fs.writeFileSync(gatewayConfigPath(), JSON.stringify({ ...cfg, admins }, null, 2));
  }

  it("an admin removed from the file while the gateway runs is refused at once; one added is accepted", async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const { run, posts, calls } = handler();
    setAdmins(["U0NEWADM1"]);
    await run("D0ADMINDM", "U0ADMIN01", "admin knowledge channels");
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge capture ${LINK}`);
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge forget ${LINK}`);
    await run("D0ADMINDM", "U0ADMIN01", "admin status");
    assert.equal(posts.length, 4);
    for (const p of posts) assert.match(p.text, /限管理員/, p.text);
    assert.deepEqual(calls, [], "a refused admin reaches no Slack read");
    await run("D0NEWDM01", "U0NEWADM1", "admin knowledge channels");
    assert.equal(posts[4].text, "knowledge thread channels (1):\n  <#C0123ABCD>  project acme-ads");
  });

  it("a gateway.json that cannot be read refuses every admin command with the reason", async () => {
    writeConfig();
    const { run, posts } = handler();
    fs.rmSync(gatewayConfigPath());
    await run("D0ADMINDM", "U0ADMIN01", "admin status");
    fs.mkdirSync(gatewayConfigPath());
    await run("D0ADMINDM", "U0ADMIN01", "admin knowledge channels");
    assert.equal(posts.length, 2);
    assert.match(posts[0].text, /^:x: .*gateway\.json does not exist; run `pmk gateway init`/);
    assert.match(posts[1].text, /^:x: .*could not read .*gateway\.json \(EISDIR\)/);
  });
});

describe("/pmk admin knowledge answers every failure", () => {
  const listed = { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] };
  const threadFile = () => path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", `${PARENT}.json`);

  it("a knowledge block of the wrong type: the admin is told which file to fix", async () => {
    writeConfig("not-an-object");
    const { run, posts } = handler();
    await run("C0123ABCD", "U0ADMIN01", "admin knowledge channel acme-ads");
    assert.equal(posts.length, 1, "one answer");
    assert.equal(posts[0].channel, "U0ADMIN01");
    assert.match(posts[0].text, /^:x: .*knowledge is not an object in .*gateway\.json; fix it by hand before changing channels/);
  });

  it("a gateway.json that is not JSON: the admin is told to fix it and run doctor", async () => {
    fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
    fs.writeFileSync(gatewayConfigPath(), "{ not json");
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0ADMIN01", "admin knowledge channels");
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /^:x: .*gateway\.json is not valid JSON.*`pmk gateway doctor`/);
  });

  it("a thread lock left by a stopped command: capture and forget say which file to remove", async () => {
    writeConfig(listed);
    const lock = `${threadFile()}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 7, startMs: 1_000 }));
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge capture ${LINK}`);
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge forget ${LINK}`);
    assert.equal(posts.length, 2);
    for (const p of posts) assert.match(p.text, /stopped while holding .*\.lock .*remove it if no pmk knowledge command runs/);
  });

  it("a store error on forget: the admin sees the file and what to do", async () => {
    writeConfig(listed);
    const file = threadFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(path.dirname(file)), "tickets.json"), "{");
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge forget ${LINK}`);
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /^:x: .*tickets\.json is damaged; it must hold the last ticket handed out/);
  });

  it("a store write that fails: the admin sees the path, the code and the next step", async () => {
    writeConfig(listed);
    const dir = path.dirname(threadFile());
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, "a file where the channel directory belongs");
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge forget ${LINK}`);
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /^:x: .*threads\/C0123ABCD \((EEXIST|ENOTDIR)\): check that path, and that ~\/\.pmk is writable/);
  });

  it("no Slack client (no bot token): the admin is told to set the token", async () => {
    writeConfig(listed);
    const { run, posts } = handler({ knowledgeClient: () => { throw new Error("no Slack bot token configured; set slack.botToken in ~/.pmk/gateway.json and restart the gateway"); } });
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge capture ${LINK}`);
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /^:x: .*no Slack bot token configured; set slack\.botToken/);
  });

  it("Slack refusing a read: the admin gets the step for that refusal", async () => {
    writeConfig(listed);
    const { run, posts } = handler({ fail: (c) => (c.method === "auth.test" ? undefined : platformError("not_in_channel")) });
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge capture ${LINK}`);
    await run("D0ADMINDM", "U0ADMIN01", `admin knowledge forget ${LINK}`);
    assert.equal(posts.length, 2);
    for (const p of posts) assert.match(p.text, /the bot is not in <#C0123ABCD>: invite this app's bot to that channel \(\/invite, then pick the app\)/);
  });

  it("any other admin command that throws still answers", async () => {
    fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
    fs.writeFileSync(gatewayConfigPath(), "{ not json");
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0ADMIN01", "admin admins list");
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /^:x: /);
  });
});

describe("a gateway.json that does not parse never puts its text in Slack", () => {
  const SECRET = "xoxb-1234-SECRETVALUE";
  const broken = `{ "version": 1, "admins": ["U0ADMIN01"], "slack": { "botToken": ${SECRET} } }`;
  const writeBroken = (text = broken) => {
    fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
    fs.writeFileSync(gatewayConfigPath(), text);
  };
  const quiet = (t: { mock: { method: (o: object, m: string) => unknown } }) => t.mock.method(console, "warn");

  it("the admin check answers admins and others with the error class and the fix step only", async (t) => {
    quiet(t);
    writeBroken();
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0ADMIN01", "admin knowledge channels");
    await run("C0123ABCD", "U0OTHER01", "admin knowledge channel acme-ads");
    assert.equal(posts.length, 2);
    for (const p of posts) {
      assert.doesNotMatch(p.text, /xoxb|SECRET/, p.text);
      assert.match(p.text, /gateway\.json is not valid JSON \(SyntaxError\): fix the JSON on the host, then run `pmk gateway doctor`/);
    }
  });

  it("a config the build cannot use is refused without quoting its values", async (t) => {
    quiet(t);
    writeBroken(JSON.stringify({ version: SECRET, admins: ["U0ADMIN01"], slack: {} }));
    const { run, posts } = handler();
    await run("D0ADMINDM", "U0OTHER01", "admin status");
    assert.equal(posts.length, 1);
    assert.doesNotMatch(posts[0].text, /xoxb|SECRET/, posts[0].text);
    assert.match(posts[0].text, /gateway\.json field version is not 1: this build reads only version 1 configs; fix it on the host, then run `pmk gateway doctor`/);
  });

  const unusable: Array<[string, unknown, RegExp]> = [
    ["a version", { version: SECRET, admins: ["U0ADMIN01"], slack: {} },
      /gateway\.json field version is not 1: this build reads only version 1 configs; fix it on the host, then run `pmk gateway doctor`/],
    ["a Slack token reference", { version: 1, admins: ["U0ADMIN01"], slack: { botToken: { env: SECRET, cmd: "printf x" } } },
      /gateway\.json field slack\.botToken is not a string or one \{env\} or \{cmd\} reference: fix it on the host, then run `pmk gateway doctor`/],
  ];
  for (const [name, doc, answer] of unusable) {
    it(`${name} the build cannot use reaches neither Slack nor admin.log from any command, and its detail reaches the local log`, async (t) => {
      const warn = t.mock.method(console, "warn", () => {});
      writeBroken(JSON.stringify(doc));
      const slack = fakeSlack({ threads: { [`C0123ABCD:${PARENT}`]: incident }, history: { C0123ABCD: incident } });
      const knowledgeClient = () => slack.client;
      const replies = [
        (await handleAdminSlash({ actor: "U0ADMIN01", tokens: ["admins", "list"] })).text,
        (await handleAdminSlash({ actor: "U0ADMIN01", tokens: ["knowledge", "channels"], knowledgeClient })).text,
        (await handleAdminSlash({ actor: "U0ADMIN01", tokens: ["knowledge", "channel", "acme-ads"], channelId: "C0123ABCD", knowledgeClient })).text,
        (await handleAdminSlash({ actor: "U0ADMIN01", tokens: ["knowledge", "channel", "remove"], channelId: "C0123ABCD", knowledgeClient })).text,
        ...(await captureLinks({ client: slack.client, surface: "slack", actor: "U0ADMIN01", sleep: async () => {} }, [LINK])).lines,
      ];
      for (const text of replies) {
        assert.doesNotMatch(text, /xoxb|SECRET/, text);
        assert.match(text, answer);
      }
      assert.doesNotMatch(JSON.stringify(readAdminLog(20)), /xoxb|SECRET/);
      const logged = warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
      if (name === "a version") assert.match(logged, /SECRETVALUE/, "the value is kept on the host");
    });
  }

  it("an admin command that meets the broken file mid-run answers and logs without its text", async (t) => {
    quiet(t);
    writeBroken();
    const out = await handleAdminSlash({ actor: "U0ADMIN01", tokens: ["admins", "list"] });
    assert.doesNotMatch(out.text, /xoxb|SECRET/, out.text);
    assert.match(out.text, /gateway\.json is not valid JSON \(SyntaxError\): fix the JSON on the host, then run `pmk gateway doctor`/);
    assert.doesNotMatch(JSON.stringify(readAdminLog(5)), /xoxb|SECRET/);
  });

  it("a capture that meets the broken file answers and logs without its text", async (t) => {
    quiet(t);
    writeBroken();
    const slack = fakeSlack({ threads: { [`C0123ABCD:${PARENT}`]: incident }, history: { C0123ABCD: incident } });
    const out = await captureLinks({ client: slack.client, surface: "slack", actor: "U0ADMIN01", sleep: async () => {} }, [LINK]);
    assert.equal(out.failed, 1);
    assert.doesNotMatch(out.lines.join("\n"), /xoxb|SECRET/, out.lines.join("\n"));
    assert.match(out.lines[0], /SyntaxError/);
    assert.doesNotMatch(JSON.stringify(readAdminLog(5)), /xoxb|SECRET/);
  });
});
