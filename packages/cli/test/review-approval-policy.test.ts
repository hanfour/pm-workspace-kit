import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decideApproval, offerMeetsDecision, type ApprovalMethod } from "../src/gateway/review-approval-policy";

const m = (primary: "codex" | "claude", confirm: "codex" | "claude" | null): ApprovalMethod => ({ primary, confirm });

describe("decideApproval, legacy rule (approvalMethods absent)", () => {
  it("approves codex whatever the switch says", () => {
    assert.deepEqual(decideApproval({ provider: "codex", approvalMethods: undefined, allowClaudeProvider: false }), { kind: "approve" });
    assert.deepEqual(decideApproval({ provider: "codex", approvalMethods: undefined, allowClaudeProvider: true }), { kind: "approve" });
  });
  it("approves claude only with the switch on", () => {
    assert.deepEqual(decideApproval({ provider: "claude", approvalMethods: undefined, allowClaudeProvider: true }), { kind: "approve" });
    assert.deepEqual(decideApproval({ provider: "claude", approvalMethods: undefined, allowClaudeProvider: false }),
      { kind: "refuse", reason: "claude-switch-off" });
  });
  it("keeps approving a provider mode that names no single agent, as before", () => {
    assert.deepEqual(decideApproval({ provider: "fallback", approvalMethods: undefined, allowClaudeProvider: false }), { kind: "approve" });
  });
});

describe("decideApproval, a rule that could not be read", () => {
  it("approves nothing, whichever provider reviewed and whatever the switch says", () => {
    for (const provider of ["codex", "claude", undefined]) {
      assert.deepEqual(
        decideApproval({ provider, approvalMethods: "unreadable", allowClaudeProvider: true }),
        { kind: "refuse", reason: "rule-unreadable" },
      );
    }
  });
});

describe("decideApproval, measured rule (approvalMethods present)", () => {
  it("refuses everything on an empty list, switch on or off", () => {
    for (const provider of ["codex", "claude"] as const) {
      for (const allowClaudeProvider of [true, false]) {
        assert.deepEqual(decideApproval({ provider, approvalMethods: [], allowClaudeProvider }), { kind: "refuse", reason: "not-qualified" });
      }
    }
  });
  it("approves outright on a confirm-less entry for that provider only", () => {
    const list = [m("codex", null)];
    assert.deepEqual(decideApproval({ provider: "codex", approvalMethods: list, allowClaudeProvider: false }), { kind: "approve" });
    assert.deepEqual(decideApproval({ provider: "claude", approvalMethods: list, allowClaudeProvider: true }), { kind: "refuse", reason: "not-qualified" });
  });
  it("lets a qualified claude through with the switch off", () => {
    assert.deepEqual(decideApproval({ provider: "claude", approvalMethods: [m("claude", null)], allowClaudeProvider: false }), { kind: "approve" });
  });
  it("asks for confirmation when only confirmed entries exist", () => {
    assert.deepEqual(decideApproval({ provider: "claude", approvalMethods: [m("codex", null), m("claude", "codex")], allowClaudeProvider: false }),
      { kind: "needs-confirmation", by: "codex" });
  });
  it("prefers the outright entry when both exist for one provider", () => {
    assert.deepEqual(decideApproval({ provider: "claude", approvalMethods: [m("claude", "codex"), m("claude", null)], allowClaudeProvider: false }), { kind: "approve" });
  });
  it("refuses a provider mode that is not a single agent", () => {
    assert.deepEqual(decideApproval({ provider: "dual", approvalMethods: [m("codex", null)], allowClaudeProvider: true }), { kind: "refuse", reason: "not-qualified" });
    assert.deepEqual(decideApproval({ provider: undefined, approvalMethods: [m("codex", null)], allowClaudeProvider: true }), { kind: "refuse", reason: "not-qualified" });
  });
});

describe("offerMeetsDecision, approve time", () => {
  it("an outright decision needs no confirmation, recorded or not", () => {
    assert.equal(offerMeetsDecision({ kind: "approve" }, undefined), true);
    assert.equal(offerMeetsDecision({ kind: "approve" }, "codex"), true);
  });
  it("a confirmation decision is met only by an offer confirmed by that provider", () => {
    const decision = { kind: "needs-confirmation", by: "codex" } as const;
    assert.equal(offerMeetsDecision(decision, "codex"), true);
    assert.equal(offerMeetsDecision(decision, undefined), false, "unconfirmed");
    assert.equal(offerMeetsDecision(decision, "claude"), false, "confirmed by another provider");
  });
  it("a refusal is never met", () => {
    for (const reason of ["not-qualified", "claude-switch-off", "rule-unreadable"] as const) {
      assert.equal(offerMeetsDecision({ kind: "refuse", reason }, "codex"), false);
    }
  });
});
