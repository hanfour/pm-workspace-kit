import * as fs from "node:fs";
import * as path from "node:path";
import type { RestartOutcome, RestartResult } from "../service-control/execute";
import type { Observation } from "../service-control/observe";
import { RELEASE_INFO_FILE, currentEntry, pointLink, readLink, releaseDir, removeLink } from "./paths";

export interface ActivateDeps {
  observe: () => Observation;
  /** `pmk gateway restart` without the lock: activate already holds it. */
  restart: () => Promise<RestartResult>;
  /** The entry point the plist on disk runs; read only when launchd has not loaded the job. */
  plistEntry: () => string | undefined;
}

export type ActivateOutcome = "activated" | "already-current" | "links-only" | "refused" | "rolled-back" | "failed";

export interface ActivateResult {
  outcome: ActivateOutcome;
  release: string;
  previous?: string;
  message: string;
}

/** restart outcomes that changed nothing. */
const REFUSALS: ReadonlySet<RestartOutcome> = new Set(["unknown", "foreign-job", "stopping", "standalone-running", "stale-definition", "changed"]);

type Runs = "current" | "other" | "undetermined";

/**
 * Whether launchd would run releases/current. The loaded Job's arguments
 * decide, not the plist on disk, which can differ until a reload. With no
 * job loaded, the plist on disk decides. An unknown or foreign job is left
 * to restart, which refuses it.
 */
function runsCurrent(o: Observation, root: string, plistEntry: () => string | undefined): Runs {
  const entry = currentEntry(root);
  if (o.job.kind === "loaded") {
    if (o.job.owner === "foreign") return "undetermined";
    return o.job.args[1] === entry ? "current" : "other";
  }
  if (o.job.kind === "unknown") return "undetermined";
  if (o.plist === "none") return "other";
  return plistEntry() === entry ? "current" : "other";
}

function readyRelease(o: Observation): string | undefined {
  return o.proc.kind === "gateway" && o.proc.phase === "ready" ? o.proc.release : undefined;
}

function restartLines(r: RestartResult): string {
  return r.lines.join(" ");
}

interface Flip {
  root: string;
  name: string;
  oldCurrent: string | undefined;
  oldPrevious: string | undefined;
}

/**
 * Restores the links only if they still name what this activate wrote. With
 * no current before, that is removing the current link it created.
 */
function restoreLinks(f: Flip): boolean {
  if (readLink(f.root, "current") !== f.name) return false;
  if (f.oldCurrent === undefined) {
    removeLink(f.root, "current");
    return true;
  }
  if (readLink(f.root, "previous") !== f.oldCurrent) return false;
  pointLink(f.root, "current", f.oldCurrent);
  if (f.oldPrevious) pointLink(f.root, "previous", f.oldPrevious);
  else removeLink(f.root, "previous");
  return true;
}

/** A restart that threw may have changed the service before it did: it is a failed restart, not a refusal. */
async function restartOrFailed(d: ActivateDeps): Promise<RestartResult> {
  try {
    return await d.restart();
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { outcome: "failed", exitCode: 1, lines: [`the restart stopped with an error (${text}) and may have changed the service.`] };
  }
}

export async function activateRelease(
  a: { root: string; name: string },
  d: ActivateDeps,
): Promise<ActivateResult> {
  if (!fs.existsSync(path.join(releaseDir(a.root, a.name), RELEASE_INFO_FILE))) {
    throw new Error(`release ${a.name} is not built`);
  }
  const oldCurrent = readLink(a.root, "current");
  const oldPrevious = readLink(a.root, "previous");
  const before = d.observe();
  const flipped = oldCurrent !== a.name;
  if (!flipped && readyRelease(before) === a.name) {
    return { outcome: "already-current", release: a.name, message: `${a.name} is already current and running; not restarted.` };
  }

  if (flipped) {
    if (oldCurrent) pointLink(a.root, "previous", oldCurrent);
    pointLink(a.root, "current", a.name);
  }
  const previous = flipped ? oldCurrent : oldPrevious;
  if (runsCurrent(before, a.root, d.plistEntry) === "other") {
    return {
      outcome: "links-only",
      release: a.name,
      previous,
      message:
        `current → ${a.name}. The LaunchAgent does not run releases/current, so the service was NOT restarted.\n` +
        `Migrate once: ${path.join(a.root, "current", "packages", "cli", "dist", "index.js")} gateway install-service --force, then reload the LaunchAgent as it prints (restart and activate keep the definition launchd loaded).`,
    };
  }

  const attempt = await restartOrFailed(d);
  const f: Flip = { root: a.root, name: a.name, oldCurrent, oldPrevious };
  if (REFUSALS.has(attempt.outcome)) {
    const restored = flipped && restoreLinks(f);
    return {
      outcome: "refused",
      release: a.name,
      previous,
      message: `${a.name} was not activated: ${restartLines(attempt)} ${restored ? (oldCurrent ? `current → ${oldCurrent} again; ` : "removed the current link it created; ") : ""}the service was not changed.`,
    };
  }
  if (attempt.outcome === "restarted" && attempt.ready?.release === a.name) {
    return { outcome: "activated", release: a.name, previous, message: `activated ${a.name}.` };
  }
  const failure = attempt.outcome === "restarted"
    ? `restarted, but the new process reports ${attempt.ready?.release ?? "no release"}, not ${a.name}`
    : restartLines(attempt);
  if (!flipped) {
    return {
      outcome: "failed",
      release: a.name,
      message: `${a.name} is current but did not start: ${failure} The links were not changed by this activate; see ~/.pmk/logs/gateway.err.log.`,
    };
  }
  return recoverRelease(f, d, failure);
}

async function recoverRelease(f: Flip, d: ActivateDeps, failure: string): Promise<ActivateResult> {
  if (!f.oldCurrent) {
    return {
      outcome: "failed",
      release: f.name,
      message: `${f.name}: ${failure} There is no previous release to roll back to; see ~/.pmk/logs/gateway.err.log.`,
    };
  }
  const restored = restoreLinks(f);
  const links = restored ? `current → ${f.oldCurrent} again.` : "the links had changed since this activate wrote them, so they were left as they are.";
  if (readyRelease(d.observe()) === f.oldCurrent) {
    return {
      outcome: "rolled-back",
      release: f.name,
      previous: f.oldCurrent,
      message: `${f.name}: ${failure} ${links} ${f.oldCurrent} is still running and ready; not restarted.`,
    };
  }
  const recovered = await restartOrFailed(d);
  if (recovered.outcome === "restarted" && recovered.ready?.release === f.oldCurrent) {
    return { outcome: "rolled-back", release: f.name, previous: f.oldCurrent, message: `${f.name}: ${failure} ${links} rolled back to ${f.oldCurrent}.` };
  }
  return {
    outcome: "failed",
    release: f.name,
    previous: f.oldCurrent,
    message: `${f.name}: ${failure} ${links} Recovery of ${f.oldCurrent}: ${restartLines(recovered)} See ~/.pmk/logs/gateway.err.log.`,
  };
}

export async function rollbackRelease(root: string, d: ActivateDeps): Promise<ActivateResult> {
  const previous = readLink(root, "previous");
  if (!previous) throw new Error("no previous release to roll back to");
  return activateRelease({ root, name: previous }, d);
}
