import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useIsolatedHome } from "./helpers/isolated-home";
import { withControlLock, type LockDeps } from "../src/gateway/service-control/lock";
import type { PsResult } from "../src/gateway/service-control/observe";

describe("the control lock", () => {
  const home = useIsolatedHome("pmk-control-lock-");
  const said: string[] = [];
  const deps = (ps: (pid: number) => PsResult, self = { pid: 1000, startMs: 5_000 }): LockDeps => ({
    file: path.join(home.dir(), ".pmk", "gateway", "control.lock"),
    self,
    ps,
    say: (l) => said.push(l),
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

  for (const [name, ps] of [
    ["its holder has exited", (): PsResult => ({ kind: "gone" })],
    ["its pid now runs a later process", (): PsResult => ({ kind: "running", startMs: 999_000, command: "other" })],
  ] as const) {
    it(`a lock whose holder is no longer that process (${name}) is replaced, and it says so`, async () => {
      const d = deps(ps, { pid: 2000, startMs: 9_000 });
      fs.mkdirSync(path.dirname(d.file), { recursive: true });
      fs.writeFileSync(d.file, JSON.stringify({ pid: 1000, startMs: 5_000 }));
      said.length = 0;
      const r = await withControlLock(d, async () => "ran");
      assert.deepEqual(r, { kind: "ran", value: "ran" });
      assert.match(said.join("\n"), /replaced a stale control lock left by pid 1000/);
    });
  }

  it("ps cannot tell: the lock counts as held", async () => {
    const d = deps(() => ({ kind: "failed", reason: "timeout" }), { pid: 2000, startMs: 9_000 });
    fs.mkdirSync(path.dirname(d.file), { recursive: true });
    fs.writeFileSync(d.file, JSON.stringify({ pid: 1000, startMs: 5_000 }));
    const r = await withControlLock(d, async () => "ran");
    assert.equal(r.kind, "held");
  });

  it("a lock with no readable holder is held, and the message names the file", async () => {
    const d = deps(alive(5_000), { pid: 2000, startMs: 9_000 });
    fs.mkdirSync(path.dirname(d.file), { recursive: true });
    fs.writeFileSync(d.file, "");
    const r = await withControlLock(d, async () => "ran");
    assert.equal(r.kind, "held");
    assert.match(r.kind === "held" ? r.message : "", /control\.lock/);
  });

  it("does not remove a lock another command holds by the time it finishes", async () => {
    const d = deps(alive(5_000));
    await withControlLock(d, async () => {
      fs.writeFileSync(d.file, JSON.stringify({ pid: 3000, startMs: 1 }));
    });
    assert.equal(JSON.parse(fs.readFileSync(d.file, "utf8")).pid, 3000);
  });
});
