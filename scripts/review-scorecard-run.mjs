#!/usr/bin/env node
// Collects one period of mra review-feedback for every repo the gateway posted
// a review to in that period, then writes the dated review scorecard from it,
// beside a Markdown copy. With no --since and --until it covers the previous
// UTC month, the month the gateway's event log and the scorecard both use.
// No scorecard is written unless every repo's feedback succeeds, so the trend
// never holds a period with repos silently missing.
//
// Usage: review-scorecard-run.mjs [--since YYYY-MM-DD --until YYYY-MM-DD] [--date YYYY-MM-DD]
//
// Env: REVIEW_SCORECARD_BOT_LOGIN  GitHub login the gateway posts reviews as (required)
//      REVIEW_SCORECARD_GH_USER    gh account whose token reads those repos (default: gh's active account)
//      REVIEW_SCORECARD_CLASSIFIER_MODEL  model that classifies replies; set it so every month uses the same one
//      MRA_HOME                    default ~/multi-repo-agent
//      PMK_GATEWAY_DIR             default ~/.pmk/gateway
//      REVIEW_FEEDBACK_ROOT        default ~/.mra/review-feedback-runs
//      REVIEW_SCORECARD_OUT        default ~/.pmk/review-scorecards
//      REVIEW_SCORECARD_NOTIFY=0   no macOS notification when the run ends
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SCORECARD = fileURLToPath(new URL('./review-scorecard.mjs', import.meta.url));
const EVENT_FILE_RE = /^events(-\d{4}-\d{2})?\.log$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// The repo name becomes a directory name and a command argument.
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

class RunError extends Error {}

const isoDay = (d) => d.toISOString().slice(0, 10);
const isRealDate = (s) => DATE_RE.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`))
  && isoDay(new Date(`${s}T00:00:00Z`)) === s;

function previousUtcMonth(now) {
  const [y, m] = [now.getUTCFullYear(), now.getUTCMonth()];
  return { since: isoDay(new Date(Date.UTC(y, m - 1, 1))), until: isoDay(new Date(Date.UTC(y, m, 1))) };
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function config(argv, env) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: { since: { type: 'string' }, until: { type: 'string' }, date: { type: 'string' } },
  });
  if ((values.since === undefined) !== (values.until === undefined)) throw new RunError('--since and --until go together');
  const window = values.since === undefined ? previousUtcMonth(new Date()) : { since: values.since, until: values.until };
  for (const [flag, value] of [...Object.entries(window), ['date', values.date ?? localToday()]])
    if (!isRealDate(value)) throw new RunError(`--${flag} must be a real YYYY-MM-DD date, got "${value}"`);
  if (window.since >= window.until) throw new RunError('--since must be before --until');
  if (!env.REVIEW_SCORECARD_BOT_LOGIN) throw new RunError('REVIEW_SCORECARD_BOT_LOGIN is not set');
  const home = os.homedir();
  return {
    window,
    date: values.date ?? localToday(),
    botLogin: env.REVIEW_SCORECARD_BOT_LOGIN,
    ghUser: env.REVIEW_SCORECARD_GH_USER || null,
    classifierModel: env.REVIEW_SCORECARD_CLASSIFIER_MODEL || null,
    mraHome: env.MRA_HOME || path.join(home, 'multi-repo-agent'),
    events: env.PMK_GATEWAY_DIR || path.join(home, '.pmk', 'gateway'),
    feedbackRoot: env.REVIEW_FEEDBACK_ROOT || path.join(home, '.mra', 'review-feedback-runs'),
    out: env.REVIEW_SCORECARD_OUT || path.join(home, '.pmk', 'review-scorecards'),
    notify: env.REVIEW_SCORECARD_NOTIFY !== '0' && process.platform === 'darwin',
  };
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Repos with a review.posted event whose `at` falls in [since, until), by UTC date. */
function reposReviewedIn(dir, { since, until }) {
  const posted = fs.readdirSync(dir).filter((f) => EVENT_FILE_RE.test(f))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').map(parseLine))
    .filter((e) => e?.type === 'review.posted' && typeof e.at === 'string' && e.at >= since && e.at < until);
  const names = [...new Set(posted.map((e) => String(e.repo)))].sort();
  const rejected = names.filter((r) => !REPO_RE.test(r) || r.split('/').includes('..'));
  if (rejected.length)
    process.stderr.write(`review-scorecard-run: skipped ${rejected.length} event whose repo is not owner/name: ${rejected.join(', ')}\n`);
  return names.filter((r) => !rejected.includes(r));
}

function ghToken(user) {
  const r = spawnSync('gh', ['auth', 'token', '--user', user], { encoding: 'utf8' });
  const token = r.stdout?.trim();
  if (r.status !== 0 || !token)
    throw new RunError(`cannot read a GitHub token for ${user}: ${r.stderr?.trim() || r.error?.message || 'gh printed nothing'}`);
  return token;
}

function readSummary(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Runs review-feedback for each repo; returns one line per repo that failed. */
function collect(cfg, repos, dir, env) {
  const script = path.join(cfg.mraHome, 'scripts', 'review-feedback.sh');
  return repos.flatMap((repo) => {
    const name = repo.replace('/', '__');
    const out = path.join(dir, name);
    const r = spawnSync('bash', [script, '--repo', repo, '--bot-login', cfg.botLogin,
      '--since', cfg.window.since, '--until', cfg.window.until,
      ...(cfg.classifierModel ? ['--model', cfg.classifierModel] : []), '--out', out], { encoding: 'utf8', env });
    fs.writeFileSync(path.join(dir, `${name}.log`), `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `${r.error.message}\n` : ''}`);
    if (r.status !== 0) return [`${repo}: review-feedback exited ${r.status ?? r.signal ?? r.error?.message}`];
    const summary = readSummary(path.join(out, 'summary.json'));
    if (summary?.window?.since !== cfg.window.since || summary?.window?.until !== cfg.window.until)
      return [`${repo}: ${script} does not record the window it covered; update ${cfg.mraHome}`];
    if (summary.classifier_failed !== 0)
      return [`${repo}: ${summary.classifier_failed} replies could not be classified (see ${path.join(out, 'classifier-failures')})`];
    return [];
  });
}

function notify(cfg, message) {
  if (!cfg?.notify) return;
  const r = spawnSync('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "PMK review 成績單"',
    '-e', 'end run', message], { encoding: 'utf8' });
  if (r.status !== 0) process.stderr.write(`review-scorecard-run: notification failed: ${r.stderr?.trim() || r.error?.message}\n`);
}

function main(cfg) {
  const dir = path.join(cfg.feedbackRoot, `${cfg.window.since}_${cfg.window.until}`);
  fs.mkdirSync(dir, { recursive: true });
  const repos = reposReviewedIn(cfg.events, cfg.window);
  const env = cfg.ghUser ? { ...process.env, GH_TOKEN: ghToken(cfg.ghUser) } : process.env;
  const failures = collect(cfg, repos, dir, env);
  if (failures.length)
    throw new RunError(`no scorecard written; ${failures.length} of ${repos.length} repos failed (logs in ${dir}):\n${failures.join('\n')}`);
  const r = spawnSync(process.execPath, [SCORECARD, '--events', cfg.events, '--feedback', dir, '--out', cfg.out, '--date', cfg.date],
    { encoding: 'utf8' });
  if (r.status !== 0) throw new RunError(`review-scorecard failed: ${r.stderr.trim()}`);
  const markdown = path.join(cfg.out, `${cfg.date}.md`);
  fs.writeFileSync(`${markdown}.tmp`, r.stdout);
  fs.renameSync(`${markdown}.tmp`, markdown);
  process.stdout.write(`review-scorecard-run: ${repos.length} repos, ${cfg.window.since} to ${cfg.window.until}; wrote ${markdown}\n`);
  return `${cfg.date} 已產生（${repos.length} 個 repo），${markdown}`;
}

let cfg = null;
try {
  cfg = config(process.argv.slice(2), process.env);
  notify(cfg, main(cfg));
} catch (err) {
  const expected = err instanceof RunError || String(err?.code).startsWith('ERR_PARSE_ARGS');
  process.stderr.write(`review-scorecard-run: ${expected ? err.message : err?.stack ?? err}\n`);
  notify(cfg, `沒有產生成績單：${String(err?.message ?? err).split('\n')[0]}`);
  process.exit(1);
}
