import * as readline from "node:readline/promises";
import * as fs from "node:fs";
import * as path from "node:path";
import chalk from "chalk";
import { println } from "../../io";
import { usageText } from "./actions";
import {
  type RawGatewayConfig,
  GatewayConfigConflictError,
  loadRawGatewayConfig,
  saveGatewayConfig,
} from "../../gateway/config";
import { type SecretSource } from "../../gateway/secret-source";
import { runningGateway, runGateway } from "../../gateway";
import { userStats } from "../../gateway/conversation/session-store";
import { findMraWorkspace } from "../../adapters/mra";
import { buildAuditReport } from "../../gateway/audit";
import { formatAuditReport } from "../../gateway/audit-format";
import {
  buildDoctorContext,
  formatDoctorReport,
  runDoctor,
} from "../../gateway/doctor";
import { releaseStatusLine } from "../../gateway/doctor-checks/release-entry";
import { readLink, releasesRoot } from "../../gateway/deploy/paths";
import { DEFAULT_CHECKS } from "../../gateway/doctor-checks";
import {
  seedDemoAtom,
  unseedDemoAtoms,
} from "../../gateway/demo-seed";
import {
  runningRelease,
  type GatewayRunState,
  type RunningRelease,
} from "../../gateway/service-control/run-state";
import { restartService, stopService, type ServiceDeps } from "../../gateway/service-control/execute";
import { procFrom, type Proc, type PsResult } from "../../gateway/service-control/observe";
import { readRunStateFile, realPs, realServiceDeps, withRealControlLock } from "../../gateway/service-control/real-deps";
import { lastHeartbeatAt } from "../../gateway/heartbeat";
import { readGatewayEvents, RECENT_ACTIVITY_WINDOW_MS } from "../../gateway/events";
import { verdict, type Verdict, type VerdictLevel } from "../../gateway/health-verdict";
import { homeDir } from "../../home";

/**
 * `pmk gateway demo <seed|unseed>` — smoke-test data for onboarding.
 *
 * `seed`   writes one KnowledgeAtom tagged `demo-seed` so a new host
 *          can verify the retrieval path immediately after install.
 *          Idempotent: re-running doesn't duplicate.
 * `unseed` removes every atom tagged `demo-seed`. Never touches real
 *          atoms; safe to run as the last step of an onboarding
 *          rehearsal.
 *
 * Polished AcmeAds demo bundle (multi-PRD, walkthrough script,
 * recorded run) is priorities-plan P5, NOT this command.
 */
export function demoCmd(rest: string[]): void {
  const action = rest[0];
  switch (action) {
    case "seed": {
      const r = seedDemoAtom();
      if (r.written) {
        println(chalk.green(`✓ wrote demo atom: ${r.atomId}`));
        println(chalk.dim(`  file: ${r.filePath}`));
      } else {
        println(
          chalk.yellow(
            `demo atom already present (id=${r.atomId}); no changes written.`,
          ),
        );
        println(chalk.dim(`  file: ${r.filePath}`));
      }
      println("");
      println(chalk.bold("next step (smoke test):"));
      println(`  1. start the gateway:  pmk gateway start`);
      println(`  2. in Slack, DM the bot or @-mention it with:`);
      println(chalk.cyan(`       ${r.question}`));
      println("  3. you should see the bot quote the demo answer.");
      println("");
      println(chalk.dim("clean up later with: pmk gateway demo unseed"));
      return;
    }
    case "unseed": {
      const r = unseedDemoAtoms();
      if (r.removed.length === 0) {
        println(chalk.yellow("no demo atoms found; nothing to remove."));
      } else {
        println(chalk.green(`✓ removed ${r.removed.length} demo atom(s):`));
        for (const id of r.removed) println(chalk.dim(`    - ${id}`));
      }
      return;
    }
    default:
      println(chalk.yellow(usageText("demo")));
      process.exit(1);
  }
}

/**
 * `pmk gateway doctor [--json]` — pre-flight check before runtime.
 * Read-only: never writes config, never posts to Slack. Exit code 1
 * if any check FAILs, 0 otherwise (WARNs are non-fatal).
 *
 * --json emits the structured report for CI / hooks.
 */
export async function doctorCmd(rest: string[]): Promise<void> {
  const json = rest.includes("--json");
  const ctx = buildDoctorContext();
  const report = await runDoctor(ctx, DEFAULT_CHECKS);
  println(formatDoctorReport(report, { json }));
  if (report.failed > 0) {
    process.exit(1);
  }
}

/**
 * `pmk gateway audit [--days N]` — operator-facing rollup of the
 * knowledge loop's recent activity. Default window is 7 days.
 *
 * The number `--days` cap exists so an operator who types `--days 999`
 * doesn't accidentally scan years of events for a hosted gateway. 365
 * is generous; bump if real workloads need it.
 */
export function auditCmd(rest: string[]): void {
  const daysIdx = rest.indexOf("--days");
  let days = 7;
  if (daysIdx >= 0) {
    const raw = rest[daysIdx + 1];
    const parsed = raw === undefined ? NaN : Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      println(
        chalk.red(
          `invalid --days '${raw ?? ""}'. Expected a positive integer (e.g. --days 14).`,
        ),
      );
      process.exit(1);
    }
    if (parsed > 365) {
      println(
        chalk.yellow(
          `  warning: --days ${parsed} clamped to 365. Open an issue if you need a longer audit window.`,
        ),
      );
      days = 365;
    } else {
      days = parsed;
    }
  }
  const report = buildAuditReport({ days });
  println("");
  println(formatAuditReport(report));
}

/**
 * Build the RawGatewayConfig to persist. A typed value (new literal) replaces;
 * blank ("") preserves the existing raw SecretSource (incl. {cmd}/{env}).
 *
 * Exported so initCmd can be unit-tested without stdin.
 */
export function buildInitConfig(args: {
  existing: RawGatewayConfig;
  appTokenTyped?: string;
  botTokenTyped?: string;
  apiKeyTyped?: string;
}): RawGatewayConfig {
  const appToken = args.appTokenTyped?.trim() || args.existing.slack.appToken;
  const botToken = args.botTokenTyped?.trim() || args.existing.slack.botToken;
  const apiKey = args.apiKeyTyped?.trim() || args.existing.apiKey;
  return {
    ...args.existing,
    apiKey,
    slack: { ...args.existing.slack, appToken, botToken },
  };
}

/**
 * Save what init built, refused when gateway.json changed after init read it
 * (a knowledge channel added, an admin removed while the prompts waited).
 * The check runs under the authorization lock, right before the write.
 */
export function saveInitConfig(
  existing: RawGatewayConfig,
  cfg: RawGatewayConfig,
): { ok: true; file: string } | { ok: false; message: string } {
  try {
    return { ok: true, file: saveGatewayConfig(cfg, { basedOn: existing }) };
  } catch (err) {
    if (!(err instanceof GatewayConfigConflictError)) throw err;
    return {
      ok: false,
      message:
        "gateway.json changed while init was waiting for your input (another pmk command or the gateway wrote it); " +
        "nothing saved. Run `pmk gateway init` again.",
    };
  }
}

/** True when a token value is present and, if the user just typed a
 * fresh literal, has the required prefix. A preserved reference ({cmd}/{env})
 * passes without prefix checking — we can't resolve it here. */
function presentAndFormatOk(
  typed: string,
  value: SecretSource | undefined,
  prefix: string,
): boolean {
  if (value === undefined) return false;
  if (typed && typeof value === "string") return value.startsWith(prefix);
  // preserved reference/literal (or a non-string value the builder kept) — passes without resolving
  return true;
}

export async function initCmd(): Promise<void> {
  const existing = loadRawGatewayConfig();
  println(chalk.bold("\npmk gateway — initial setup"));
  println(
    chalk.dim(
      "  This writes ~/.pmk/gateway.json with your Slack app credentials.",
    ),
  );
  println(
    chalk.dim(
      "  Both tokens are written with mode 0600. To rotate later, run init again or edit the file.",
    ),
  );
  println("");
  println(chalk.dim("  Slack app setup (one-time, ~5 min):"));
  println(
    chalk.dim(
      "    1. Open https://api.slack.com/apps?new_app=1 → 'From a manifest'",
    ),
  );
  println(chalk.dim("    2. Paste the contents of:"));
  println(
    chalk.dim(
      "         packages/cli/src/gateway/slack/manifest.template.json",
    ),
  );
  println(chalk.dim("       (or use the raw URL:"));
  println(
    chalk.dim(
      "         https://raw.githubusercontent.com/hanfour/pm-workspace-kit/main/packages/cli/src/gateway/slack/manifest.template.json )",
    ),
  );
  println(chalk.dim("    3. Install to Workspace, then copy:"));
  println(
    chalk.dim(
      "         - App-Level Token (xapp-...)  — auto-generated for Socket Mode",
    ),
  );
  println(chalk.dim("         - Bot User OAuth Token (xoxb-...)"));
  println(
    chalk.dim(
      "    (blank = keep current; inject via PMK_SLACK_* / op run, or hand-edit gateway.json to use a {\"cmd\":\"...\"} / {\"env\":\"...\"} reference)",
    ),
  );
  println("");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const appTokenInput = (
      await rl.question(
        chalk.cyan(
          `App-Level Token (xapp-...) ${existing.slack.appToken ? "[unchanged on enter]" : ""}: `,
        ),
      )
    ).trim();
    const botTokenInput = (
      await rl.question(
        chalk.cyan(
          `Bot Token (xoxb-...) ${existing.slack.botToken ? "[unchanged on enter]" : ""}: `,
        ),
      )
    ).trim();
    const defaultIngest =
      (
        await rl.question(
          chalk.cyan(
            `Default ingest spec (e.g. mra:--all, blank for none) ${existing.defaultIngest ?? ""}: `,
          ),
        )
      ).trim() || existing.defaultIngest;

    // mra workspace path. Auto-detect from cwd if the user is sitting
    // inside one; otherwise leave blank so the gateway uses the launch
    // cwd at runtime (v0.7.0 behaviour). Stored as absolute path.
    const detected = findMraWorkspace(process.cwd());
    const suggestion = existing.mraWorkspace ?? detected ?? "";
    const mraWorkspaceRaw = (
      await rl.question(
        chalk.cyan(
          `mra workspace path (where .collab/repos.json lives) ${
            suggestion ? `[${suggestion}]` : "[blank to skip]"
          }: `,
        ),
      )
    ).trim();
    const mraWorkspace = mraWorkspaceRaw
      ? path.resolve(
          mraWorkspaceRaw.replace(/^~(?=$|\/)/, homeDir()),
        )
      : suggestion || undefined;
    if (
      mraWorkspace &&
      !fs.existsSync(path.join(mraWorkspace, ".collab", "repos.json"))
    ) {
      println(
        chalk.yellow(
          `  warning: '${mraWorkspace}' has no .collab/repos.json. mra-ask will fail until you run \`mra init\` there.`,
        ),
      );
    }

    println("");
    println(
      chalk.dim(
        "  v0.12+: pmk gateway prefers the Anthropic API directly (no SDK overhead).",
      ),
    );
    println(
      chalk.dim(
        "    If you skip this prompt, set ANTHROPIC_API_KEY in your environment, or",
      ),
    );
    println(
      chalk.dim(
        "    keep the legacy claude-agent path with PMK_PROVIDER=claude-agent.",
      ),
    );
    const apiKeyInput = (
      await rl.question(
        chalk.cyan(
          `Anthropic API key (sk-ant-...) ${existing.apiKey ? "[unchanged on enter]" : "[blank to use env var]"}: `,
        ),
      )
    ).trim();

    const cfg = buildInitConfig({
      existing: {
        ...existing,
        defaultIngest: defaultIngest || undefined,
        mraWorkspace,
      },
      appTokenTyped: appTokenInput,
      botTokenTyped: botTokenInput,
      apiKeyTyped: apiKeyInput,
    });

    if (
      !presentAndFormatOk(appTokenInput, cfg.slack.appToken, "xapp-") ||
      !presentAndFormatOk(botTokenInput, cfg.slack.botToken, "xoxb-")
    ) {
      println(
        chalk.red(
          "tokens missing or wrong format (must start with xapp-/xoxb-). Aborting.",
        ),
      );
      return;
    }
    const saved = saveInitConfig(existing, cfg);
    if (!saved.ok) {
      println(chalk.red(saved.message));
      process.exitCode = 1;
      return;
    }
    const file = saved.file;
    println(chalk.green(`\nsaved → ${file}`));
    println(chalk.dim("Next: `pmk gateway start`"));
  } finally {
    rl.close();
  }
}

export async function startCmd(rest: string[] = []): Promise<void> {
  const dryRun = rest.includes("--dry-run");
  const existing = runningGateway();
  if (existing.kind === "gateway") {
    println(chalk.yellow(`gateway already running (pid ${existing.pid}). Stop it first or run \`pmk gateway status\`.`));
    process.exit(1);
  }
  if (existing.kind === "unknown") {
    println(chalk.yellow(`could not confirm whether a gateway runs (${existing.reason}); not starting a second one. Run \`pmk gateway status\`.`));
    process.exit(1);
  }
  try {
    await runGateway({ dryRun });
  } catch (err) {
    println(chalk.red(`[pmk] ${(err as Error).message}`));
    process.exit(1);
  }
}

/** What `pmk gateway status --json` prints. Field names are a contract for scripts. */
export interface StatusData {
  level: VerdictLevel;
  pid: number | null;
  /** null when no process is alive. */
  phase: GatewayRunState["phase"] | null;
  supervised: "launchd" | null;
  serviceLabel: string | null;
  heartbeatAgeSeconds: number | null;
  uptimeSeconds: number | null;
  release: {
    /** The release the live process reports; "unknown" when it reports none; null when none runs. */
    running: string | null;
    /** The release the `current` link names; null when nothing is deployed. */
    current: string | null;
  };
  turnsLast30m: number;
  lastOfflineReason: string | null;
  mraWorkspace: string | null;
}

function currentReleaseOrNull(): string | null {
  try {
    return readLink(releasesRoot(), "current") ?? null;
  } catch {
    // Status must degrade, never crash; releaseStatusLine names the read error.
    return null;
  }
}

function runningReleaseLines(running: RunningRelease, current: string | null): string[] {
  if (running.kind === "none") return [];
  if (running.kind === "unknown") {
    return ["  running release: not reported (a build from before releases were recorded, or not started from a release)"];
  }
  const line = `  running release: ${running.name}`;
  if (current === null || running.name === current) return [line];
  // No fix is named here: it depends on what launchd will start (the plist,
  // the definition it loaded, or a standalone process), which doctor checks.
  return [line, `  ⚠️  the process runs ${running.name}, not current ${current}; \`pmk gateway doctor\` checks what the LaunchAgent would start`];
}

/**
 * A gateway status cannot confirm is never shown as running: it may be ours
 * or not, so it reads degraded (down once the heartbeat is stale too).
 */
function statusVerdict(proc: Proc, heartbeatAge: number | undefined): Verdict {
  const v = verdict({ pidAlive: proc.kind === "gateway" || proc.kind === "unknown", heartbeatAge }); // no live socket data here
  if (proc.kind !== "unknown" || v.level === "down") return v;
  return { level: "degraded", emoji: "🟡", note: "the gateway could not be confirmed" };
}

function runningLine(proc: Proc): string {
  switch (proc.kind) {
    case "gateway": return `yes (pid ${proc.pid}, phase ${proc.phase})`;
    case "none": return "no";
    case "foreign": return `no (runtime.json is stale: pid ${proc.pid} now runs another process)`;
    case "unknown": return `cannot confirm (${proc.reason})`;
  }
}

/**
 * Build a persisted-health status report. Reads files on disk and asks `ps`
 * once about the pid runtime.json names, the same check the service commands
 * make; never resolves a {cmd}/{env} secret reference.
 *
 * `now` and `ps` are passed in so tests can control the clock and the process table.
 */
export function buildStatusReport(
  now: number,
  ps: (pid: number) => PsResult = realPs,
): { level: VerdictLevel; text: string; data: StatusData } {
  const read = readRunStateFile();
  const run = read.kind === "ok" ? read.state : undefined;
  const proc = procFrom(read, ps);
  const live = proc.kind === "gateway" ? run : undefined;
  const hbAt = lastHeartbeatAt();
  const heartbeatAge = hbAt === undefined ? undefined : now - hbAt;
  const v = statusVerdict(proc, heartbeatAge);
  // NOTE: loadRawGatewayConfig — MUST NEVER resolve a {cmd}/{env} secret here.
  // status always exits 0: a config it cannot read is reported on its line.
  let mraWorkspace: string | null = null;
  let configError: string | undefined;
  try {
    const raw = loadRawGatewayConfig().mraWorkspace;
    mraWorkspace = typeof raw === "string" ? raw : null;
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error);
  }
  const events = readGatewayEvents({ sinceMs: now - RECENT_ACTIVITY_WINDOW_MS });
  const turns = events.filter((e) => e.type === "turn.processed").length;
  const lastOffline = [...events].reverse().find(
    (e): e is typeof e & { type: "gateway.offline"; reason: string } =>
      e.type === "gateway.offline" && typeof (e as { reason?: unknown }).reason === "string",
  );
  const running = runningRelease(live);
  const current = currentReleaseOrNull();
  const data: StatusData = {
    level: v.level,
    pid: live?.pid ?? null,
    phase: live?.phase ?? null,
    supervised: run?.supervised ?? null,
    serviceLabel: run?.serviceLabel ?? null,
    heartbeatAgeSeconds: heartbeatAge === undefined ? null : Math.round(heartbeatAge / 1000),
    uptimeSeconds: live ? Math.round((now - live.startedAt) / 1000) : null,
    release: {
      running: running.kind === "release" ? running.name : running.kind === "unknown" ? "unknown" : null,
      current,
    },
    turnsLast30m: turns,
    lastOfflineReason: lastOffline?.reason ?? null,
    mraWorkspace,
  };
  const headline = v.level === "running" ? `${v.emoji} running (${v.note})` : `${v.emoji} ${v.level} — ${v.note}`;
  const lines = [
    headline,
    `  running:    ${runningLine(proc)}`,
    `  supervised: ${run?.supervised ?? "no"}${run?.serviceLabel ? ` (${run.serviceLabel})` : ""}`,
    `  heartbeat:  ${heartbeatAge === undefined ? "none" : `${Math.round(heartbeatAge / 1000)}s ago`}`,
    `  uptime:    ${data.uptimeSeconds === null ? "—" : `${data.uptimeSeconds}s`}`,
    releaseStatusLine(releasesRoot()),
    ...runningReleaseLines(running, current),
    `  turns/30m: ${turns}`,
    `  last offline reason: ${lastOffline?.reason ?? "—"}`,
    `  mra workspace: ${configError !== undefined ? `(config unreadable: ${configError})` : mraWorkspace ?? "(not configured)"}`,
    `  live socket: use \`/pmk admin doctor\` in Slack`,
  ];
  return { level: v.level, text: lines.join("\n"), data };
}

/**
 * Always exits 0, whatever the gateway's health: the release build's smoke
 * test runs `gateway status` and expects success. Scripts read `level`.
 */
export function statusCmd(rest: readonly string[] = [], print: (line: string) => void = println): void {
  const r = buildStatusReport(Date.now());
  if (rest.includes("--json")) {
    print(JSON.stringify(r.data, null, 2));
    return;
  }
  print(chalk.bold("\npmk gateway status"));
  print(r.text);
}

export function statsCmd(rest: string[]): void {
  const hours = rest[0] ? parseInt(rest[0], 10) : 168; // default 7 days
  const stats = userStats(Number.isFinite(hours) ? hours : 168);
  if (stats.length === 0) {
    println(chalk.yellow(`no activity in last ${hours}h.`));
    return;
  }
  println(chalk.bold(`\nUsage in last ${hours}h (Slack DM only):`));
  println(chalk.dim("  user                  turns   ~tokens   last seen"));
  for (const s of stats) {
    const last = new Date(s.lastActiveAt).toISOString().slice(0, 19);
    const id = (s.displayName ?? s.userId).padEnd(20).slice(0, 20);
    const turns = String(s.turns).padStart(5);
    const tokens = s.approxTokens.toLocaleString().padStart(8);
    println(`  ${id}  ${turns}   ${tokens}   ${last}`);
  }
}

// ---------------------------------------------------------------------------
// pmk gateway stop / restart
// ---------------------------------------------------------------------------

/**
 * Runs a command that may change the service under the control lock, prints
 * its lines, and sets the exit code from its outcome.
 */
export async function runServiceCommand(
  run: (d: ServiceDeps) => Promise<{ exitCode: 0 | 1; lines: string[] }>,
  print: (line: string) => void = println,
): Promise<void> {
  let deps: ServiceDeps;
  try {
    deps = realServiceDeps();
  } catch (error) {
    print(chalk.red((error as Error).message));
    process.exitCode = 1;
    return;
  }
  const locked = await withRealControlLock(() => run(deps));
  if (locked.kind === "held") {
    print(chalk.yellow(locked.message));
    process.exitCode = 1;
    return;
  }
  for (const line of locked.value.lines) print(line);
  if (locked.value.exitCode !== 0) process.exitCode = locked.value.exitCode;
}

export async function stopCmd(): Promise<void> {
  await runServiceCommand(stopService);
}

export async function restartCmd(): Promise<void> {
  await runServiceCommand(restartService);
}
