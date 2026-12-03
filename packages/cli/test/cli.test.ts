import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { slugify } from "../src/prd/format";
import { nextPrdNumber } from "../src/prd/storage";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

describe("slugify", () => {
  it("lowercases and hyphenates", () => {
    assert.equal(slugify("Hello World"), "hello-world");
  });

  it("preserves CJK characters", () => {
    assert.equal(slugify("客戶 自助 下載"), "客戶-自助-下載");
  });

  it("collapses runs of separators", () => {
    assert.equal(slugify("a---b___c   d"), "a-b-c-d");
  });

  it("returns empty string for all-punctuation input", () => {
    assert.equal(slugify("???!!!"), "");
  });
});

describe("nextPrdNumber", () => {
  it("returns 1 for an empty dir", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-test-"));
    try {
      const number = nextPrdNumber(tmp, 2026);
      assert.equal(number, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true });
    }
  });

  it("increments past the max existing id", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-test-"));
    try {
      fs.writeFileSync(
        path.join(tmp, "a.md"),
        "---\ndoc_id: PRD-2026-0003\n---\n",
      );
      fs.writeFileSync(
        path.join(tmp, "b.md"),
        "---\ndoc_id: PRD-2026-0007\n---\n",
      );
      fs.writeFileSync(path.join(tmp, "notes.md"), "# Notes\ndoc_id: PRD-2026-9999\n");
      fs.writeFileSync(path.join(tmp, "other-year.md"), "---\ndoc_id: PRD-2025-9999\n---\n");
      assert.equal(nextPrdNumber(tmp, 2026), 8);
    } finally {
      fs.rmSync(tmp, { recursive: true });
    }
  });
});
