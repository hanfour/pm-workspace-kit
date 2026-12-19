import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const gateway = path.resolve(__dirname, "../src/gateway");

function modules(dir: string): string[] {
  return readdirSync(path.join(gateway, dir), { recursive: true, encoding: "utf8" })
    .filter(name => name.endsWith(".ts"))
    .map(name => path.posix.join(dir, name.split(path.sep).join("/").slice(0, -3)));
}

function imports(file: string): string[] {
  const source = readFileSync(path.join(gateway, file + ".ts"), "utf8");
  return ts.preProcessFile(source, true, true).importedFiles.map(({ fileName }) =>
    fileName.startsWith(".") ? path.posix.join(path.posix.dirname(file), fileName) : fileName,
  );
}

// Keep startup and Slack handlers downstream of the modules they call.
function boundary(name: string, files: string[], dependencies: string[]) {
  test(`${name} imports only its own modules and declared dependencies`, () => {
    assert.ok(files.length > 0);
    const allowed = new Set([...files, ...dependencies]);
    for (const file of files) {
      for (const target of imports(file)) {
        if (target.startsWith("node:")) continue;
        assert.ok(allowed.has(target), `${file} imports ${target} outside the ${name} boundary`);
      }
    }
  });
}

boundary("review", modules("review"), [
  "config", "json-store", "../adapters/github", "../adapters/mra", "../adapters/mra-env",
  "../adapters/mra-review-protocol", "../adapters/process-group",
]);
boundary("knowledge", modules("knowledge"), [
  "config", "../home", "../llm", "@pmk/rag", "gray-matter",
]);
boundary("conversation", modules("conversation"), [
  "config", "json-store", "messaging", "source-policy", "attachments/types", "@pmk/shared",
]);
boundary("service-control", modules("service-control"), [
  "config", "json-store", "owned-lock", "doctor", "../home", "../io",
]);

test("only Slack adapters import the Slack SDK, and only startup and diagnostics call adapters", () => {
  const callers = new Map([
    ["index", ["slack", "slack/dry-run-wrapper"]],
    ["doctor", ["slack/doctor-client"]],
    ["doctor-checks/setup", ["slack/doctor-client"]],
    ["doctor-checks/manifest-alignment", ["slack/manifest-version"]],
    ["doctor-checks/slack-bot-scopes", ["slack/manifest-version"]],
  ]);
  for (const file of modules(".")) {
    if (file.startsWith("slack/")) continue;
    for (const target of imports(file)) {
      assert.ok(!target.startsWith("@slack/"), `${file} imports the SDK directly via ${target}`);
      if (target === "slack" || target.startsWith("slack/")) {
        assert.ok(callers.get(file)?.includes(target), `${file} imports the adapter ${target}`);
      }
    }
  }
});
