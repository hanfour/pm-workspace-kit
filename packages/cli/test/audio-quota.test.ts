import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as os from "node:os";
import * as path from "node:path";
import { reserveAudioQuota, releaseAudioQuota } from "../src/gateway/audio/quota";

const ORIG = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = ORIG;
describe("reserveAudioQuota", () => {
  let tmp: string;
  const fixedNow = () => Date.parse("2026-06-26T10:00:00Z");
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-q-")); process.env.HOME = tmp; });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.env.HOME = ORIG; });

  it("allows within both caps and accrues", () => {
    const a = reserveAudioQuota({ userId: "U1", minutes: 50, perUserDailyMinutes: 120, globalDailyMinutes: 600, now: fixedNow });
    assert.equal(a.ok, true);
    const b = reserveAudioQuota({ userId: "U1", minutes: 80, perUserDailyMinutes: 120, globalDailyMinutes: 600, now: fixedNow });
    assert.equal(b.ok, false); // 50+80 > 120 per-user
  });
  it("enforces the global cap across users", () => {
    reserveAudioQuota({ userId: "U1", minutes: 100, perUserDailyMinutes: 120, globalDailyMinutes: 150, now: fixedNow });
    const r = reserveAudioQuota({ userId: "U2", minutes: 100, perUserDailyMinutes: 120, globalDailyMinutes: 150, now: fixedNow });
    assert.equal(r.ok, false);
  });
});

describe("releaseAudioQuota", () => {
  let tmp: string;
  const fixedNow = () => Date.parse("2026-06-26T10:00:00Z");
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-q-")); process.env.HOME = tmp; });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.env.HOME = ORIG; });

  it("reserve 50 then release 50: next reserve of 120 succeeds", () => {
    reserveAudioQuota({ userId: "U1", minutes: 50, perUserDailyMinutes: 120, globalDailyMinutes: 600, now: fixedNow });
    releaseAudioQuota({ userId: "U1", minutes: 50, now: fixedNow });
    // Usage should be back to 0 — a full 120-minute reserve should succeed.
    const r = reserveAudioQuota({ userId: "U1", minutes: 120, perUserDailyMinutes: 120, globalDailyMinutes: 600, now: fixedNow });
    assert.equal(r.ok, true);
  });

  it("floor-at-0: releasing more than reserved does not go negative (discriminating)", () => {
    // Release 50 from a zero baseline. A floored impl clamps to 0; an unfloored impl
    // would store -50 globally and per-user.
    releaseAudioQuota({ userId: "U1", minutes: 50, now: fixedNow });
    // Now try to reserve 175 against a globalDailyMinutes of 150.
    // Floored (0 + 175 = 175 > 150)  → deny  (correct)
    // Unfloored (-50 + 175 = 125 ≤ 150) → allow (wrong)
    const r = reserveAudioQuota({ userId: "U1", minutes: 175, perUserDailyMinutes: 9999, globalDailyMinutes: 150, now: fixedNow });
    assert.equal(r.ok, false, "global cap must deny: floored baseline 0+175>150");
  });
});

describe("reserveAudioQuota — global MONTHLY cap", () => {
  let tmp: string;
  const day1 = () => Date.parse("2026-06-26T10:00:00Z");
  const day2 = () => Date.parse("2026-06-27T10:00:00Z"); // different day, same month
  const HIGH = { perUserDailyMinutes: 9999, globalDailyMinutes: 9999 };
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-qm-")); process.env.HOME = tmp; });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.env.HOME = ORIG; });

  it("enforces the monthly cap independent of the daily reset", () => {
    // Daily caps are generous; only the monthly cap binds. Spend on two
    // separate days so the daily counter resets but the monthly accrues.
    const a = reserveAudioQuota({ userId: "U1", minutes: 60, ...HIGH, globalMonthlyMinutes: 100, now: day1 });
    assert.equal(a.ok, true);
    const b = reserveAudioQuota({ userId: "U2", minutes: 60, ...HIGH, globalMonthlyMinutes: 100, now: day2 });
    assert.equal(b.ok, false, "60+60 > 100 monthly even though each day is under the daily cap");
  });

  it("releasing refunds the monthly accumulator", () => {
    reserveAudioQuota({ userId: "U1", minutes: 60, ...HIGH, globalMonthlyMinutes: 100, now: day1 });
    releaseAudioQuota({ userId: "U1", minutes: 60, now: day1 });
    // monthly back to 0 → a fresh 100 reserve fits
    const r = reserveAudioQuota({ userId: "U1", minutes: 100, ...HIGH, globalMonthlyMinutes: 100, now: day2 });
    assert.equal(r.ok, true);
  });

  it("no monthly cap configured → never blocks on monthly", () => {
    for (let i = 0; i < 5; i++) {
      const r = reserveAudioQuota({ userId: "U1", minutes: 100, ...HIGH, now: day1 });
      assert.equal(r.ok, true);
    }
  });

  it("release refunds the RESERVE-time month even when called in a later month", () => {
    const june30 = () => Date.parse("2026-06-30T23:59:00Z");
    const july1 = () => Date.parse("2026-07-01T00:03:00Z");
    reserveAudioQuota({ userId: "U1", minutes: 60, ...HIGH, globalMonthlyMinutes: 100, now: june30 });
    // Job fails after crossing midnight into July; release is called with
    // now=July but reservedAt = the June reserve timestamp.
    releaseAudioQuota({ userId: "U1", minutes: 60, now: july1, reservedAt: june30() });
    // June's monthly accumulator must be back to 0 → a fresh 100-min June reserve fits.
    // (Broken impl refunds July → June stays at 60 → 60+100 > 100 denies.)
    const r = reserveAudioQuota({ userId: "U1", minutes: 100, ...HIGH, globalMonthlyMinutes: 100, now: june30 });
    assert.equal(r.ok, true, "refund must target June (reserve month), not July");
  });
});

describe("atomic audio quota ledger", () => {
  const now = () => Date.parse("2026-06-26T10:00:00Z");
  const reserve = (minutes: number, userId = "U1", cap = 100) => reserveAudioQuota({
    userId, minutes, perUserDailyMinutes: 100, globalDailyMinutes: 100, globalMonthlyMinutes: cap, now,
  });
  let dir: string;
  let home: string;
  const file = (name: string) => path.join(dir, name);
  const legacyDay = "audio-usage-2026-06-26.json";
  const legacyMonth = "audio-usage-month-2026-06.json";
  const ledger = "audio-quota-2026-06.json";

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-quota-"));
    process.env.HOME = home;
    dir = path.join(process.env.HOME, ".pmk", "gateway");
    fs.mkdirSync(dir, { recursive: true });
  });
  afterEach(() => {
    process.env.HOME = ORIG;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function child(code: string) {
    return promisify(execFile)(process.execPath, ["--import", "tsx", "-e", `
      const { reserveAudioQuota } = require(process.argv[1]);
      const fs = require("node:fs");
      const reserve = () => reserveAudioQuota({
        userId: "U1", minutes: 1, perUserDailyMinutes: 100, globalDailyMinutes: 100,
        globalMonthlyMinutes: 100, now: () => ${now()},
      });
      ${code}
    `, require.resolve("../src/gateway/audio/quota")], {
      cwd: path.resolve(__dirname, ".."), env: { ...process.env, HOME: home }, timeout: 15_000,
    });
  }

  it("admits only one process for the last minute", async () => {
    assert.ok(reserve(99).ok);
    const results = await Promise.all([1, 2].map(() => child("console.log(reserve().ok)")));
    assert.deepEqual(results.map(r => r.stdout.trim()).sort(), ["false", "true"]);
    assert.equal(reserve(1).ok, false);
  });

  it("recovers after a child exits between flushing and renaming the new ledger", async () => {
    assert.ok(reserve(99).ok);
    const before = fs.readFileSync(file(ledger));
    await assert.rejects(child(`
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (require("node:path").basename(to) === "${ledger}") process.exit(73);
        return rename(from, to);
      };
      reserve();
    `), { code: 73 });
    assert.deepEqual(fs.readFileSync(file(ledger)), before);
    assert.ok(reserve(1).ok);
    assert.equal(reserve(1).ok, false);
  });

  it("keeps the complete debit if a child exits immediately after publication", async () => {
    assert.ok(reserve(99).ok);
    await assert.rejects(child(`
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (require("node:path").basename(to) === "${ledger}") process.exit(74);
      };
      reserve();
    `), { code: 74 });
    assert.equal(reserve(1, "U2", 200).ok, false);
    const tomorrow = () => now() + 86_400_000;
    assert.equal(reserveAudioQuota({ now: tomorrow, userId: "U2", minutes: 1,
      perUserDailyMinutes: 100, globalDailyMinutes: 100, globalMonthlyMinutes: 100 }).ok, false);
  });

  it("keeps per-user usage when a legacy day understates the total", () => {
    fs.writeFileSync(file(legacyDay), '{"global":10,"perUser":{"U1":60,"U2":30}}');
    assert.equal(reserve(11, "U3").ok, false);
    assert.ok(reserve(10, "U3").ok);
  });

  it("never falls back to old counters for an unsupported ledger version", () => {
    const newer = '{"version":2,"carry":0,"days":{}}';
    fs.writeFileSync(file(ledger), newer);
    assert.throws(() => reserve(1));
    assert.equal(fs.readFileSync(file(ledger), "utf8"), newer);
  });

  it("a failed monthly read cannot charge the day", () => {
    fs.mkdirSync(file(legacyMonth));
    assert.throws(() => reserve(5));
    assert.equal(fs.existsSync(file(legacyDay)), false);
    assert.equal(fs.existsSync(file(ledger)), false);
  });

  it("imports all days once and preserves unallocated legacy monthly usage", () => {
    fs.writeFileSync(file(legacyMonth), '{"global":80}');
    fs.writeFileSync(file(legacyDay), '{"global":30,"perUser":{"U1":30}}');
    fs.writeFileSync(file("audio-usage-2026-06-25.json"), '{"global":20,"perUser":{"U2":20}}');
    assert.equal(reserve(20).ok, true);
    assert.equal(reserve(1).ok, false);
    assert.equal(fs.readFileSync(file(legacyMonth), "utf8"), '{"global":80}');
    fs.writeFileSync(file(legacyMonth), "{");
    releaseAudioQuota({ userId: "U1", minutes: 50, now });
    assert.equal(reserve(51).ok, false);
    assert.equal(reserve(50).ok, true);
  });

  it("uses daily totals when an interrupted legacy write understated the month", () => {
    fs.writeFileSync(file(legacyMonth), '{"global":5}');
    fs.writeFileSync(file("audio-usage-2026-06-25.json"), '{"global":90,"perUser":{"U1":90}}');
    assert.equal(reserve(11).ok, false);
    assert.equal(reserve(10).ok, true);
  });

  it("never refunds another user's minutes", () => {
    assert.ok(reserve(80, "U2").ok);
    assert.ok(reserve(5).ok);
    releaseAudioQuota({ userId: "U1", minutes: 90, now });
    assert.equal(reserve(21).ok, false);
    assert.equal(reserve(20).ok, true);
  });

  for (const name of [legacyDay, legacyMonth, ledger]) {
    it(`refuses to overwrite unreadable ${name}`, () => {
      fs.writeFileSync(file(name), "{");
      assert.throws(() => reserve(1));
      assert.throws(() => releaseAudioQuota({ userId: "U1", minutes: 1, now }));
      assert.equal(fs.readFileSync(file(name), "utf8"), "{");
    });
  }

  it("keeps the previous snapshot on a publication failure for both operations", (t) => {
    assert.ok(reserve(60).ok);
    const before = fs.readFileSync(file(ledger));
    const native = require("node:fs") as typeof fs;
    const rename = native.renameSync;
    const failure = t.mock.method(native, "renameSync", (src: string, dest: string) => {
      if (dest === file(ledger)) throw new Error("simulated disk failure");
      rename(src, dest);
    });
    assert.throws(() => reserve(10), /simulated disk failure/);
    assert.throws(() => releaseAudioQuota({ userId: "U1", minutes: 10, now }), /simulated disk failure/);
    failure.mock.restore();
    assert.deepEqual(fs.readFileSync(file(ledger)), before);
    assert.equal(reserve(41).ok, false);
    assert.equal(reserve(40).ok, true);
  });
});
