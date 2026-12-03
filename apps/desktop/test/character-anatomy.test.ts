import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { drawCharacter, type CharacterImages, type FaceRig } from "../src/renderer/src/chat/character-renderer";
import { DuckMotion } from "../src/renderer/src/chat/duck-pose";

const rigs = JSON.parse(readFileSync(new URL("../src/renderer/src/assets/onead/motion/rigs.json", import.meta.url), "utf8")) as Record<string, FaceRig>;

for (const name of ["archie", "ben", "cora", "echo"]) test(`${name} thinking respects its anatomy`, () => {
  const draws: unknown[] = [];
  const noop = () => {};
  const context = { canvas: { width: 328, height: 328 }, setTransform: noop, clearRect: noop, save: noop, restore: noop,
    beginPath: noop, ellipse: noop, clip: noop, translate: noop, moveTo: noop, bezierCurveTo: noop, stroke: noop,
    rotate: noop, scale: noop, drawImage: (image: unknown) => { draws.push(image); } } as unknown as CanvasRenderingContext2D;
  const hand = {} as HTMLImageElement;
  const images = Object.fromEntries(["base", "leftEye", "rightEye", "leftEyePupil", "rightEyePupil", "neutralMouth", "openMouth", "thinkingMouth", "overlay"].map(key => [key, {}])) as CharacterImages;
  // Even if a hand image is supplied, a character without hands must not draw it.
  images.thinkingHand = hand;
  const motion = new DuckMotion("thinking");
  let pose = motion.step(0);
  for (let frame = 0; frame < 60; frame++) pose = motion.step(1 / 60);
  drawCharacter(context, images, rigs[name], pose);
  assert.equal(Boolean(rigs[name].hand), name === "cora");
  assert.equal(draws.includes(hand), name === "cora");
});
