import { it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import matter from "gray-matter";
import { preparePrd, savePrd, PrdError } from "../src/prd";

const response = (title = "需求規劃") => `=== PRD ===\n---\ndoc_id: PRD-YYYY-NNNN\ntitle: ${title}\nstatus: Draft\n---\n# 需求\n\n正文中的 doc_id: keep-this-value 必須保留。\n=== END ===`;
function fixture(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-prd-service-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function code(expected: string) { return (error: unknown) => error instanceof PrdError && error.code === expected; }

it("prepares distinct interview and draft instructions without a provider", () => {
  assert.match(preparePrd("interview").systemPrompt, /requirement-intake/);
  assert.match(preparePrd("draft").systemPrompt, /draft the PRD now/);
});

it("stamps only frontmatter and retries the same operation without a second file", (t) => {
  const root = fixture(t);
  const input = { operationId: "conversation:message", response: response() };
  const saved = savePrd({ workspace: root }, input);
  assert.equal(matter(saved.content).data.doc_id, saved.docId);
  assert.ok(saved.content.includes("正文中的 doc_id: keep-this-value"));
  assert.equal(fs.readFileSync(saved.path, "utf8"), saved.content);
  assert.deepEqual(savePrd({ workspace: root }, input), saved);
  assert.equal(fs.readdirSync(path.dirname(saved.path)).filter((name) => name.endsWith(".md")).length, 1);
  assert.throws(() => savePrd({ workspace: root }, { ...input, response: response("不同需求") }), code("OPERATION_CONFLICT"));
  fs.writeFileSync(saved.path, "user's later edit");
  assert.throws(() => savePrd({ workspace: root }, input), code("DOCUMENT_CHANGED"));
  assert.equal(fs.readFileSync(saved.path, "utf8"), "user's later edit");
});

it("keeps same-title operations distinct and scans only real document frontmatter", (t) => {
  const root = fixture(t);
  const docs = path.join(root, "docs/prds");
  fs.mkdirSync(path.join(docs, "subdirectory"), { recursive: true });
  fs.writeFileSync(path.join(docs, "existing.md"), "---\ndoc_id: PRD-2026-0007\n---\n");
  fs.writeFileSync(path.join(docs, "notes.md"), "# Notes\ndoc_id: PRD-2026-9999\n");
  fs.symlinkSync(path.join(docs, "existing.md"), path.join(docs, "linked.md"));
  const now = () => new Date("2026-10-22T00:00:00Z");
  const first = savePrd({ workspace: root }, { operationId: "first", response: response() }, { now });
  const second = savePrd({ workspace: root }, { operationId: "second", response: response() }, { now });
  assert.equal(first.docId, "PRD-2026-0008");
  assert.equal(second.docId, "PRD-2026-0009");
  assert.notEqual(first.path, second.path);
  assert.equal(fs.readFileSync(first.path, "utf8"), first.content);
  assert.equal(fs.readFileSync(second.path, "utf8"), second.content);
});

it("preserves both documents when different titles produce the same slug", (t) => {
  const root = fixture(t);
  const now = () => new Date("2026-10-22T00:00:00Z");
  const first = savePrd({ workspace: root }, { operationId: "collision-first", response: response("Same title!") }, { now });
  const second = savePrd({ workspace: root }, { operationId: "collision-second", response: response("Same title?") }, { now });
  assert.notEqual(first.path, second.path);
  assert.equal(fs.readFileSync(first.path, "utf8"), first.content);
  assert.equal(fs.readFileSync(second.path, "utf8"), second.content);
  assert.equal(matter(first.content).data.title, "Same title!");
  assert.equal(matter(second.content).data.title, "Same title?");
});

it("rejects partial/malformed drafts before allocating any file", (t) => {
  const root = fixture(t);
  for (const invalid of [
    "missing markers", "=== END ===\n=== PRD ===", response() + "\n=== END ===",
    response().replace("title: 需求規劃", "title: 需求規劃\ntitle: duplicate"),
    response().replace("title: 需求規劃", "title: [array]"),
    response().replace("---\ndoc_id", "---javascript\ndoc_id"),
    response().replace("status: Draft", "status: Draft\nconstructor: unsafe"),
  ]) assert.throws(() => savePrd({ workspace: root }, { operationId: "invalid", response: invalid }), PrdError);
  assert.deepEqual(fs.readdirSync(root), []);
});

it("rejects directory and document symlinks without touching the outside target", (t) => {
  const root = fixture(t);
  const outside = fixture(t);
  fs.symlinkSync(outside, path.join(root, "docs"));
  assert.throws(() => savePrd({ workspace: root }, { operationId: "escape", response: response() }), code("UNSAFE_PATH"));
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(path.join(root, "docs"));
  const input = { operationId: "saved", response: response() };
  const saved = savePrd({ workspace: root }, input);
  const target = path.join(outside, "original.md");
  fs.writeFileSync(target, "outside original");
  fs.unlinkSync(saved.path);
  fs.symlinkSync(target, saved.path);
  assert.throws(() => savePrd({ workspace: root }, input), code("UNSAFE_PATH"));
  assert.equal(fs.readFileSync(target, "utf8"), "outside original");
});

function processCall(root: string, input: object, checkpoint?: string): Promise<{ code: number | null; stdout: string }> {
  const script = checkpoint
    ? `const {savePrd}=require(${JSON.stringify(path.join(__dirname, "../src/prd/index.ts"))});savePrd({workspace:process.argv[1]},JSON.parse(process.argv[2]),{checkpoint:phase=>{if(phase===process.argv[3])process.exit(57)}});`
    : undefined;
  const args = ["--import", require.resolve("tsx"), ...(script
    ? ["--eval", script, root, JSON.stringify(input), checkpoint!]
    : [path.join(__dirname, "../src/prd/bridge.ts"), "--workspace", root])];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: "pipe" });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("PRD fixture timed out")); }, 15_000);
    child.once("error", reject);
    child.stdout.on("data", (data) => { stdout += String(data); });
    child.stderr.on("data", (data) => { stderr += String(data); });
    child.stdin.end(script ? undefined : JSON.stringify({ version: 1, action: "save", ...input }));
    child.once("close", (exit) => { clearTimeout(timer); exit === 0 || exit === 57 ? resolve({ code: exit, stdout }) : reject(new Error(stderr || stdout)); });
  });
}

it("concurrent processes get unique IDs and identical operations converge", async (t) => {
  const root = fixture(t);
  const results = await Promise.all(Array.from({ length: 4 }, (_, i) => processCall(root, { operationId: `different-${i}`, response: response() })));
  const saved = results.map((r) => JSON.parse(r.stdout).result);
  assert.equal(new Set(saved.map((r) => r.docId)).size, 4);
  const repeated = await Promise.all(Array.from({ length: 3 }, () => processCall(root, { operationId: "same", response: response() })));
  assert.equal(new Set(repeated.map((r) => JSON.parse(r.stdout).result.path)).size, 1);
  assert.equal(fs.readdirSync(path.join(root, "docs/prds")).filter((name) => name.endsWith(".md")).length, 5);
});

for (const checkpoint of ["prepared", "published", "committed"]) it(`recovers after process exit at ${checkpoint} without a second document`, async (t) => {
  const root = fixture(t);
  const input = { operationId: "crashed", response: response() };
  assert.equal((await processCall(root, input, checkpoint)).code, 57);
  const retried = await processCall(root, input);
  const doc = JSON.parse(retried.stdout).result;
  assert.equal(fs.readFileSync(doc.path, "utf8"), doc.content);
  assert.equal(fs.readdirSync(path.join(root, "docs/prds")).filter((name) => name.endsWith(".md")).length, 1);
});
