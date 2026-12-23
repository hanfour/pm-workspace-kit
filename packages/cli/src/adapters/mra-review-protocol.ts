/**
 * Pure protocol helpers for `mra review`: the result shape, strategy/provider
 * types, the argv builder, the stdout parser, and the scrubbed review env.
 * No process spawning lives here — runMraReview (mra.ts) wires these into the
 * shared spawn loop. Extracted so the parse/argv/env contract is unit-testable
 * and separate from the spawn machinery.
 */
import { createHash } from "node:crypto";
import { strippedChildEnv } from "./mra-env";

export interface MraReviewResult {
  ok: boolean;
  status?: string;
  commentCount?: number;
  blockerCount?: number;
  protocolVersion?: "1.0";
  artifactSha256?: string;
  analyzedHeadSha?: string;
  summary?: string;
  findings?: Array<{ path: string; line: number; body: string; severity?: string }>;
  /**
   * True when the run itself finished but produced no usable verdict (mra posted
   * a neutral REVIEW_INCOMPLETE placeholder, see parseReviewStdout). Never set
   * for a crashed run: that is `ok: false` with `incomplete` false, so callers
   * can tell "retry, nothing was evaluated" from "the process failed".
   */
  incomplete?: boolean;
  /**
   * `false` when mra says a retry cannot change the outcome (the diff is over
   * the model's input limit, the provider account is unusable). Absent means
   * the caller's usual retry policy applies.
   */
  retryable?: false;
  /** Why mra says the analysis did not complete, when it gave a code it documents. */
  failureCode?: MraFailureCode;
  /**
   * The gateway stopped the run at its own time limit. Set by the adapter
   * alone, never read out of `reason`: mra's last error line ends up there,
   * and a provider request that timed out is not a run out of time.
   */
  timedOut?: true;
  /** The installed mra cannot run this review at all; nothing was started. */
  mraOutdated?: true;
  stdout: string;
  stderr: string;
  reason?: string;
}

/** How an mra child process ended, before its output is read as a review. */
export interface MraChildResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  reason?: string;
  /** See {@link MraReviewResult.timedOut}. */
  timedOut?: true;
}

export type ReviewStrategy = "debate" | "personas" | "standard";
export type ReviewProviderMode = "codex" | "claude" | "fallback" | "dual";

/**
 * Who posts a review. `protocol`: mra only analyses and PMK posts the review
 * itself, so PMK can mark it with the run id. `legacy`: mra posts it, as the
 * host's ambient gh account, and PMK cannot mark it.
 */
export type ReviewPath = "protocol" | "legacy";

/**
 * Build the argv for `mra review <project> --pr <pr>`. For strategy
 * "debate" appends `--strategy debate`; for "standard" appends
 * `--strategy standard`; for "personas" the flag is omitted and the
 * env var `MRA_REVIEW_PERSONAS=true` is used instead (see {@link reviewEnv}).
 * Provider policy is always explicit. If the configured provider is unsupported
 * by the installed mra, the review should fail visibly rather than silently
 * running a different provider.
 */
export function buildReviewArgv(
  project: string,
  pr: number,
  strategy: ReviewStrategy,
  providerMode?: ReviewProviderMode,
): string[] {
  const base = ["review", project, "--pr", String(pr)];
  if (providerMode) base.push("--provider", providerMode);
  if (strategy === "debate") return [...base, "--strategy", "debate"];
  if (strategy === "standard") return [...base, "--strategy", "standard"];
  return base; // personas → env flag only
}

/**
 * Pure: pull status + comment count from `mra review` stdout.
 *
 * Verified against the real mra source (read-only, 2026-06-23): the
 * success path logs both lines to STDOUT via log_progress/log_info
 * (only log_error → stderr; multi-repo-agent lib/colors.sh:21-28), and
 * _log emits `<ansi>[review]<reset> <message>` so the MESSAGE text is
 * plain (no ANSI inside it). The two source lines are:
 *   review.sh:695  `posting inline review to <slug>#<N> (<N> comments)...`
 *   review.sh:710  `status: <STATUS> | comments: <N>`
 * so the regexes below match the real format. Caveat: the batch-failed
 * individual-comment fallback path (review.sh:712+) does not print the
 * `status: …` line, so on that rarer path status falls back to COMMENT.
 *
 * Matches:
 *   `status: CHANGES_REQUESTED`  → status field
 *   `(3 comments)`               → commentCount field
 *
 * Uses the LAST match of each, not the first: mra's authoritative summary lines
 * (review.sh:842/857) are emitted at the very end, AFTER any PR diff content is
 * echoed in progress output. A decoy `status: APPROVED` inside the reviewed diff
 * must not spoof the outcome the gateway then reports to Slack.
 */
export function parseReviewStdout(stdout: string): {
  status?: string;
  commentCount?: number;
  blockerCount?: number;
  incomplete: boolean;
} {
  const status = [...stdout.matchAll(/status:\s*([A-Z_]+)/g)].at(-1)?.[1];
  const cc = [...stdout.matchAll(/\((\d+)\s+comments?\)/g)].at(-1)?.[1];
  const blockers = [...stdout.matchAll(/blockers:\s*(\d+)/g)].at(-1)?.[1];
  // REVIEW_INCOMPLETE: mra's single-pass claude emitted no completion sentinel /
  // an empty / unparseable response, so mra EXITS 0 but posts a neutral placeholder
  // review whose GitHub event is COMMENT (review.sh:516 "posting REVIEW_INCOMPLETE";
  // review-verdict.sh "⚠️ REVIEW_INCOMPLETE — … This is NOT an approval; re-run or
  // review manually."). The `status:` line therefore reads COMMENT and the token is
  // the ONLY honest signal the review never actually evaluated the PR. Both emissions
  // are mra-authored progress lines (not diff echo), so a plain token match is safe.
  const incomplete = /REVIEW_INCOMPLETE/.test(stdout);
  return {
    status,
    commentCount: cc !== undefined ? Number(cc) : undefined,
    ...(blockers !== undefined ? { blockerCount: Number(blockers) } : {}),
    incomplete,
  };
}

/** Clone process.env, strip secrets, set the personas flag,
 * and cap the round-1 review agents' turns (see body). */
export function reviewEnv(
  strategy: ReviewStrategy,
  opts: {
    providerMode?: ReviewProviderMode;
    expectedHeadSha?: string;
    /** `MRA_REVIEW_WHY=1`: review with the history of the changed lines. */
    history?: boolean;
  } = {},
): NodeJS.ProcessEnv {
  const env = strippedChildEnv();
  // Privilege flags are never inherited. They are not secret-shaped, so the
  // general denylist does not remove them; delete them explicitly to preserve
  // the analysis-only integration boundary.
  delete env.MRA_REVIEW_ALLOW_APPROVE;
  delete env.MRA_REVIEW_APPROVE_IF_NO_HIGH;
  delete env.MRA_REVIEW_PERSONAS;
  delete env.MRA_REVIEW_PROVIDER;
  delete env.MRA_REVIEW_ADMIN_OVERRIDE;
  delete env.MRA_REVIEW_EXPECTED_HEAD_SHA;
  delete env.MRA_REVIEW_WHY;
  if (opts.history) env.MRA_REVIEW_WHY = "1";
  if (strategy === "personas") env.MRA_REVIEW_PERSONAS = "true";
  if (opts.providerMode) {
    env.MRA_REVIEW_PROVIDER = opts.providerMode;
    env.MRA_REVIEW_ADMIN_OVERRIDE = "1";
  }
  if (opts.expectedHeadSha) env.MRA_REVIEW_EXPECTED_HEAD_SHA = opts.expectedHeadSha;
  // Cap the debate round-1 agents' turns generously. --max-turns is a CAP, not a
  // target: a PKB-backed review finishes well under it (the agent stops at its
  // verdict sentinel), so the headroom costs nothing on fast reviews and rescues
  // PKB-less / large PRs from a mid-exploration cutoff (which mra now honestly
  // reports as REVIEW_INCOMPLETE). Fits within runMraReview's 10-min timeout. An
  // operator-set value (env / gateway) wins.
  if (!env.MRA_REVIEW_AGENT_MAX_TURNS) env.MRA_REVIEW_AGENT_MAX_TURNS = "40";
  return env;
}

/**
 * Fold a legacy (non-protocol) mra run into the result shape. Legacy mra is
 * review-only: human stdout can describe a posted comment but never establishes
 * approval eligibility, so blockerCount and protocolVersion stay undefined.
 */
export function legacyReviewResult(
  raw: MraChildResult,
  parsed: Partial<ReturnType<typeof parseReviewStdout>>,
): MraReviewResult {
  const incomplete = raw.ok && (parsed.incomplete === true || !parsed.status);
  return {
    ...raw,
    ...parsed,
    ok: raw.ok && !incomplete,
    incomplete,
    blockerCount: undefined,
    protocolVersion: undefined,
    reason: incomplete ? "legacy mra did not emit a complete structured verdict" : raw.reason,
  };
}

type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
type ProtocolFinding = { path: string; line: number; body: string; severity: Severity };

/**
 * What each severity asks of the author, as a Conventional Comments label. This
 * one table decides both which findings are blockers and what the posted comment
 * says about blocking, so the two cannot disagree.
 */
const SEVERITY_INTENT: Record<Severity, { label: string; blocking: boolean }> = {
  CRITICAL: { label: "issue", blocking: true },
  HIGH: { label: "issue", blocking: true },
  MEDIUM: { label: "suggestion", blocking: false },
  LOW: { label: "nitpick", blocking: false },
};

const CONVENTIONAL_LABEL_RE = /^(praise|nitpick|nit|suggestion|issue|todo|chore|question|thought|note|typo|polish|quibble)\s*(?:\([^)]*\))?\s*:\s*/i;

/** One line for the review body that says what the comment labels mean. */
export const FINDING_LABEL_LEGEND = "標籤說明：blocking 必須處理；non-blocking 由作者決定要不要改。";

/**
 * A finding as posted on GitHub: `[SEVERITY] label (blocking|non-blocking): body`.
 * The severity stays first: mra's feedback measurement and
 * markPriorReviewComments both read it with `^\[(CRITICAL|HIGH|MEDIUM|LOW)\]`.
 * A label the model already wrote is kept, and its decoration is restated from
 * the severity.
 */
export function formatFindingBody(finding: { severity?: string; body: string }): string {
  const { severity, body } = finding;
  if (!severity) return body;
  if (!Object.hasOwn(SEVERITY_INTENT, severity)) return `[${severity}] ${body}`;
  const intent = SEVERITY_INTENT[severity as Severity];
  const own = CONVENTIONAL_LABEL_RE.exec(body);
  const label = own ? own[1]!.toLowerCase() : intent.label;
  const text = own ? body.slice(own[0].length) : body;
  return `[${severity}] ${label} (${intent.blocking ? "blocking" : "non-blocking"}): ${text}`;
}

export interface ProtocolArtifact {
  schema?: string; protocolVersion?: string; requestId?: string; requestSha256?: string; artifactSha256?: string;
  subject?: { headSha?: string; baseSha?: string }; producer?: { product?: string };
  context?: { mode?: string; nativeRepositoryInstructions?: boolean };
  providers?: Array<{ provider?: string; status?: string }>;
  analysis?: { status?: string; verdict?: string };
  findings?: unknown[]; blockerLedger?: unknown[]; errors?: unknown[];
  summary?: unknown;
}

/** The failure codes `mra review` documents for an analysis that did not complete. */
const MRA_FAILURE_CODES = [
  "out_of_time", "input_too_large", "provider_account",
  "provider_unavailable", "analysis_incomplete", "invalid_output",
  "provider_auth_missing",
] as const;
export type MraFailureCode = (typeof MRA_FAILURE_CODES)[number];

/** `code` when it is one mra documents. Any other value is text a run produced, not a code. */
function knownMraFailureCode(code: string | undefined): MraFailureCode | undefined {
  return MRA_FAILURE_CODES.find((known) => known === code);
}

/**
 * What a non-retryable mra failure code means for the person who asked.
 * Kept here, next to the protocol, so the wording follows the codes mra emits.
 */
const NON_RETRYABLE_REASON: Record<string, string> = {
  input_too_large: "PR 的 diff 太大，超過模型單次能讀的上限，無法自動 review；請拆小 PR 或改由人工 review",
  // Either provider: codex reports a key, balance or access problem here, and
  // claude a login that is missing, expired or revoked.
  provider_account: "模型帳號目前無法使用（登入失效、額度、權限或金鑰），需要 host 處理；若是 claude，請在執行 gateway 的機器上重新登入",
  provider_auth_missing: "模型的登入或金鑰不存在或已過期，review 沒有執行，需要 host 在執行 gateway 的機器上重新登入或設定金鑰",
  out_of_time: "review 在 mra 的時間上限內沒有完成",
};

/** The fixed meaning of a documented code, for a reply that must not quote mra. */
export function mraFailureCodeMeaning(code: MraFailureCode): string | undefined {
  return NON_RETRYABLE_REASON[code];
}

const findingIsValid = (f: unknown): f is ProtocolFinding => {
  if (!f || typeof f !== "object") return false;
  const v = f as Record<string, unknown>;
  return typeof v.path === "string" && v.path.length > 0 && Number.isInteger(v.line) &&
    typeof v.body === "string" && v.body.length > 0 && Object.hasOwn(SEVERITY_INTENT, String(v.severity));
};

/**
 * Judge an mra protocol-v1 artifact in two steps.
 *
 * Integrity first: is this the artifact for THIS request, untampered, from the
 * sanitized path of the provider that was asked for? Any failure there is "invalid", and the reason names
 * the checks, because an approval may later rest on this artifact.
 *
 * Only then completeness. A well-formed artifact that says the analysis did not
 * finish is not invalid: it is incomplete, and its `errors[0]` says why and
 * whether a retry can help. Before this split both cases read "invalid or
 * mismatched mra protocol artifact", which named neither an exhausted account
 * nor a diff over the model's input limit.
 */
export function evaluateProtocolArtifact(
  raw: MraChildResult,
  artifact: ProtocolArtifact,
  expected: { requestId: string; requestSha256: string; headSha: string; baseSha: string; provider?: ReviewProviderMode },
): MraReviewResult {
  const { artifactSha256, ...unsigned } = artifact;
  const findings = artifact.findings ?? [];
  const validFindings = Array.isArray(findings) && findings.every(findingIsValid);
  const blockers = validFindings ? (findings as ProtocolFinding[]).filter((f) => SEVERITY_INTENT[f.severity].blocking) : [];
  const integrity: Array<[string, boolean]> = [
    ["schema", artifact.schema === "io.mra.integration.review-result/v1" && artifact.protocolVersion === "1.0"],
    ["requestId", artifact.requestId === expected.requestId],
    ["requestSha256", artifact.requestSha256 === expected.requestSha256],
    ["subject.headSha", artifact.subject?.headSha === expected.headSha],
    ["subject.baseSha", artifact.subject?.baseSha === expected.baseSha],
    ["artifactSha256", artifactSha256 === createHash("sha256").update(JSON.stringify(unsigned)).digest("hex")],
    ["producer", artifact.producer?.product === "multi-repo-agent"],
    ["context", artifact.context?.mode === "sanitized-untrusted" && artifact.context.nativeRepositoryInstructions === false],
    // The one provider the request named. Asking for codex whoever was asked
    // made every claude review on this path an invalid artifact.
    ["providers", artifact.providers?.length === 1 && artifact.providers[0]?.provider === (expected.provider ?? "codex")],
    ["errors", Array.isArray(artifact.errors)],
    ["findings", validFindings],
    ["blockerLedger", Array.isArray(artifact.blockerLedger) && JSON.stringify(artifact.blockerLedger) === JSON.stringify(blockers)],
  ];
  const broken = integrity.filter(([, ok]) => !ok).map(([name]) => name);
  if (broken.length > 0) return { ...raw, ok: false, incomplete: false, reason: `invalid mra protocol artifact (failed: ${broken.join(", ")})` };

  const complete = artifact.analysis?.status === "complete" && artifact.providers?.[0]?.status === "complete" &&
    (artifact.errors as unknown[]).length === 0 &&
    ((artifact.analysis.verdict === "pass" && blockers.length === 0) || (artifact.analysis.verdict === "block" && blockers.length > 0));
  if (!complete) {
    const failure = ((artifact.errors as unknown[])[0] ?? {}) as { code?: unknown; retryable?: unknown; message?: unknown };
    const detail = typeof failure.message === "string" ? failure.message.slice(0, 300) : undefined;
    const code = typeof failure.code === "string" ? failure.code : undefined;
    const failureCode = knownMraFailureCode(code);
    if (failure.retryable === false) {
      const why = (code && NON_RETRYABLE_REASON[code]) ?? `mra 回報無法完成分析（${code ?? "unknown"}）`;
      return {
        ...raw, ok: false, incomplete: false, retryable: false,
        ...(failureCode ? { failureCode } : {}),
        reason: detail ? `${why}（mra: ${detail}）` : why,
      };
    }
    return {
      ...raw, ok: false, incomplete: true,
      ...(failureCode ? { failureCode } : {}),
      reason: detail ?? raw.reason ?? "mra protocol analysis incomplete",
    };
  }

  const status = artifact.analysis?.verdict === "block" ? "CHANGES_REQUESTED" : "COMMENT";
  return {
    ...raw,
    ok: raw.ok,
    status,
    commentCount: findings.length,
    blockerCount: blockers.length,
    incomplete: false,
    protocolVersion: "1.0",
    artifactSha256,
    analyzedHeadSha: expected.headSha,
    summary: typeof artifact.summary === "string" ? artifact.summary : undefined,
    findings: (findings as ProtocolFinding[]).map((f) => ({ path: f.path, line: f.line, body: f.body, severity: f.severity })),
    reason: raw.ok ? undefined : raw.reason ?? "mra exited non-zero after a complete analysis",
  };
}
