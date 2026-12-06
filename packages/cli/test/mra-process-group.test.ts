import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runMraAnalyze } from "../src/adapters/mra";
import { PROCESS_GROUP_KILL_GRACE_MS } from "../src/adapters/process-group";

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

describe("aborting an mra child stops its whole process group", () => {
  let tmp: string;
  let pidFile: string;
  let oldEnv: Record<string, string | undefined>;

  beforeEach(() => {
    oldEnv = {
      PATH: process.env.PATH,
      PMK_SKIP_MRA_PROBE: process.env.PMK_SKIP_MRA_PROBE,
      MRA_TEST_GRANDCHILD_PID: process.env.MRA_TEST_GRANDCHILD_PID,
    };
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-mra-pgroup-"));
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    pidFile = path.join(tmp, "grandchild.pid");
    // The grandchild ignores SIGTERM and keeps the child's stdout open, so the
    // run cannot settle until something stronger than SIGTERM reaches it.
    fs.writeFileSync(
      path.join(bin, "mra"),
      "#!/bin/sh\nsh -c 'trap \"\" TERM; echo $$ > \"$MRA_TEST_GRANDCHILD_PID\"; exec sleep 60' &\nwait\n",
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${oldEnv.PATH ?? ""}`;
    process.env.MRA_TEST_GRANDCHILD_PID = pidFile;
    delete process.env.PMK_SKIP_MRA_PROBE;
  });

  afterEach(() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
    } catch {
      /* the grandchild never started */
    }
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("settles within the grace period and leaves no grandchild behind", { timeout: PROCESS_GROUP_KILL_GRACE_MS + 10_000 }, async () => {
    const controller = new AbortController();
    const run = runMraAnalyze({ project: "example-ui", cwd: tmp, signal: controller.signal });
    assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", 5_000), "grandchild started");
    const grandchild = Number(fs.readFileSync(pidFile, "utf8").trim());

    const t0 = Date.now();
    controller.abort();
    const result = await run;
    const elapsed = Date.now() - t0;

    assert.equal(result.ok, false);
    assert.equal(result.reason, "aborted (gateway shutdown)");
    assert.ok(elapsed < PROCESS_GROUP_KILL_GRACE_MS + 3_000, `settled after ${elapsed} ms`);
    assert.ok(await waitFor(() => !alive(grandchild), 2_000), "grandchild that ignored SIGTERM is gone");
  });
});
