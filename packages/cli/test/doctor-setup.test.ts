import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { buildDoctorContext, DOCTOR_SLACK_LIMITS, formatDoctorReport, runDoctor, type DoctorRunners } from "../src/gateway/doctor";
import { checkChannelReadable } from "../src/gateway/knowledge-threads/read-check";
import type { KnowledgeWebClient } from "../src/gateway/knowledge-threads/slack-api";
import { DEFAULT_CHECKS, setupCheck } from "../src/gateway/doctor-checks";

const home = useIsolatedHome("pmk-doctor-setup-");

function ctxWith(config: Record<string, unknown>, runners: Partial<DoctorRunners> = {}) {
  const file = path.join(home.dir(), ".pmk", "gateway.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, admins: [], slack: { botToken: "xoxb-test" }, ...config }, null, 2));
  const seen: string[] = [];
  const ctx = buildDoctorContext({
    home: home.dir(),
    runners: {
      slackBotAuth: async () => ({ ok: true, user: "pmk", scopes: ["chat:write", "channels:history"] }),
      mraList: async () => ({ ok: true, repos: ["acme-ads"] }),
      knowledgeReadCheck: async (_token, channel) => {
        seen.push(channel);
        if (channel === "C0999ZZZZ") return { ok: false, failure: { kind: "platform", error: "not_in_channel" } };
        if (channel === "G0777PRIV") return { ok: false, failure: { kind: "platform", error: "missing_scope", needed: "groups:history" } };
        return { ok: true, checked: "replies" };
      },
      ...runners,
    },
  });
  return { ctx, seen };
}

describe("doctor setup section", () => {
  it("is in the default checks", () => {
    assert.ok(DEFAULT_CHECKS.includes(setupCheck));
  });

  it("passes when nothing is configured and calls nothing", async () => {
    const { ctx, seen } = ctxWith({});
    const r = await setupCheck(ctx);
    assert.equal(r.severity, "pass");
    assert.equal(r.name, "setup");
    assert.deepEqual(seen, []);
  });

  it("lists each setting waiting on the operator once, with its exact action, as a warning", async () => {
    const { ctx } = ctxWith({
      mraWorkspace: "/work/mra",
      knowledge: {
        threadChannels: [
          { channel: "C0123ABCD", project: "acme-ads" },
          { channel: "C0999ZZZZ", project: "acme-ads" },
          { channel: "G0777PRIV", project: "acme-web" },
          { channel: "nope", project: "acme-ads" },
        ],
      },
    });
    const r = await setupCheck(ctx);
    assert.equal(r.severity, "warn");
    assert.equal(r.message, "4 settings wait on you");
    assert.deepEqual(r.items, [
      'gateway.json knowledge: threadChannels entry "nope" is not a channel id (C… or G…): fix or remove the entry',
      "the Slack app lacks `groups:history`, needed to read threads in private channels (G0777PRIV): add it at api.slack.com/apps → OAuth & Permissions → Bot Token Scopes, then reinstall the app",
      "channel C0999ZZZZ (project acme-ads): the bot is not in C0999ZZZZ: type `/invite @pmk` in that channel",
      "project acme-web has no repository named acme-web in the mra workspace /work/mra: add the repo to the mra workspace",
    ]);
  });

  it("asks only for scopes the configured channels need", async () => {
    const { ctx } = ctxWith({
      mraWorkspace: "/work/mra",
      knowledge: { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] },
    }, { slackBotAuth: async () => ({ ok: true, user: "pmk", scopes: ["chat:write"] }) });
    const r = await setupCheck(ctx);
    assert.deepEqual(r.items, [
      "the Slack app lacks `channels:history`, needed to read threads in public channels (C0123ABCD): add it at api.slack.com/apps → OAuth & Permissions → Bot Token Scopes, then reinstall the app",
    ]);
    assert.doesNotMatch(JSON.stringify(r), /channels:read|groups:read|groups:history/);
  });

  it("says where to set the workspace when none is configured", async () => {
    const { ctx } = ctxWith({ knowledge: { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] } });
    const r = await setupCheck(ctx);
    assert.deepEqual(r.items, [
      "project acme-ads needs its repository in an mra workspace: set mraWorkspace in ~/.pmk/gateway.json to the directory holding .collab/repos.json",
    ]);
  });

  it("lists a threadChannels of the wrong type", async () => {
    const { ctx, seen } = ctxWith({ knowledge: { threadChannels: { C0123ABCD: "acme-ads" } } });
    const r = await setupCheck(ctx);
    assert.equal(r.severity, "warn");
    assert.deepEqual(r.items, ["gateway.json knowledge: threadChannels is not a list (found object): fix or remove the entry"]);
    assert.deepEqual(seen, []);
  });

  const hang = () => new Promise<never>(() => {});
  const listed = { mraWorkspace: "/work/mra", knowledge: { threadChannels: [{ channel: "C0999ZZZZ", project: "acme-ads" }, { channel: "C0123ABCD", project: "acme-ads" }] } };

  it("lists a Slack request that does not answer in time as not checked and goes on", { timeout: 5_000 }, async () => {
    const { ctx } = ctxWith(listed, {
      knowledgeReadCheck: async (_t, channel) => (channel === "C0999ZZZZ" ? hang() : { ok: true, checked: "replies" }),
    });
    const r = await setupCheck(ctx, { requestMs: 50, totalMs: 2_000 });
    assert.deepEqual(r.items, ["channel C0999ZZZZ (project acme-ads): not checked: timeout"]);
  });

  it("past the section's total budget lists what it did not reach as not checked", { timeout: 5_000 }, async () => {
    const slow = () => new Promise<{ ok: true; checked: "replies" }>((resolve) => setTimeout(() => resolve({ ok: true, checked: "replies" }), 300));
    const { ctx } = ctxWith(listed, { knowledgeReadCheck: slow, mraList: hang });
    const r = await setupCheck(ctx, { requestMs: 1_000, totalMs: 100 });
    assert.deepEqual(r.items, [
      "channel C0999ZZZZ (project acme-ads): not checked: timeout",
      "channel C0123ABCD (project acme-ads): not checked: timeout",
      "mra workspace /work/mra: not checked: timeout",
    ]);
  });

  it("turns a runner that throws into a warning item, never a failed doctor", async () => {
    const { ctx } = ctxWith(listed, {
      slackBotAuth: async () => { throw new Error("socket hang up"); },
      mraList: async () => { throw new Error("spawn mra ENOENT"); },
    });
    const report = await runDoctor(ctx, [setupCheck]);
    assert.equal(report.failed, 0);
    assert.equal(report.results[0].severity, "warn");
    assert.deepEqual(report.results[0].items, [
      "Slack bot token: not checked: socket hang up",
      "channel C0999ZZZZ (project acme-ads): the bot is not in C0999ZZZZ: type `/invite @pmk` in that channel",
      "mra workspace /work/mra: not checked: spawn mra ENOENT",
    ]);
  });

  it("never fails the run, and the report prints every item", async () => {
    const { ctx } = ctxWith({
      knowledge: { threadChannels: [{ channel: "C0999ZZZZ", project: "acme-ads" }] },
    }, { slackBotAuth: async () => ({ ok: false, error: "invalid_auth" }) });
    const report = await runDoctor(ctx, [setupCheck]);
    assert.equal(report.failed, 0);
    assert.equal(report.warned, 1);
    const text = formatDoctorReport(report);
    assert.match(text, /\[WARN\] setup — \d+ settings? waits? on you/);
    assert.match(text, /\n {8}- channel C0999ZZZZ \(project acme-ads\): /);
    assert.match(text, /\n {8}- Slack refused the bot token \(invalid_auth\)/);
  });

  it("issues no Slack request once the section's budget is spent", { timeout: 5_000 }, async () => {
    const issued: Array<{ method: string; at: number }> = [];
    const latest = { ts: "1700000000.000100", thread_ts: "1700000000.000100", reply_count: 1 };
    const client = {
      auth: { test: async () => ({ ok: true }) },
      conversations: {
        history: async () => {
          issued.push({ method: "history", at: Date.now() });
          await new Promise((r) => setTimeout(r, 200));
          return { ok: true, messages: [latest] };
        },
        replies: async () => {
          issued.push({ method: "replies", at: Date.now() });
          return { ok: true, messages: [latest] };
        },
      },
    } as unknown as KnowledgeWebClient;
    const { ctx } = ctxWith(listed, {
      knowledgeReadCheck: (_t, channel, signal) => checkChannelReadable(client, channel, signal),
    });
    const started = Date.now();
    const r = await setupCheck(ctx, { requestMs: 1_000, totalMs: 50 });
    const budgetEnd = started + 50;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(r.items, [
      "channel C0999ZZZZ (project acme-ads): not checked: timeout",
      "channel C0123ABCD (project acme-ads): not checked: timeout",
      "mra workspace /work/mra: not checked: timeout",
    ]);
    assert.deepEqual(issued.map((c) => c.method), ["history"], "the read check that was cut off sends nothing more");
    assert.ok(issued.every((c) => c.at <= budgetEnd), JSON.stringify(issued));
  });

  it("the doctor's Slack client gives up on a server that never answers", { timeout: 20_000 }, async () => {
    const requests: string[] = [];
    const server = http.createServer((req) => { requests.push(req.url ?? ""); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      const ctx = buildDoctorContext({ home: home.dir(), slackApiUrl: `http://127.0.0.1:${port}/api/` });
      const started = Date.now();
      const [auth, read] = await Promise.all([
        ctx.runners.slackBotAuth("xoxb-test"),
        ctx.runners.knowledgeReadCheck("xoxb-test", "C0123ABCD"),
      ]);
      assert.equal(auth.ok, false);
      assert.equal(read.ok, false);
      assert.ok(Date.now() - started < DOCTOR_SLACK_LIMITS.worstMs + 1_000, `took ${Date.now() - started} ms`);
      assert.ok(DOCTOR_SLACK_LIMITS.worstMs < 10_000, "one call ends before setup's per-request wait");
      assert.equal(requests.length, 2 * (DOCTOR_SLACK_LIMITS.retries + 1), JSON.stringify(requests));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
