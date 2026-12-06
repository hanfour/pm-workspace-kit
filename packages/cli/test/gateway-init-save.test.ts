import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { gatewayConfigPath, loadRawGatewayConfig, saveGatewayConfig } from "../src/gateway/config";
import { updateThreadChannels } from "../src/gateway/knowledge-threads/config";
import { buildInitConfig, saveInitConfig } from "../src/commands/gateway/ops";

useIsolatedHome("pmk-init-save-");

function writeConfig(extra: Record<string, unknown> = {}): void {
  fs.mkdirSync(path.dirname(gatewayConfigPath()), { recursive: true });
  fs.writeFileSync(gatewayConfigPath(), JSON.stringify({ version: 1, admins: ["U0ADMIN01"], slack: { botToken: "xoxb-old", appToken: "xapp-old" }, ...extra }, null, 2));
}

function onDisk(): Record<string, any> {
  return JSON.parse(fs.readFileSync(gatewayConfigPath(), "utf8"));
}

describe("pmk gateway init save", () => {
  it("refuses to save when gateway.json changed while init waited for input, keeping the other change", () => {
    writeConfig();
    const existing = loadRawGatewayConfig();
    updateThreadChannels((current) => [...current, { channel: "C0123ABCD", project: "acme-ads" }]);
    const result = saveInitConfig(existing, buildInitConfig({ existing, botTokenTyped: "xoxb-new" }));
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.message, /changed while init was waiting.*nothing saved.*Run `pmk gateway init` again/s);
    assert.deepEqual(onDisk().knowledge.threadChannels, [{ channel: "C0123ABCD", project: "acme-ads" }]);
    assert.equal(onDisk().slack.botToken, "xoxb-old");
  });

  it("keeps the knowledge block in what it writes", () => {
    const knowledge = { threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }], identifierPatterns: [{ kind: "campaign", regex: "CMP-(\\d+)" }] };
    writeConfig({ knowledge });
    const existing = loadRawGatewayConfig();
    const result = saveInitConfig(existing, buildInitConfig({ existing, botTokenTyped: "xoxb-new" }));
    assert.equal(result.ok, true);
    assert.deepEqual(onDisk().knowledge, knowledge);
    assert.equal(onDisk().slack.botToken, "xoxb-new");
  });
});

describe("saveGatewayConfig", () => {
  it("publishes a whole new file by rename with mode 0600 and leaves no temp file", () => {
    writeConfig();
    fs.chmodSync(gatewayConfigPath(), 0o644);
    const before = fs.statSync(gatewayConfigPath()).ino;
    const cfg = loadRawGatewayConfig();
    cfg.mraWorkspace = "/tmp/ws";
    saveGatewayConfig(cfg);
    const after = fs.statSync(gatewayConfigPath());
    assert.notEqual(after.ino, before, "an in-place truncate-and-write keeps the inode");
    assert.equal(after.mode & 0o777, 0o600);
    assert.equal(onDisk().mraWorkspace, "/tmp/ws");
    assert.deepEqual(fs.readdirSync(path.dirname(gatewayConfigPath())).filter((f) => f.includes(".tmp.")), []);
  });
});
