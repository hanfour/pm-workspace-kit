import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describeGhFailure } from "../src/adapters/github";
import { PROCESS_GROUP_KILL_GRACE_MS, execInGroup, spawnLeashed, stopLeashed, stopProcessGroup } from "../src/adapters/process-group";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

function readPid(file: string): number | undefined {
  try {
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    return pid > 1 ? pid : undefined;
  } catch {
    return undefined;
  }
}

// The grandchild ignores SIGTERM and does not hold the parent's stdio, so only
// a group stop that waits for the group, or SIGKILL, accounts for it.
const IGNORES_TERM =
  "sh -c 'trap \"\" TERM; echo $$ > \"$MRA_TEST_GRANDCHILD_PID\"; exec sleep 60' </dev/null >/dev/null 2>&1 &\n";

describe("process groups outlive nothing they belong to", () => {
  let tmp: string;
  let pidFile: string;
  const spawned: number[] = [];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-leash-"));
    pidFile = path.join(tmp, "grandchild.pid");
  });

  afterEach(() => {
    for (const pid of [readPid(pidFile), ...spawned]) {
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    }
    spawned.length = 0;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("stopProcessGroup resolves only once a grandchild that ignores SIGTERM is gone", { timeout: PROCESS_GROUP_KILL_GRACE_MS + 10_000 }, async () => {
    // The direct child exits on SIGTERM at once; its grandchild does not.
    const child = spawn("/bin/sh", ["-c", `${IGNORES_TERM}wait\n`], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, MRA_TEST_GRANDCHILD_PID: pidFile },
    });
    assert.ok(await waitFor(() => readPid(pidFile) !== undefined, 5_000), "grandchild started");
    const grandchild = readPid(pidFile)!;

    await stopProcessGroup(child);

    assert.equal(alive(grandchild), false, "the grandchild is gone when the stop resolves");
  });

  it("a gateway killed outright still takes its review child's whole group with it", { timeout: PROCESS_GROUP_KILL_GRACE_MS + 15_000 }, async () => {
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "mra"), `#!/bin/sh\n${IGNORES_TERM}wait\n`, { mode: 0o755 });
    const parent = spawn(
      process.execPath,
      ["--import", "tsx", path.join(__dirname, "fixtures", "mra-analyze-parent.ts"), tmp],
      {
        cwd: path.join(__dirname, ".."),
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          MRA_TEST_GRANDCHILD_PID: pidFile,
        },
      },
    );
    spawned.push(parent.pid!);
    assert.ok(await waitFor(() => readPid(pidFile) !== undefined, 10_000), "grandchild started");
    const grandchild = readPid(pidFile)!;

    parent.kill("SIGKILL");

    assert.ok(
      await waitFor(() => !alive(grandchild), PROCESS_GROUP_KILL_GRACE_MS + 3_000),
      "the grandchild that ignored SIGTERM is gone once the grace period has passed",
    );
  });

  // The leash is the only thing that knew the command's group. Killed, it
  // takes that knowledge with it unless it reported the pid first.
  it("the gateway's stop reaches the command's group after the leash itself was killed", { timeout: PROCESS_GROUP_KILL_GRACE_MS + 15_000 }, async () => {
    const leash = spawnLeashed("/bin/sh", ["-c", `${IGNORES_TERM}wait\n`], {
      env: { ...process.env, MRA_TEST_GRANDCHILD_PID: pidFile },
    });
    spawned.push(leash.pid!);
    assert.ok(await waitFor(() => readPid(pidFile) !== undefined, 10_000), "grandchild started");
    const grandchild = readPid(pidFile)!;

    leash.kill("SIGKILL");
    assert.ok(await waitFor(() => !alive(leash.pid!), 5_000), "the leash is gone");
    assert.equal(alive(grandchild), true, "nothing else has stopped the command yet");

    await stopLeashed(leash);

    assert.equal(alive(grandchild), false, "the grandchild that ignored SIGTERM is gone when the stop resolves");
  });

  // A POST gh could still deliver after the claim's settle window has let a
  // rerun post again, so it must not outlive a gateway killed outright.
  for (const kind of ["review", "approve"] as const) it(`a gateway killed outright mid ${kind} POST takes the blocked gh with it`, { timeout: PROCESS_GROUP_KILL_GRACE_MS + 15_000 }, async () => {
    const gh = path.join(tmp, "gh");
    fs.writeFileSync(gh, `#!/bin/sh\ntrap "" TERM\necho $$ > "$PMK_TEST_GH_PID"\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
    const parent = spawn(
      process.execPath,
      ["--import", "tsx", path.join(__dirname, "fixtures", "gh-review-parent.ts"), gh, kind],
      { cwd: path.join(__dirname, ".."), stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, PMK_TEST_GH_PID: pidFile } },
    );
    spawned.push(parent.pid!);
    assert.ok(await waitFor(() => readPid(pidFile) !== undefined, 10_000), "gh started");
    const ghPid = readPid(pidFile)!;

    parent.kill("SIGKILL");

    assert.ok(
      await waitFor(() => !alive(ghPid), PROCESS_GROUP_KILL_GRACE_MS + 3_000),
      "the gh that ignored SIGTERM is gone once the grace period has passed",
    );
  });

  // The parent's own timer cannot fire while its event loop is stuck; the
  // leash's deadline still bounds the call.
  const DEADLINE_MS = 4_000;
  it("a leashed call past its deadline is stopped even while the caller hangs, and fails as timed out", { timeout: 25_000 }, async () => {
    const gh = path.join(tmp, "gh");
    fs.writeFileSync(gh, `#!/bin/sh\necho $$ > "$PMK_TEST_GH_PID"\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
    const call = execInGroup(gh, ["api"], { env: { ...process.env, PMK_TEST_GH_PID: pidFile }, timeoutMs: DEADLINE_MS, leashed: true });
    const settled = call.then(() => undefined, (err: unknown) => err);
    // The deadline runs from the spawn. gh must start well before it, and the
    // caller then blocks past it, so the deadline fires while nothing in the
    // caller can run.
    assert.ok(await waitFor(() => readPid(pidFile) !== undefined, DEADLINE_MS - 500), "gh started before the deadline");
    const ghPid = readPid(pidFile)!;

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, DEADLINE_MS + 2_000);

    assert.equal(alive(ghPid), false, "the deadline stopped gh before the caller's own timer could run");
    const err = await settled;
    assert.ok(err instanceof Error, "the call failed");
    assert.match(describeGhFailure(err), /timed out/);
  });
});

