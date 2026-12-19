// Spawned by test/safe-home.test.ts. Sets HOME the way the mode names, then only
// resolves paths: every fs write method is replaced by one that records the call
// and throws, so nothing is written even if the guard were missing.
import * as fs from "node:fs";

const WRITES = [
  "writeFileSync", "appendFileSync", "mkdirSync", "openSync", "renameSync", "rmSync", "unlinkSync",
  "copyFileSync", "symlinkSync", "linkSync", "writeFile", "appendFile", "mkdir", "open", "rename", "rm",
] as const;
const writes: string[] = [];
const mutableFs = fs as unknown as Record<string, unknown>;
for (const name of WRITES) {
  mutableFs[name] = () => {
    writes.push(name);
    throw new Error(`fs.${name} blocked in home-guard child`);
  };
}

const [mode, home] = process.argv.slice(2);
if (mode === "assign") Object.assign(process.env, { HOME: home });
if (mode === "delete") delete process.env["HOME"];

const attempt = (fn: () => string) => {
  try {
    return { value: fn() };
  } catch (err) {
    return { error: (err as Error).message };
  }
};

// Imported after HOME is set, so a module that read the home at load time would be caught too.
void (async () => {
  const { homeDir } = await import("../../src/home");
  const { knowledgeRoot } = await import("../../src/gateway/knowledge/atoms");
  process.stdout.write(
    JSON.stringify({ homeDir: attempt(homeDir), knowledgeRoot: attempt(knowledgeRoot), writes }),
  );
})();
