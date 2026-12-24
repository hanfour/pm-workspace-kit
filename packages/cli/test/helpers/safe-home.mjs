// Loaded with --import before any test file, in every test process: HOME
// becomes a throwaway directory, so nothing a test saves as "the original
// HOME" can point back at the operator's real ~/.pmk. See test/safe-home.test.ts.
//
// The same directory holds the process's temp directory, and is removed when
// the process ends, so a test file that makes temp directories and forgets
// them leaves nothing behind. See test/safe-home-cleanup.test.ts.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.env.NODE_TEST_CONTEXT !== undefined) {
  const owned = mkdtempSync(join(tmpdir(), "pmk-test-"));
  const home = join(owned, "home");
  const temp = join(owned, "tmp");
  mkdirSync(home);
  mkdirSync(temp);
  process.env.HOME = home;
  // os.tmpdir() reads this on every call, and child processes inherit it.
  process.env.TMPDIR = temp;
  // HOME is not pointed anywhere else first: after this the process is over,
  // and a late write finds no directory rather than the operator's home.
  process.on("exit", () => {
    try {
      rmSync(owned, { recursive: true, force: true });
    } catch {
      // Left for the operating system's own temp cleanup.
    }
  });
}
