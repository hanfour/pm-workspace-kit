import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const gateway = path.resolve(__dirname, "../src/gateway");

// Gateway startup and Slack both call review. Review must work without either caller.
test("review depends only on its own modules, shared storage/config and adapters", () => {
  const files = readdirSync(gateway).filter(name => /^(review-.*|pr-ref)\.ts$/.test(name));
  assert.ok(files.length > 0);
  for (const file of files) {
    const source = readFileSync(path.join(gateway, file), "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (fileName.startsWith("node:")) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), fileName));
      assert.ok(
        files.includes(target + ".ts") || target === "config" || target === "json-store" ||
          target.startsWith("../adapters/"),
        `${file} imports ${fileName} outside the review boundary`,
      );
    }
  }
});
