import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import {
  gatewayConfigPath,
  loadRawGatewayConfig,
  saveGatewayConfig,
} from "../src/gateway/config";
import {
  problemText,
  resolveKnowledgeConfig,
  updateThreadChannels,
} from "../src/gateway/knowledge-threads/config";

const home = useIsolatedHome("pmk-knowledge-config-");

function writeConfig(value: unknown): string {
  const file = gatewayConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(value, null, 2);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return text;
}

describe("knowledge config", () => {
  it("keeps well-formed channels and patterns and reports each rejected entry", () => {
    const cfg = resolveKnowledgeConfig({
      threadChannels: [
        { channel: "C0123ABCD", project: "acme-ads" },
        { channel: "G0123ABCD", project: "acme-ads" },
        { channel: "not-an-id", project: "acme-ads" },
        { channel: "C0456EFGH", project: "  " },
        { channel: "D0123ABCD", project: "acme-ads" },
        "junk",
      ],
      identifierPatterns: [
        { kind: "campaign", regex: "CMP-(\\d+)" },
        { kind: "", regex: "x" },
        { kind: "order", regex: "(" },
      ],
    });
    assert.deepEqual(cfg.threadChannels, [
      { channel: "C0123ABCD", project: "acme-ads" },
      { channel: "G0123ABCD", project: "acme-ads" },
    ]);
    assert.deepEqual(cfg.identifierPatterns.map((p) => p.kind), ["campaign"]);
    assert.deepEqual(cfg.problems.map((p) => problemText(p, "position-only")), [
      "knowledge.threadChannels[2].channel is not a channel id (C… or G…)",
      "knowledge.threadChannels[3].project is not a project name",
      "knowledge.threadChannels[4].channel is not a channel id (C… or G…)",
      "knowledge.threadChannels[5] is not an object",
      "knowledge.identifierPatterns[1].kind is not a kind name",
      "knowledge.identifierPatterns[2].regex is not a valid regular expression",
    ]);
    assert.equal(problemText(cfg.problems[0], "with-detail"), 'knowledge.threadChannels[2].channel is not a channel id (C… or G…): "not-an-id"');
    assert.match(problemText(cfg.problems[5], "with-detail"), /regex is not a valid regular expression: Invalid regular expression: \/\(\/g?: /);
  });

  it("treats a missing knowledge block as empty without a problem", () => {
    for (const raw of [undefined, {}]) {
      assert.deepEqual(resolveKnowledgeConfig(raw), { threadChannels: [], identifierPatterns: [], problems: [] });
    }
  });

  it("reports a knowledge block or list of the wrong type instead of reading it as empty", () => {
    const cases: Array<[unknown, string[]]> = [
      [null, ["knowledge is not an object (found null)"]],
      ["x", ["knowledge is not an object (found string)"]],
      [[], ["knowledge is not an object (found array)"]],
      [{ threadChannels: "C0123ABCD" }, ["knowledge.threadChannels is not a list (found string)"]],
      [{ threadChannels: { C0123ABCD: "acme-ads" }, identifierPatterns: 3 },
        ["knowledge.threadChannels is not a list (found object)", "knowledge.identifierPatterns is not a list (found number)"]],
    ];
    for (const [raw, problems] of cases) {
      const cfg = resolveKnowledgeConfig(raw);
      assert.deepEqual(cfg.threadChannels, []);
      assert.deepEqual(cfg.problems.map((p) => problemText(p, "with-detail")), problems, JSON.stringify(raw));
    }
  });

  it("refuses to rewrite a threadChannels that is not a list", () => {
    const text = writeConfig({ version: 1, admins: [], slack: {}, knowledge: { threadChannels: { C0123ABCD: "acme-ads" } } });
    assert.throws(() => updateThreadChannels((c) => [...c, { channel: "C0456EFGH", project: "acme-web" }]), /threadChannels is not a list/);
    assert.equal(fs.readFileSync(gatewayConfigPath(), "utf8"), text);
  });

  it("survives an unrelated admin save, including entries that do not validate", () => {
    const knowledge = {
      threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }, { channel: "bad", project: "x" }],
    };
    writeConfig({ version: 1, admins: ["U0ADMIN01"], blocklist: [], slack: {}, knowledge });
    const cfg = loadRawGatewayConfig();
    cfg.admins.push("U0ADMIN02");
    saveGatewayConfig(cfg);
    const after = JSON.parse(fs.readFileSync(gatewayConfigPath(), "utf8"));
    assert.deepEqual(after.knowledge, knowledge);
    assert.deepEqual(after.admins, ["U0ADMIN01", "U0ADMIN02"]);
  });
});

describe("updateThreadChannels", () => {
  it("changes only knowledge.threadChannels and never runs a secret reference", () => {
    const marker = path.join(home.dir(), "secret-was-resolved");
    const before = {
      version: 1,
      admins: ["U0ADMIN01"],
      slack: { appToken: { cmd: `touch ${marker}` }, botToken: { env: "PMK_TEST_NEVER_SET" }, botUserId: "U0BOT0001" },
      apiKey: { cmd: `touch ${marker}` },
      unknownFutureField: { keep: [1, 2.5, "三"] },
      knowledge: { identifierPatterns: [{ kind: "campaign", regex: "CMP-(\\d+)" }] },
      review: { enabled: true, ghToken: { cmd: `touch ${marker}` } },
    };
    writeConfig(before);

    const result = updateThreadChannels((current) => [...current, { channel: "C0123ABCD", project: "acme-ads" }]);

    assert.deepEqual(result, [{ channel: "C0123ABCD", project: "acme-ads" }]);
    const expected = {
      ...before,
      knowledge: { ...before.knowledge, threadChannels: [{ channel: "C0123ABCD", project: "acme-ads" }] },
    };
    assert.equal(fs.readFileSync(gatewayConfigPath(), "utf8"), JSON.stringify(expected, null, 2));
    assert.equal(fs.existsSync(marker), false, "a {cmd} secret reference ran during the write");
    assert.equal(fs.statSync(gatewayConfigPath()).mode & 0o777, 0o600);
    const leftovers = fs.readdirSync(path.dirname(gatewayConfigPath())).filter((f) => f.includes(".tmp."));
    assert.deepEqual(leftovers, [], "the atomic write left a temp file behind");
  });

  it("adds a knowledge block at the end when none exists", () => {
    writeConfig({ version: 1, admins: [], slack: {} });
    updateThreadChannels(() => [{ channel: "C0123ABCD", project: "acme-ads" }]);
    const after = JSON.parse(fs.readFileSync(gatewayConfigPath(), "utf8"));
    assert.deepEqual(Object.keys(after), ["version", "admins", "slack", "knowledge"]);
  });

  it("refuses when there is no gateway.json instead of creating one", () => {
    assert.throws(() => updateThreadChannels((c) => c), /pmk gateway init/);
    assert.equal(fs.existsSync(gatewayConfigPath()), false);
  });

  it("makes an older loaded snapshot refuse to save over the change", () => {
    writeConfig({ version: 1, admins: ["U0ADMIN01"], blocklist: [], slack: {} });
    const stale = loadRawGatewayConfig();
    updateThreadChannels(() => [{ channel: "C0123ABCD", project: "acme-ads" }]);
    stale.admins.push("U0ADMIN02");
    assert.throws(() => saveGatewayConfig(stale), { name: "GatewayConfigConflictError" });
  });
});
