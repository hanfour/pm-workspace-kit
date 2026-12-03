import type { DuckImages } from "./duck-art";
import type { DuckActivity, DuckPose } from "./duck-pose";
import { animateFace } from "./face-animator";

const N = 328;
export function drawDuck(ctx: CanvasRenderingContext2D, images: DuckImages, pose: DuckPose) {
  const { gazeX, gazeY, brow, thinkingMix, completionMix, mouthMix, jaw } = pose;
  ctx.setTransform(ctx.canvas.width / N, 0, 0, ctx.canvas.height / N, 0, 0);
  ctx.clearRect(0, 0, N, N);
  ctx.drawImage(images.base, 0, 0, N, N);
  const eye = (side: "leftEye" | "rightEye", cx: number, openness: number) => {
    ctx.save();
    if (openness > 0.08) {
      ctx.beginPath(); ctx.ellipse(cx, 113.5, side === "leftEye" ? 61 : 63, 60 * openness, 0, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(images[side], 0, 0, N, N);
      ctx.translate(gazeX * 7 + thinkingMix * (side === "leftEye" ? -8 : 8), gazeY * 5);
      ctx.drawImage(images[side === "leftEye" ? "leftEyePupil" : "rightEyePupil"], 0, 0, N, N);
    }
    ctx.restore();
    if (openness < 0.35) {
      ctx.save(); ctx.globalAlpha = 1 - openness / 0.35; ctx.strokeStyle = "#714534"; ctx.lineWidth = 3; ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(cx - 54, 113.5);
      const curve = 12 - completionMix * 36;
      ctx.bezierCurveTo(cx - 25, 113.5 + curve, cx + 25, 113.5 + curve, cx + 54, 113.5); ctx.stroke(); ctx.restore();
    }
  };
  eye("leftEye", 100.5, pose.leftEyeOpen); eye("rightEye", 231, pose.rightEyeOpen);
  const eyebrow = (left: boolean) => {
    const cx = left ? 102 : 224;
    ctx.save(); ctx.translate(cx, 41 + brow * 4 + thinkingMix * (left ? -11 : 16));
    ctx.rotate((left ? 1 : -1) * brow * 0.065 + thinkingMix * (left ? -0.05 : -0.03));
    if (!left) ctx.scale(1, 1 - 1.7 * thinkingMix);
    ctx.translate(-cx, -41); ctx.drawImage(images[left ? "leftBrow" : "rightBrow"], 0, 0, N, N); ctx.restore();
  };
  eyebrow(true); eyebrow(false);
  ctx.save(); ctx.globalAlpha = (1 - mouthMix) * (1 - thinkingMix); ctx.drawImage(images.neutralMouth, 0, 0, N, N);
  ctx.globalAlpha = mouthMix * (1 - thinkingMix);
  ctx.save(); ctx.translate(164, 240); ctx.rotate(completionMix * 0.08); ctx.drawImage(images.openMouth, -150, -65, 302, 96 + jaw * 48); ctx.restore();
  ctx.globalAlpha = thinkingMix;
  ctx.save(); ctx.translate(164, 234); ctx.scale(0.9, 0.7); ctx.translate(-164, -234); ctx.drawImage(images.thinkingMouth, 0, 0, N, N); ctx.restore();
  ctx.restore();
}

export function animateDuck(canvas: HTMLCanvasElement, images: DuckImages, activity: DuckActivity) {
  return animateFace(canvas, activity, (ctx, pose) => drawDuck(ctx, images, pose));
}
