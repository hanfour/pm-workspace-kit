import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { readMraCodeSources } from "../../src/adapters/code-sources";

export function sourceWorkspace() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-code-sources-"));
  fs.mkdirSync(path.join(workspace, ".collab"));
  const registry = path.join(workspace, ".collab/repos.json");
  const repo = (name: string, files: Record<string, string>) => {
    const root = path.join(workspace, name);
    fs.mkdirSync(root);
    execFileSync("git", ["init", "-q", root]);
    for (const [relative, content] of Object.entries(files)) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    execFileSync("git", ["-C", root, "add", "."]);
    return root;
  };
  fs.writeFileSync(registry, JSON.stringify({ repos: [{ name: "example" }, { name: "other" }, { name: "old", archived: true }] }));
  const root = repo("example", { "app/query.ts": "const result = [current, ...candidates];\nreturn result;", "app/duplicate.rb": "example_duplicate = true" });
  repo("other", { "src/duplicate.rb": "other_duplicate = true", "app/other.ts": "const OTHER_PRIVATE_MARKER = true;" });
  repo("old", { "old.ts": "const ARCHIVED_PRIVATE_MARKER = true;" });
  const read = (report: string, selected = "example", signal?: AbortSignal) => readMraCodeSources({ workspace, repo: selected, report, signal });
  return { workspace, root, registry, read, cleanup: () => fs.rmSync(workspace, { recursive: true, force: true }) };
}

