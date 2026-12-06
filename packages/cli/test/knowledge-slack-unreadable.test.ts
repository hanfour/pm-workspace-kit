import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { useIsolatedHome } from "./helpers/isolated-home";
import { gatewayConfigPath } from "../src/gateway/config";
import { readAdminLog } from "../src/gateway/admin-log";
import { shareableReason } from "../src/gateway/shareable-error";
import { createKnowledgeWebClient } from "../src/gateway/knowledge-threads/slack-api";
import { addChannel, captureLinks, forgetLink, type KnowledgeOpsDeps } from "../src/gateway/knowledge-threads/operations";

useIsolatedHome("pmk-knowledge-unreadable-");
const MARKER = "PRIVATE-THREAD-TEXT-7f3a";
const PARENT = "1700000000.000100";
const LINK = "https://acme.slack.com/archives/C0123ABCD/p1700000000000100";
const BARE_REPLY_LINK = "https://acme.slack.com/archives/C0123ABCD/p1700000001000001";
const AUTH = JSON.stringify({ ok: true, user_id: "U0PMKBOT1", bot_id: "B0PMKBOT1", user: "pmk", url: "https://acme.slack.com/" });
const TRUNCATED = `{"ok":true,"messages":[{"ts":"${PARENT}","text":"${MARKER} customer list`;
const parent = { ts: PARENT, thread_ts: PARENT, reply_count: 2, user: "U0ALICE01", text: "campaign ran outside its region" };

type Answer = (method: string, body: string) => string;

/** A local Slack Web API: the real SDK talks HTTP to it and gets `answer`'s body back as JSON. */
async function localSlack(answer: Answer) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const method = (req.url ?? "").replace(/^\/api\//, "").replace(/\?.*$/, "");
      res.writeHead(200, { "content-type": "application/json" }).end(answer(method, body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api/`,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

function writeConfig(knowledge?: unknown): void {
  fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
  fs.writeFileSync(gatewayConfigPath(), JSON.stringify({ version: 1, admins: ["U0ADMIN01"], slack: {}, ...(knowledge ? { knowledge } : {}) }, null, 2));
}

function deps(url: string): KnowledgeOpsDeps {
  return { client: createKnowledgeWebClient("xoxb-test", url), surface: "slack", actor: "U0ADMIN01", sleep: async () => {} };
}

/** Runs `op` with console.warn captured; returns what it printed and what admin.log holds afterwards. */
async function observe<T>(op: () => Promise<T>): Promise<{ value: T; local: string; adminLog: string }> {
  const warn = mock.method(console, "warn", () => {});
  try {
    const value = await op();
    return { value, local: warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), adminLog: JSON.stringify(readAdminLog(-1)) };
  } finally {
    warn.mock.restore();
  }
}

const UNREADABLE = /Slack sent a response that could not be read/;
/** The SDK reports a body it cannot parse as an ok:false answer with the body as its error, so it is an error this build does not know. */
const UNKNOWN = /Slack answered with an error this build does not know/;

describe("a Slack response that cannot be read never reaches Slack or admin.log", () => {
  it("channel add: the read check gets truncated JSON", { timeout: 10_000 }, async () => {
    writeConfig();
    const slack = await localSlack((m) => (m === "auth.test" ? AUTH : TRUNCATED));
    try {
      const r = await observe(() => addChannel(deps(slack.url), "C0123ABCD", "acme-ads"));
      assert.equal(r.value.ok, false);
      assert.doesNotMatch(r.value.text, new RegExp(MARKER), r.value.text);
      assert.doesNotMatch(r.adminLog, new RegExp(MARKER), r.adminLog);
      assert.match(r.value.text, UNKNOWN);
      assert.match(r.adminLog, UNKNOWN);
      assert.match(r.local, new RegExp(MARKER), "the console log keeps the body for the operator");
    } finally {
      slack.close();
    }
  });

  it("channel add: auth.test gets truncated JSON", { timeout: 10_000 }, async () => {
    writeConfig();
    const slack = await localSlack(() => TRUNCATED);
    try {
      const r = await observe(() => addChannel(deps(slack.url), "C0123ABCD", "acme-ads"));
      assert.equal(r.value.ok, false);
      assert.doesNotMatch(r.value.text, new RegExp(MARKER), r.value.text);
      assert.match(r.value.text, UNKNOWN);
    } finally {
      slack.close();
    }
  });

  it("capture: a later page of replies is truncated JSON", { timeout: 10_000 }, async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const slack = await localSlack((m, body) => {
      if (m === "auth.test") return AUTH;
      if (!body.includes("cursor=")) {
        return JSON.stringify({ ok: true, messages: [parent, { ts: "1700000001.000001", thread_ts: PARENT, user: "U0BOB0001", text: "first" }], has_more: true, response_metadata: { next_cursor: "page2" } });
      }
      return TRUNCATED;
    });
    try {
      const r = await observe(() => captureLinks(deps(slack.url), [LINK]));
      const reply = r.value.lines.join("\n");
      assert.doesNotMatch(reply, new RegExp(MARKER), reply);
      assert.doesNotMatch(r.adminLog, new RegExp(MARKER), r.adminLog);
      assert.match(reply, /partial \(missing: replies after .*Slack answered with an error this build does not know/);
    } finally {
      slack.close();
    }
  });

  it("forget: Slack is asked for the thread of a bare reply link and answers truncated JSON", { timeout: 10_000 }, async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const slack = await localSlack((m) => (m === "auth.test" ? AUTH : TRUNCATED));
    try {
      const r = await observe(() => forgetLink(deps(slack.url), BARE_REPLY_LINK));
      assert.equal(r.value.ok, false);
      assert.doesNotMatch(r.value.text, new RegExp(MARKER), r.value.text);
      assert.doesNotMatch(r.adminLog, new RegExp(MARKER), r.adminLog);
      assert.match(r.value.text, UNKNOWN);
    } finally {
      slack.close();
    }
  });

  it("an ok:false answer whose error is not an error code is not quoted", { timeout: 10_000 }, async () => {
    writeConfig();
    const slack = await localSlack((m) => (m === "auth.test" ? AUTH : JSON.stringify({ ok: false, error: `${MARKER} said hi`, needed: `${MARKER}` })));
    try {
      const r = await observe(() => addChannel(deps(slack.url), "C0123ABCD", "acme-ads"));
      assert.doesNotMatch(r.value.text, new RegExp(MARKER), r.value.text);
      assert.doesNotMatch(r.adminLog, new RegExp(MARKER), r.adminLog);
      assert.match(r.value.text, UNKNOWN);
    } finally {
      slack.close();
    }
  });

  it("a scope Slack names that is not scope-shaped is not quoted", { timeout: 10_000 }, async () => {
    writeConfig();
    const slack = await localSlack((m) => (m === "auth.test" ? AUTH : JSON.stringify({ ok: false, error: "missing_scope", needed: `${MARKER} text` })));
    try {
      const r = await observe(() => addChannel(deps(slack.url), "C0123ABCD", "acme-ads"));
      assert.doesNotMatch(r.value.text, new RegExp(MARKER), r.value.text);
      assert.match(r.value.text, /the Slack app lacks scopes this build does not know \(see the local log\)/);
    } finally {
      slack.close();
    }
  });

  it("a scope-shaped name that is not a known Slack scope stays off Slack and admin.log", { timeout: 10_000 }, async () => {
    writeConfig();
    const slack = await localSlack((m) => (m === "auth.test" ? AUTH : JSON.stringify({ ok: false, error: "missing_scope", needed: "private:thread:text" })));
    try {
      const r = await observe(() => addChannel(deps(slack.url), "C0123ABCD", "acme-ads"));
      assert.doesNotMatch(r.value.text, /private:thread:text/, r.value.text);
      assert.doesNotMatch(r.adminLog, /private:thread:text/, r.adminLog);
      assert.match(r.value.text, /the Slack app lacks scopes this build does not know \(see the local log\)/);
      assert.match(r.local, /private:thread:text/, "the console log keeps what Slack named");
    } finally {
      slack.close();
    }
  });

  it("known scopes are named and unknown ones are counted, not quoted", { timeout: 10_000 }, async () => {
    writeConfig();
    const slack = await localSlack((m) => (m === "auth.test" ? AUTH : JSON.stringify({ ok: false, error: "missing_scope", needed: "channels:history,private:thread:text" })));
    try {
      const r = await observe(() => addChannel(deps(slack.url), "C0123ABCD", "acme-ads"));
      assert.doesNotMatch(r.value.text, /private:thread:text/, r.value.text);
      assert.doesNotMatch(r.adminLog, /private:thread:text/, r.adminLog);
      assert.match(r.value.text, /lacks the `channels:history` scope plus scopes this build does not know \(see the local log\)/);
      assert.match(r.local, /private:thread:text/);
    } finally {
      slack.close();
    }
  });

  for (const code of ["team_is_on_fire", "customer_secret"]) {
    it(`an error code this build does not know (${code}) stays off Slack and admin.log`, { timeout: 10_000 }, async () => {
      writeConfig();
      const slack = await localSlack((m) => (m === "auth.test" ? AUTH : JSON.stringify({ ok: false, error: code })));
      try {
        const r = await observe(() => addChannel(deps(slack.url), "C0123ABCD", "acme-ads"));
        assert.doesNotMatch(r.value.text, new RegExp(code), r.value.text);
        assert.doesNotMatch(r.adminLog, new RegExp(code), r.adminLog);
        assert.match(r.value.text, /^not added: Slack answered with an error this build does not know/);
        assert.match(r.local, new RegExp(code), "the console log keeps Slack's answer");
      } finally {
        slack.close();
      }
    });
  }

  const quoted = ["no_permission", "restricted_action", "channel_is_limited_access", "list_record_comment_fetch_failed", "external_channel_migrating"];
  for (const code of quoted) {
    it(`a known Slack error code without its own step (${code}) is quoted verbatim`, { timeout: 10_000 }, async () => {
      writeConfig();
      const slack = await localSlack((m) => (m === "auth.test" ? AUTH : JSON.stringify({ ok: false, error: code })));
      try {
        const r = await observe(() => addChannel(deps(slack.url), "C0123ABCD", "acme-ads"));
        assert.equal(r.value.text, `not added: Slack answered \`${code}\``);
      } finally {
        slack.close();
      }
    });
  }

  it("capture: a parent whose thread_ts is not a Slack ts is never quoted", { timeout: 10_000 }, async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const slack = await localSlack((m) => (m === "auth.test" ? AUTH
      : JSON.stringify({ ok: true, messages: [{ ...parent, thread_ts: MARKER }, { ts: "1700000001.000001", thread_ts: MARKER, user: "U0BOB0001", text: "first" }] })));
    try {
      const r = await observe(() => captureLinks(deps(slack.url), [LINK]));
      const reply = r.value.lines.join("\n");
      assert.equal(r.value.failed, 1);
      assert.doesNotMatch(reply, new RegExp(MARKER), reply);
      assert.doesNotMatch(r.adminLog, new RegExp(MARKER), r.adminLog);
      assert.match(reply, UNREADABLE);
      assert.match(r.local, new RegExp(MARKER), "the console log keeps the value");
    } finally {
      slack.close();
    }
  });

  it("capture: a reply ts that is not a Slack ts, with more replies promised and no cursor, is never quoted", { timeout: 10_000 }, async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const slack = await localSlack((m, body) => {
      if (m === "auth.test") return AUTH;
      if (!body.includes("cursor=")) {
        return JSON.stringify({ ok: true, messages: [parent, { ts: "1700000001.000001", thread_ts: PARENT, user: "U0BOB0001", text: "first" }], has_more: true, response_metadata: { next_cursor: "page2" } });
      }
      return JSON.stringify({ ok: true, messages: [{ ts: MARKER, thread_ts: PARENT, user: "U0BOB0001", text: "second" }], has_more: true });
    });
    try {
      const r = await observe(() => captureLinks(deps(slack.url), [LINK]));
      const reply = r.value.lines.join("\n");
      assert.doesNotMatch(reply, new RegExp(MARKER), reply);
      assert.doesNotMatch(r.adminLog, new RegExp(MARKER), r.adminLog);
      assert.match(reply, /partial \(missing: replies after 1700000001\.000001 \(page 2\): Slack sent a response that could not be read/);
      assert.match(r.local, new RegExp(MARKER));
    } finally {
      slack.close();
    }
  });

  it("capture: a first-page reply ts that is not a Slack ts makes the thread unavailable", { timeout: 10_000 }, async () => {
    writeConfig({ threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] });
    const slack = await localSlack((m) => (m === "auth.test" ? AUTH
      : JSON.stringify({ ok: true, messages: [parent, { ts: MARKER, thread_ts: PARENT, user: "U0BOB0001", text: "first" }], has_more: true })));
    try {
      const r = await observe(() => captureLinks(deps(slack.url), [LINK]));
      const reply = r.value.lines.join("\n");
      assert.equal(r.value.failed, 1);
      assert.doesNotMatch(reply, new RegExp(MARKER), reply);
      assert.doesNotMatch(r.adminLog, new RegExp(MARKER), r.adminLog);
      assert.match(reply, /^blocked .*Slack sent a response that could not be read/);
    } finally {
      slack.close();
    }
  });

  it("an SDK error that escapes to admin.log's catch-all is not quoted", { timeout: 10_000 }, async () => {
    const slack = await localSlack(() => TRUNCATED);
    try {
      const { WebClient } = await import("@slack/web-api");
      const err = await new WebClient("xoxb-test", { slackApiUrl: slack.url, retryConfig: { retries: 0 } }).auth.test().then(
        () => assert.fail("truncated JSON must reject"),
        (e: unknown) => e,
      );
      assert.match(String((err as Error).message), new RegExp(MARKER), "the SDK quotes the body in its message");
      const warn = mock.method(console, "warn", () => {});
      try {
        assert.doesNotMatch(shareableReason(err), new RegExp(MARKER));
        assert.match(shareableReason(err), UNKNOWN);
      } finally {
        warn.mock.restore();
      }
    } finally {
      slack.close();
    }
  });
});
