export type DuckActivity = "idle" | "thinking" | "replying" | "done";
export interface DuckPose {
  gazeX: number; gazeY: number; brow: number;
  leftEyeOpen: number; rightEyeOpen: number;
  jaw: number; mouthMix: number; thinkingMix: number; completionMix: number; idleBrow: number;
}
export interface DuckGaze { x: number; y: number; }
const approach = (value: number, target: number, dt: number, speed = 10) => value + (target - value) * (1 - Math.exp(-speed * dt));
const ease = (value: number) => { const t = Math.max(0, Math.min(1, value)); return t * t * (3 - 2 * t); };

/** The approved Duck pose timing, independent of DOM and rendering. */
export class DuckMotion {
  private elapsed = 0;
  private stateStarted = 0;
  private activity: DuckActivity = "idle";
  private blinkStarted: number | null = null;
  private nextBlink = 2.4;
  private idleSequence = 0;
  private idleVariation: number | null = null;
  private idleUntil = 0;
  private nextIdleAt = 1.4;
  private pose: DuckPose = { gazeX: 0, gazeY: 0, brow: 0, leftEyeOpen: 1, rightEyeOpen: 1, jaw: 0, mouthMix: 0, thinkingMix: 0, completionMix: 0, idleBrow: 0 };

  constructor(activity: DuckActivity = "idle", private random: () => number = Math.random) {
    this.idleSequence = Math.floor(this.random() * 4);
    this.nextIdleAt += this.random() * 0.6;
    this.setState(activity);
  }

  setState(activity: DuckActivity) {
    if (activity === this.activity) return;
    this.activity = activity;
    this.stateStarted = this.elapsed;
    this.idleVariation = null;
    if (activity === "idle") this.nextIdleAt = this.elapsed + 1.4 + this.random() * 0.8;
    if (activity === "done") { this.blinkStarted = null; this.nextBlink = this.elapsed + 3.2; }
  }

  step(delta: number, pointer: DuckGaze | null = null): DuckPose {
    const duration = Number.isFinite(delta) ? Math.max(0, delta) : 0;
    const dt = Math.min(duration, 0.05);
    this.elapsed += duration;
    if (this.activity === "done" && this.elapsed - this.stateStarted > 2.5) this.setState("idle");
    if (this.activity !== "done" && this.blinkStarted === null && this.elapsed >= this.nextBlink) {
      this.blinkStarted = this.elapsed;
      this.nextBlink = this.elapsed + 3.2 + this.random() * 2.3;
    }
    let blinkOpen = 1;
    if (this.blinkStarted !== null) {
      const progress = (this.elapsed - this.blinkStarted) / 0.31;
      if (progress >= 1) this.blinkStarted = null;
      else blinkOpen = progress < 0.42 ? 1 - Math.sin(progress / 0.42 * Math.PI / 2) : 1 - Math.cos((progress - 0.42) / 0.58 * Math.PI / 2);
    }
    const thinking = this.activity === "thinking", happy = this.activity === "done", speaking = this.activity === "replying";
    if (this.activity === "idle") {
      if (this.idleVariation !== null && this.elapsed >= this.idleUntil) {
        this.idleVariation = null;
        this.nextIdleAt = this.elapsed + 2.4 + this.random() * 2.2;
      }
      if (this.idleVariation === null && this.elapsed >= this.nextIdleAt) {
        this.idleVariation = this.idleSequence++ % 4;
        this.idleUntil = this.elapsed + 1.2 + this.random() * 0.5;
      }
    }
    const idleSmile = this.activity === "idle" && this.idleVariation === 3;
    const idleBrow = this.activity === "idle" && this.idleVariation === 2;
    const idleGaze = this.idleVariation === 0 ? { x: -1.2, y: -0.25 } : this.idleVariation === 1 ? { x: 1.15, y: 0.2 } : { x: 0, y: 0 };
    const target = thinking ? { x: -1.1, y: -2.8 } : pointer ?? (this.activity === "idle" ? idleGaze : { x: 0, y: 0 });
    const previous = this.pose;
    const thinkingMix = approach(previous.thinkingMix, thinking ? 1 : 0, dt, 8);
    let leftEyeOpen = blinkOpen, rightEyeOpen = blinkOpen * (1 - thinkingMix * 0.12);
    if (happy) {
      const age = this.elapsed - this.stateStarted;
      leftEyeOpen = age < 0.32 ? 1 - ease((age - 0.16) / 0.16) : age < 0.56 ? 0 : ease((age - 0.56) / 0.26);
      rightEyeOpen = 1;
    }
    const syllables = 0.25 + 0.58 * Math.abs(Math.sin(this.elapsed * 7.5) * Math.cos(this.elapsed * 2.3));
    this.pose = {
      gazeX: approach(previous.gazeX, target.x, dt), gazeY: approach(previous.gazeY, target.y, dt),
      brow: approach(previous.brow, happy ? -0.7 : speaking ? -0.3 : idleBrow ? -1.1 : idleSmile ? -0.2 : 0, dt, 7),
      idleBrow: approach(previous.idleBrow, idleBrow ? 1 : 0, dt, 7),
      leftEyeOpen, rightEyeOpen, thinkingMix,
      completionMix: approach(previous.completionMix, happy ? 1 : 0, dt),
      mouthMix: approach(previous.mouthMix, speaking || happy || idleSmile ? 1 : 0, dt, 14),
      jaw: approach(previous.jaw, happy ? 0.72 : speaking ? syllables : idleSmile ? 0.08 : 0, dt, 22),
    };
    return this.pose;
  }
}
