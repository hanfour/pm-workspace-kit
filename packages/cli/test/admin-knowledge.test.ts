import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { fakeSlack } from "./helpers/fake-slack";
import { gatewayConfigPath, type GatewayConfig } from "../src/gateway/config";
import { SlashCommandHandler } from "../src/gateway/slack/slash-command";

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

function handler() {
  const posts: Array<{ channel: string; text: string }> = [];
  const slack = fakeSlack({ threads: { [`C0123ABCD:${PARENT}`]: incident }, history: { C0123ABCD: incident } });
  const h = new SlashCommandHandler({
    web: { chat: { postMessage: async (o: { channel: string; text: string }) => { posts.push(o); return { ok: true }; } } } as never,
    config: { admins: ["U0ADMIN01"], slack: {} } as unknown as GatewayConfig,
    knowledgeClient: () => slack.client,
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
