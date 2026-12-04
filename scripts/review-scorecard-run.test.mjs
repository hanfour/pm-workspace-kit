import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./review-scorecard-run.mjs', import.meta.url));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'review-scorecard-run-test-'));
const posted = (at, repo) => ({ at, type: 'review.posted', actor: 'U1', repo, pr: 1, status: 'COMMENTED', commentCount: 1, durationMs: 1000 });

// A stand-in for mra's scripts/review-feedback.sh: records each call, then
// writes a summary for the requested window unless told to fail or to act
// like a review-feedback that predates `window`.
const STUB_FEEDBACK = `#!/usr/bin/env bash
set -euo pipefail
printf '%s GH_TOKEN=%s\\n' "$*" "\${GH_TOKEN:-}" >> "$STUB_CALLS"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --since) since="$2"; shift 2 ;;
    --until) until="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    *) shift 2 ;;
  esac
done
[[ "$repo" != "\${STUB_FAIL_REPO:-}" ]] || { echo "boom for $repo" >&2; exit 3; }
mkdir -p "$out"
window="\\"window\\":{\\"since\\":\\"$since\\",\\"until\\":\\"$until\\"},"
[[ -z "\${STUB_NO_WINDOW:-}" ]] || window=""
printf '{"repo":"%s",%s"total_comments":0,"classifier_failed":%s,"labels":{},"precision":{"accepted":0,"denominator":0,"value":null}}' \\
  "$repo" "$window" "\${STUB_CLASSIFIER_FAILED:-0}" > "$out/summary.json"
echo "Wrote review feedback for $repo"
`;

function fixture() {
  const root = tmp();
  const events = path.join(root, 'gateway');
  fs.mkdirSync(events);
  fs.writeFileSync(path.join(events, 'events-2026-11.log'), [
    posted('2026-10-31T23:59:59.000Z', 'acme/old'),
    posted('2026-11-01T00:00:00.000Z', 'acme/api'),
    posted('2026-11-20T00:00:00.000Z', 'acme/web'),
    posted('2026-11-21T00:00:00.000Z', 'acme/api'),
    posted('2026-11-22T00:00:00.000Z', '../escape'),
    { at: '2026-11-23T00:00:00.000Z', type: 'review.triggered', actor: 'U1', channelId: 'D1', prCount: 1, repo: 'acme/triggered-only' },
    posted('2026-12-01T00:00:00.000Z', 'acme/new'),
  ].map((e) => JSON.stringify(e)).join('\n') + '\nnot json\n');
  const mra = path.join(root, 'mra');
  fs.mkdirSync(path.join(mra, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(mra, 'scripts', 'review-feedback.sh'), STUB_FEEDBACK);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), '#!/usr/bin/env bash\n[[ "$*" == "auth token --user work-account" ]] && echo tok-123 || exit 1\n', { mode: 0o755 });
  return { root, events, mra, bin, calls: path.join(root, 'calls.txt'), feedback: path.join(root, 'feedback'), out: path.join(root, 'scorecards') };
}

function run(f, args, extraEnv = {}) {
  const env = {
    ...process.env,
    PATH: `${f.bin}${path.delimiter}${process.env.PATH}`,
    MRA_HOME: f.mra,
    PMK_GATEWAY_DIR: f.events,
    REVIEW_FEEDBACK_ROOT: f.feedback,
    REVIEW_SCORECARD_OUT: f.out,
    REVIEW_SCORECARD_BOT_LOGIN: 'review-bot',
    REVIEW_SCORECARD_NOTIFY: '0',
    STUB_CALLS: f.calls,
    ...extraEnv,
  };
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const calls = (f) => (fs.existsSync(f.calls) ? fs.readFileSync(f.calls, 'utf8').trim().split('\n') : []);
const WINDOW = ['--since', '2026-11-01', '--until', '2026-12-01', '--date', '2026-12-08'];

test('collects feedback for each repo the gateway posted to in the window, then writes the scorecard', () => {
  const f = fixture();
  const r = run(f, WINDOW, { REVIEW_SCORECARD_GH_USER: 'work-account' });
  assert.equal(r.code, 0, r.stderr);
  const dir = path.join(f.feedback, '2026-11-01_2026-12-01');
  assert.deepEqual(calls(f), ['acme/api', 'acme/web'].map((repo) =>
    `--repo ${repo} --bot-login review-bot --since 2026-11-01 --until 2026-12-01 --out ${path.join(dir, repo.replace('/', '__'))} GH_TOKEN=tok-123`));
  assert.match(fs.readFileSync(path.join(dir, 'acme__api.log'), 'utf8'), /Wrote review feedback for acme\/api/);
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.out, '2026-12-08.json'), 'utf8'));
  assert.equal(snapshot.sources.feedback, dir);
  assert.deepEqual(snapshot.quality.windows, [{ since: '2026-11-01', until: '2026-12-01' }]);
  assert.match(fs.readFileSync(path.join(f.out, '2026-12-08.md'), 'utf8'), /留言期間：2026-11-01 至 2026-11-30/);
  assert.match(r.stderr, /skipped 1 event whose repo is not owner\/name: \.\.\/escape/);
});

test('uses the gh active account when no account is named', () => {
  const f = fixture();
  assert.equal(run(f, WINDOW).code, 0);
  assert.ok(calls(f).every((c) => c.endsWith('GH_TOKEN=')), calls(f).join('\n'));
});

test('defaults to the previous UTC month and today', () => {
  const f = fixture();
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const r = run(f, []);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(f.feedback, `${since}_${until}`)));
  assert.equal(fs.readdirSync(f.out).filter((x) => x.endsWith('.json')).length, 1);
});

test('writes no snapshot when any repo fails, and names it', () => {
  const f = fixture();
  const r = run(f, WINDOW, { STUB_FAIL_REPO: 'acme/web' });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /1 of 2 repos failed/);
  assert.match(r.stderr, /acme\/web: review-feedback exited 3/);
  assert.match(fs.readFileSync(path.join(f.feedback, '2026-11-01_2026-12-01', 'acme__web.log'), 'utf8'), /boom for acme\/web/);
  assert.equal(fs.existsSync(f.out), false);
});

test('passes the classifier model through when one is set', () => {
  const f = fixture();
  assert.equal(run(f, WINDOW, { REVIEW_SCORECARD_CLASSIFIER_MODEL: 'fixed-model' }).code, 0);
  assert.equal(calls(f).length, 2);
  assert.ok(calls(f).every((c) => c.includes(' --model fixed-model ')), calls(f).join('\n'));
});

test('writes no snapshot when any reply could not be classified', () => {
  const f = fixture();
  const r = run(f, WINDOW, { STUB_CLASSIFIER_FAILED: '2' });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /acme\/api: 2 replies could not be classified/);
  assert.equal(fs.existsSync(f.out), false);
});

test('refuses an mra whose review-feedback does not record its window', () => {
  const f = fixture();
  const r = run(f, WINDOW, { STUB_NO_WINDOW: '1' });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /does not record the window/);
  assert.equal(fs.existsSync(f.out), false);
});

test('refuses missing settings and a malformed window before calling anything', () => {
  const f = fixture();
  for (const [args, env, message] of [
    [WINDOW, { REVIEW_SCORECARD_BOT_LOGIN: '' }, /REVIEW_SCORECARD_BOT_LOGIN/],
    [['--since', '2026-11-01'], {}, /--since and --until go together/],
    [['--since', '2026-11-31', '--until', '2026-12-01'], {}, /--since must be a real YYYY-MM-DD date/],
    [['--since', '2026-12-01', '--until', '2026-11-01'], {}, /--since must be before --until/],
    [WINDOW, { REVIEW_SCORECARD_GH_USER: 'someone-else' }, /cannot read a GitHub token for someone-else/],
  ]) {
    const r = run(f, args, env);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.match(r.stderr, message);
  }
  assert.deepEqual(calls(f), []);
});
