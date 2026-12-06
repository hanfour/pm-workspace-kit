"use strict";
/**
 * process-leash: run a command in its own process group and tie the group's
 * life to the process that started this one.
 *
 *   node process-leash.cjs <grace-ms> <command> [args...]
 *
 * stdin must be a pipe from the owner, which never writes to it. When the
 * owner exits in any way, a SIGKILL or a crash included, the pipe closes and
 * this sees EOF. EOF, SIGTERM, SIGINT and SIGHUP all stop the group: SIGTERM
 * to every member, SIGKILL after the grace period. When the command exits on
 * its own, whatever it left in its group is stopped the same way. This
 * process exits only once the group is gone (or KILL_WAIT_MS after the
 * SIGKILL), with the command's exit code or signal.
 *
 * Why a separate process: launchd and a crash take down only the owner's own
 * process group. The command runs in a group of its own so a stop reaches
 * all of it, which also puts it out of reach of that cleanup; this process,
 * in a third group, is the one that notices the owner is gone.
 */
const { spawn } = require("node:child_process");

const KILL_WAIT_MS = 2000;
const POLL_MS = 50;

const [graceArg, command, ...args] = process.argv.slice(2);
const graceMs = Number(graceArg);
if (!command || !Number.isFinite(graceMs) || graceMs < 0) {
  process.stderr.write("usage: process-leash.cjs <grace-ms> <command> [args...]\n");
  process.exit(64);
}

const child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], detached: true });
let exitStatus;
let stopping;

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

child.on("exit", (code, signal) => {
  exitStatus = { code, signal };
  stopGroup();
});
child.on("error", (err) => {
  process.stderr.write(`process-leash: ${err.message}\n`);
  exitStatus = { code: 127, signal: null };
  stopGroup();
});

process.stdin.on("end", stopGroup);
process.stdin.on("error", stopGroup);
process.stdin.resume();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, stopGroup);
