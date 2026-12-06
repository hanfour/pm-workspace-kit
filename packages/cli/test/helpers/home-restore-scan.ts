import * as fs from "node:fs";
import * as path from "node:path";

export interface HomeRestoreFinding {
  file: string;
  line: number;
  rule: "restores-saved-home" | "deletes-home" | "reassigns-env" | "reads-account-home";
  text: string;
}

const IDENT = String.raw`[A-Za-z_$][\w$]*`;
const SAVE_HOME = new RegExp(String.raw`(${IDENT})\s*=(?!=)\s*process\.env\.HOME\b(?!\s*=[^=])`, "g");
const SAVE_HOME_DESTRUCTURED = new RegExp(String.raw`\{([^}]*)\}\s*=(?!=)\s*process\.env\b(?!\.)`, "g");
const DELETE_HOME = /delete\s+process\.env\.HOME\b/;
const REASSIGN_ENV = /process\.env\s*=(?!=)/;
const ACCOUNT_HOME = /\buserInfo\s*\(/;

function savedHomeNames(source: string): Set<string> {
  const names = new Set<string>();
  for (const m of source.matchAll(SAVE_HOME)) names.add(m[1]);
  for (const m of source.matchAll(SAVE_HOME_DESTRUCTURED)) {
    for (const part of m[1].split(",")) {
      const [key, alias] = part.split(":").map((s) => s.trim());
      if (key === "HOME") names.add(alias || key);
    }
  }
  return names;
}

/**
 * Lines in `source` that could point HOME back at the operator's home: a value
 * read from process.env.HOME and later assigned back, a deleted HOME (which
 * makes os.homedir() fall back to the account's home), a replaced process.env,
 * or a call that asks the OS for the account's home directory.
 *
 * An early signal only, not the guarantee: it misses aliases of process.env,
 * Object.assign, bracket keys and dynamic keys. The guarantee is homeDir() in
 * src/home.ts, which refuses the real home inside any test process.
 */
export function scanHomeRestores(file: string, source: string): HomeRestoreFinding[] {
  const saved = [...savedHomeNames(source)];
  const restore = saved.length === 0
    ? null
    : new RegExp(String.raw`process\.env\.HOME\s*=(?!=)\s*(?:${saved.join("|").replace(/\$/g, "\\$")})\b`);
  const findings: HomeRestoreFinding[] = [];
  source.split("\n").forEach((text, i) => {
    const at = (rule: HomeRestoreFinding["rule"]) => findings.push({ file, line: i + 1, rule, text: text.trim() });
    if (restore?.test(text)) at("restores-saved-home");
    if (DELETE_HOME.test(text)) at("deletes-home");
    if (REASSIGN_ENV.test(text)) at("reassigns-env");
    if (ACCOUNT_HOME.test(text)) at("reads-account-home");
  });
  return findings;
}

export function listSourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : listSourceFiles(full);
    return /\.(?:[cm]?[jt]s)$/.test(entry.name) ? [full] : [];
  });
}

export function scanTree(root: string, exclude: ReadonlySet<string>): HomeRestoreFinding[] {
  return listSourceFiles(root)
    .filter((file) => !exclude.has(path.resolve(file)))
    .flatMap((file) => scanHomeRestores(path.relative(root, file), fs.readFileSync(file, "utf8")));
}
