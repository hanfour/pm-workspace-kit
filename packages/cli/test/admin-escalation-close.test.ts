import { describe, it, beforeEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { handleAdminSlash } from "../src/gateway/slack/admin";
import { loadThreadEscalation, saveThreadEscalation } from "../src/gateway/session-store";
import { readGatewayEvents } from "../src/gateway/events";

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

  it("says so when the id is unknown or malformed", async () => {
    assert.match((await admin("close", "C9:999.9")).text, /找不到/);
    assert.match((await admin("close", "../../etc")).text, /usage|格式/);
  });
});
