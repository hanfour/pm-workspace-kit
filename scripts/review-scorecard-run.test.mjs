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
const isoDay = (d) => d.toISOString().slice(0, 10);

// A stand-in for mra's scripts/review-feedback.sh. It records each call and
// writes a summary for the requested window; STUB_* variables make it fail,
// drop a field an older mra lacks, or report unclassified replies or
// unreadable PRs.
const STUB_FEEDBACK = `
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const arg = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };
const env = process.env;
fs.appendFileSync(env.STUB_CALLS, argv.join(' ') + ' GH_TOKEN=' + (env.GH_TOKEN ?? '') + '\\n');
const repo = arg('--repo');
if (repo === env.STUB_FAIL_REPO) { process.stderr.write('boom for ' + repo + '\\n'); process.exit(3); }
fs.mkdirSync(arg('--out'), { recursive: true });
fs.writeFileSync(path.join(arg('--out'), 'summary.json'), JSON.stringify({
  repo,
  ...(env.STUB_NO_WINDOW ? {} : { window: { since: arg('--since'), until: arg('--until') } }),
  total_comments: 0,
  classifier_failed: Number(env.STUB_CLASSIFIER_FAILED ?? 0),
  classifier_model: env.STUB_IGNORE_MODEL ? null : arg('--model'),
  read_at: new Date().toISOString(),
  labels: {},
  precision: { accepted: 0, denominator: 0, value: null },
  code_changed: { comments: 0, changed: 0, unchanged: 0, unknown: 0, rate: null,
    unknown_reasons: env.STUB_PR_UNAVAILABLE ? { 'pr-unavailable': Number(env.STUB_PR_UNAVAILABLE) } : {} },
}));
process.stdout.write('Wrote review feedback for ' + repo + '\\n');
`;

function fixture() {
  const root = tmp();
  const events = path.join(root, 'gateway');
  fs.mkdirSync(events);
  fs.writeFileSync(path.join(events, 'events-2026-11.log'), [
    posted('2026-10-30T23:00:00.000Z', 'acme/old'),
    posted('2026-10-31T12:00:00.000Z', 'acme/edge'),
    posted('2026-11-01T00:00:00.000Z', 'acme/api'),
    posted('2026-11-20T00:00:00.000Z', 'acme/web'),
    posted('2026-11-21T00:00:00.000Z', 'acme/api'),
    posted('2026-11-22T00:00:00.000Z', '../escape'),
    { at: '2026-11-23T00:00:00.000Z', type: 'review.triggered', actor: 'U1', channelId: 'D1', prCount: 1, repo: 'acme/triggered-only' },
    posted('2026-12-01T06:00:00.000Z', 'acme/late'),
    posted('2026-12-02T12:00:00.000Z', 'acme/new'),
  ].map((e) => JSON.stringify(e)).join('\n') + '\nnot json\n');
  const mra = path.join(root, 'mra');
  fs.mkdirSync(path.join(mra, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'stub-feedback.mjs'), STUB_FEEDBACK);
  fs.writeFileSync(path.join(mra, 'scripts', 'review-feedback.sh'),
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, 'stub-feedback.mjs'))} "$@"\n`);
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
    REVIEW_SCORECARD_CLASSIFIER_MODEL: 'fixed-model-1',
    REVIEW_SCORECARD_NOTIFY: '0',
    STUB_CALLS: f.calls,
    ...extraEnv,
  };
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const calls = (f) => (fs.existsSync(f.calls) ? fs.readFileSync(f.calls, 'utf8').trim().split('\n') : []);
const snapshots = (f) => (fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((x) => x.endsWith('.json')).sort() : []);
const NOVEMBER = ['--since', '2026-11-01', '--until', '2026-12-01'];

test('collects feedback for each repo posted to within a day of the window, then writes the scorecard', () => {
  const f = fixture();
  const r = run(f, NOVEMBER, { REVIEW_SCORECARD_GH_USER: 'work-account' });
  assert.equal(r.code, 0, r.stderr);
  const dir = path.join(f.feedback, '2026-11-01_2026-12-01');
  assert.deepEqual(calls(f), ['acme/api', 'acme/edge', 'acme/late', 'acme/web'].map((repo) =>
    `--repo ${repo} --bot-login review-bot --since 2026-11-01 --until 2026-12-01 --model fixed-model-1 `
    + `--out ${path.join(dir, repo.replace('/', '__'))} GH_TOKEN=tok-123`));
  assert.match(fs.readFileSync(path.join(dir, 'acme__api.log'), 'utf8'), /Wrote review feedback for acme\/api/);
  assert.deepEqual(snapshots(f), ['2026-12-08.json'], 'named for the 8th, the day the schedule would run');
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.out, '2026-12-08.json'), 'utf8'));
  assert.equal(snapshot.sources.feedback, dir);
  assert.deepEqual(snapshot.quality.windows, [{ since: '2026-11-01', until: '2026-12-01' }]);
  assert.match(fs.readFileSync(path.join(f.out, '2026-12-08.md'), 'utf8'), /留言期間：2026-11-01 至 2026-11-30/);
  assert.match(r.stderr, /skipped 1 event whose repo is not owner\/name: \.\.\/escape/);
});

test('uses the gh active account when no account is named', () => {
  const f = fixture();
  assert.equal(run(f, NOVEMBER).code, 0);
  assert.ok(calls(f).every((c) => c.endsWith('GH_TOKEN=')), calls(f).join('\n'));
});

test('defaults to the previous UTC month', () => {
  const f = fixture();
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  fs.writeFileSync(path.join(f.events, `events-${isoDay(since).slice(0, 7)}.log`),
    `${JSON.stringify(posted(new Date(since.getTime() + 86_400_000).toISOString(), 'acme/recent'))}\n`);
  const r = run(f, []);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(f.feedback, `${isoDay(since)}_${isoDay(until)}`)));
  assert.deepEqual(snapshots(f), [`${isoDay(new Date(until.getTime() + 7 * 86_400_000))}.json`]);
});

test('keeps an earlier measurement of the date unless --replace is passed', () => {
  const f = fixture();
  assert.equal(run(f, NOVEMBER).code, 0);
  const kept = fs.readFileSync(path.join(f.out, '2026-12-08.json'), 'utf8');
  for (const args of [NOVEMBER, ['--since', '2026-10-01', '--until', '2026-12-01', '--date', '2026-12-08']]) {
    const r = run(f, args);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.match(r.stderr, /2026-12-08\.json already exists; pass --replace/);
    assert.equal(fs.readFileSync(path.join(f.out, '2026-12-08.json'), 'utf8'), kept);
  }
  assert.equal(run(f, [...NOVEMBER, '--replace']).code, 0);
  assert.notEqual(fs.readFileSync(path.join(f.out, '2026-12-08.json'), 'utf8'), kept);
});

for (const [name, env, message] of [
  ['any repo fails', { STUB_FAIL_REPO: 'acme/web' }, /acme\/web: review-feedback exited 3/],
  ['any reply could not be classified', { STUB_CLASSIFIER_FAILED: '2' }, /acme\/api: 2 replies could not be classified/],
  ['any PR could not be read', { STUB_PR_UNAVAILABLE: '1' }, /acme\/api: 1 PR could not be read/],
  ['mra does not record the window', { STUB_NO_WINDOW: '1' }, /does not record the window/],
  ['mra did not use the classifier model', { STUB_IGNORE_MODEL: '1' }, /classified replies with CLI default, not fixed-model-1/],
]) {
  test(`writes no snapshot when ${name}`, () => {
    const f = fixture();
    const r = run(f, NOVEMBER, env);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /no scorecard written/);
    assert.match(r.stderr, message);
    assert.deepEqual(snapshots(f), []);
  });
}

test('keeps the failing repo log', () => {
  const f = fixture();
  run(f, NOVEMBER, { STUB_FAIL_REPO: 'acme/web' });
  assert.match(fs.readFileSync(path.join(f.feedback, '2026-11-01_2026-12-01', 'acme__web.log'), 'utf8'), /boom for acme\/web/);
});

test('refuses a period with no posted reviews even when the day either side has some', () => {
  const f = fixture();
  fs.rmSync(f.events, { recursive: true });
  fs.mkdirSync(f.events);
  fs.writeFileSync(path.join(f.events, 'events-2026-11.log'), [
    posted('2026-10-31T12:00:00.000Z', 'acme/api'),
    posted('2026-12-01T06:00:00.000Z', 'acme/api'),
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const r = run(f, NOVEMBER);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /no review\.posted events between 2026-11-01 and 2026-12-01/);
  assert.deepEqual(snapshots(f), []);
});

test('refuses a window with no posted reviews, which points at the wrong event directory', () => {
  const f = fixture();
  const r = run(f, ['--since', '2026-06-01', '--until', '2026-07-01']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /no review\.posted events between 2026-06-01 and 2026-07-01/);
  assert.deepEqual(calls(f), []);
});

test('refuses missing settings and a malformed window before calling anything', () => {
  const f = fixture();
  for (const [args, env, message] of [
    [NOVEMBER, { REVIEW_SCORECARD_BOT_LOGIN: '' }, /REVIEW_SCORECARD_BOT_LOGIN/],
    [NOVEMBER, { REVIEW_SCORECARD_CLASSIFIER_MODEL: '' }, /REVIEW_SCORECARD_CLASSIFIER_MODEL/],
    [NOVEMBER, { REVIEW_SCORECARD_CLASSIFIER_MODEL: 'sonnet' }, /full model id/],
    [['--since', '2026-11-01'], {}, /--since and --until go together/],
    [['--since', '2026-11-31', '--until', '2026-12-01'], {}, /--since must be a real YYYY-MM-DD date/],
    [['--since', '2026-12-01', '--until', '2026-11-01'], {}, /--since must be before --until/],
    [NOVEMBER, { REVIEW_SCORECARD_GH_USER: 'someone-else' }, /cannot read a GitHub token for someone-else/],
  ]) {
    const r = run(f, args, env);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.match(r.stderr, message);
  }
  assert.deepEqual(calls(f), []);
});
