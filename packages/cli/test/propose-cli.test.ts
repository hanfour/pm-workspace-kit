import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

it("interview /save recovers from a markerless draft, preserves collisions, and feeds index/ask", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pmk-propose-cli-"));
  const requests: Array<{ system: string; messages: Array<{ content: string }> }> = [];
  const prd = `=== PRD ===
---
doc_id: PRD-YYYY-NNNN
title: Closeout Requirement
status: Draft
---
# Closeout Requirement

The quasar-closeout requirement preserves original documents when drafts share a title.
=== END ===`;
  const markerless = "This draft is incomplete and has no output markers.";
  const replies = ["Who needs this requirement?", markerless, prd, prd, "The requirement preserves original documents."];
  let recoveryObserved = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const text = replies.shift();
    if (!text) { res.writeHead(500).end("unexpected fixture request"); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const events = [
      { type: "message_start", message: { id: "fixture", type: "message", role: "assistant", content: [], model: "fixture", usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ];
    for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/TOKEN|SECRET|API_KEY|^PMK_|^ANTHROPIC_|^CLAUDE_/i.test(name)));
  Object.assign(env, { HOME: root, USERPROFILE: root, PMK_PROVIDER: "anthropic-api", ANTHROPIC_API_KEY: "fixture", ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, NO_COLOR: "1" });

  async function run(args: string[], interview = false): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", require.resolve("tsx"), join(__dirname, "../src/index.ts"), ...args], { cwd: root, env, stdio: "pipe" });
      let stdout = "", stderr = "", sent = 0;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI timed out: ${stdout}\n${stderr}`)); }, 12_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.stdout.on("data", (data) => {
        stdout += String(data);
        if (interview && sent < 2 && sent < (stdout.match(/you>/g)?.length ?? 0)) {
          if (sent === 1) {
            const dir = join(root, "apps/docs/docs/prds");
            if (!stdout.includes("nothing saved") || (existsSync(dir) && readdirSync(dir).length)) {
              child.kill(); reject(new Error("markerless /save must report no saved document before retry")); return;
            }
            recoveryObserved = true;
          }
          sent++; child.stdin.write("/save\n");
        }
        if (interview && stdout.includes("PRD saved")) child.stdin.end();
      });
      child.stderr.on("data", (data) => { stderr += String(data); });
      if (!interview) child.stdin.end();
      child.once("close", (code) => { clearTimeout(timer); code === 0 ? resolve(stdout) : reject(new Error(`CLI exited ${code}: ${stdout}\n${stderr}`)); });
    });
  }

  const interview = await run(["propose", "Prevent overwrites", "--interview"], true);
  assert.match(interview, /PRD saved/);
  assert.equal(recoveryObserved, true, "the failed /save must return to a usable interview prompt");
  assert.equal(requests.length, 3, "each /save must invoke the drafting provider");
  assert.match(requests[1].system, /draft the PRD now/i);
  assert.match(requests[1].messages.at(-1)!.content, /Draft the PRD now from our discussion/);
  assert.ok(requests[1].messages.some((message) => message.content === "Who needs this requirement?"), "drafting retains the interview context");
  assert.ok(requests[2].messages.some((message) => message.content === "Who needs this requirement?"));
  assert.ok(requests[2].messages.some((message) => message.content === markerless), "retry retains the failed draft context");
  const prds = join(root, "apps/docs/docs/prds");
  const firstPath = join(prds, readdirSync(prds)[0]);
  const first = readFileSync(firstPath, "utf8");
  assert.match(first, /doc_id: PRD-\d{4}-0001/);
  assert.doesNotMatch(first, /=== PRD ===|=== END ===|PRD-YYYY/);

  const brief = join(root, "brief.txt");
  writeFileSync(brief, "Prevent duplicate titles from overwriting previous drafts.");
  assert.match(await run(["propose", "--from", brief]), /PRD saved/);
  assert.equal(readdirSync(prds).length, 2);
  assert.equal(readFileSync(firstPath, "utf8"), first, "the original PRD must remain intact");
  assert.ok(readdirSync(prds).some((name) => /doc_id: PRD-\d{4}-0002/.test(readFileSync(join(prds, name), "utf8"))));

  mkdirSync(join(root, ".git"));
  assert.match(await run(["index", "--root", root]), /indexed \d+ chunks/);
  const answer = await run(["ask", "quasar-closeout"]);
  assert.match(answer, /The requirement preserves original documents/);
  assert.match(answer, /sources:/);
  assert.match(answer, /closeout-requirement-prd-\d{4}-000[12]\.md/);
  assert.ok(requests.at(-1)!.messages.some((message) => message.content.includes("Workspace context:") && message.content.includes("quasar-closeout")));
  assert.equal(replies.length, 0);
});
