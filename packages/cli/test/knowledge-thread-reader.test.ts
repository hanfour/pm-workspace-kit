import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { fakeSlack, platformError, rateLimited } from "./helpers/fake-slack";
import { parseSlackMessageLink, parseChannelOrLink } from "../src/gateway/knowledge-threads/slack-link";
import { extractMentions } from "../src/gateway/knowledge-threads/mentions";
import { RATE_LIMIT_BUDGET_SEC, readThread } from "../src/gateway/knowledge-threads/reader";
import { buildCapture, saveCapture, forgetCapture, takeTicket, threadCaptureFile, ticketFile, type LockDeps, type Locked, type Ticket } from "../src/gateway/knowledge-threads/store";
import { resolveKnowledgeConfig } from "../src/gateway/knowledge-threads/config";

const home = useIsolatedHome("pmk-knowledge-reader-");
const SELF = { userId: "U0PMKBOT1", botId: "B0PMKBOT1" };
const noSleep = async () => {};

function ran<T>(r: Locked<T>): T {
  if (r.kind !== "ran") throw new Error(`expected the lock to be taken: ${r.message}`);
  return r.value;
}

function thread(replyCount: number) {
  const parent = { ts: "1700000000.000100", thread_ts: "1700000000.000100", reply_count: replyCount, user: "U0ALICE01", text: "report shows 120% completion" };
  const replies = Array.from({ length: replyCount }, (_, i) => ({
    ts: `1700000001.${String(i).padStart(6, "0")}`,
    thread_ts: "1700000000.000100",
    user: "U0BOB0001",
    text: `reply ${i}`,
  }));
  return [parent, ...replies];
}

describe("Slack message links", () => {
  it("reads channel, ts and thread_ts from a permalink", () => {
    assert.deepEqual(parseSlackMessageLink("https://acme.slack.com/archives/C0123ABCD/p1700000000000100"), {
      channel: "C0123ABCD", ts: "1700000000.000100", host: "acme.slack.com",
    });
    assert.deepEqual(
      parseSlackMessageLink("<https://acme.slack.com/archives/C0123ABCD/p1700000001000002?thread_ts=1700000000.000100&cid=C0123ABCD>"),
      { channel: "C0123ABCD", ts: "1700000001.000002", threadTs: "1700000000.000100", host: "acme.slack.com" },
    );
  });

  it("refuses what is not a Slack message link", () => {
    for (const bad of ["", "C0123ABCD", "https://acme.slack.com/archives/C0123ABCD/p1700000001000002?thread_ts=17000x", "https://evil.example/archives/C0123ABCD/p1700000000000100",
      "https://acme.slack.com/archives/C0123ABCD", "https://acme.slack.com/archives/D0123ABCD/p1700000000000100"]) {
      assert.equal(parseSlackMessageLink(bad), undefined, bad);
    }
  });

  it("takes a channel id or any message link where a channel is expected", () => {
    assert.deepEqual(parseChannelOrLink("C0123ABCD"), { channel: "C0123ABCD" });
    assert.deepEqual(parseChannelOrLink("<#G0123ABCD|incidents>"), { channel: "G0123ABCD" });
    assert.deepEqual(parseChannelOrLink("https://acme.slack.com/archives/C0123ABCD/p1700000000000100"),
      { channel: "C0123ABCD", link: { channel: "C0123ABCD", ts: "1700000000.000100", host: "acme.slack.com" } });
    assert.equal(parseChannelOrLink("general"), undefined);
  });
});

describe("mentions", () => {
  it("records GitHub PRs, issues, commits and configured identifiers with the message they came from", () => {
    const { identifierPatterns } = resolveKnowledgeConfig({ identifierPatterns: [{ kind: "campaign", regex: "CMP-(\\d+)" }] });
    const mentions = extractMentions(
      [{ ts: "1.1", text: "fixed by <https://github.com/acme/ads-api/pull/42|#42> and https://github.com/acme/ads-api/commit/abcdef1234567 for CMP-981" },
       { ts: "1.2", text: "tracked in https://github.com/acme/ads-api/issues/7, CMP-981 again" }],
      identifierPatterns,
      "acme-ads",
    );
    assert.deepEqual(mentions, [
      { kind: "github-pr", repo: "acme/ads-api", number: 42, url: "https://github.com/acme/ads-api/pull/42", messageTs: "1.1" },
      { kind: "github-commit", repo: "acme/ads-api", sha: "abcdef1234567", url: "https://github.com/acme/ads-api/commit/abcdef1234567", messageTs: "1.1" },
      { kind: "identifier", identifierKind: "campaign", value: "981", project: "acme-ads", messageTs: "1.1" },
      { kind: "github-issue", repo: "acme/ads-api", number: 7, url: "https://github.com/acme/ads-api/issues/7", messageTs: "1.2" },
      { kind: "identifier", identifierKind: "campaign", value: "981", project: "acme-ads", messageTs: "1.2" },
    ]);
  });
});

describe("readThread", () => {
  it("follows cursors to the end and reports complete", async () => {
    const { client, calls } = fakeSlack({ threads: { "C0123ABCD:1700000000.000100": thread(5) }, pageSize: 2 });
    const r = await readThread({ client, sleep: noSleep }, "C0123ABCD", "1700000000.000100", SELF);
    assert.equal(r.kind, "read");
    if (r.kind !== "read") return;
    assert.deepEqual(r.status, { state: "complete" });
    assert.equal(r.messages.length, 6, "parent repeated on each page must be kept once");
    assert.equal(r.pages.length, 3);
    assert.ok(r.pages.every((p) => p.ok));
    assert.deepEqual(calls.map((c) => c.cursor ?? "-"), ["-", "2", "4"]);
  });

  it("classifies origin and keeps edits, files (not read) and a per-message hash", async () => {
    const messages = [
      { ts: "1700000000.000100", thread_ts: "1700000000.000100", reply_count: 3, user: "U0ALICE01", text: "why 120%?",
        edited: { ts: "1700000005.000000" }, files: [{ name: "report.csv", filetype: "csv", url_private: "https://files.example/x" }] },
      { ts: "1700000001.000001", user: "U0PMKBOT1", bot_id: "B0PMKBOT1", text: "gateway answer" },
      { ts: "1700000001.000002", bot_id: "B0OTHER01", subtype: "bot_message", text: "CI bot" },
      { ts: "1700000001.000003", user: "U0BOB0001", text: "fixed in the new version" },
    ];
    const { client } = fakeSlack({ threads: { "C0123ABCD:1700000000.000100": messages } });
    const r = await readThread({ client, sleep: noSleep }, "C0123ABCD", "1700000000.000100", SELF);
    assert.equal(r.kind, "read");
    if (r.kind !== "read") return;
    assert.deepEqual(r.messages.map((m) => m.origin), ["human", "gateway", "bot", "human"]);
    assert.equal(r.messages[0].editedTs, "1700000005.000000");
    assert.deepEqual(r.messages[0].files, [{ name: "report.csv", filetype: "csv", read: false }]);
    assert.ok(r.messages.every((m) => /^[0-9a-f]{64}$/.test(m.sha256)));
    assert.equal(new Set(r.messages.map((m) => m.sha256)).size, 4);
  });

  it("waits out Retry-After and still reads the page", async () => {
    const waits: number[] = [];
    const { client } = fakeSlack({
      threads: { "C0123ABCD:1700000000.000100": thread(3) }, pageSize: 2,
      fail: (call, attempt) => (call.cursor === "2" && attempt <= 2 ? rateLimited(7) : undefined),
    });
    const r = await readThread({ client, sleep: async (ms) => { waits.push(ms); } }, "C0123ABCD", "1700000000.000100", SELF);
    assert.equal(r.kind === "read" && r.status.state, "complete");
    assert.deepEqual(waits, [7000, 7000]);
    assert.equal(r.kind === "read" && r.pages[1].retries, 2);
  });

  it("waits the whole Retry-After, even past 30 s", async () => {
    const waits: number[] = [];
    const { client } = fakeSlack({
      threads: { "C0123ABCD:1700000000.000100": thread(3) }, pageSize: 2,
      fail: (call, attempt) => (call.cursor === "2" && attempt === 1 ? rateLimited(45) : undefined),
    });
    const r = await readThread({ client, sleep: async (ms) => { waits.push(ms); } }, "C0123ABCD", "1700000000.000100", SELF);
    assert.equal(r.kind === "read" && r.status.state, "complete");
    assert.deepEqual(waits, [45_000]);
  });

  it("stops at the thread's wait budget and reports what is missing as partial", async () => {
    const waits: number[] = [];
    const retryAfter = Math.ceil((RATE_LIMIT_BUDGET_SEC * 2) / 3);
    const { client } = fakeSlack({
      threads: { "C0123ABCD:1700000000.000100": thread(3) }, pageSize: 2,
      fail: (call) => (call.cursor === "2" ? rateLimited(retryAfter) : undefined),
    });
    const r = await readThread({ client, sleep: async (ms) => { waits.push(ms); } }, "C0123ABCD", "1700000000.000100", SELF);
    assert.equal(r.kind, "read");
    if (r.kind !== "read") return;
    assert.equal(r.status.state, "partial");
    assert.match(r.status.state === "partial" ? r.status.missing.join(" ") : "",
      new RegExp(`after 1700000001\\.000001.*rate limited.*${RATE_LIMIT_BUDGET_SEC} s wait budget`));
    assert.equal(r.messages.length, 3);
    assert.deepEqual(waits, [retryAfter * 1000]);
  });

  it("takes a message carrying app_id or bot_profile for a bot", async () => {
    const messages = [
      { ts: "1700000000.000100", thread_ts: "1700000000.000100", reply_count: 2, user: "U0ALICE01", text: "alert fired" },
      { ts: "1700000001.000001", user: "U0WORKFLW", app_id: "A0WORKFLOW", text: "workflow step" },
      { ts: "1700000001.000002", user: "U0INTEGR1", bot_profile: { id: "B0INTEGR1" }, text: "integration post" },
    ];
    const { client } = fakeSlack({ threads: { "C0123ABCD:1700000000.000100": messages } });
    const r = await readThread({ client, sleep: noSleep }, "C0123ABCD", "1700000000.000100", SELF);
    assert.deepEqual(r.kind === "read" && r.messages.map((m) => m.origin), ["human", "bot", "bot"]);
  });

  it("is unavailable when the first page fails, carrying Slack's error", async () => {
    const { client } = fakeSlack({ fail: () => platformError("missing_scope", { needed: "groups:history" }) });
    const r = await readThread({ client, sleep: noSleep }, "G0123ABCD", "1700000000.000100", SELF);
    assert.equal(r.kind, "unavailable");
    assert.deepEqual(r.kind === "unavailable" && r.failure, { kind: "platform", error: "missing_scope", needed: { known: ["groups:history"], unknown: false } });
  });

  it("says a message without replies is not a thread", async () => {
    const { client } = fakeSlack({ threads: { "C0123ABCD:1700000000.000100": [{ ts: "1700000000.000100", user: "U0ALICE01", text: "hi" }] } });
    const r = await readThread({ client, sleep: noSleep }, "C0123ABCD", "1700000000.000100", SELF);
    assert.equal(r.kind, "not_a_thread");
  });
});

describe("readThread completeness", () => {
  const PARENT_TS = "1700000000.000100";
  type Page = { messages: Array<Record<string, unknown>>; has_more?: boolean; next_cursor?: string };
  function scripted(pages: Page[]) {
    let i = 0;
    const client = {
      auth: { test: async () => ({ ok: true }) },
      conversations: {
        history: async () => ({ ok: true, messages: [] }),
        replies: async () => {
          const p = pages[Math.min(i++, pages.length - 1)];
          return { ok: true, messages: p.messages, has_more: p.has_more ?? false, response_metadata: { next_cursor: p.next_cursor ?? "" } };
        },
      },
    };
    return client as unknown as Parameters<typeof readThread>[0]["client"];
  }

  it("is partial when Slack says more replies exist but gives no cursor", async () => {
    const [parent, ...replies] = thread(4);
    const client = scripted([{ messages: [parent, ...replies.slice(0, 2)], has_more: true }]);
    const r = await readThread({ client, sleep: noSleep }, "C0123ABCD", PARENT_TS, SELF);
    assert.equal(r.kind, "read");
    if (r.kind !== "read") return;
    assert.equal(r.status.state, "partial");
    assert.match(r.status.state === "partial" ? r.status.missing.join(" ") : "",
      /replies after 1700000001\.000001: Slack said more replies exist but gave no cursor/);
  });

  it("is partial when fewer replies were read than the parent's reply_count", async () => {
    const [parent, ...replies] = thread(4);
    const client = scripted([{ messages: [parent, ...replies.slice(0, 3)] }]);
    const r = await readThread({ client, sleep: noSleep }, "C0123ABCD", PARENT_TS, SELF);
    assert.equal(r.kind, "read");
    if (r.kind !== "read") return;
    assert.deepEqual(r.status, { state: "partial", missing: ["1 of 4 replies the parent counts were not returned"] });
  });

  it("a reply_count that is not a whole number is not used, so it is never quoted", async () => {
    const [parent, ...replies] = thread(4);
    const client = scripted([{ messages: [{ ...parent, reply_count: " 1e1 " as unknown as number }, ...replies.slice(0, 3)] }]);
    const r = await readThread({ client, sleep: noSleep }, "C0123ABCD", PARENT_TS, SELF);
    assert.equal(r.kind, "read");
    if (r.kind !== "read") return;
    assert.deepEqual(r.status, { state: "complete" });
  });

  it("such a partial read never overwrites a complete capture", async () => {
    const ref = { channel: "C0123ABCD", ts: PARENT_TS, host: "acme.slack.com" };
    const full = scripted([{ messages: thread(4) }]);
    const complete = await readThread({ client: full, sleep: noSleep }, "C0123ABCD", PARENT_TS, SELF);
    assert.equal(complete.kind === "read" && complete.status.state, "complete");
    if (complete.kind !== "read") return;
    saveCapture(buildCapture({ ref, workspaceHost: "acme.slack.com", read: complete, project: "acme-ads", capturedBy: "U0ADMIN01", ticket: ran(takeTicket()), now: new Date("2026-12-06T01:00:00.000Z"), identifierPatterns: [] }));
    const [parent, ...replies] = thread(4);
    const short = await readThread({ client: scripted([{ messages: [parent, ...replies.slice(0, 1)], has_more: true }]), sleep: noSleep }, "C0123ABCD", PARENT_TS, SELF);
    if (short.kind !== "read") return assert.fail("expected a read");
    const result = ran(saveCapture(buildCapture({ ref, workspaceHost: "acme.slack.com", read: short, project: "acme-ads", capturedBy: "U0ADMIN01", ticket: ran(takeTicket()), now: new Date("2026-12-06T02:00:00.000Z"), identifierPatterns: [] })));
    assert.equal(result.outcome, "kept-complete");
    assert.equal(JSON.parse(fs.readFileSync(result.file, "utf8")).messages.length, 5);
  });
});

describe("capture store", () => {
  const ref = { channel: "C0123ABCD", ts: "1700000000.000100", host: "acme.slack.com" };

  /** A capture whose command took its ticket now, before reading. */
  async function captureOf(messages: ReturnType<typeof thread>, at: string, ticket: Ticket = ran(takeTicket())) {
    const { client } = fakeSlack({ threads: { "C0123ABCD:1700000000.000100": messages } });
    const read = await readThread({ client, sleep: noSleep }, "C0123ABCD", "1700000000.000100", SELF);
    assert.equal(read.kind, "read");
    if (read.kind !== "read") throw new Error("unreachable");
    return buildCapture({ ref, workspaceHost: "acme.slack.com", read, project: "acme-ads", capturedBy: "U0ADMIN01", ticket, now: new Date(at), identifierPatterns: [] });
  }

  it("writes the documented fields at threads/<channel>/<thread-ts>.json", async () => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const saved = ran(saveCapture(capture));
    assert.equal(saved.outcome, "created");
    assert.equal(saved.file, path.join(home.dir(), ".pmk", "knowledge", "threads", "C0123ABCD", "1700000000.000100.json"));
    const doc = JSON.parse(fs.readFileSync(saved.file, "utf8"));
    for (const key of ["schema", "channel", "threadTs", "project", "permalink", "capturedAt", "checkedAt", "capturedBy", "status", "pages", "messages", "mentions"]) {
      assert.ok(key in doc, key);
    }
    assert.equal(doc.permalink, "https://acme.slack.com/archives/C0123ABCD/p1700000000000100");
    assert.equal(doc.project, "acme-ads");
  });

  it("re-capturing the same content keeps capturedAt and only moves checkedAt", async () => {
    saveCapture(await captureOf(thread(1), "2026-12-06T01:00:00.000Z"));
    const again = ran(saveCapture(await captureOf(thread(1), "2026-12-06T02:00:00.000Z")));
    assert.equal(again.outcome, "unchanged");
    const doc = JSON.parse(fs.readFileSync(again.file, "utf8"));
    assert.equal(doc.capturedAt, "2026-12-06T01:00:00.000Z");
    assert.equal(doc.checkedAt, "2026-12-06T02:00:00.000Z");
  });

  it("a newer reply makes it an update", async () => {
    saveCapture(await captureOf(thread(1), "2026-12-06T01:00:00.000Z"));
    const again = ran(saveCapture(await captureOf(thread(2), "2026-12-06T02:00:00.000Z")));
    assert.equal(again.outcome, "updated");
    assert.equal(JSON.parse(fs.readFileSync(again.file, "utf8")).messages.length, 3);
  });

  it("never replaces a complete capture with a partial read", async () => {
    saveCapture(await captureOf(thread(2), "2026-12-06T01:00:00.000Z"));
    const partial = await captureOf(thread(2), "2026-12-06T02:00:00.000Z");
    const result = ran(saveCapture({ ...partial, status: { state: "partial", missing: ["page 2"] } }));
    assert.equal(result.outcome, "kept-complete");
    assert.equal(JSON.parse(fs.readFileSync(result.file, "utf8")).status.state, "complete");
  });

  it("forget deletes the file and says which files it removed", async () => {
    const saved = ran(saveCapture(await captureOf(thread(1), "2026-12-06T01:00:00.000Z")));
    assert.deepEqual(ran(forgetCapture("C0123ABCD", "1700000000.000100")), [saved.file]);
    assert.equal(fs.existsSync(saved.file), false);
    assert.deepEqual(ran(forgetCapture("C0123ABCD", "1700000000.000100")), []);
  });

  it("a capture whose command began before a forget is not saved; one that began after it is", async () => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    ran(forgetCapture("C0123ABCD", "1700000000.000100"));
    const late = ran(saveCapture(capture));
    assert.equal(late.outcome, "forgotten");
    assert.equal(fs.existsSync(late.file), false);
    const after = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    assert.equal(ran(saveCapture(after)).outcome, "created", "a capture started after the forget is a new decision");
  });

  it("each forget ends every capture that began before it, however many forgets came before", async () => {
    ran(forgetCapture("C0123ABCD", "1700000000.000100"));
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    ran(forgetCapture("C0123ABCD", "1700000000.000100"));
    assert.equal(ran(saveCapture(capture)).outcome, "forgotten");
  });

  it("a read whose command began earlier never replaces one that began later, complete or partial", async () => {
    const older = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const newer = await captureOf(thread(2), "2026-12-06T01:00:00.000Z");
    assert.equal(ran(saveCapture(newer)).outcome, "created");
    const late = ran(saveCapture(older));
    assert.equal(late.outcome, "superseded");
    assert.equal(late.previous?.ticket, newer.ticket);
    assert.equal(JSON.parse(fs.readFileSync(late.file, "utf8")).messages.length, 3);
  });

  it("tickets only grow, across processes sharing the store", () => {
    const seen = Array.from({ length: 5 }, () => ran(takeTicket()));
    assert.deepEqual(seen, [...seen].sort((a, b) => a - b));
    assert.equal(new Set(seen).size, 5);
    assert.equal(JSON.parse(fs.readFileSync(ticketFile(), "utf8")).last, seen[4]);
  });

  it("a thread forgotten by a build before tickets stays forgotten, and its marker becomes a forget ticket", async () => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const file = threadCaptureFile("C0123ABCD", "1700000000.000100");
    const legacy = file.replace(/\.json$/, ".generation");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify({ generation: 1 }));
    assert.equal(ran(saveCapture(capture)).outcome, "forgotten");
    assert.equal(fs.existsSync(legacy), false);
    const forgottenAt = JSON.parse(fs.readFileSync(file.replace(/\.json$/, ".forgotten"), "utf8")).forgottenAt;
    assert.ok(forgottenAt > capture.ticket);
    assert.equal(ran(saveCapture(await captureOf(thread(1), "2026-12-06T02:00:00.000Z"))).outcome, "created");
  });

  it("a damaged forget record or ticket counter stops the command with the file to fix, and never restarts the order", async () => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const file = threadCaptureFile("C0123ABCD", "1700000000.000100");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file.replace(/\.json$/, ".forgotten"), "{");
    assert.throws(() => saveCapture(capture), /\.forgotten is damaged; remove it if no pmk knowledge command runs, then forget this thread again/);
    assert.equal(fs.existsSync(`${file}.lock`), false, "the lock is released after the error");
    fs.writeFileSync(ticketFile(), "{");
    assert.throws(() => takeTicket(), /tickets\.json is damaged; it must hold the last ticket handed out/);
    assert.throws(() => forgetCapture("C0123ABCD", "1700000000.000100"), /tickets\.json is damaged/);
    assert.equal(fs.readFileSync(ticketFile(), "utf8"), "{", "a damaged counter is never reset");
  });

  it("a ticket counter lock left by a stopped command blocks every capture and forget, and is never removed", async () => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const lock = `${ticketFile()}.lock`;
    const dead = JSON.stringify({ pid: 41, startMs: 1_000 });
    fs.writeFileSync(lock, dead);
    const a: LockDeps = { self: { pid: 42, startMs: 2_000 }, ps: () => ({ kind: "gone" }) };
    for (const r of [takeTicket(a), forgetCapture("C0123ABCD", "1700000000.000100", a)]) {
      assert.match(r.kind === "held" ? r.message : "", /a previous pmk knowledge command stopped while holding .*tickets\.json\.lock \(pid 41 is no longer running\); remove it if no pmk knowledge command runs/);
    }
    assert.equal(ran(saveCapture(capture, a)).outcome, "created", "a capture that already holds its ticket needs no new one");
    assert.equal(fs.readFileSync(lock, "utf8"), dead);
  });

  const DEAD: LockDeps["ps"] = () => ({ kind: "gone" });
  const RUNNING = (startMs: number): LockDeps["ps"] => () => ({ kind: "running", startMs, command: "node" });
  const lockOf = (file: string) => `${file}.lock`;

  it("two processes judging the same dead lock both refuse, and neither writes", async () => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const file = threadCaptureFile("C0123ABCD", "1700000000.000100");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const dead = JSON.stringify({ pid: 41, startMs: 1_000 });
    fs.writeFileSync(lockOf(file), dead);
    const a: LockDeps = { self: { pid: 42, startMs: 2_000 }, ps: DEAD };
    const b: LockDeps = { self: { pid: 43, startMs: 3_000 }, ps: DEAD };
    const results = [saveCapture(capture, a), saveCapture(capture, b), forgetCapture("C0123ABCD", "1700000000.000100", a)];
    for (const r of results) {
      assert.equal(r.kind, "held");
      if (r.kind === "held") assert.match(r.message, /a previous capture of C0123ABCD\/1700000000\.000100 stopped while holding .*\.lock \(pid 41 is no longer running\); remove it if no pmk knowledge command runs/);
    }
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.readFileSync(lockOf(file), "utf8"), dead);
  });

  it("a lock whose pid now runs a later process counts as left behind; one held by a live holder waits, then refuses", async () => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const file = threadCaptureFile("C0123ABCD", "1700000000.000100");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(lockOf(file), JSON.stringify({ pid: 41, startMs: 1_000 }));
    const reused = saveCapture(capture, { self: { pid: 42, startMs: 2_000 }, ps: RUNNING(50_000) });
    assert.match(reused.kind === "held" ? reused.message : "", /pid 41 now runs another process/);
    const busy = saveCapture(capture, { self: { pid: 42, startMs: 2_000 }, ps: RUNNING(1_000) });
    assert.match(busy.kind === "held" ? busy.message : "", /being captured or forgotten by another pmk knowledge command; run this again when it finishes/);
    assert.equal(fs.existsSync(file), false);
  });

  it("a lock that names no holder blocks the thread rather than being reclaimed", async () => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const file = threadCaptureFile("C0123ABCD", "1700000000.000100");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(lockOf(file), "");
    const r = saveCapture(capture, { self: { pid: 42, startMs: 2_000 }, ps: DEAD });
    assert.match(r.kind === "held" ? r.message : "", /stopped while holding .*\(it names no holder\)/);
    assert.equal(fs.readFileSync(lockOf(file), "utf8"), "");
  });

  it("releasing never removes a lock another owner holds", async (t) => {
    const capture = await captureOf(thread(1), "2026-12-06T01:00:00.000Z");
    const file = threadCaptureFile("C0123ABCD", "1700000000.000100");
    const other = JSON.stringify({ pid: 99, startMs: 9_000 });
    const read = fs.readFileSync;
    // The module object itself: the namespace import is a read-only view of it.
    const nodeFs = require("node:fs") as typeof fs;
    t.mock.method(nodeFs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
      // While this save holds the lock, the operator removes it and another command takes it.
      if (String(args[0]).endsWith(".forgotten")) fs.writeFileSync(lockOf(file), other);
      return read(...args);
    });
    const r = saveCapture(capture, { self: { pid: 42, startMs: 2_000 }, ps: DEAD });
    assert.equal(r.kind, "ran");
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(lockOf(file), "utf8"), other);
  });

  it("refuses a path built from anything but a channel id and a ts", () => {
    assert.throws(() => threadCaptureFile("../C0123ABCD", "1700000000.000100"));
    assert.throws(() => threadCaptureFile("C0123ABCD", "../../x"));
  });

  it("the refusal never quotes the channel or ts it was given", () => {
    assert.throws(() => threadCaptureFile("C0123ABCD", "PRIVATE-THREAD-TEXT"), (err: Error) => !/PRIVATE-THREAD-TEXT/.test(err.message));
    assert.throws(() => threadCaptureFile("PRIVATE-THREAD-TEXT", "1700000000.000100"), (err: Error) => !/PRIVATE-THREAD-TEXT/.test(err.message));
  });
});
