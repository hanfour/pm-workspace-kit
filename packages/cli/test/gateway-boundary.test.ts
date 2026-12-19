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

// Keep startup and Slack handlers downstream of the modules they call.
function boundary(name: string, files: string[], dependencies: string[]) {
  test(`${name} imports only its own modules and declared dependencies`, () => {
    assert.ok(files.length > 0);
    const allowed = new Set([...files, ...dependencies]);
    for (const file of files) {
      const source = readFileSync(path.join(gateway, file + ".ts"), "utf8");
      for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
        if (fileName.startsWith("node:")) continue;
        const target = fileName.startsWith(".")
          ? path.posix.join(path.posix.dirname(file), fileName)
          : fileName;
        assert.ok(allowed.has(target), `${file} imports ${fileName} outside the ${name} boundary`);
      }
    }
  });
}

boundary("review", modules("review"), [
  "config", "json-store", "../adapters/github", "../adapters/mra", "../adapters/mra-env",
  "../adapters/mra-review-protocol", "../adapters/process-group",
]);
boundary("knowledge", ["knowledge", "atom-index", "atom-sanitizer", "atom-telemetry", "extractor"], [
  "config", "../home", "../llm", "@pmk/rag", "gray-matter",
]);
boundary("conversation", ["conversation-events", "conversation-scope", "conversation-journal", "conversation-history", "conversation-memory", "session-store", "channel-log", "task-card"], [
  "config", "json-store", "messaging", "source-policy", "attachments/types", "@pmk/shared",
]);
boundary("service-control", [...modules("service-control"), "launchctl", "launchd-exec", "run-state", "service-definition"], [
  "config", "json-store", "owned-lock", "doctor", "../home", "../io",
]);
