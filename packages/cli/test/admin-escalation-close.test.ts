import { describe, it, beforeEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { handleAdminSlash } from "../src/gateway/slack/admin";
import { loadThreadEscalation, saveThreadEscalation } from "../src/gateway/conversation/session-store";
import { readGatewayEvents } from "../src/gateway/events";
import { EscalationCoordinator } from "../src/gateway/slack/escalation";
import { loadAtoms } from "../src/gateway/knowledge/atoms";
import { GATEWAY_CONFIG_VERSION } from "../src/gateway/config";

// HOME stays on a throwaway directory for the whole process and is never restored.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));

const seed = (channelId: string, threadTs: string, daysAgo: number) =>
  saveThreadEscalation({
    channelId, threadTs, question: "private question text", scope: "erp",
    pendingSince: Date.now() - daysAgo * 86_400_000, mentionedUserIds: ["U-IT"], askerUserId: "U-ASK",
  });
const admin = (...tokens: string[]) => handleAdminSlash({ actor: "U-ADMIN", tokens: ["escalation", ...tokens] } as never);

describe("/pmk admin escalation pending|close", () => {
  beforeEach(() => {
    process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-esc-admin-"));
  });

  it("lists open escalations oldest first, by id and age, without the question text", async () => {
    seed("C1", "100.1", 3);
    seed("D2", "200.2", 40);
    const { text } = await admin("pending");
    assert.ok(text.indexOf("D2:200.2") >= 0 && text.indexOf("D2:200.2") < text.indexOf("C1:100.1"), text);
    assert.match(text, /40 天/);
    assert.match(text, /erp/);
    assert.doesNotMatch(text, /private question text/, "a DM's question must not surface in another channel");
  });

  it("closes one escalation, records it, and a reply afterwards is no longer absorbed", async () => {
    seed("C1", "100.1", 60);
    const { text } = await admin("close", "C1:100.1");
    assert.match(text, /已關閉/);
    assert.equal(loadThreadEscalation("C1", "100.1"), undefined);
    const closed = readGatewayEvents().filter((e) => e.type === "escalate.closed");
    assert.equal(closed.length, 1);
    assert.equal((await admin("pending")).text.includes("C1:100.1"), false);
  });

  it("a tagged person's late reply is handled as on a day-14 close: acknowledged once, not absorbed", async () => {
    seed("C1", "100.1", 5);
    await admin("close", "C1:100.1");
    const posts: string[] = [];
    const coord = new EscalationCoordinator({
      web: { chat: { postMessage: async (a: { text?: string }) => { posts.push(a.text ?? ""); return { ok: true, ts: "1.1" }; } } } as never,
      config: {
        version: GATEWAY_CONFIG_VERSION, admins: [], blocklist: [],
        audience: { default: "biz", users: {}, channels: {} }, escalation: { default: [], repos: {} },
        slack: { appToken: "xapp-test", botToken: "xoxb-test", botUserId: "UBOT" },
      },
      onLog: () => undefined,
      llm: { name: "anthropic-api", displayName: "fake", chat: async () => { throw new Error("must not extract"); } },
    });
    const reply = () => coord.maybeAbsorbReply({ channelId: "C1", threadTs: "100.1", contributorUserId: "U-IT", answerText: "late answer" });
    assert.equal(await reply(), true);
    assert.equal(posts.filter((p) => /已結案/.test(p)).length, 1);
    assert.equal(loadAtoms({ promote: false }).length, 0);
    assert.equal(await reply(), false, "later messages are ordinary conversation");
  });

  it("says so when the id is unknown or malformed", async () => {
    assert.match((await admin("close", "C9:999.9")).text, /找不到/);
    assert.match((await admin("close", "../../etc")).text, /usage|格式/);
  });
});
