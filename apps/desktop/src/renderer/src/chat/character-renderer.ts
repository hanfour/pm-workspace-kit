import type { DuckPose as FacePose } from "./duck-pose";

export interface FaceRig {
  eyes: { x: number; y: number; rx: number; ry: number; mode: "dot" | "white" }[];
  brows: { x: number; y: number; width: number }[];
  pivot: { x: number; y: number };
  hand?: { x: number; y: number; width: number; height: number };
  ink: string;
}
export type CharacterImages = Record<"base" | "leftEye" | "rightEye" | "leftEyePupil" | "rightEyePupil" | "neutralMouth" | "openMouth" | "thinkingMouth" | "overlay", HTMLImageElement> & { thinkingHand?: HTMLImageElement };
const N = 328;

export function drawCharacter(ctx: CanvasRenderingContext2D, images: CharacterImages, rig: FaceRig, pose: FacePose) {
  const { thinkingMix, completionMix, mouthMix, jaw } = pose;
  ctx.setTransform(ctx.canvas.width / N, 0, 0, ctx.canvas.height / N, 0, 0);
  ctx.clearRect(0, 0, N, N); ctx.drawImage(images.base, 0, 0, N, N);
  rig.eyes.forEach((eye, index) => {
    const openness = index === 0 ? pose.leftEyeOpen : pose.rightEyeOpen;
    const pupil = images[index === 0 ? "leftEyePupil" : "rightEyePupil"];
    const dx = pose.gazeX * 3, dy = pose.gazeY * 2;
    if (openness > 0.08) {
      ctx.save(); ctx.beginPath();
      const dot = eye.mode === "dot";
      ctx.ellipse(eye.x + (dot ? dx : 0), eye.y + (dot ? dy : 0), eye.rx, eye.ry * openness, 0, 0, Math.PI * 2);
      ctx.clip();
      if (!dot) ctx.drawImage(images[index === 0 ? "leftEye" : "rightEye"], 0, 0, N, N);
      ctx.translate(dx, dy); ctx.drawImage(pupil, 0, 0, N, N); ctx.restore();
    }
    if (openness < 0.35) {
      ctx.save(); ctx.globalAlpha = 1 - openness / 0.35; ctx.strokeStyle = rig.ink; ctx.lineWidth = 3; ctx.lineCap = "round";
      const half = eye.mode === "dot" ? eye.rx * 1.4 : eye.rx * 0.9;
      const depth = eye.ry * (0.3 - completionMix * 0.9);
      ctx.beginPath(); ctx.moveTo(eye.x - half, eye.y);
      ctx.bezierCurveTo(eye.x - half * 0.45, eye.y + depth, eye.x + half * 0.45, eye.y + depth, eye.x + half, eye.y);
      ctx.stroke(); ctx.restore();
    }
  });
  ctx.save(); ctx.globalAlpha = Math.max(thinkingMix, pose.idleBrow); ctx.strokeStyle = rig.ink; ctx.lineWidth = 4; ctx.lineCap = "round";
  rig.brows.forEach((brow, index) => {
    const cy = brow.y + thinkingMix * (index === 0 ? -10 : 4) - pose.idleBrow * (index === 0 ? 5 : 1), half = brow.width / 2;
    const depth = index === 0 ? -10 : 8 * thinkingMix - 4 * pose.idleBrow;
    ctx.beginPath(); ctx.moveTo(brow.x - half, cy);
    ctx.bezierCurveTo(brow.x - half * 0.4, cy + depth, brow.x + half * 0.4, cy + depth, brow.x + half, cy); ctx.stroke();
  });
  ctx.restore();
  ctx.save(); ctx.globalAlpha = (1 - mouthMix) * (1 - thinkingMix); ctx.drawImage(images.neutralMouth, 0, 0, N, N);
  ctx.globalAlpha = mouthMix * (1 - thinkingMix);
  ctx.save(); ctx.translate(rig.pivot.x, rig.pivot.y); ctx.rotate(completionMix * 0.08); ctx.scale(1, 0.65 + jaw * 0.35); ctx.translate(-rig.pivot.x, -rig.pivot.y);
  ctx.drawImage(images.openMouth, 0, 0, N, N); ctx.restore();
  ctx.globalAlpha = thinkingMix; ctx.drawImage(images.thinkingMouth, 0, 0, N, N); ctx.restore();
  // Glasses stay in front of the eyelids, with no frame movement or deformation.
  ctx.drawImage(images.overlay, 0, 0, N, N);
  ctx.save(); ctx.globalAlpha = thinkingMix;
  if (rig.hand && images.thinkingHand) ctx.drawImage(images.thinkingHand, rig.hand.x, rig.hand.y + (1 - thinkingMix) * 28, rig.hand.width, rig.hand.height);
  ctx.restore();
}
