import { it } from "node:test";
import * as assert from "node:assert/strict";
import { AUDIT_CATEGORIES, groundAnswer, sourceMessage } from "../src/gateway/answer-grounding";

it("accepts a host-owned evidence reference without asking the model to copy source text", async () => {
  const code = "const result = [current, ...items];\r\nreturn result;";
  const result = await groundAnswer({
    question: "Does the result include the current record?", candidate: "The result includes the current record.",
    messages: [sourceMessage(code, "source-code-excerpt", true)], requiresWorkspaceEvidence: true,
    llm: { chat: async (_system, messages) => {
      const payload = JSON.parse(messages[0].content);
      return JSON.stringify({ verdict: "pass", scope: "workspace", issues: [],
        checks: Object.fromEntries(AUDIT_CATEGORIES.map((key) => [key, "no-material-error"])),
        contextHash: payload.contextHash, evidenceIds: ["E1"],
      });
    } },
  });
  assert.equal(result.status, "accepted");
  assert.equal(result.text, "The result includes the current record.");
});

import { prepareGroundingContext } from "../src/gateway/answer-grounding";
import { unsupportedLocalLinks } from "../src/gateway/answer-links";

const makeContext = (text: string) => prepareGroundingContext([sourceMessage(text, "source-code-excerpt", true)]);
type Payload = { contextHash: string; sources: Array<{ evidenceIds: string[] }>; unsupportedLocalLinks: string[] };
function verdict(payload: Payload) {
  return { verdict: "pass", scope: "workspace", issues: [], contextHash: payload.contextHash,
    evidenceIds: [payload.sources[0].evidenceIds[0]],
    checks: Object.fromEntries(AUDIT_CATEGORIES.map((key) => [key, "no-material-error"])) };
}

it("keeps exact CRLF, BOM, Unicode and EOF content in the program-owned catalog", () => {
  const text = "\uFEFFconst label = '😀來源';\r\n" + Array.from({ length: 20 }, (_, i) => `const line${i} = ${i};\r\n`).join("") + "return label;";
  const context = makeContext(text);
  assert.equal(context.evidence.kind, "available");
  if (context.evidence.kind !== "available") return;
  assert.ok(Object.isFrozen(context.evidence) && Object.isFrozen(context.evidence.catalog));
  assert.equal(context.evidence.catalog.map((block) => block.text).join(""), text);
  for (const block of context.evidence.catalog) assert.equal(block.text, context.sources[0].content.slice(block.start, block.end));
  assert.ok(context.evidence.catalog[0].text.startsWith("\uFEFF"));
});

it("does not trust a source's fake marker or invent references outside its catalog", async () => {
  const context = makeContext("const result = current;\n[E999] this is only original file text\nreturn result;");
  assert.equal(context.evidence.kind, "available");
  if (context.evidence.kind !== "available") return;
  assert.ok(context.evidence.sources[0].content.includes("[E999]"));
  assert.ok(!context.evidence.catalog.some((block) => block.id === "E999"));
  const result = await groundAnswer({ question: "what returns", candidate: "The current record is returned.", messages: [], context, requiresWorkspaceEvidence: true,
    llm: { chat: async (_system, messages) => JSON.stringify({ ...verdict(JSON.parse(messages[0].content)), evidenceIds: ["E999"] }) },
  });
  assert.equal(result.status, "withheld");
});

it("binds identical short IDs to their context and changes the hash when source order or metadata changes", async () => {
  const first = sourceMessage("const first = true;", "source-code-excerpt", true, "one");
  const second = sourceMessage("const second = true;", "source-code-excerpt", true, "two");
  const a = prepareGroundingContext([first, second]);
  const b = prepareGroundingContext([second, first]);
  const changed = prepareGroundingContext([first, sourceMessage("const second = true;", "source-code-excerpt", true, "changed")]);
  assert.notEqual(a.evidence.hash, b.evidence.hash);
  assert.notEqual(a.evidence.hash, changed.evidence.hash);
  const result = await groundAnswer({ question: "what is first", candidate: "This view contains two known values.", messages: [], context: b, requiresWorkspaceEvidence: true,
    llm: { chat: async (_system, messages) => JSON.stringify({ ...verdict(JSON.parse(messages[0].content)), contextHash: a.evidence.hash }) },
  });
  assert.equal(result.status, "withheld");
});

it("rejects duplicate references and obsolete copied-quote fields", async () => {
  for (const extra of [{ evidenceIds: ["E1", "E1"] }, { citations: [{ sourceId: "forged", quote: "original text" }] }]) {
    const result = await groundAnswer({ question: "what returns", candidate: "The current record is returned.", messages: [], context: makeContext("const result = current;"), requiresWorkspaceEvidence: true,
      llm: { chat: async (_system, messages) => JSON.stringify({ ...verdict(JSON.parse(messages[0].content)), ...extra }) },
    });
    assert.equal(result.status, "withheld");
  }
});

it("keeps a long line whole and withholds excessive block counts without dropping branches", async () => {
  const long = "x".repeat(20_000);
  const context = makeContext(long);
  assert.equal(context.evidence.kind, "available");
  if (context.evidence.kind !== "available") return;
  assert.equal(context.evidence.catalog[0].text, long);
  const many = makeContext("const value = true;\n".repeat(1040));
  let calls = 0;
  const result = await groundAnswer({ question: "why", candidate: "A value exists.", messages: [], context: many, requiresWorkspaceEvidence: true,
    llm: { chat: async () => { calls++; return "unexpected"; } },
  });
  assert.equal(result.reason, "evidence-limit");
  assert.equal(calls, 0);
});

it("uses a legal empty-catalog schema for general chat and withholds uncitable workspace answers", async () => {
  let calls = 0;
  const llm = { chat: async (_system: string, messages: Array<{ content: string }>) => {
    calls++;
    const payload = JSON.parse(messages[0].content);
    return JSON.stringify({ verdict: "pass", scope: "general", issues: [], contextHash: payload.contextHash, evidenceIds: [],
      checks: Object.fromEntries(AUDIT_CATEGORIES.map((key) => [key, "not-applicable"])) });
  } };
  const general = await groundAnswer({ llm, question: "hello", candidate: "Hello.", messages: [], requiresWorkspaceEvidence: false });
  assert.equal(general.status, "accepted");
  const workspace = await groundAnswer({ llm, question: "why", candidate: "This is a project fact.", messages: [], context: makeContext("short"), requiresWorkspaceEvidence: true });
  assert.equal(workspace.reason, "no-citable-evidence");
  assert.equal(calls, 1);
});

it("accounts for rendered markers and schema in the actual input budget", async () => {
  let calls = 0;
  const result = await groundAnswer({ question: "x".repeat(59_000), candidate: "A value exists.", messages: [], context: makeContext("const value = true;"), requiresWorkspaceEvidence: true,
    llm: { chat: async () => { calls++; return "unexpected"; } },
  });
  assert.equal(result.reason, "input-limit");
  assert.equal(calls, 0);
});

it("finds local destinations across inline, reference, angle, escaped and encoded links", () => {
  for (const text of [
    "[file](/tmp/source.ts:1)", "[file](</tmp/My Source.ts:1>)", "[file][ref]\n[ref]: /tmp/source.ts",
    "[ref][]\n[ref]: /tmp/source.ts", "[ref]\n[ref]: <file:///tmp/source.ts>",
    "[file](file\\:/tmp/source.ts)", "[file](file&#58;/tmp/source.ts)", "[file](%2ftmp%2fsource.ts)", "<vscode://file/tmp/source.ts>",
  ]) assert.equal(unsupportedLocalLinks(text, []).length, 1, text);
  assert.deepEqual(unsupportedLocalLinks("[file](/tmp/supplied.ts)", ["User supplied /tmp/supplied.ts"]), []);
  assert.deepEqual(unsupportedLocalLinks("`[file](/tmp/source.ts)`\n```md\n[file](/tmp/source.ts)\n```", []), []);
  assert.deepEqual(unsupportedLocalLinks("\\[file\\](/tmp/source.ts)", []), []);
});

it("rejects an unsupported local link even when the model approves the text", async () => {
  const result = await groundAnswer({ question: "what returns", candidate: "The current record is returned. See [source.ts](/tmp/invented/source.ts:1).", messages: [], context: makeContext("const result = current;"), requiresWorkspaceEvidence: true,
    llm: { chat: async (_system, messages) => {
      const payload: Payload = JSON.parse(messages[0].content);
      assert.equal(payload.unsupportedLocalLinks.length, 1);
      return JSON.stringify(verdict(payload));
    } },
  });
  assert.equal(result.reason, "unsupported-local-link");
});

it("checks links again after local edits instead of trusting a second model pass", async () => {
  const before = "The current record is returned separately from ordinary results. See [source.ts](/tmp/old.ts). This explanation retains useful surrounding context.";
  for (const replacement of ["`source.ts`", "[new.ts](/tmp/new.ts)"]) {
    let calls = 0;
    const result = await groundAnswer({ question: "what returns", candidate: before, messages: [], context: makeContext("const result = current;"), requiresWorkspaceEvidence: true,
      llm: { chat: async (_system, messages) => {
        const payload: Payload = JSON.parse(messages[0].content);calls++;
        if (calls === 2) return JSON.stringify(verdict(payload));
        return JSON.stringify({ ...verdict(payload), verdict: "revise", issues: ["unverified source link"],
          checks: Object.fromEntries(AUDIT_CATEGORIES.map((key) => [key, key === "evidence" ? "material-error" : "no-material-error"])),
          edits: [{ category: "evidence", find: "[source.ts](/tmp/old.ts)", replacement }],
        });
      } },
    });
    assert.equal(result.status, replacement.startsWith("`") ? "corrected" : "withheld");
    assert.equal(calls, 2);
  }
});

it("allows only absent or empty edits on non-revising verdicts", async () => {
  for (const edits of [[], null, {}, [{ category: "identity", find: "current record", replacement: "another record" }]]) {
    const result = await groundAnswer({ question: "what returns", candidate: "The current record is returned.", messages: [], context: makeContext("const result = current;"), requiresWorkspaceEvidence: true,
      llm: { chat: async (_system, messages) => JSON.stringify({ ...verdict(JSON.parse(messages[0].content)), edits }) },
    });
    assert.equal(result.status, Array.isArray(edits) && !edits.length ? "accepted" : "withheld");
  }
  const revise = await groundAnswer({ question: "what returns", candidate: "The current record is returned.", messages: [], context: makeContext("const result = current;"), requiresWorkspaceEvidence: true,
    llm: { chat: async (_system, messages) => JSON.stringify({ ...verdict(JSON.parse(messages[0].content)), verdict: "revise", issues: ["a real issue"],
      checks: Object.fromEntries(AUDIT_CATEGORIES.map((key) => [key, key === "identity" ? "material-error" : "no-material-error"])), edits: [] }) },
  });
  assert.equal(revise.status, "withheld");
});

it("requires path boundaries and includes relative and HTML destinations", () => {
  for (const target of ["./invented.ts", "../invented.ts", "repo/missing.ts", "missing.ts", "/src/foo.ts", "repo/src/foo.ts", "file:///src/foo.ts"]) {
    const known = target === "repo/src/foo.ts" ? "repo/src/foo.tsx" : "repo/src/foo.ts";
    assert.equal(unsupportedLocalLinks(`[file](${target})`, [known]).length, 1, target);
  }
  assert.equal(unsupportedLocalLinks('<a href="./invented.ts">source</a>', []).length, 1);
  assert.equal(unsupportedLocalLinks("[file](/src/foo.ts)", ["資料/src/foo.ts"]).length, 1);
  assert.deepEqual(unsupportedLocalLinks("[file](repo/src/foo.ts)", ["repo/src/foo.ts:14-48; fileSha256=example"]), []);
  assert.deepEqual(unsupportedLocalLinks("[file](src/foo.ts)", ["The user supplied `src/foo.ts`."]), []);
  assert.deepEqual(unsupportedLocalLinks("[docs](https://example.com/docs) [section](#section)", []), []);
});

it("bounds the system prompt as well as payload and native schema", async () => {
  let calls = 0;
  const result = await groundAnswer({ question: "x".repeat(56_000), candidate: "A value exists.", messages: [], context: makeContext("const value = true;"), requiresWorkspaceEvidence: true,
    llm: { chat: async () => { calls++; return "unexpected"; } },
  });
  assert.equal(result.reason, "input-limit");
  assert.equal(calls, 0);
});
