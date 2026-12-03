import { DuckMotion as FaceMotion, type DuckActivity as FaceActivity, type DuckGaze as FaceGaze, type DuckPose as FacePose } from "./duck-pose";
export type { DuckActivity as FaceActivity } from "./duck-pose";

/** Owns and cleans up the loop; pauses while hidden or outside the viewport. */
export function animateFace(canvas: HTMLCanvasElement, activity: FaceActivity, paint: (ctx: CanvasRenderingContext2D, pose: FacePose) => void) {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  const motion = new FaceMotion(activity);
  let pose = motion.step(0), pointer: FaceGaze | null = null, raf: number | null = null, lastTime: number | null = null;
  let pointerAt = -Infinity;
  let disposed = false, visible = true;
  const stop = () => { if (raf !== null) cancelAnimationFrame(raf); raf = null; lastTime = null; };
  const tick = (time: number) => {
    raf = null;
    if (disposed || document.hidden || !visible) return;
    pose = motion.step(lastTime === null ? 0 : (time - lastTime) / 1000, time - pointerAt < 1800 ? pointer : null);
    lastTime = time; paint(ctx, pose); raf = requestAnimationFrame(tick);
  };
  const schedule = () => { if (!disposed && !document.hidden && visible && raf === null) raf = requestAnimationFrame(tick); };
  const visibility = () => { if (document.hidden) stop(); else schedule(); };
  const move = (event: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const clamp = (value: number) => Math.max(-1, Math.min(1, value));
    pointer = { x: clamp((event.clientX - box.left - box.width / 2) / (box.width * 0.75)), y: clamp((event.clientY - box.top - box.height / 2) / (box.height * 0.75)) };
    pointerAt = performance.now();
  };
  const leave = () => { pointer = null; };
  const resize = () => {
    const box = canvas.getBoundingClientRect(), ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(box.width * ratio)); canvas.height = Math.max(1, Math.round(box.height * ratio));
    paint(ctx, pose);
  };
  const observer = new IntersectionObserver(entries => { visible = entries[0]?.isIntersecting ?? true; if (visible) schedule(); else stop(); });
  const sizeObserver = new ResizeObserver(resize);
  observer.observe(canvas); sizeObserver.observe(canvas);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pointermove", move); document.documentElement.addEventListener("pointerleave", leave);
  resize(); schedule();
  return {
    setState: (next: FaceActivity) => motion.setState(next),
    destroy: () => { disposed = true; stop(); observer.disconnect(); sizeObserver.disconnect(); document.removeEventListener("visibilitychange", visibility); window.removeEventListener("pointermove", move); document.documentElement.removeEventListener("pointerleave", leave); },
  };
}
