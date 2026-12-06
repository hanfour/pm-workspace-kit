import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { withControlLock, type LockDeps } from "../src/gateway/service-control/lock";
import type { PsResult } from "../src/gateway/service-control/observe";

describe("the control lock", () => {
  const home = useIsolatedHome("pmk-control-lock-");
  const deps = (ps: (pid: number) => PsResult, self = { pid: 1000, startMs: 5_000 }): LockDeps => ({
    file: path.join(home.dir(), ".pmk", "gateway", "control.lock"),
    self,
    ps,
  });
  const alive = (startMs: number) => (): PsResult => ({ kind: "running", startMs, command: "node pmk gateway restart" });

  it("is created exclusively, holds pid and start time while the command runs, and is removed after", async () => {
    const d = deps(alive(5_000));
    const r = await withControlLock(d, async () => JSON.parse(fs.readFileSync(d.file, "utf8")));
    assert.deepEqual(r, { kind: "ran", value: { pid: 1000, startMs: 5_000 } });
    assert.equal(fs.existsSync(d.file), false);
  });

  it("a second command finds it held and refuses with the holder's pid; the first is unaffected", async () => {
    const holder = deps(alive(5_000));
    const r = await withControlLock(holder, async () => {
      let ran = false;
      const second = await withControlLock(deps(alive(5_000), { pid: 2000, startMs: 9_000 }), async () => { ran = true; });
      assert.equal(ran, false);
      return second;
    });
    assert.equal(r.kind, "ran");
    const second = r.kind === "ran" ? r.value : undefined;
    assert.equal(second?.kind, "held");
    assert.match(second?.kind === "held" ? second.message : "", /pid 1000/);
  });

  it("is released when the command throws", async () => {
    const d = deps(alive(5_000));
    await assert.rejects(withControlLock(d, async () => { throw new Error("boom"); }), /boom/);
    assert.equal(fs.existsSync(d.file), false);
  });

  const stale = (file: string, text = JSON.stringify({ pid: 1000, startMs: 5_000 })) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  for (const [name, ps, said] of [
    ["its pid is gone", (): PsResult => ({ kind: "gone" }), /pid 1000 is no longer running/],
    ["its pid now runs a process started later", (): PsResult => ({ kind: "running", startMs: 999_000, command: "other" }), /pid 1000 now runs another process/],
  ] as const) {
    it(`a lock whose holder is gone (${name}) is never removed: refuses, says so and gives the command to remove it`, async () => {
      const d = deps(ps, { pid: 2000, startMs: 9_000 });
      const content = JSON.stringify({ pid: 1000, startMs: 5_000 });
      stale(d.file, content);
      let ran = false;
      const r = await withControlLock(d, async () => { ran = true; });
      assert.equal(ran, false);
      assert.equal(r.kind, "held");
      const message = r.kind === "held" ? r.message : "";
      assert.match(message, said);
      assert.ok(message.includes(`\`rm ${d.file}\``), message);
      assert.match(message, /only if no pmk gateway command runs/);
      assert.equal(fs.readFileSync(d.file, "utf8"), content, "the lock is left as it was");
      assert.deepEqual(fs.readdirSync(path.dirname(d.file)), ["control.lock"], "nothing else is created beside it");
    });
  }

  it("a holder whose recorded start is any time after the second ps shows is that holder: held, no rm offered", async () => {
    const d = deps(alive(5_000), { pid: 2000, startMs: 9_000 });
    stale(d.file, JSON.stringify({ pid: 1000, startMs: 5_000 + 3_600_000 }));
    const r = await withControlLock(d, async () => "ran");
    assert.equal(r.kind, "held");
    assert.match(r.kind === "held" ? r.message : "", /pid 1000\) is changing the service/);
    assert.doesNotMatch(r.kind === "held" ? r.message : "", /rm /);
  });

  it("ps cannot tell: the lock counts as held", async () => {
    const d = deps(() => ({ kind: "failed", reason: "timeout" }), { pid: 2000, startMs: 9_000 });
    fs.mkdirSync(path.dirname(d.file), { recursive: true });
    fs.writeFileSync(d.file, JSON.stringify({ pid: 1000, startMs: 5_000 }));
    const r = await withControlLock(d, async () => "ran");
    assert.equal(r.kind, "held");
  });

  for (const text of ["", "{", JSON.stringify({ pid: "x" })]) {
    it(`a lock with no readable holder (${JSON.stringify(text)}) is held and left as it is; the message gives the command to remove it`, async () => {
      const d = deps(alive(5_000), { pid: 2000, startMs: 9_000 });
      stale(d.file, text);
      const r = await withControlLock(d, async () => "ran");
      assert.equal(r.kind, "held");
      const message = r.kind === "held" ? r.message : "";
      assert.ok(message.includes(`\`rm ${d.file}\``), message);
      assert.match(message, /only if no pmk gateway command runs/);
      assert.equal(fs.readFileSync(d.file, "utf8"), text);
    });
  }

  it("does not remove a lock another command holds by the time it finishes", async () => {
    const d = deps(alive(5_000));
    await withControlLock(d, async () => {
      fs.writeFileSync(d.file, JSON.stringify({ pid: 3000, startMs: 1 }));
    });
    assert.equal(JSON.parse(fs.readFileSync(d.file, "utf8")).pid, 3000);
  });
});
