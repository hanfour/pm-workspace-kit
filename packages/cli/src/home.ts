import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function resolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The home directory every PMK path under it is built from. Outside tests it
 * is os.homedir(). Inside a `node --test` process it refuses the account's real
 * home: a test that left HOME pointing there (restored, deleted, or set by any
 * other route) fails here, before a path into the operator's ~/.pmk exists.
 */
export function homeDir(): string {
  const home = os.homedir();
  if (process.env.NODE_TEST_CONTEXT !== undefined && resolved(home) === resolved(os.userInfo().homedir)) {
    throw new Error(
      `home guard (src/home.ts): refused the real home directory ${home} inside a test process; point HOME at a throwaway directory`,
    );
  }
  return home;
}
