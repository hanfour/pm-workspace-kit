// Loaded with --import before any test file, in every test process: HOME
// becomes a throwaway directory, so nothing a test saves as "the original
// HOME" can point back at the operator's real ~/.pmk. See test/safe-home.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.env.NODE_TEST_CONTEXT !== undefined) {
  process.env.HOME = mkdtempSync(join(tmpdir(), "pmk-test-home-"));
}
