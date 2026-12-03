import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReplay, strictSchema } from './continuity-recording.mjs';

test('strict offline sequence rejects changed inputs, missing and extra calls', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portable-recording-'));
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
  const calls = Array.from({ length: 40 }, (_, i) => ({ id: String(i), caseId: String(Math.floor(i / 2)), phase: String(i % 2), input: { system: 'full system', messages: [{ role: 'user', content: 'full content' }] }, output: 'recorded answer' }));
  const turns = Array.from({ length: 20 }, (_, i) => ({ visibleResponse: 'visible ' + i, calls: calls.slice(i * 2, i * 2 + 2) }));
  try {
    fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify({ turns }));
    for (const call of calls) {
      fs.mkdirSync(path.join(root, 'calls', call.id), { recursive: true });
      fs.writeFileSync(path.join(root, 'calls', call.id, 'shape.json'), JSON.stringify(strictSchema(schema)));
    }
    const replay = createReplay(root);
    const invoke = (overrides = {}) => replay.chat(overrides.system ?? 'full system', overrides.messages ?? calls[0].input.messages, { jsonSchema: overrides.schema ?? schema }, overrides.capture ?? { caseId: '0', phase: '0' });
    await assert.rejects(invoke({ system: 'changed' }), /system prompt differs/);
    await assert.rejects(invoke({ messages: [{ role: 'assistant', content: 'full content' }] }), /messages differ/);
    await assert.rejects(invoke({ messages: [{ role: 'user', content: 'changed' }] }), /messages differ/);
    await assert.rejects(invoke({ schema: {} }), /schema differs/);
    await assert.rejects(invoke({ capture: { caseId: 'wrong', phase: '0' } }));
    assert.throws(() => replay.verifyComplete(turns), /missing recorded calls/);
    for (const call of calls) assert.equal(await replay.chat(call.input.system, call.input.messages, { jsonSchema: schema }, { caseId: call.caseId, phase: call.phase }), call.output);
    assert.equal(replay.verifyComplete(turns).consumed, 40);
    await assert.rejects(invoke(), /unexpected extra model call/);
    assert.throws(() => replay.verifyComplete(turns.map((turn, i) => ({ ...turn, visibleResponse: i ? turn.visibleResponse : 'changed' }))), /visible response/);
    fs.rmSync(path.join(root, 'calls', '0', 'shape.json'));
    assert.throws(() => createReplay(root), /ENOENT/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('offline guard rejects network, model subprocesses and historical temporary reads', async () => {
  const { installOfflineGuard } = await import('./continuity-offline-guard.mjs');
  const net = await import('node:net');
  const child = await import('node:child_process');
  const restore = installOfflineGuard({ allowReadback: false });
  try {
    assert.throws(() => net.connect(443, 'example.invalid'), /offline replay forbids/);
    assert.throws(() => child.spawn('codex', ['exec']), /offline replay forbids/);
    assert.throws(() => child.execFileSync(process.execPath, ['anything']), /offline replay forbids/);
    assert.throws(() => fetch('https://example.invalid'), /offline replay forbids/);
    assert.throws(() => fs.readFileSync('/private/tmp/pmk-continuity-20261103/live20-v1/results.json'), /forbidden historical/);
    assert.throws(() => fs.readFileSync('/tmp/elsewhere/transport.json'), /forbidden historical/);
  } finally { restore(); }
});
