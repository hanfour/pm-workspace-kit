import { execFileSync, type ExecFileSyncOptions } from "node:child_process";

/**
 * The one place PMK runs a launchctl subcommand that changes launchd.
 *
 * launchd ignores $HOME, so an isolated test home does not isolate it: a test
 * that reaches the real deps (a stale signature that drops injected fakes, a
 * default parameter) acts on the operator's live service. On 2026-12-06 that
 * booted out the production gateway. Inside a `node --test` process every
 * subcommand but `print` is refused before anything runs.
 */
export function runLaunchctl(args: readonly string[], opts: ExecFileSyncOptions = { stdio: "ignore" }): void {
  const sub = args[0] ?? "";
  if (sub !== "print" && process.env.NODE_TEST_CONTEXT !== undefined) {
    throw new Error(`refused launchctl ${sub} inside a test process: inject a fake instead`);
  }
  execFileSync("launchctl", [...args], opts);
}
