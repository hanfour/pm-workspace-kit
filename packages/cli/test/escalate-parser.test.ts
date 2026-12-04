import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { parseEscalate } from "../src/gateway/escalate";

const fence = (body: string) => "```escalate\n" + body + "\n```";

describe("parseEscalate repo hint", () => {
  it("preserves a nested repo id", () => {
    const r = parseEscalate(fence("repo: erp/order\nquestion: why broken"));
    assert.equal(r?.repo, "erp/order");
  });
  it("keeps a bare repo id", () => {
    const r = parseEscalate(fence("repo: erp\nquestion: q"));
    assert.equal(r?.repo, "erp");
  });
  it("strips traversal to a safe form (no .. survives)", () => {
    const r = parseEscalate(fence("repo: ../../etc\nquestion: q"));
    assert.ok(!r?.repo || !r.repo.includes(".."));
  });
  it("undefined repo when absent", () => {
    const r = parseEscalate(fence("question: q"));
    assert.equal(r?.repo, undefined);
  });
  it("drops single-dot segments", () => {
    const r = parseEscalate("```escalate\nrepo: erp/./secret\nquestion: q\n```");
    assert.equal(r?.repo, "erp/secret");
  });
  it("does not glue several repos into one id that does not exist", () => {
    for (const hint of ["erp, oss-ui-v2, superdsp-ui", "erp oss-ui-v2", "erp、superdsp-ui", "erp;masa"]) {
      const r = parseEscalate(fence(`repo: ${hint}\nquestion: q\nreason: why`));
      assert.equal(r?.repo, undefined, hint);
      assert.match(r?.reason ?? "", /erp/, "the candidates stay visible to the people tagged");
    }
  });
});

