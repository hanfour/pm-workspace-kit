import { describe, it, beforeEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SlashCommandHandler } from "../src/gateway/slack/slash-command";
import { loadChannelMeta, channelCasesDir } from "../src/gateway/conversation/session-store";
import { loadCase } from "../src/case";
import type { GatewayConfig } from "../src/gateway/config";

// HOME stays on a throwaway directory for the whole process and is never
// restored (see feedback from the 2026-08-04 outage).
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));

const config: GatewayConfig = {
  version: 1,
  admins: [],
  blocklist: [],
  audience: { default: "biz", users: {}, channels: {} },
  escalation: { default: [], repos: {} },
  slack: { appToken: "xapp-test", botToken: "xoxb-test" },
  apiKey: "sk-ant-test",
  mraWorkspace: "/tmp/fake-mra",
};

describe("/pmk close leaves case mode", () => {
  const channelId = "C-CASE";
  let replies: string[];
  let handler: SlashCommandHandler;
  const run = (rest: string) =>
    handler.run({ channelId, userId: "U1", rest, scope: { kind: "channel", channelId } });

  beforeEach(() => {
    process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-case-close-"));
    replies = [];
    handler = new SlashCommandHandler({
      web: {
        chat: {
          postMessage: async (o: { text: string }) => {
            replies.push(o.text);
            return { ok: true };
          },
        },
      } as never,
      config,
    });
  });

  it("closing the active case returns the channel to free chat", async () => {
    await run("open login-bug");
    assert.equal(loadChannelMeta(channelId).activeCase, "login-bug");

    await run("close login-bug fixed upstream");

    assert.equal(loadCase("login-bug", channelCasesDir(channelId)).status, "closed");
    assert.equal(loadChannelMeta(channelId).activeCase, undefined);
    assert.match(replies.at(-1) ?? "", /已結案/);
    assert.match(replies.at(-1) ?? "", /一般對話/);
  });

  it("closing a different case keeps the active one", async () => {
    await run("open first");
    await run("open second");
    assert.equal(loadChannelMeta(channelId).activeCase, "second");

    await run("close first");

    assert.equal(loadCase("first", channelCasesDir(channelId)).status, "closed");
    assert.equal(loadChannelMeta(channelId).activeCase, "second");
    assert.doesNotMatch(replies.at(-1) ?? "", /一般對話/);
  });
});
