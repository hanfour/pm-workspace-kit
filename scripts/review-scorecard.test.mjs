import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./review-scorecard.mjs', import.meta.url));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'review-scorecard-test-'));
}

function writeLines(file, items) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n') + '\n');
}

const posted = (at, durationMs, commentCount, status = 'COMMENTED') =>
  ({ at, type: 'review.posted', actor: 'U1', repo: 'acme/api', pr: 1, status, commentCount, durationMs });
const skipped = (at, reason) => ({ at, type: 'review.skipped', actor: 'U1', repo: 'acme/api', pr: 1, reason });

function eventsFixture() {
  const dir = tmp();
  writeLines(path.join(dir, 'events.log'), [posted('2026-06-15T00:00:00.000Z', 5000, 1)]);
  writeLines(path.join(dir, 'events-2026-07.log'), [
    { at: '2026-07-01T01:00:00.000Z', type: 'review.triggered', actor: 'U1', channelId: 'D1', prCount: 1 },
    { at: '2026-07-02T01:00:00.000Z', type: 'review.triggered', actor: 'U1', channelId: 'D1', prCount: 2 },
    { at: '2026-07-03T01:00:00.000Z', type: 'review.triggered', actor: 'U1', channelId: 'D1', prCount: 1 },
    posted('2026-07-04T01:00:00.000Z', 10_000, 0, 'CHANGES_REQUESTED'),
    posted('2026-07-05T01:00:00.000Z', 20_000, 2, 'COMMENTED'),
    posted('2026-07-06T01:00:00.000Z', 30_000, 4, 'COMMENT'),
    // 08:59 on Aug 1 in UTC+8, still July in the partition's own UTC month.
    posted('2026-07-31T23:59:59.000Z', 40_000, 10, 'COMMENTED'),
    skipped('2026-07-07T01:00:00.000Z', 'mra-failed'),
    skipped('2026-07-07T02:00:00.000Z', 'error'),
    skipped('2026-07-07T03:00:00.000Z', 'review-incomplete'),
    skipped('2026-07-07T04:00:00.000Z', 'busy'),
    skipped('2026-07-07T05:00:00.000Z', 'busy'),
    skipped('2026-07-07T06:00:00.000Z', 'prepare-failed'),
    { at: '2026-07-08T01:00:00.000Z', type: 'review.approved', actor: 'U1', repo: 'acme/api', pr: 1, commit: 'c', reviewId: 1, approvalBasis: 'protected' },
    { at: '2026-07-08T02:00:00.000Z', type: 'review.deduped', actor: 'U1', repo: 'acme/api', pr: 1, headSha: 'c', state: 'already-reviewed' },
    { at: '2026-07-08T03:00:00.000Z', type: 'turn.processed', actor: 'U1', audience: 'tech', hadMraAsk: false, atomsInjected: 0 },
    '{"at":"2026-07-09T00:00:00.000Z","type":"review.posted",',
  ]);
  writeLines(path.join(dir, 'events-2026-08.log'), [
    posted('2026-08-02T00:00:00.000Z', 60_000, 3, 'CHANGES_REQUESTED'),
    posted('2026-08-20T00:00:00.000Z', 99_000, 9, 'CHANGES_REQUESTED'),
  ]);
  writeLines(path.join(dir, 'dryrun-events-2026-07.log'), [posted('2026-07-10T00:00:00.000Z', 1, 1)]);
  return dir;
}

function summary(repo, labels, extra = {}) {
  const accepted = labels.accepted ?? 0;
  const denominator = accepted + (labels.rejected ?? 0);
  const full = { accepted: 0, rejected: 0, 'disputed-scope': 0, other: 0, unanswered: 0, ...labels };
  return {
    repo,
    total_comments: Object.values(full).reduce((a, b) => a + b, 0),
    classifier_failed: 0,
    labels: full,
    precision: { accepted, denominator, value: denominator ? accepted / denominator : null },
    by_severity: {},
    rejected_comments: [],
    ...extra,
  };
}

function feedbackFixture(repos) {
  const dir = tmp();
  for (const [name, body] of Object.entries(repos)) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, 'summary.json'), JSON.stringify(body));
  }
  fs.writeFileSync(path.join(dir, 'acme-api.log'), 'run log, not a repo\n');
  return dir;
}

function run(args) {
  // A UTC+8 clock, so bucketing by local time instead of UTC would show.
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Taipei' } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function scorecard({ events, feedback, out, date, replace = false }) {
  const r = run(['--events', events, ...(feedback ? ['--feedback', feedback] : []), '--out', out, '--date', date,
    ...(replace ? ['--replace'] : [])]);
  assert.equal(r.code, 0, r.stderr);
  return { ...r, snapshot: JSON.parse(fs.readFileSync(path.join(out, `${date}.json`), 'utf8')) };
}

const monthOf = (snapshot, month) => snapshot.process.months.find((m) => m.month === month);

test('groups review events by the UTC month of their timestamp, up to the end of the snapshot date', () => {
  const { snapshot } = scorecard({ events: eventsFixture(), out: tmp(), date: '2026-08-10' });
  assert.deepEqual(snapshot.process.months.map((m) => [m.month, m.posted, m.complete]), [
    ['2026-06', 1, true],
    ['2026-07', 4, true],
    ['2026-08', 1, false],
  ]);
  assert.equal(snapshot.process.malformedLines, 1);
});

test('reports interpolated percentiles, the CHANGES_REQUESTED share, and every review event count', () => {
  const july = monthOf(scorecard({ events: eventsFixture(), out: tmp(), date: '2026-08-10' }).snapshot, '2026-07');
  assert.equal(july.triggered, 3);
  assert.deepEqual(july.durationMs, { n: 4, p50: 25_000, p90: 37_000 });
  assert.deepEqual(july.comments, { n: 4, p50: 3, p90: 8.2, max: 10 });
  assert.deepEqual(july.changesRequested, { count: 1, n: 4 });
  assert.equal(july.approved, 1);
  assert.equal(july.deduped, 1);
});

test('counts an :a: request that the gateway hands to the :cr: path as one trigger', () => {
  const dir = tmp();
  const trigger = (at, intent, actor, channelId) => ({ at, type: 'review.triggered', actor, channelId, prCount: 1, intent });
  writeLines(path.join(dir, 'events-2026-07.log'), [
    trigger('2026-07-01T01:00:00.000Z', 'approve', 'U1', 'D1'),
    trigger('2026-07-01T01:00:00.040Z', 'review', 'U1', 'D1'),
    trigger('2026-07-02T01:00:00.000Z', 'approve', 'U2', 'D2'),
    trigger('2026-07-03T01:00:00.000Z', 'review', 'U1', 'D1'),
    trigger('2026-07-04T01:00:00.000Z', 'approve', 'U1', 'D1'),
    trigger('2026-07-04T01:00:00.040Z', 'review', 'U1', 'D9'),
  ]);
  assert.equal(monthOf(scorecard({ events: dir, out: tmp(), date: '2026-08-10' }).snapshot, '2026-07').triggered, 5);
});

test('pairs an :a: handover across a month boundary, and skips an :a: that named no PR', () => {
  const dir = tmp();
  const trigger = (at, intent, prCount) => ({ at, type: 'review.triggered', actor: 'U1', channelId: 'D1', prCount, intent });
  writeLines(path.join(dir, 'events-2026-07.log'), [
    trigger('2026-07-10T01:00:00.000Z', 'approve', 0),
    trigger('2026-07-31T23:59:59.998Z', 'approve', 1),
  ]);
  writeLines(path.join(dir, 'events-2026-08.log'), [trigger('2026-08-01T00:00:00.004Z', 'review', 1)]);
  const { snapshot } = scorecard({ events: dir, out: tmp(), date: '2026-08-10' });
  assert.deepEqual(snapshot.process.months.map((m) => [m.month, m.triggered]), [['2026-07', 0], ['2026-08', 1]]);
});

test('a snapshot dated in the future still treats the current month as unfinished', () => {
  const dir = tmp();
  const now = new Date();
  writeLines(path.join(dir, `events-${now.toISOString().slice(0, 7)}.log`), [posted(now.toISOString(), 1000, 0)]);
  const { snapshot } = scorecard({ events: dir, out: tmp(), date: '2099-12-31' });
  assert.ok(Date.parse(snapshot.cutoff) <= Date.now(), snapshot.cutoff);
  assert.equal(snapshot.process.months.at(-1).complete, false);
});

test('sorts skip reasons into failure, capacity, and other', () => {
  const july = monthOf(scorecard({ events: eventsFixture(), out: tmp(), date: '2026-08-10' }).snapshot, '2026-07');
  assert.deepEqual(july.skipped, {
    failure: { total: 3, reasons: { error: 1, 'mra-failed': 1, 'review-incomplete': 1 } },
    capacity: { total: 2, reasons: { busy: 2 } },
    other: { total: 1, reasons: { 'prepare-failed': 1 } },
  });
});

test('counts a review that ran out of time as a failure', () => {
  const dir = tmp();
  writeLines(path.join(dir, 'events-2026-07.log'), [
    posted('2026-07-04T01:00:00.000Z', 10_000, 0),
    skipped('2026-07-07T01:00:00.000Z', 'mra-failed'),
    skipped('2026-07-07T02:00:00.000Z', 'review-out-of-time'),
    skipped('2026-07-07T03:00:00.000Z', 'review-out-of-time'),
  ]);
  const july = monthOf(scorecard({ events: dir, out: tmp(), date: '2026-08-10' }).snapshot, '2026-07');
  assert.deepEqual(july.skipped, {
    failure: { total: 3, reasons: { 'mra-failed': 1, 'review-out-of-time': 2 } },
    capacity: { total: 0, reasons: {} },
    other: { total: 0, reasons: {} },
  });
});

test('counts a skip that names a failure class as a failure, and still sorts older skips by reason', () => {
  const dir = tmp();
  writeLines(path.join(dir, 'events-2026-07.log'), [
    { ...skipped('2026-07-07T01:00:00.000Z', 'prepare-failed'), failureClass: 'prepare_failed', durationMs: 1200, retried: false },
    { ...skipped('2026-07-07T02:00:00.000Z', 'post-unconfirmed'), failureClass: 'post_failed', durationMs: 9000, retried: false },
    skipped('2026-07-07T03:00:00.000Z', 'mra-failed'),
    skipped('2026-07-07T04:00:00.000Z', 'prepare-failed'),
    skipped('2026-07-07T05:00:00.000Z', 'busy'),
  ]);
  const july = monthOf(scorecard({ events: dir, out: tmp(), date: '2026-08-10' }).snapshot, '2026-07');
  assert.deepEqual(july.skipped, {
    failure: { total: 3, reasons: { 'mra-failed': 1, 'post-unconfirmed': 1, 'prepare-failed': 1 } },
    capacity: { total: 1, reasons: { busy: 1 } },
    other: { total: 1, reasons: { 'prepare-failed': 1 } },
  });
});

const codeChanged = (changed, unchanged, unknown) => ({
  comments: changed + unchanged + unknown, changed, unchanged, unknown,
  rate: changed + unchanged ? changed / (changed + unchanged) : null,
  unknown_reasons: {}, by_severity: { HIGH: { comments: 1, changed: 1, unchanged: 0, unknown: 0, rate: 1 } }, by_label: {},
});

test('pools precision across repos and lists code_changed only where mra wrote it', () => {
  const feedback = feedbackFixture({
    acme__api: summary('acme/api', { accepted: 12, rejected: 3, unanswered: 5 }, { code_changed: codeChanged(4, 2, 1) }),
    acme__web: summary('acme/web', { accepted: 4, rejected: 1, other: 1 }),
    acme__cli: summary('acme/cli', { accepted: 1 }, { code_changed: codeChanged(2, 2, 0) }),
  });
  const { snapshot, stdout } = scorecard({ events: eventsFixture(), feedback, out: tmp(), date: '2026-08-10' });
  assert.deepEqual(snapshot.quality.repos.map((r) => [r.repo, r.codeChanged?.changed]), [
    ['acme/api', 4],
    ['acme/cli', 2],
    ['acme/web', undefined],
  ]);
  assert.deepEqual(snapshot.quality.total.precision, { accepted: 17, denominator: 21, value: 17 / 21 });
  assert.equal(snapshot.quality.total.answered, 22);
  assert.deepEqual(snapshot.quality.total.codeChanged, { comments: 11, changed: 6, unchanged: 4, unknown: 1, rate: 0.6 });
  assert.match(stdout, /acme\/api：changed 4、unchanged 2、unknown 1，0\.67（4\/6，95% 區間 0\.30–0\.90，樣本不足，只看方向）/);
  assert.doesNotMatch(stdout, /acme\/web：/);
  assert.doesNotMatch(stdout, /by_severity/, 'only the headline counts are listed');
});

test('the trend table lists every snapshot by date and flags a ratio whose sample is under the threshold', () => {
  const events = eventsFixture();
  const out = tmp();
  scorecard({
    events, out, date: '2026-08-31',
    feedback: feedbackFixture({ acme__api: summary('acme/api', { accepted: 8, rejected: 2 }) }),
  });
  const { stdout } = scorecard({
    events, out, date: '2026-08-10',
    feedback: feedbackFixture({ acme__api: summary('acme/api', { accepted: 20, rejected: 5 }, { code_changed: codeChanged(15, 5, 2) }) }),
  });
  const trend = stdout.slice(stdout.indexOf('趨勢'));
  const rows = trend.split('\n').filter((l) => /^\| 2026-/.test(l));
  assert.deepEqual(rows.map((r) => r.split('|')[1].trim()), ['2026-08-10', '2026-08-31']);
  assert.match(rows[0], /0\.80（20\/25，95% 區間 0\.61–0\.91）/);
  assert.doesNotMatch(rows[0], /0\.80（20\/25，樣本不足/);
  assert.match(rows[1], /0\.80（8\/10，95% 區間 0\.49–0\.94，樣本不足，只看方向）/);
  assert.match(rows[0], /\| 0\.75（15\/20，95% 區間 0\.53–0\.89） \|/, 'code_changed rate with its Wilson interval');
  assert.match(rows[1], /\| — \|$/, 'and a dash where it does not');
  assert.match(rows[0], /\| 2026-07 \|/, 'the comparison month is the last complete one');
  assert.match(rows[0], /25s（n=4，樣本不足，只看方向）/);
  assert.match(rows[0], /25%（1\/4，樣本不足，只看方向）/);
});

test('shows the period each snapshot covers and lists the dated changes in changes.tsv', () => {
  const out = tmp();
  fs.writeFileSync(path.join(out, 'changes.tsv'), '# date\tchange\n2026-07-15\tteam review rules in the prompt\n\n');
  const window = { since: '2026-07-01', until: '2026-08-01' };
  const { stdout, snapshot } = scorecard({
    events: eventsFixture(), out, date: '2026-08-10',
    feedback: feedbackFixture({
      acme__api: summary('acme/api', { accepted: 1 }, { window }),
      acme__web: summary('acme/web', { accepted: 1 }, { window }),
    }),
  });
  assert.deepEqual(snapshot.quality.windows, [window]);
  assert.match(stdout, /留言期間：2026-07-01 至 2026-07-31/);
  assert.match(stdout.split('\n').find((l) => l.startsWith('| 2026-08-10 |')), /^\| 2026-08-10 \| 2026-07-01 至 2026-07-31（\d{4}-\d{2}-\d{2} 量測） \|/);
  assert.match(stdout.slice(stdout.indexOf('### 改動紀錄')), /^- 2026-07-15：team review rules in the prompt$/m);
});

test('says the repos cover different periods instead of picking one, and shows a dash for no period', () => {
  const out = tmp();
  scorecard({ events: eventsFixture(), out, date: '2026-08-01', feedback: feedbackFixture({ acme__api: summary('acme/api', {}) }) });
  const { stdout } = scorecard({
    events: eventsFixture(), out, date: '2026-08-10',
    feedback: feedbackFixture({
      acme__api: summary('acme/api', {}, { window: { since: '2026-07-01', until: null } }),
      acme__web: summary('acme/web', {}, { window: { since: '2026-07-02', until: '2026-08-01' } }),
    }),
  });
  assert.match(stdout, /留言期間：各 repo 不同/);
  const rows = stdout.slice(stdout.indexOf('趨勢')).split('\n').filter((l) => /^\| 2026-/.test(l));
  assert.match(rows[0], /^\| 2026-08-01 \| — \|/);
  assert.match(rows[1], /^\| 2026-08-10 \| 各 repo 不同 \|/);
  assert.doesNotMatch(stdout, /### 改動紀錄/);
});

test('names the classifier model and warns when snapshots in the trend used different ones', () => {
  const out = tmp();
  const feedback = (model) => feedbackFixture({ acme__api: summary('acme/api', { accepted: 1 }, { classifier_model: model }) });
  const first = scorecard({ events: eventsFixture(), out, date: '2026-08-01', feedback: feedback('model-a') });
  assert.match(first.stdout, /分類模型：model-a/);
  assert.doesNotMatch(first.stdout, /不同的分類模型/);
  const { stdout } = scorecard({ events: eventsFixture(), out, date: '2026-08-10', feedback: feedback(null) });
  assert.match(stdout, /分類模型：CLI 預設（未固定）/);
  assert.match(stdout, /歷次快照用了不同的分類模型（model-a、CLI 預設（未固定））/);
});

test('shows the local day mra read GitHub beside the period, kept in the snapshot', () => {
  const window = { since: '2026-07-01', until: '2026-08-01' };
  const { stdout, snapshot } = scorecard({
    events: eventsFixture(), out: tmp(), date: '2026-08-10',
    feedback: feedbackFixture({
      // 20:00 UTC is 04:00 the next day at UTC+8, where run() runs the script.
      acme__api: summary('acme/api', {}, { window, read_at: '2026-08-07T20:00:00Z' }),
      acme__web: summary('acme/web', {}, { window, read_at: '2026-08-07T21:30:00Z' }),
    }),
  });
  assert.equal(snapshot.quality.measuredOn, '2026-08-08');
  assert.match(stdout, /^\| 2026-08-10 \| 2026-07-01 至 2026-07-31（2026-08-08 量測） \|/m);
});

test('picks the earliest read by time, not by how the timestamp is written', () => {
  const window = { since: '2026-07-01', until: '2026-08-01' };
  const { snapshot } = scorecard({
    events: eventsFixture(), out: tmp(), date: '2026-08-10',
    feedback: feedbackFixture({
      // 23:30 at +08:00 is 15:30 UTC, an hour before the other read.
      acme__api: summary('acme/api', {}, { window, read_at: '2026-08-07T16:30:00Z' }),
      acme__web: summary('acme/web', {}, { window, read_at: '2026-08-07T23:30:00+08:00' }),
    }),
  });
  assert.equal(snapshot.quality.measuredOn, '2026-08-07');
});

test('falls back to the day the snapshot was made when mra did not record when it read GitHub', () => {
  const { snapshot } = scorecard({
    events: eventsFixture(), out: tmp(), date: '2026-08-10',
    feedback: feedbackFixture({ acme__api: summary('acme/api', {}, { window: { since: '2026-07-01', until: '2026-08-01' } }) }),
  });
  // The script runs at UTC+8 (see run()), so the day is the local one, not the UTC one.
  assert.equal(snapshot.quality.measuredOn, new Date(Date.parse(snapshot.generatedAt) + 8 * 3_600_000).toISOString().slice(0, 10));
});

test('a corrupt earlier snapshot fails the run before the new one is written', () => {
  const out = tmp();
  fs.writeFileSync(path.join(out, '2026-08-01.json'), '{not json');
  const r = run(['--events', eventsFixture(), '--out', out, '--date', '2026-08-10']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /2026-08-01\.json/);
  assert.deepEqual(fs.readdirSync(out), ['2026-08-01.json']);
});

test('refuses a changes.tsv line that is not a date, a tab, and a description, before writing anything', () => {
  const out = tmp();
  fs.writeFileSync(path.join(out, 'changes.tsv'), '2026-07-15 no tab here\n');
  const r = run(['--events', eventsFixture(), '--out', out, '--date', '2026-08-10']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /changes\.tsv line 1/);
  assert.deepEqual(fs.readdirSync(out), ['changes.tsv']);
});

test('keeps an existing snapshot unless told to replace it, and then still lists the date once', () => {
  const events = eventsFixture();
  const out = tmp();
  const window = { since: '2026-07-01', until: '2026-08-01' };
  const first = scorecard({ events, out, date: '2026-08-10',
    feedback: feedbackFixture({ acme__api: summary('acme/api', { accepted: 1 }, { window }) }) });
  const kept = fs.readFileSync(path.join(out, '2026-08-10.json'), 'utf8');
  const refused = run(['--events', events, '--out', out, '--date', '2026-08-10']);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /2026-08-10\.json already exists; pass --replace to measure that date again/);
  assert.equal(fs.readFileSync(path.join(out, '2026-08-10.json'), 'utf8'), kept, 'the snapshot with quality numbers survives');
  const { stdout, snapshot } = scorecard({ events, out, date: '2026-08-10', replace: true });
  assert.equal(snapshot.quality, null);
  assert.notEqual(snapshot.generatedAt, first.snapshot.generatedAt);
  assert.deepEqual(fs.readdirSync(out), ['2026-08-10.json']);
  assert.equal(stdout.slice(stdout.indexOf('趨勢')).split('\n').filter((l) => /^\| 2026-/.test(l)).length, 1);
});

test('runs without a feedback directory and says the quality half is missing', () => {
  const { snapshot, stdout } = scorecard({ events: eventsFixture(), out: tmp(), date: '2026-08-10' });
  assert.equal(snapshot.quality, null);
  assert.match(stdout, /未提供 review-feedback 目錄/);
});

test('refuses a malformed date or a summary that is not mra review-feedback output', () => {
  const bad = run(['--events', eventsFixture(), '--out', tmp(), '--date', '2026-13-01']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /--date/);
  const feedback = feedbackFixture({ acme__api: { hello: 'world' } });
  const wrong = run(['--events', eventsFixture(), '--feedback', feedback, '--out', tmp(), '--date', '2026-08-10']);
  assert.notEqual(wrong.code, 0);
  assert.match(wrong.stderr, /acme__api/);
});

test('writes the first snapshot into an output directory that does not exist yet', () => {
  const out = path.join(tmp(), 'new', 'scorecards');
  const { snapshot } = scorecard({ events: eventsFixture(), out, date: '2026-08-10' });
  assert.equal(snapshot.date, '2026-08-10');
});
