// How a review run's claim follows what may be on GitHub: a stop, a crash, a
// failed child or a takeover never costs a review and never duplicates one.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { FakeWebClient } from "./harness/slack-fakes";
import { ReviewCoordinator, type ReviewGateway } from "../src/gateway/slack/review";
import { runMraAnalyze } from "../src/adapters/mra";
import { PROCESS_GROUP_KILL_GRACE_MS } from "../src/adapters/process-group";
import { readReviewClaimState } from "../src/gateway/review-claim";

// Never the operator's home: see review-coordinator.test.ts.
const SAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = SAFE_HOME;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-lifecycle-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = SAFE_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const REF = { owner: "acme", repo: "widgets", pr: 7, headSha: "a".repeat(40) };
const TRIGGER = { channelId: "C1", threadTs: "1.1", userId: "U1", text: ":cr: <https://github.com/acme/widgets/pull/7|#7>" };

function gw(over: Partial<ReviewGateway> = {}): ReviewGateway {
  return {
    resolveProjectByRemote: () => "widgets",
    resolveRepoSlug: async () => "acme/widgets",
    listPrDiscussion: async () => [],
    getPrHead: async () => ({ sha: REF.headSha, baseRef: "main" }),
    repoVisibility: async () => "private",
    getAuthUser: async () => "review-bot",
    findOwnReviewOnCommit: async () => null,
    ensureReviewWorkspaceMeta: () => {},
    prepareReviewClone: async () => ({ ok: true, cloneDir: path.join(tmp, "widgets"), baseRef: "main" }),
    runMraReview: async () => ({ ok: true, status: "COMMENTED", commentCount: 0, stdout: "", stderr: "" }),
    runMraAnalyze: async () => ({ ok: true, stdout: "", stderr: "" }),
    readMraPkbStatus: async () => ({ state: "fresh", reason: "r" }),
    ...over,
  } as unknown as ReviewGateway;
}

function coord(gateway: ReviewGateway, review: Record<string, unknown> = {}): ReviewCoordinator {
  const config = {
    version: 1 as const, admins: ["U1"], blocklist: [], audience: {} as never,
    escalation: {} as never, slack: {}, mraWorkspace: path.join(tmp, "ws"),
    review: { enabled: true, approval: { enabled: false }, ...review },
  } as never;
  return new ReviewCoordinator({ web: new FakeWebClient() as never, config, onLog: () => {}, gateway, sleep: async () => {} });
}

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

describe("a stopped review settles only after everything it started is gone", () => {
  let pidFile: string;
  let oldPath: string | undefined;

  beforeEach(() => {
    oldPath = process.env.PATH;
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    pidFile = path.join(tmp, "grandchild.pid");
    // mra exits on SIGTERM; its grandchild ignores SIGTERM and holds none of
    // mra's pipes, so nothing the gateway reads tells it the grandchild lives.
    fs.writeFileSync(
      path.join(bin, "mra"),
      `#!/bin/sh\nsh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 60' </dev/null >/dev/null 2>&1 &\nwait\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
    } catch {
      /* never started */
    }
  });

  it("the claim stays held and the drain waits until the grandchild is gone", { timeout: PROCESS_GROUP_KILL_GRACE_MS + 15_000 }, async () => {
    const c = coord(gw({
      runMraReview: ((args: { signal?: AbortSignal }) =>
        runMraAnalyze({ project: "widgets", cwd: tmp, signal: args.signal })) as never,
    }));
    const run = c.fromMessage(TRIGGER);
    assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", 10_000), "grandchild started");
    const grandchild = Number(fs.readFileSync(pidFile, "utf8").trim());

    let drained = false;
    c.drainOnShutdown(() => {});
    const drain = Promise.all([run, c.whenRunsSettle()]).then(() => (drained = true));

    const heldWhileAlive: string[] = [];
    while (alive(grandchild)) {
      if (drained) assert.fail("the drain finished while the grandchild was still running");
      heldWhileAlive.push(readReviewClaimState(REF).kind);
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(heldWhileAlive.length > 0);
    assert.ok(heldWhileAlive.every((k) => k === "running"), `claim while the grandchild ran: ${[...new Set(heldWhileAlive)].join(",")}`);
    await drain;
    assert.equal(readReviewClaimState(REF).kind, "none", "released once the group is gone and GitHub holds nothing");
  });
});
