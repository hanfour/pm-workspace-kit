import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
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
