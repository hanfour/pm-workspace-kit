import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { println } from "../../io";
import { gatewayDir } from "../config";
import { printService } from "./launchctl";
import { refuseInsideTests, runLaunchctl } from "./launchd-exec";
import { SERVICE_LABEL, standaloneEnv, type GatewayRunState } from "./run-state";
import type { ServiceDeps } from "./execute";
import { withControlLock, type LockDeps, type Locked } from "./lock";
import { parsePsLine, type PsResult, type RunStateRead } from "./observe";
import { homeDir } from "../../home";

/** A launchctl change gets this long before it counts as timed out. */
export const LAUNCHCTL_CHANGE_TIMEOUT_MS = 30_000;
const PS_TIMEOUT_MS = 5_000;

export function launchAgentPath(home = homeDir(), label = SERVICE_LABEL): string {
  return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/** `ps` follows the locale for lstart, so it runs with LC_ALL=C. */
export function realPs(pid: number): PsResult {
  try {
    const out = execFileSync("ps", ["-o", "lstart=,command=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: PS_TIMEOUT_MS,
    });
    const parsed = parsePsLine(out.split("\n")[0] ?? "");
    return parsed ? { kind: "running", ...parsed } : { kind: "failed", reason: `unexpected ps output: ${out.slice(0, 120)}` };
  } catch (error) {
    const e = error as { status?: number | null; stdout?: string; message?: string };
    // ps exits 1 with no output when no such process exists.
    if (e.status === 1 && !e.stdout) return { kind: "gone" };
    return { kind: "failed", reason: e.message ?? String(error) };
  }
}

function isRunState(v: unknown): v is GatewayRunState {
  const r = v as GatewayRunState;
  return typeof v === "object" && v !== null && Number.isInteger(r.pid) && r.pid > 0 && typeof r.startedAt === "number"
    // A time Date cannot hold (beyond ±8.64e15 ms) would throw where it is formatted.
    && !Number.isNaN(new Date(r.startedAt).getTime())
    // Everything status prints is checked here, so a damaged file reads as bad, never as an exception.
    && (r.supervised === null || r.supervised === undefined || r.supervised === "launchd")
    && (r.serviceLabel === undefined || typeof r.serviceLabel === "string")
    && (r.release === undefined || typeof r.release === "string")
    && (r.phase === "starting" || r.phase === "ready");
}

export function readRunStateFile(file = path.join(gatewayDir(), "runtime.json")): RunStateRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "bad", reason: `could not be read: ${(error as Error).message}` };
  }
  try {
    const v: unknown = JSON.parse(text);
    return isRunState(v) ? { kind: "ok", state: v } : { kind: "bad", reason: "does not have the expected fields" };
  } catch {
    return { kind: "bad", reason: "is not valid JSON" };
  }
}

function spawnGateway(): number {
  refuseInsideTests("starting a detached gateway");
  const logsDir = path.join(gatewayDir(), "..", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const out = fs.openSync(path.join(logsDir, "gateway.out.log"), "a");
  const err = fs.openSync(path.join(logsDir, "gateway.err.log"), "a");
  try {
    const child = spawn(
      process.execPath,
      [path.resolve(__dirname, "../../index.js"), "gateway", "start"],
      { detached: true, stdio: ["ignore", out, err], env: standaloneEnv(process.env) },
    );
    child.unref();
    if (child.pid === undefined) throw new Error("the gateway process did not start");
    return child.pid;
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
}

export function realServiceDeps(): ServiceDeps {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("gateway service commands need a POSIX system");
  const plistPath = launchAgentPath();
  // Without launchd there is no job: the gateway can only run standalone.
  const launchd = process.platform === "darwin";
  return {
    uid,
    label: SERVICE_LABEL,
    plistPath,
    print: () => (launchd ? printService(SERVICE_LABEL, uid) : { kind: "not-listed" }),
    launchctl: (args) => runLaunchctl(args, { stdio: "pipe", timeout: LAUNCHCTL_CHANGE_TIMEOUT_MS }),
    ps: realPs,
    readRunState: () => readRunStateFile(),
    plistExists: () => launchd && fs.existsSync(plistPath),
    canRun: (file) => {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    removePlist: () => fs.rmSync(plistPath, { force: true }),
    kill: (pid, signal) => {
      refuseInsideTests(`kill ${signal}`);
      process.kill(pid, signal);
    },
    spawn: spawnGateway,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    say: println,
  };
}

/** This process's start, as `ps` would report it (to the millisecond). */
export function selfStartMs(): number {
  return Math.round(performance.timeOrigin);
}

export function realLockDeps(): LockDeps {
  return { file: path.join(gatewayDir(), "control.lock"), self: { pid: process.pid, startMs: selfStartMs() }, ps: realPs };
}

export function withRealControlLock<T>(fn: () => Promise<T>): Promise<Locked<T>> {
  return withControlLock(realLockDeps(), fn);
}
