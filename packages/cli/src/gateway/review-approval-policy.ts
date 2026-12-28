import type { ApprovalMethod, ProtocolProvider } from "../adapters/mra";

export type { ApprovalMethod };

export type ApprovalDecision =
  | { kind: "approve" }
  | { kind: "needs-confirmation"; by: ProtocolProvider }
  | { kind: "refuse"; reason: "not-qualified" | "claude-switch-off" | "rule-unreadable" };

export interface ApprovalPolicyInput {
  /** The provider the review ran on. Undefined when it is not known. */
  provider: string | undefined;
  /**
   * What mra reports it has measured. Undefined means mra says nothing (an older
   * mra, or no qualification file) and the name rule applies; an array, even an
   * empty one, is the whole rule. "unreadable" means mra could not be asked:
   * nothing is approved until it can.
   */
  approvalMethods: readonly ApprovalMethod[] | undefined | "unreadable";
  allowClaudeProvider: boolean | undefined;
}

function isSingleProvider(p: string | undefined): p is ProtocolProvider {
  return p === "codex" || p === "claude";
}

/**
 * Whether a finished review may be approved. Pure: callers read the inputs.
 * `allowClaudeProvider` governs the name rule only and is ignored once mra
 * reports measured methods.
 */
export function decideApproval(input: ApprovalPolicyInput): ApprovalDecision {
  const { provider, approvalMethods, allowClaudeProvider } = input;
  if (approvalMethods === "unreadable") return { kind: "refuse", reason: "rule-unreadable" };
  if (approvalMethods === undefined) {
    return provider === "claude" && !allowClaudeProvider
      ? { kind: "refuse", reason: "claude-switch-off" }
      : { kind: "approve" };
  }
  if (!isSingleProvider(provider)) return { kind: "refuse", reason: "not-qualified" };
  const own = approvalMethods.filter((method) => method.primary === provider);
  if (own.some((method) => method.confirm === null)) return { kind: "approve" };
  const confirmed = own.find((method) => method.confirm !== null);
  if (confirmed?.confirm) return { kind: "needs-confirmation", by: confirmed.confirm };
  return { kind: "refuse", reason: "not-qualified" };
}

/**
 * Whether an offer meets the decision the policy gives now, at approve time.
 * `confirmedBy` is the provider whose independent review of the same commit
 * also found no blocker, as recorded on the offer.
 */
export function offerMeetsDecision(decision: ApprovalDecision, confirmedBy: ProtocolProvider | undefined): boolean {
  switch (decision.kind) {
    case "approve":
      return true;
    case "needs-confirmation":
      return confirmedBy === decision.by;
    case "refuse":
      return false;
  }
}
