import { execFileSync, type ExecFileSyncOptions } from "node:child_process";

/**
 * launchd ignores $HOME, so an isolated test home does not isolate it: a test
 * that reaches the real deps (a stale signature that drops injected fakes, a
 * default parameter) acts on the operator's live service and process. On
 * 2026-12-06 that booted out the production gateway. Inside a `node --test`
 * process these actions are refused before anything runs.
 */
export function refuseInsideTests(action: string): void {
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    throw new Error(`refused ${action} inside a test process: inject a fake instead`);
  }
}

/** The one place PMK runs a launchctl subcommand; only `print` runs inside tests. */
export function runLaunchctl(args: readonly string[], opts: ExecFileSyncOptions = { stdio: "ignore" }): void {
  const sub = args[0] ?? "";
  if (sub !== "print") refuseInsideTests(`launchctl ${sub}`);
  execFileSync("launchctl", [...args], opts);
}
