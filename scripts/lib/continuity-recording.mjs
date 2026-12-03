import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

// Pure transformation used by the historical native capture, with no transport import.
export function strictSchema(schema) {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const result = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, strictSchema(v)]));
  if (schema.type === 'object' && schema.properties) {
    const required = new Set(schema.required ?? []);
    result.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) =>
      [k, required.has(k) ? strictSchema(v) : { anyOf: [strictSchema(v), { type: 'null' }] }]));
    result.required = Object.keys(schema.properties);
    result.additionalProperties = false;
  }
  return result;
}

export function createReplay(recordingRoot) {
  const read = file => JSON.parse(fs.readFileSync(path.join(recordingRoot, file), 'utf8'));
  const recorded = read('results.json');
  assert.equal(recorded.turns.length, 20, 'recording must contain 20 turns');
  const expected = recorded.turns.flatMap(turn => turn.calls);
  assert.equal(expected.length, 40, 'recording must contain 40 calls');
  const shapes = expected.map(call => {
    assert.match(call.id, /^[a-zA-Z0-9-]+$/, 'unsafe call id');
    assert.equal(typeof call.output, 'string');
    return read(`calls/${call.id}/shape.json`);
  });
  const comparisons = [];
  let cursor = 0;
  return {
    async chat(system, messages, options, capture) {
      const prior = expected[cursor];
      assert.ok(prior, 'unexpected extra model call');
      assert.equal(capture.caseId, prior.caseId);
      assert.equal(capture.phase, prior.phase);
      assert.equal(system, prior.input.system, 'system prompt differs');
      const actualMessages = messages.map(({ role, content }) => ({ role, content }));
      assert.deepEqual(actualMessages, prior.input.messages.map(({ role, content }) => ({ role, content })), 'messages differ');
      const schema = strictSchema(options.jsonSchema);
      assert.deepEqual(schema, shapes[cursor], 'schema differs');
      Object.assign(capture, { replayOf: prior.id, externalModelCalls: 0, input: { system, messages: actualMessages }, schema, output: prior.output });
      comparisons.push({ index: cursor++, caseId: capture.caseId, phase: capture.phase, replayOf: prior.id,
        systemIdentical: true, messagesIdentical: true, fullSchemaIdentical: true });
      return prior.output;
    },
    verifyComplete(turns) {
      assert.equal(cursor, expected.length, 'missing recorded calls');
      assert.equal(turns.length, 20);
      turns.forEach((turn, i) => assert.equal(turn.visibleResponse, recorded.turns[i].visibleResponse, `visible response ${i + 1} differs`));
      return { externalModelCalls: 0, consumed: cursor, expected: expected.length, identicalVisibleResponses: 20, comparisons };
    },
  };
}
