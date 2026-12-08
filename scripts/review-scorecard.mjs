#!/usr/bin/env node
// Dated review scorecard: process numbers from the gateway event log, quality
// numbers from mra review-feedback output, and a trend across every snapshot
// already in the output directory.
//
// Usage: review-scorecard.mjs [--events DIR] [--feedback DIR] [--out DIR]
//                             [--date YYYY-MM-DD] [--min-sample N] [--replace]
//
// A snapshot is a measurement taken on one day and is never replaced unless
// --replace says so: a rerun reads replies and merges later, and the
// classifier does not label every reply the same way twice.
//
// An optional <out>/changes.tsv ("YYYY-MM-DD<TAB>change" per line, # for
// comments) lists dated changes, so a reader can tell which snapshots come
// before and after each one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const SCHEMA = 'pmk.review-scorecard/v1';
const DAY_MS = 86_400_000;
const HANDOVER_WINDOW_MS = 5_000;
const EVENT_FILE_RE = /^events(-\d{4}-\d{2})?\.log$/;
const SNAPSHOT_FILE_RE = /^\d{4}-\d{2}-\d{2}\.json$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LABELS = ['accepted', 'rejected', 'disputed-scope', 'other', 'unanswered'];
const SMALL = '樣本不足，只看方向';

// A skip that carries a failureClass is a failure, whatever its reason. Older
// events have none and are sorted by reason. Unlisted reasons are "other": a
// new reason shows up by name instead of silently inflating the failure count.
const SKIP_CATEGORY = {
  'mra-failed': 'failure',
  error: 'failure',
  'review-incomplete': 'failure',
  'review-out-of-time': 'failure',
  busy: 'capacity',
};

class InputError extends Error {}

function cli(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      events: { type: 'string', default: path.join(os.homedir(), '.pmk', 'gateway') },
      feedback: { type: 'string' },
      out: { type: 'string', default: path.join(os.homedir(), '.pmk', 'review-scorecards') },
      date: { type: 'string', default: localDay(new Date()) },
      'min-sample': { type: 'string', default: '20' },
      replace: { type: 'boolean', default: false },
    },
  });
  const { date } = values;
  const dayStart = Date.parse(`${date}T00:00:00Z`);
  if (!DATE_RE.test(date) || !Number.isFinite(dayStart) || new Date(dayStart).toISOString().slice(0, 10) !== date)
    throw new InputError(`--date must be a real YYYY-MM-DD date, got "${date}"`);
  const minSample = Number(values['min-sample']);
  if (!Number.isInteger(minSample) || minSample < 1) throw new InputError('--min-sample must be a positive integer');
  for (const [flag, dir] of [['--events', values.events], ['--feedback', values.feedback]])
    if (dir !== undefined && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
      throw new InputError(`${flag} is not a directory: ${dir}`);
  return { events: values.events, feedback: values.feedback, out: values.out, date, minSample, replace: values.replace };
}

function localDay(d) {
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

function readEvents(dir) {
  const files = fs.readdirSync(dir).filter((f) => EVENT_FILE_RE.test(f)).sort();
  const parsed = files.flatMap((f) =>
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter((l) => l.trim()).map(parseEventLine));
  return { files, events: parsed.filter(Boolean), malformedLines: parsed.filter((e) => !e).length };
}

function parseEventLine(line) {
  try {
    const e = JSON.parse(line);
    return typeof e?.type === 'string' && typeof e.at === 'string' && Number.isFinite(Date.parse(e.at)) ? e : null;
  } catch {
    return null;
  }
}

/** Linear interpolation between closest ranks, the same as Excel PERCENTILE.INC. */
function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (sorted.length - 1) * p;
  const lo = Math.floor(rank);
  return sorted[lo] + (sorted[Math.ceil(rank)] - sorted[lo]) * (rank - lo);
}

const round1 = (x) => (x === null ? null : Math.round(x * 10) / 10);
const roundInt = (x) => (x === null ? null : Math.round(x));

function categorize(skips) {
  const empty = () => ({ total: 0, reasons: {} });
  return skips.reduce((acc, e) => {
    const key = typeof e.failureClass === 'string' ? 'failure' : SKIP_CATEGORY[e.reason] ?? 'other';
    const bucket = acc[key];
    return {
      ...acc,
      [key]: { total: bucket.total + 1, reasons: { ...bucket.reasons, [e.reason]: (bucket.reasons[e.reason] ?? 0) + 1 } },
    };
  }, { failure: empty(), capacity: empty(), other: empty() });
}

/**
 * Triggers that are not a request of their own. `:a:` without an approve offer logs an approve
 * trigger and then hands the same request to the `:cr:` path, which logs a review trigger for it
 * milliseconds later, possibly in the next month; the pair counts once. An `:a:` that named no
 * PR logs a trigger and stops, where a `:cr:` like it logs nothing.
 */
function nonRequests(events) {
  const triggers = events.filter((e) => e.type === 'review.triggered');
  const handedOver = (a) => triggers.some((r) => {
    const gap = Date.parse(r.at) - Date.parse(a.at);
    return r.intent === 'review' && r.actor === a.actor && r.channelId === a.channelId
      && gap >= 0 && gap <= HANDOVER_WINDOW_MS;
  });
  return new Set(triggers.filter((e) => e.intent === 'approve' && (e.prCount === 0 || handedOver(e))));
}

function monthMetrics(month, events, cutoffMs, skipTriggers) {
  const of = (type) => events.filter((e) => e.type === type);
  const posted = of('review.posted');
  const durations = posted.map((e) => e.durationMs).filter(Number.isFinite);
  const comments = posted.map((e) => e.commentCount).filter(Number.isFinite);
  const [y, m] = month.split('-').map(Number);
  return {
    month,
    complete: cutoffMs >= Date.UTC(y, m, 1),
    triggered: of('review.triggered').filter((e) => !skipTriggers.has(e)).length,
    posted: posted.length,
    durationMs: { n: durations.length, p50: roundInt(percentile(durations, 0.5)), p90: roundInt(percentile(durations, 0.9)) },
    comments: {
      n: comments.length,
      p50: round1(percentile(comments, 0.5)),
      p90: round1(percentile(comments, 0.9)),
      max: comments.length ? Math.max(...comments) : null,
    },
    changesRequested: { count: posted.filter((e) => e.status === 'CHANGES_REQUESTED').length, n: posted.length },
    skipped: categorize(of('review.skipped')),
    approved: of('review.approved').length,
    deduped: of('review.deduped').length,
  };
}

function summarizeProcess(events, cutoffMs) {
  const review = events.filter((e) => e.type.startsWith('review.') && Date.parse(e.at) < cutoffMs);
  // The UTC month of `at`, the same month the gateway partitions its log by.
  const monthKey = (e) => new Date(Date.parse(e.at)).toISOString().slice(0, 7);
  const months = [...new Set(review.map(monthKey))].sort();
  const skipTriggers = nonRequests(review);
  return months.map((month) => monthMetrics(month, review.filter((e) => monthKey(e) === month), cutoffMs, skipTriggers));
}

const precisionOf = (accepted, denominator) => ({ accepted, denominator, value: denominator ? accepted / denominator : null });

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new InputError(`cannot read ${file}: ${err.message}`);
  }
}

function readSummary(dir, name) {
  const file = path.join(dir, name, 'summary.json');
  const s = readJson(file);
  if (typeof s?.repo !== 'string' || !Number.isInteger(s.total_comments) || !s.labels || typeof s.labels !== 'object'
    || !Number.isInteger(s.precision?.accepted) || !Number.isInteger(s.precision?.denominator))
    throw new InputError(`${file} is not an mra review-feedback summary`);
  const labels = Object.fromEntries(LABELS.map((l) => [l, s.labels[l] ?? 0]));
  return {
    repo: s.repo,
    window: windowOf(s.window),
    classifierModel: typeof s.classifier_model === 'string' ? s.classifier_model : null,
    readAt: typeof s.read_at === 'string' && Number.isFinite(Date.parse(s.read_at)) ? s.read_at : null,
    totalComments: s.total_comments,
    answered: s.total_comments - labels.unanswered,
    classifierFailed: s.classifier_failed ?? 0,
    labels,
    precision: precisionOf(s.precision.accepted, s.precision.denominator),
    ...(s.code_changed === undefined ? {} : { codeChanged: s.code_changed }),
  };
}

/** The comment period mra recorded (since inclusive, until exclusive); summaries older than that field have none. */
function windowOf(raw) {
  const day = (x) => (typeof x === 'string' && DATE_RE.test(x) ? x : null);
  return raw && typeof raw === 'object' ? { since: day(raw.since), until: day(raw.until) } : null;
}

const distinctWindows = (repos) =>
  [...new Map(repos.map((r) => [JSON.stringify(r.window), r.window])).values()];

function summarizeQuality(dir) {
  const names = fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'summary.json')))
    .map((d) => d.name).sort();
  const repos = names.map((name) => readSummary(dir, name));
  const sum = (items, pick) => items.reduce((a, x) => a + pick(x), 0);
  const headlines = repos.map((r) => codeChangedHeadline(r.codeChanged)).filter(Boolean);
  return {
    repos,
    windows: distinctWindows(repos),
    classifierModels: [...new Set(repos.map((r) => r.classifierModel))],
    // Kept as a local day so a later render in another time zone shows the same date.
    measuredOn: localDay(new Date(Math.min(...repos.map((r) => Date.parse(r.readAt)).filter(Number.isFinite), Date.now()))),
    total: {
      totalComments: sum(repos, (r) => r.totalComments),
      answered: sum(repos, (r) => r.answered),
      classifierFailed: sum(repos, (r) => r.classifierFailed),
      labels: Object.fromEntries(LABELS.map((l) => [l, sum(repos, (r) => r.labels[l])])),
      precision: precisionOf(sum(repos, (r) => r.precision.accepted), sum(repos, (r) => r.precision.denominator)),
      codeChanged: headlines.length === 0 ? null : withRate(Object.fromEntries(
        CODE_CHANGED_COUNTS.map((k) => [k, sum(headlines, (h) => h[k])]))),
    },
  };
}

const CODE_CHANGED_COUNTS = ['comments', 'changed', 'unchanged', 'unknown'];

/** mra's code_changed counts, when the summary has them; any other shape is shown raw. */
function codeChangedHeadline(raw) {
  if (!Number.isInteger(raw?.changed) || !Number.isInteger(raw?.unchanged)) return undefined;
  return Object.fromEntries(CODE_CHANGED_COUNTS.map((k) => [k, Number.isInteger(raw[k]) ? raw[k] : 0]));
}

const withRate = (h) => ({ ...h, rate: h.changed + h.unchanged ? h.changed / (h.changed + h.unchanged) : null });

function readChanges(out) {
  const file = path.join(out, 'changes.tsv');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((line, i) => {
    if (!line.trim() || line.startsWith('#')) return [];
    const m = /^(\d{4}-\d{2}-\d{2})\t(.*\S.*)$/.exec(line);
    if (!m) throw new InputError(`${file} line ${i + 1} is not "YYYY-MM-DD<TAB>change": ${line}`);
    return [{ date: m[1], change: m[2].trim() }];
  }).sort((a, b) => a.date.localeCompare(b.date));
}

function readHistory(out) {
  if (!fs.existsSync(out)) return [];
  return fs.readdirSync(out).filter((f) => SNAPSHOT_FILE_RE.test(f)).sort()
    .map((f) => readJson(path.join(out, f)))
    .filter((s) => s.schema === SCHEMA);
}

const sec = (ms) => (ms === null ? '—' : `${Math.round(ms / 1000)}s`);
const small = (n, min) => (n < min ? `，${SMALL}` : '');
const share = (count, n, min) => (n ? `${Math.round((100 * count) / n)}%（${count}/${n}${small(n, min)}）` : '—');
const withN = (text, n, min) => (n ? `${text}（n=${n}${small(n, min)}）` : '—');
const reasons = (b) => (b.total ? `${b.total}：${Object.entries(b.reasons).map(([r, c]) => `${r} ${c}`).join('、')}` : '0');
const num = (x) => (x === null ? '—' : String(x));
const dayBefore = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

/** The comment period, and the day its replies and merges were read: later reads see more of both. */
function period(snapshot) {
  const windows = snapshot.quality?.windows;
  if (!windows?.length || (windows.length === 1 && windows[0] === null)) return '—';
  if (windows.length > 1) return '各 repo 不同';
  const { since, until } = windows[0];
  const measuredOn = snapshot.quality.measuredOn ?? localDay(new Date(snapshot.generatedAt));
  return `${since ?? '最早'} 至 ${until ? dayBefore(until) : '執行當日'}（${measuredOn} 量測）`;
}

const modelName = (m) => m ?? 'CLI 預設（未固定）';

/**
 * 95% Wilson score interval for part/n. Two snapshots whose intervals overlap
 * cannot be told apart, which is the honest reading of most month-to-month
 * moves at these sample sizes (e.g. 0.34 of 230 vs 0.28 of 85).
 */
function wilson(part, n) {
  const z = 1.96, p = part / n, z2n = (z * z) / n;
  const centre = (p + z2n / 2) / (1 + z2n);
  const half = (z * Math.sqrt(p * (1 - p) / n + z2n / (4 * n))) / (1 + z2n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}
const ratio = (part, n, min) => {
  if (!n) return '—（n=0）';
  const [lo, hi] = wilson(part, n);
  return `${(part / n).toFixed(2)}（${part}/${n}，95% 區間 ${lo.toFixed(2)}–${hi.toFixed(2)}${small(n, min)}）`;
};
const precisionCell = (p, min) => ratio(p.accepted, p.denominator, min);
const codeChangedCell = (h, min) => ratio(h.changed, h.changed + h.unchanged, min);

function codeChangedLine(name, raw, min) {
  const h = codeChangedHeadline(raw);
  return h
    ? `- ${name}：changed ${h.changed}、unchanged ${h.unchanged}、unknown ${h.unknown}，${codeChangedCell(h, min)}`
    : `- ${name}：${JSON.stringify(raw)}`;
}

function table(header, rows) {
  return [`| ${header.join(' | ')} |`, `| ${header.map((_, i) => (i === 0 ? '---' : '---:')).join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

function processSection(snapshot, min) {
  const rows = snapshot.process.months.map((m) => [
    m.complete ? m.month : `${m.month}（未完整）`,
    m.triggered,
    m.posted < min ? `${m.posted}（${SMALL}）` : m.posted,
    `${sec(m.durationMs.p50)} / ${sec(m.durationMs.p90)}`,
    `${num(m.comments.p50)} / ${num(m.comments.p90)} / ${num(m.comments.max)}`,
    share(m.changesRequested.count, m.changesRequested.n, min),
    reasons(m.skipped.failure),
    reasons(m.skipped.capacity),
    reasons(m.skipped.other),
    m.approved,
    m.deduped,
  ]);
  return table(['月份（UTC）', '觸發', '貼出', '耗時 p50 / p90', '每次留言 p50 / p90 / 最大', 'CHANGES_REQUESTED',
    '失敗', '容量', '其他略過', 'approve', '去重'], rows);
}

function qualitySection(quality, generatedAt, min) {
  if (!quality) return '未提供 review-feedback 目錄，這份快照沒有品質指標。';
  const row = (name, r) => [name, r.totalComments, r.answered, ...LABELS.map((l) => r.labels[l]), precisionCell(r.precision, min)];
  const lines = [`留言期間：${period({ quality, generatedAt })}`,
    `分類模型：${(quality.classifierModels ?? [null]).map(modelName).join('、')}`, '', table(['repo', '留言', '已回覆', ...LABELS, 'precision'],
    [...quality.repos.map((r) => row(r.repo, r)), row('合計', quality.total)])];
  const changed = quality.repos.filter((r) => r.codeChanged !== undefined);
  if (changed.length) {
    lines.push('', '留言後程式碼有沒有改（code_changed，比例 = changed / (changed + unchanged)）：',
      ...changed.map((r) => codeChangedLine(r.repo, r.codeChanged, min)));
    if (quality.total.codeChanged) lines.push(codeChangedLine('合計', quality.total.codeChanged, min));
  }
  if (quality.total.classifierFailed) lines.push('', `分類器失敗 ${quality.total.classifierFailed} 則，這些回覆計入 other。`);
  return lines.join('\n');
}

function trendSection(history, min) {
  const rows = history.map((s) => {
    const m = s.process.months.filter((x) => x.complete).at(-1);
    const q = s.quality?.total;
    return [
      s.date,
      period(s),
      m?.month ?? '—',
      m ? withN(sec(m.durationMs.p50), m.durationMs.n, min) : '—',
      m ? share(m.changesRequested.count, m.changesRequested.n, min) : '—',
      m ? `${m.skipped.failure.total} / ${m.posted}` : '—',
      q ? q.totalComments : '—',
      q ? q.answered : '—',
      q ? precisionCell(q.precision, min) : '—',
      q?.codeChanged ? codeChangedCell(q.codeChanged, min) : '—',
    ];
  });
  return table(['快照', '留言期間', '比較月份', '耗時 p50', 'CHANGES_REQUESTED', '失敗 / 貼出', '留言', '已回覆', 'precision',
    '留言後改了程式碼'], rows);
}

function modelWarning(history) {
  const models = [...new Set(history.filter((s) => s.quality?.repos?.length)
    .flatMap((s) => s.quality.classifierModels ?? [null]))];
  return models.length > 1
    ? [`⚠️ 歷次快照用了不同的分類模型（${models.map(modelName).join('、')}），precision 換了量尺，不能直接比較。`, '']
    : [];
}

function changesSection(changes) {
  if (!changes.length) return [];
  return ['### 改動紀錄', '', ...changes.map((c) => `- ${c.date}：${c.change}`), '',
    '要比較某項改動前後，只看留言期間整段落在改動日之前或之後的快照；跨過改動日的快照兩邊都有。', ''];
}

function render(snapshot, history, min, changes) {
  const s = snapshot.sources;
  return [
    `## Review 成績單 ${snapshot.date}`,
    '',
    `事件來源 ${s.events}，${s.eventFiles.length} 個檔案，計到 ${snapshot.cutoff} 之前；${snapshot.process.malformedLines} 行無法解析，已略過。`,
    s.feedback ? `回饋來源 ${s.feedback}。` : '',
    '',
    '### 流程，依月份',
    '',
    processSection(snapshot, min),
    '',
    '### 品質（mra review-feedback）',
    '',
    qualitySection(snapshot.quality, snapshot.generatedAt, min),
    '',
    '### 趨勢（歷次快照）',
    '',
    trendSection(history, min),
    '',
    ...modelWarning(history),
    ...changesSection(changes),
    `百分位數用線性內插（同 Excel PERCENTILE.INC）。比較月份是快照日期之前最後一個完整的 UTC 月份。precision 的 n 是 accepted + rejected。n 低於 ${min} 的數字標「${SMALL}」，不當結論。比例旁的 95% 區間（Wilson）若與另一次快照的區間重疊，代表兩者分不出差別，不能說是進步或退步。留言期間後面是讀取回覆與合併狀態的日期，讀得越晚兩者累積越多、unknown 越少，量測日相差很多的快照不宜直接比較。`,
  ].join('\n');
}

function main() {
  const args = cli(process.argv.slice(2));
  const target = path.join(args.out, `${args.date}.json`);
  if (fs.existsSync(target) && !args.replace)
    throw new InputError(`${target} already exists; pass --replace to measure that date again`);
  const cutoffMs = Math.min(Date.parse(`${args.date}T00:00:00Z`) + DAY_MS, Date.now());
  const { files, events, malformedLines } = readEvents(args.events);
  const changes = readChanges(args.out);
  const snapshot = {
    schema: SCHEMA,
    date: args.date,
    generatedAt: new Date().toISOString(),
    cutoff: new Date(cutoffMs).toISOString(),
    sources: { events: path.resolve(args.events), eventFiles: files, feedback: args.feedback ? path.resolve(args.feedback) : null },
    process: { malformedLines, months: summarizeProcess(events, cutoffMs) },
    quality: args.feedback ? summarizeQuality(args.feedback) : null,
  };
  // Render first, so an unreadable earlier snapshot fails the run before this one is written.
  const history = [...readHistory(args.out).filter((s) => s.date !== args.date), snapshot]
    .sort((a, b) => a.date.localeCompare(b.date));
  const markdown = render(snapshot, history, args.minSample, changes);
  fs.mkdirSync(args.out, { recursive: true });
  fs.writeFileSync(`${target}.tmp`, `${JSON.stringify(snapshot, null, 2)}\n`);
  fs.renameSync(`${target}.tmp`, target);
  process.stdout.write(`${markdown}\n`);
}

try {
  main();
} catch (err) {
  const expected = err instanceof InputError || String(err?.code).startsWith('ERR_PARSE_ARGS');
  process.stderr.write(`review-scorecard: ${expected ? err.message : err?.stack ?? err}\n`);
  process.exit(1);
}
