import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { performance } from "node:perf_hooks";
import { SlackAdapter } from "./slack";
import { createDryRunStats } from "./slack/dry-run-wrapper";
import {
  hasValidSlackTokens,
  loadGatewayConfig,
} from "./config";
import {
  exitBudget,
  supervisorFromEnv,
  writeRunState,
  removeRunState,
} from "./run-state";
import {
  HEARTBEAT_INTERVAL_MS,
  clearHeartbeat,
  markGracefulShutdown,
  startHeartbeat,
} from "./heartbeat";
import { startKeepAwake } from "./keep-awake";
import { procFrom, type PsResult, type RunStateRead } from "./service-control/observe";
import { readRunStateFile, realPs } from "./service-control/real-deps";
import {
  installUncaughtExceptionGuard,
  installUnhandledRejectionGuard,
} from "./crash-guard";
import { recoverReviewClaims } from "./review-claim";
import { findMraRunReview, mraChildGhEnv } from "./review-reconcile";
import { findMraReviewOnCommit, getAuthUser } from "../adapters/github";
import { recoverApprovalReservations, sweepApprovalOffers } from "./review-approval";
import { sweepStaleReviewRuns } from "./review-workspace";
import { rotateLogIfLarge } from "./log-rotate";
import { sweepStaleAudioTemp } from "./audio/temp";
import { sweepStaleAudioClaims } from "./audio/claim";
import { sweepStaleAtomMarkers } from "./audio/atom-marker";
import { makeTerminate } from "./terminate";
import { sweepClosedEscalations } from "./session-store";
import { releaseContaining } from "./deploy/paths";

/**
 * Rotate a gateway log once it passes this. 32 MB keeps a normal week of
 * operation in one file while capping what a churn episode can leave behind
 * (the 2026-07 incident wrote 151 MB of one repeated warning).
 */
const GATEWAY_LOG_MAX_BYTES = 32 * 1024 * 1024;
/** Archives retained per log. Two generations span the last two incidents. */
const GATEWAY_LOG_KEEP = 2;

export interface GatewayRunOptions {
  /** Called for each one-line breadcrumb. Defaults to console.log. */
  onLog?: (msg: string) => void;
  /**
   * v0.16 (M3 / FR3): when true, sets PMK_DRY_RUN=1 so all Slack
   * writes are stubbed at the outermost WebClient wrapper and events
   * are written to `dryrun-events-YYYY-MM.log`. Read methods + the
   * underlying SocketMode connection still run normally; the gateway
   * fully exercises the retrieval → LLM → escalation path but emits
   * zero Slack side effects.
   */
  dryRun?: boolean;
}

/**
 * Run the gateway: loads config, starts heartbeat + Slack adapter,
 * waits for SIGINT/SIGTERM, broadcasts offline + cleans up.
 *
 * Foreground only — no daemonisation. The host runs this in a
 * persistent terminal, tmux pane, etc.
 */
export async function runGateway(opts: GatewayRunOptions = {}): Promise<void> {
  const log = opts.onLog ?? ((m: string) => console.log(`[pmk-gw] ${m}`));
  if (opts.dryRun) {
    process.env.PMK_DRY_RUN = "1";
    log("");
    log("============================================================");
    log("  DRY-RUN MODE — no Slack writes will be sent.");
    log("  Events partition: dryrun-events-YYYY-MM.log");
    log("  Exit with Ctrl+C to see session metrics.");
    log("============================================================");
    log("");
  }
  const cfg = loadGatewayConfig();
  if (!hasValidSlackTokens(cfg)) {
    throw new Error(
      "gateway not configured. Run `pmk gateway init` and paste your Slack tokens.",
    );
  }

  // Pre-flight validate the configured mra workspace so the host
  // catches a stale path at start-up, not at first DM. Non-fatal —
  // mra-ask will degrade gracefully later either way.
  if (cfg.mraWorkspace) {
    const marker = path.join(cfg.mraWorkspace, ".collab", "repos.json");
    if (!fs.existsSync(marker)) {
      log(
        `WARN: mraWorkspace='${cfg.mraWorkspace}' has no .collab/repos.json — mra-ask will fail until you run \`mra init\` there or fix the path with \`pmk gateway init\``,
      );
    } else {
      log(`mra workspace: ${cfg.mraWorkspace}`);
    }
  } else {
    log(
      "mra workspace: not configured (set via `pmk gateway init`); falling back to launch-cwd walk",
    );
  }

  const hb = startHeartbeat();
  if (hb.wasOffline) {
    log(
      `host was offline (last seen ${
        hb.lastSeenAt ? new Date(hb.lastSeenAt).toISOString() : "never"
      }); will broadcast back-online once Slack is connected`,
    );
  }
  log(`heartbeat ticking every ${HEARTBEAT_INTERVAL_MS / 1000}s`);
  const keepAwake = startKeepAwake({ onLog: log });

  // B: self-heal review claims orphaned by a previous instance that
  // crashed/restarted mid-review (claimed but never finalized) — release them
  // so the PR can be re-`:cr:`-reviewed instead of falsely reporting "already
  // reviewed". The stale window (45 min) exceeds the longest review (on-demand
  // PKB build ~15m + debate ~20m) so a still-finishing orphaned mra isn't
  // released out from under it (which would risk a duplicate review).
  const REVIEW_STALE_CLAIM_MS = 45 * 60 * 1000;
  // Each orphan is checked on GitHub first: one whose run posted before the
  // previous gateway died is recorded as reviewed, not released.
  let hostPoster: Promise<string | undefined> | undefined;
  const recoveredClaims = await recoverReviewClaims(REVIEW_STALE_CLAIM_MS, log, async (run) =>
    findMraRunReview(findMraReviewOnCommit, {
      slug: `${run.ref.owner}/${run.ref.repo}`,
      pr: run.ref.pr,
      headSha: run.ref.headSha,
      poster: run.poster ?? (await (hostPoster ??= getAuthUser({ env: mraChildGhEnv() }))),
      startedAt: Date.parse(run.claimedAt),
    }));
  if (recoveredClaims > 0) {
    log(`recovered ${recoveredClaims} orphaned review claim(s) from a prior run`);
  }
  // Before the sweep and before the adapter starts: nothing in this process can
  // have an approve in flight yet, so every live reservation is a leftover.
  const settledReservations = recoverApprovalReservations();
  if (settledReservations > 0) {
    log(`settled ${settledReservations} approve reservation(s) left by a prior run`);
  }
  const sweptOffers = sweepApprovalOffers();
  if (sweptOffers > 0) log(`swept ${sweptOffers} expired review approval offer(s)`);
  // A run removes its own workspace; one that was cut off by an exit could
  // not. The window is the sweep's own and much longer than the claims' one
  // above: see REVIEW_RUN_LEFTOVER_MS.
  try {
    const sweptRuns = sweepStaleReviewRuns();
    if (sweptRuns > 0) log(`removed ${sweptRuns} review workspace(s) left by a prior run`);
  } catch (err) {
    log(`could not sweep review workspaces: ${(err as Error).message}`);
  }

  // Startup is the only safe moment to trim the launchd-owned logs: nothing of
  // this run has been written yet, so the copytruncate race costs nothing.
  // Left unbounded these only grow — one socket-churn episode put 151 MB of
  // repeated rate-limit warnings into gateway.err.log.
  for (const name of ["gateway.out.log", "gateway.err.log"]) {
    const file = path.join(os.homedir(), ".pmk", "logs", name);
    const res = rotateLogIfLarge(file, {
      maxBytes: GATEWAY_LOG_MAX_BYTES,
      keep: GATEWAY_LOG_KEEP,
    });
    if (res.rotated) {
      log(`rotated ${name} (${Math.round((res.bytesArchived ?? 0) / 1_048_576)} MB archived to ${name}.1)`);
    } else if (res.error) {
      log(`could not rotate ${name}: ${res.error}`);
    }
  }

  const sweptTempDirs = sweepStaleAudioTemp();
  if (sweptTempDirs > 0) {
    log(`swept ${sweptTempDirs} stale audio temp dir(s) from a prior run`);
  }

  const sweptClaims = sweepStaleAudioClaims();
  if (sweptClaims > 0) {
    log(`swept ${sweptClaims} stale audio claim(s) from a prior run`);
  }

  const sweptMarkers = sweepStaleAtomMarkers();
  if (sweptMarkers > 0) {
    log(`swept ${sweptMarkers} stale audio-atom marker(s) from a prior run`);
  }

  const sweptEscalations = sweepClosedEscalations();
  if (sweptEscalations > 0) log(`removed ${sweptEscalations} escalation record(s) closed over 90 days ago`);

  const dryRunStats = opts.dryRun ? createDryRunStats() : undefined;
  // Nothing calls terminate before the adapter below exists: the signal and
  // crash handlers are installed after it, and its watchdog starts in start().
  const budget = exitBudget(supervisorFromEnv(process.env));
  const terminate = makeTerminate({
    log,
    closeAdmission: () => adapter.closeAdmission(),
    stopTimers: () => {
      hb.stop();
      keepAwake.stop();
    },
    // #44: a single-use graceful-shutdown marker, written BEFORE the adapter
    // broadcasts offline. The heartbeat itself is kept: the next start needs
    // the prior timestamp to compute offlineDurationMs.
    markGracefulShutdown,
    clearHeartbeat,
    drainGracefully: async () => {
      try {
        // The supervisor's drain budget (exitBudget). The drain awaits queued / in-flight free-chat turns
        // and drained reviews (until their children close), so users who saw "已排入隊伍" actually get their replies AND the
        // per-turn "服務重新啟動" restart notices have time to post; if a stuck
        // LLM round blows the budget we log + proceed so SIGKILL isn't what reaps
        // the process. A standalone restart waits past the deadline (see
        // ops.awaitProcessExit) so this drain finishes before a new instance starts.
        await adapter.stop({ drainTimeoutMs: budget.drainMs });
      } catch (err) {
        log(`adapter stop error: ${(err as Error).message}`);
      }
      if (dryRunStats) logDryRunStats(dryRunStats, log);
    },
    drainNow: (kind) => adapter.drainDetachedWork(kind),
    removeRunState,
    exit: (code) => process.exit(code),
  }, { deadlineMs: budget.deadlineMs });
  const adapter = new SlackAdapter({
    config: cfg,
    onLog: log,
    wasOffline: hb.wasOffline,
    lastSeenAt: hb.lastSeenAt,
    offlineDurationMs: hb.offlineDurationMs,
    gracefulShutdown: hb.gracefulShutdown,
    dryRun: opts.dryRun,
    dryRunOpts: dryRunStats ? { stats: dryRunStats } : undefined,
    onWatchdogExit: () => void terminate("watchdog", "socket watchdog gave up"),
  });

  const supervised = supervisorFromEnv(process.env);
  const serviceLabel = process.env.PMK_SERVICE_LABEL;
  // Node resolves the main module to its real path, so this is the versioned
  // release directory even when launchd started releases/current.
  const release = releaseContaining(__dirname);

  // The process's own start, which `ps` also reports: commands check the two
  // agree to tell this process from a later one that reused its pid.
  const startedAt = Math.round(performance.timeOrigin);
  writeRunState({
    pid: process.pid,
    startedAt,
    phase: "starting",
    supervised,
    serviceLabel,
    release,
  });

  process.on("SIGINT", () => void terminate("signal", "received SIGINT"));
  process.on("SIGTERM", () => void terminate("signal", "received SIGTERM"));
  // C3: don't let a stray unhandled rejection (e.g. @slack/socket-mode
  // rejecting with `undefined` during reconnect churn) crash the daemon and
  // orphan in-flight reviews. Log + keep running; the socket-watchdog still
  // owns deliberate loud-exit on genuine unrecoverable socket failure.
  installUnhandledRejectionGuard(log);
  // A synchronous throw that escaped every try/catch is NOT survivable, but it
  // must not vanish either: record the crash on the event stream, then
  // terminate so launchd restarts a clean process. Without this, Node's default
  // crash leaves no auditable trace of why the gateway disappeared.
  installUncaughtExceptionGuard(log, () => void terminate("uncaught", "uncaught exception"));

  try {
    const info = await adapter.start();
    writeRunState({
      pid: process.pid,
      startedAt,
      phase: "ready",
      supervised,
      serviceLabel,
      release,
    });
    log(
      `gateway up. Slack=${info.workspaceName} botUser=<@${info.botUserId}>. Ctrl+C to stop.`,
    );
  } catch (err) {
    await terminate("startup-failed", "startup failed");
    throw err;
  }

  // Block forever; SIGINT/SIGTERM handlers exit.
  await new Promise(() => {});
}

function logDryRunStats(stats: ReturnType<typeof createDryRunStats>, log: (msg: string) => void): void {
  log("");
  log("=== dry-run session metrics ===");
  log(`  chat.postMessage stubbed:   ${stats.postMessage}`);
  log(`  chat.postEphemeral stubbed: ${stats.postEphemeral}`);
  log(`  reactions.add stubbed:      ${stats.reactionAdd}`);
  log(`  other writes stubbed:       ${stats.otherWrites}`);
  log("  (retrieval / LLM token / escalation counters live in dryrun-events-YYYY-MM.log)");
}

export type RunningGateway = { kind: "gateway"; pid: number } | { kind: "none" } | { kind: "unknown"; reason: string };

/**
 * Whether a gateway runs, judged the way stop and restart judge it
 * (procFrom): a pid alive is not enough, it must be the gateway runtime.json
 * recorded. A pid reused by another process is none; one that cannot be
 * confirmed is unknown.
 */
export function runningGateway(
  read: RunStateRead = readRunStateFile(),
  ps: (pid: number) => PsResult = realPs,
): RunningGateway {
  const proc = procFrom(read, ps);
  if (proc.kind === "gateway") return { kind: "gateway", pid: proc.pid };
  if (proc.kind === "unknown") return { kind: "unknown", reason: proc.reason };
  return { kind: "none" };
}
