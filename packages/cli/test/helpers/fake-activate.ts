import type { ActivateDeps } from "../../src/gateway/deploy/activate";
import { currentEntry, readLink } from "../../src/gateway/deploy/paths";
import type { RestartResult } from "../../src/gateway/service-control/execute";
import type { GatewayProc, Job, Observation } from "../../src/gateway/service-control/observe";

const PLIST = "/home/x/Library/LaunchAgents/com.pmk.gateway.plist";

/** What one restart does: start the release `current` names, fail and keep or lose the old process, or refuse. */
export type Step = "ready" | "ready-other-release" | "not-ready-old-kept" | "not-ready-down" | "throws" | "unknown" | "foreign-job" | "stopping" | "standalone-running" | "stale-definition" | "changed";

export type Where = "loaded-current" | "loaded-other" | "loaded-foreign" | "job-unknown" | "plist-current" | "plist-other" | "no-plist";

/**
 * A gateway service as activate sees it. A restart that succeeds starts the
 * release the `current` link names at that moment.
 */
export function fakeService(root: string, steps: Step[], o: { where?: Where; running?: string } = {}) {
  const where = o.where ?? "loaded-current";
  let pid = 100;
  let running: GatewayProc | undefined = o.running === undefined
    ? undefined
    : { kind: "gateway", pid, startedAt: 1, psStartMs: 1, phase: "ready", supervised: "launchd", release: o.running };
  const restarts: string[] = [];
  const job = (): Job => {
    const args = (entry: string) => ["/usr/bin/node", entry, "gateway", "start"];
    switch (where) {
      case "loaded-current": return { kind: "loaded", owner: "ours", path: PLIST, args: args(currentEntry(root)), pid };
      case "loaded-other": return { kind: "loaded", owner: "ours", path: PLIST, args: args("/repo/packages/cli/dist/index.js"), pid };
      case "loaded-foreign": return { kind: "loaded", owner: "foreign", path: "/other.plist", args: args(currentEntry(root)), pid };
      case "job-unknown": return { kind: "unknown", reason: "print timed out" };
      default: return { kind: "absent" };
    }
  };
  const deps: ActivateDeps = {
    observe: (): Observation => ({ job: job(), proc: running ?? { kind: "none" }, plist: where === "no-plist" ? "none" : "ours" }),
    plistEntry: () => (where === "plist-current" ? currentEntry(root) : where === "plist-other" ? "/repo/packages/cli/dist/index.js" : undefined),
    restart: async (): Promise<RestartResult> => {
      const step = steps[restarts.length] ?? "not-ready-down";
      restarts.push(readLink(root, "current") ?? "");
      if (step === "ready" || step === "ready-other-release") {
        pid += 1;
        const release = step === "ready" ? readLink(root, "current") : "9.9.9-0000000";
        running = { kind: "gateway", pid, startedAt: 2, psStartMs: 2, phase: "ready", supervised: "launchd", release };
        return { outcome: "restarted", exitCode: 0, lines: ["restarted"], ready: running };
      }
      if (step === "not-ready-old-kept") return { outcome: "not-ready", exitCode: 1, lines: ["kickstart failed; old process still running and ready"] };
      if (step === "throws") {
        running = undefined;
        throw new Error("launchctl kickstart: spawnSync EAGAIN");
      }
      if (step === "not-ready-down") {
        running = undefined;
        return { outcome: "not-ready", exitCode: 1, lines: ["no new gateway reported ready"] };
      }
      return { outcome: step, exitCode: 1, lines: [`refused: ${step}`] };
    },
  };
  return { deps, restarts };
}

