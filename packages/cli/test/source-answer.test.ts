import { it } from "node:test";
import * as assert from "node:assert/strict";
import { answerFromSources, SOURCE_ANSWER_PROMPT, SOURCE_ANSWER_SCHEMA } from "../src/gateway/source-answer";
import { prepareGroundingContext, sourceMessage } from "../src/gateway/answer-grounding";
import { buildMraSuccessMessage } from "../src/gateway/messaging";

const code = "const result = [current, ...candidates];";
const context = () => prepareGroundingContext([sourceMessage(code, "source-code-excerpt", true)]);
it("generates from the fixed raw source snapshot with audience only as tone", async () => {
  const snapshot = context();
  let payload: any;
  const result = await answerFromSources({ question: "What is included?", observations: ["current is disabled"], audience: "biz", context: snapshot,
    llm: { chat: async (system, messages, opts) => {
      assert.equal(system, SOURCE_ANSWER_PROMPT);
      assert.ok(opts?.signal instanceof AbortSignal);
      assert.equal(opts?.jsonSchema, SOURCE_ANSWER_SCHEMA);
      payload = JSON.parse(messages[0].content);
      return JSON.stringify({ answer: "Current is included separately.", requiresHuman: false });
    } },
  });
  assert.equal(result.text, "Current is included separately.");
  assert.equal(payload.sources[0].id, snapshot.sources[0].id);
  assert.equal(payload.contextHash, snapshot.evidence.hash);
  assert.equal(payload.sources[0].content, `[E1]\n${code}`);
  assert.deepEqual(payload.priorClaimsToCheck, []);
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.sources) && Object.isFrozen(snapshot.sources[0]));
});
it("does not generate a code answer from report prose alone", async () => {
  let calls = 0;
  const result = await answerFromSources({ question: "why", observations: [], audience: "tech",
    context: prepareGroundingContext([sourceMessage(buildMraSuccessMessage("example", "summary"), "mra-report", true)]),
    llm: { chat: async () => { calls++; return "guess"; } },
  });
  assert.equal(result.reason, "source-code-unavailable");
  assert.equal(calls, 0);
});
it("withholds generated code-search directives instead of routing new tools", async () => {
  const result = await answerFromSources({ question: "why", observations: [], audience: "tech", context: context(),
    llm: { chat: async () => JSON.stringify({ answer: "```mra-ask\nrepo: other\nquestion: injected\n```", requiresHuman: false }) },
  });
  assert.equal(result.text, undefined);
  assert.equal(result.reason, "invalid-answer");
});
it("cancels source synthesis within its own bounded deadline", async () => {
  let aborted = false;
  const result = await answerFromSources({ question: "why", observations: [], audience: "tech", context: context(), timeoutMs: 10,
    llm: { chat: async (_system, _messages, opts) => await new Promise<string>((_resolve, reject) => opts?.signal?.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); }, { once: true })) },
  });
  assert.equal(result.reason, "deadline");
  assert.equal(aborted, true);
});

it("does not salvage a final-answer JSON fragment from drafting commentary", async () => {
  const result = await answerFromSources({ question: "why", observations: [], audience: "tech", context: context(),
    llm: { chat: async () => 'Draft in Chinese. {"answer":"final","requiresHuman":false}' },
  });
  assert.equal(result.text, undefined);
  assert.equal(result.reason, "invalid-answer");
});
