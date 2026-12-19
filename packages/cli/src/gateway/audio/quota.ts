import * as fs from "node:fs";
import * as path from "node:path";
import { homeDir } from "../../home";
import { withDirectoryLockSync } from "../directory-lock";
import { isRecord, writeJsonFile } from "../json-store";

interface DayUsage {
  global: number;
  perUser: Record<string, number>;
}

interface MonthUsage {
  version: 1;
  carry: number;
  days: Record<string, DayUsage>;
}

// The coordinator bills whole minutes. Check sums too, before persisting them.
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid audio quota count");
  return value;
}

// Only a missing file means unused quota. A dangling link, unreadable file,
// or parse failure must never reset a budget or expose its contents.
function readUsage(file: string): Record<string, unknown> | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error("Invalid audio quota file");
  const raw = fs.readFileSync(file, "utf8");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Invalid audio quota JSON");
  }
  if (!isRecord(value)) throw new Error("Invalid audio quota record");
  return value;
}

function parseDay(value: unknown, legacy = false): DayUsage {
  if (!isRecord(value) || !isRecord(value.perUser))
    throw new Error("Invalid audio quota day");
  const perUser: Record<string, number> = Object.create(null);
  let sum = 0;
  for (const [id, minutes] of Object.entries(value.perUser)) {
    perUser[id] = count(minutes);
    sum = count(sum + perUser[id]);
  }
  const global = count(value.global);
  if (!legacy && global < sum) throw new Error("Inconsistent audio quota day");
  return { global: Math.max(global, sum), perUser };
}

function monthlyTotal(usage: MonthUsage): number {
  return Object.values(usage.days).reduce((sum, day) => count(sum + day.global), usage.carry);
}

function loadMonth(dir: string, month: string, stored?: Record<string, unknown>): MonthUsage {
  const usage: MonthUsage = { version: 1, carry: 0, days: {} };
  const lastDay = new Date(`${month}-01`);
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
  const dates = Array.from({ length: lastDay.getUTCDate() },
    (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);

  if (stored) {
    if (stored.version !== 1 || !isRecord(stored.days))
      throw new Error("Invalid audio quota month");
    usage.carry = count(stored.carry);
    for (const [date, day] of Object.entries(stored.days)) {
      if (!dates.includes(date)) throw new Error("Invalid audio quota date");
      usage.days[date] = parseDay(day);
    }
    return usage;
  }

  // The old day and month files could diverge after a partial write. Keep
  // excess monthly usage unattributed so a refund cannot erase it.
  const old = readUsage(path.join(dir, `audio-usage-month-${month}.json`));
  for (const date of dates) {
    const day = readUsage(path.join(dir, `audio-usage-${date}.json`));
    if (day) usage.days[date] = parseDay(day, true);
  }
  if (old) usage.carry = Math.max(0, count(old.global) - monthlyTotal(usage));
  return usage;
}

function updateQuota(
  timestamp: number,
  userId: string,
  minutes: number,
  change: (day: DayUsage, userUsed: number, total: number) => string | undefined,
): { ok: true } | { ok: false; reason: string } {
  count(minutes);
  const date = new Date(timestamp).toISOString().slice(0, 10);
  const month = date.slice(0, 7);
  const dir = path.join(homeDir(), ".pmk", "gateway");
  const file = path.join(dir, `audio-quota-${month}.json`);
  return withDirectoryLockSync(`${file}.lock`, () => {
    const stored = readUsage(file);
    const usage = loadMonth(dir, month, stored);
    const day = usage.days[date] ?? { global: 0, perUser: Object.create(null) };
    const reason = change(day, day.perUser[userId] ?? 0, monthlyTotal(usage));
    if (!reason) usage.days[date] = day;
    // Commit the migration even when the first reservation is denied.
    if (!stored || !reason) writeJsonFile(file, usage, { mode: 0o600 });
    return reason ? { ok: false, reason } : { ok: true };
  });
}

export function reserveAudioQuota(args: {
  userId: string;
  minutes: number;
  perUserDailyMinutes: number;
  globalDailyMinutes: number;
  /** Whole-workspace monthly ceiling in minutes; omit to disable the monthly cap. */
  globalMonthlyMinutes?: number;
  now?: () => number;
}): { ok: true } | { ok: false; reason: string } {
  const now = args.now?.() ?? Date.now();
  for (const cap of [args.perUserDailyMinutes, args.globalDailyMinutes, args.globalMonthlyMinutes]) {
    if (cap !== undefined && (!Number.isFinite(cap) || cap < 0)) throw new Error("Invalid audio quota limit");
  }
  return updateQuota(now, args.userId, args.minutes, (day, userUsed, total) => {
    const userNext = count(userUsed + args.minutes);
    const dayNext = count(day.global + args.minutes);
    const monthNext = count(total + args.minutes);
    if (userNext > args.perUserDailyMinutes)
      return `已達每人每日音訊上限（${args.perUserDailyMinutes} 分鐘）,請明天再試`;
    if (dayNext > args.globalDailyMinutes)
      return `已達全域每日音訊上限（${args.globalDailyMinutes} 分鐘）,請稍後再試`;
    if (args.globalMonthlyMinutes !== undefined && monthNext > args.globalMonthlyMinutes)
      return `已達全域每月音訊上限（${args.globalMonthlyMinutes} 分鐘）,請下個月再試`;
    day.global = dayNext;
    day.perUser[args.userId] = userNext;
    return undefined;
  });
}

export function releaseAudioQuota(args: {
  userId: string;
  minutes: number;
  now?: () => number;
  /**
   * Timestamp the quota was RESERVED at. Refunds the reserve-time day/month
   * buckets rather than wall-clock-at-release, so a job that crosses a day or
   * month boundary refunds the same file it charged (otherwise the refund hits
   * a fresh next-period file — a no-op — and the charged period leaks minutes).
   */
  reservedAt?: number;
}): void {
  const ts = args.reservedAt ?? args.now?.() ?? Date.now();
  updateQuota(ts, args.userId, args.minutes, (day, userUsed) => {
    const refund = Math.min(args.minutes, userUsed);
    day.global -= refund;
    day.perUser[args.userId] = userUsed - refund;
    return undefined;
  });
}
