import assert from "node:assert/strict";
import { test } from "node:test";
import { DuckMotion } from "../src/renderer/src/chat/duck-pose";

function advance(motion: DuckMotion, seconds: number, pointer: { x: number; y: number } | null = null) {
  let pose = motion.step(0, pointer);
  for (let frame = 0; frame < Math.ceil(seconds * 60); frame++) pose = motion.step(1 / 60, pointer);
  return pose;
}

test("thinking holds the approved pose despite mouse input and releases after a state change", () => {
  const motion = new DuckMotion("thinking", () => 0.5);
  const pose = advance(motion, 1, { x: 1, y: 1 });
  assert.ok(pose.thinkingMix > 0.99);
  assert.ok(Math.abs(pose.gazeX + 1.1) < 0.01 && Math.abs(pose.gazeY + 2.8) < 0.01);
  assert.ok(pose.mouthMix < 0.01);
  motion.setState("replying");
  const replying = advance(motion, 1, { x: 1, y: 1 });
  assert.ok(replying.thinkingMix < 0.01);
  assert.ok(replying.gazeX > 0.99 && replying.gazeY > 0.99);
  assert.ok(replying.mouthMix > 0.99 && replying.jaw > 0.1);
});

test("completion cancels a normal blink, winks with only one eye, then returns to idle", () => {
  const motion = new DuckMotion("idle", () => 0.5);
  advance(motion, 2.5);
  motion.setState("done");
  const wink = advance(motion, 0.42);
  assert.equal(wink.leftEyeOpen, 0);
  assert.equal(wink.rightEyeOpen, 1);
  assert.ok(wink.completionMix > 0.95);
  motion.setState("done"); // React updates must not restart an in-flight wink.
  const reopened = advance(motion, 0.5);
  assert.ok(reopened.leftEyeOpen > 0.99 && reopened.rightEyeOpen > 0.99);
  const idle = advance(motion, 2);
  assert.ok(idle.completionMix < 0.03 && idle.mouthMix < 0.03);
});

test("interrupting completion restores both eyes and doesn't leave a wink behind", () => {
  const motion = new DuckMotion("done", () => 0.5);
  assert.equal(advance(motion, 0.4).leftEyeOpen, 0);
  motion.setState("thinking");
  const thinking = advance(motion, 0.2);
  assert.ok(thinking.leftEyeOpen > 0.99 && thinking.rightEyeOpen > 0.85);
  assert.ok(thinking.thinkingMix > 0.7);
});

test("idle alternates quiet rests with glances, a brow lift, and a short soft smile", () => {
  const motion = new DuckMotion("idle", () => 0);
  const seen = { left: false, right: false, brow: false, smile: false, rest: false };
  for (let frame = 0; frame < 20 * 60; frame++) {
    const pose = motion.step(1 / 60);
    seen.left ||= pose.gazeX < -0.8; seen.right ||= pose.gazeX > 0.8;
    seen.brow ||= pose.idleBrow > 0.8;
    seen.smile ||= pose.mouthMix > 0.9 && pose.jaw < 0.15;
    seen.rest ||= frame > 3 * 60 && Math.abs(pose.gazeX) < 0.03 && pose.idleBrow < 0.03 && pose.mouthMix < 0.03;
  }
  assert.ok(Object.values(seen).every(Boolean));
});

test("recent pointer input takes priority over idle glances", () => {
  const motion = new DuckMotion("idle", () => 0);
  const pointer = { x: 0.8, y: 0.3 };
  advance(motion, 1, pointer);
  for (let frame = 0; frame < 12 * 60; frame++) {
    const pose = motion.step(1 / 60, pointer);
    assert.ok(Math.abs(pose.gazeX - pointer.x) < 0.01 && Math.abs(pose.gazeY - pointer.y) < 0.01);
  }
});

test("working states suppress idle smiles and brow gestures", () => {
  const motion = new DuckMotion("idle", () => 0);
  advance(motion, 12.8);
  motion.setState("thinking");
  const thinking = advance(motion, 1);
  assert.ok(thinking.idleBrow < 0.01 && thinking.mouthMix < 0.01);
  assert.ok(thinking.thinkingMix > 0.99);
});
