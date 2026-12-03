import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import * as path from "node:path";

export interface CodeSourceResult {
  content: string;
  coverage: { references: number; loaded: number; unavailable: number; omitted: number };
  repo?: string;
}

const SOURCE = /\.(?:rb|js|jsx|ts|tsx|vue|erb|jbuilder|sql|prisma|py|go|rs|java|kt|swift|cs|php)$/i;
const SENSITIVE = /(?:^|\/)(?:\.[^/]+|node_modules|vendor|dist|build|coverage|credentials?|secrets?|fixtures?|testdata)(?:[./_-]|\/|$)|(?:^|\/)(?:database|settings|config)(?:\.[^/]+)?$|(?:credential|secret|private[_-]?key|token|password)/i;
const MAX_BUNDLE = 25_000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function trackedFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", root, "ls-files", "-z", "--cached"], {
      timeout: 1500, maxBuffer: 2_000_000, signal, encoding: "utf8",
    }, (error, stdout) => error ? reject(error) : resolve(stdout.split("\0").filter(Boolean)));
  });
}

/** Report citations locate files; only registered, tracked local source becomes evidence. */
export async function readMraCodeSources(args: {
  workspace: string; repo: string; report: string; signal?: AbortSignal;
}): Promise<CodeSourceResult> {
  args.signal?.throwIfAborted();
  const workspace = await realpath(args.workspace);
  const registry = await realpath(path.join(workspace, ".collab/repos.json"));
  if (!within(workspace, registry)) throw new Error("registry outside workspace");
  const registryStat = await open(registry, "r");
  let manifest: unknown;
  try {
    if ((await registryStat.stat()).size > 100_000) throw new Error("registry limit");
    manifest = JSON.parse(await registryStat.readFile({ encoding: "utf8", signal: args.signal }));
  } finally { await registryStat.close(); }
  if (!manifest || typeof manifest !== "object" || !Array.isArray((manifest as { repos?: unknown }).repos)) throw new Error("invalid registry");
  const names = [...new Set((manifest as { repos: unknown[] }).repos.flatMap((r) => {
    if (!r || typeof r !== "object") return [];
    const entry = r as { name?: unknown; archived?: unknown };
    return typeof entry.name === "string" && NAME.test(entry.name) && entry.archived !== true ? [entry.name] : [];
  }))];
  if (args.repo !== "--all" && !names.includes(args.repo)) throw new Error("unregistered or archived repository");
  const selected = args.repo === "--all" ? names : [args.repo];
  if (selected.length > 100 || args.report.length > 60_000) throw new Error("source input limit");
  const files: Array<{ repo: string; relative: string; root: string }> = [];
  for (const name of selected) {
    args.signal?.throwIfAborted();
    let root: string;
    try { root = await realpath(path.join(workspace, name)); } catch { continue; }
    if (!within(workspace, root)) continue;
    let tracked: string[];
    try { tracked = await trackedFiles(root, args.signal); } catch (error) {
      args.signal?.throwIfAborted();
      if (args.repo !== "--all") throw error;
      continue;
    }
    for (const relative of tracked) {
      if (SOURCE.test(relative) && !SENSITIVE.test(relative) && within(root, path.resolve(root, relative))) files.push({ repo: name, relative, root });
    }
  }
  const references = [...args.report.matchAll(/(?<![\w/.\-])([\w./-]+\.(?:rb|js|jsx|ts|tsx|vue|erb|jbuilder|sql|prisma|py|go|rs|java|kt|swift|cs|php))(?::(?:L)?(\d+)(?:-(?:L)?(\d+))?|#L(\d+)(?:-L?(\d+))?)?/gi)];
  const unique = [...new Map(references.map((m) => [m[0], m])).values()];
  const coverage = { references: unique.length, loaded: 0, unavailable: 0, omitted: 0 };
  const parts: string[] = [];
  const usedFiles = new Set<string>();
  let size = 0;
  for (const [index, match] of unique.entries()) {
    args.signal?.throwIfAborted();
    if (index >= 32) { coverage.omitted++; continue; }
    const citation = match[1];
    if (path.isAbsolute(citation) || citation.split("/").some((p) => p === ".." || p === ".")) { coverage.unavailable++; continue; }
    const candidates = files.filter((f) => `${f.repo}/${f.relative}` === citation || f.relative === citation ||
      (!citation.includes("/") && path.basename(f.relative) === citation));
    if (candidates.length !== 1) { coverage.unavailable++; continue; }
    const file = candidates[0];
    const key = `${file.repo}/${file.relative}`;
    if (!usedFiles.has(key) && usedFiles.size >= 12) { coverage.omitted++; continue; }
    try {
      const lexical = path.resolve(file.root, file.relative);
      const canonical = await realpath(lexical);
      if (!within(file.root, canonical) || canonical !== lexical) throw new Error("symlink source");
      const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let bytes: Buffer;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 256_000) throw new Error("source file limit");
        bytes = await handle.readFile({ signal: args.signal });
      } finally { await handle.close(); }
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (content.includes("\0") || /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:AKIA[A-Z0-9]{16}|sk-ant-[\w-]{20,}|xox[baprs]-[\w-]{10,})/.test(content)) throw new Error("sensitive source");
      const lines = content.split("\n");
      const start = Number(match[2] ?? match[4] ?? 0);
      const end = Number(match[3] ?? match[5] ?? start);
      if (((match[2] || match[4]) && start < 1) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > lines.length) throw new Error("invalid source range");
      if ((!start && content.length > 8000) || (start && end - start >= 160)) { coverage.omitted++; continue; }
      const first = start ? Math.max(1, start - 40) : 1;
      const last = start ? Math.min(lines.length, end + 40) : lines.length;
      const excerpt = lines.slice(first - 1, last).join("\n");
      const block = `${key}:${first}-${last}; fileSha256=${createHash("sha256").update(bytes).digest("hex")}; exact declared-range text, partial workflow coverage\n${excerpt}\n`;
      if (size + block.length > MAX_BUNDLE) { coverage.omitted++; continue; }
      parts.push(block); size += block.length; usedFiles.add(key); coverage.loaded++;
    } catch {
      args.signal?.throwIfAborted();
      coverage.unavailable++;
    }
  }
  return { content: parts.join("\n"), coverage, repo: args.repo };
}
