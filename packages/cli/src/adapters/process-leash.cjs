"use strict";
/**
 * process-leash: run a command in its own process group and tie the group's
 * life to the process that started this one.
 *
 *   node process-leash.cjs <grace-ms> <deadline-ms> <command> [args...]
 *
 * stdin must be a pipe from the owner, which never writes to it, and fd 3 a
 * pipe the owner reads: the command's pid, which is also its process group,
 * is written there as one line before anything else, so the owner can stop
 * the group itself if this process dies. When the
 * owner exits in any way, a SIGKILL or a crash included, the pipe closes and
 * this sees EOF. EOF, SIGTERM, SIGINT and SIGHUP all stop the group: SIGTERM
 * to every member, SIGKILL after the grace period. When the command exits on
 * its own, whatever it left in its group is stopped the same way. This
 * process exits only once the group is gone (or KILL_WAIT_MS after the
 * SIGKILL), with the command's exit code or signal. A deadline above 0 stops
 * the group the same way once it passes, so the command is bounded even when
 * the owner is alive but stuck and its own timer cannot fire.
 *
 * Why a separate process: launchd and a crash take down only the owner's own
 * process group. The command runs in a group of its own so a stop reaches
 * all of it, which also puts it out of reach of that cleanup; this process,
 * in a third group, is the one that notices the owner is gone.
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");

const KILL_WAIT_MS = 2000;
const POLL_MS = 50;

const [graceArg, deadlineArg, command, ...args] = process.argv.slice(2);
const graceMs = Number(graceArg);
const deadlineMs = Number(deadlineArg);
if (!command || !Number.isFinite(graceMs) || graceMs < 0 || !Number.isFinite(deadlineMs) || deadlineMs < 0) {
  process.stderr.write("usage: process-leash.cjs <grace-ms> <deadline-ms> <command> [args...]\n");
  process.exit(64);
}

let child;
let exitStatus;
let stopping;
/** A signal that arrived before the command started still stops it once it has. */
let stopRequested = false;

function signalGroup(signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    /* the group is already gone */
  }
}

/** EPERM still means a member exists; only ESRCH says the group is empty. */
function groupExists() {
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForGroupExit(ms) {
  const end = Date.now() + ms;
  while (groupExists()) {
    if (Date.now() >= end) return false;
    await sleep(POLL_MS);
  }
  return true;
}

function commandExit() {
  if (exitStatus) return Promise.resolve(exitStatus);
  return Promise.race([
    new Promise((r) => child.once("exit", (code, signal) => r({ code, signal }))),
    sleep(KILL_WAIT_MS).then(() => ({ code: 1, signal: null })),
  ]);
}

function exitLike({ code, signal }) {
  if (signal) {
    process.removeAllListeners(signal);
    try {
      process.kill(process.pid, signal);
    } catch {
      /* fall through to exit */
    }
  }
  process.exit(code ?? 1);
}

function stopGroup() {
  if (!child) {
    stopRequested = true;
    return;
  }
  stopping ??= (async () => {
    if (child.pid !== undefined) {
      signalGroup("SIGTERM");
      if (!(await waitForGroupExit(graceMs))) {
        signalGroup("SIGKILL");
        await waitForGroupExit(KILL_WAIT_MS);
      }
    }
    exitLike(await commandExit());
  })();
}

// Before the spawn: a stop that arrives while the command starts must reach it.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, stopGroup);
process.stdin.on("end", stopGroup);
process.stdin.on("error", stopGroup);
process.stdin.resume();
if (deadlineMs > 0) setTimeout(stopGroup, deadlineMs);

child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], detached: true });
try {
  fs.writeSync(3, `${child.pid ?? ""}\n`);
  fs.closeSync(3);
} catch {
  /* no report pipe: the owner then reaches the command only through this process */
}
child.on("exit", (code, signal) => {
  exitStatus = { code, signal };
  stopGroup();
});
child.on("error", (err) => {
  process.stderr.write(`process-leash: ${err.message}\n`);
  exitStatus = { code: 127, signal: null };
  stopGroup();
});
if (stopRequested) stopGroup();
