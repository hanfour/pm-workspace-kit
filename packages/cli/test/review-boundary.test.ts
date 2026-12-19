import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const review = path.resolve(__dirname, "../src/gateway/review");

// Gateway startup and Slack both call review. Review must work without either caller.
test("review depends only on its own modules, shared storage/config and adapters", () => {
  const files = readdirSync(review, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ts"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const source = readFileSync(path.join(review, file), "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (fileName.startsWith("node:")) continue;
      const target = path.relative(review, path.resolve(review, path.dirname(file), fileName))
        .split(path.sep).join("/");
      assert.ok(
        fileName.startsWith(".") && (
          (target !== ".." && !target.startsWith("../")) || target === "../config" || target === "../json-store" ||
          target.startsWith("../../adapters/")
        ),
        `${file} imports ${fileName} outside the review boundary`,
      );
    }
  }
});
