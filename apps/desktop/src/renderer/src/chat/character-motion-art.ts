import type { CharacterId } from "./characters";
import type { CharacterImages, FaceRig } from "./character-renderer";
import rigData from "../assets/onead/motion/rigs.json";
import archie_base from "../assets/onead/motion/archie/base.png";
import archie_leftEye from "../assets/onead/motion/archie/leftEye.png";
import archie_rightEye from "../assets/onead/motion/archie/rightEye.png";
import archie_leftEyePupil from "../assets/onead/motion/archie/leftEyePupil.png";
import archie_rightEyePupil from "../assets/onead/motion/archie/rightEyePupil.png";
import archie_neutralMouth from "../assets/onead/motion/archie/neutralMouth.png";
import archie_openMouth from "../assets/onead/motion/archie/openMouth.png";
import archie_thinkingMouth from "../assets/onead/motion/archie/thinkingMouth.png";
import archie_overlay from "../assets/onead/motion/archie/overlay.png";
import ben_base from "../assets/onead/motion/ben/base.png";
import ben_leftEye from "../assets/onead/motion/ben/leftEye.png";
import ben_rightEye from "../assets/onead/motion/ben/rightEye.png";
import ben_leftEyePupil from "../assets/onead/motion/ben/leftEyePupil.png";
import ben_rightEyePupil from "../assets/onead/motion/ben/rightEyePupil.png";
import ben_neutralMouth from "../assets/onead/motion/ben/neutralMouth.png";
import ben_openMouth from "../assets/onead/motion/ben/openMouth.png";
import ben_thinkingMouth from "../assets/onead/motion/ben/thinkingMouth.png";
import ben_overlay from "../assets/onead/motion/ben/overlay.png";
import cora_base from "../assets/onead/motion/cora/base.png";
import cora_leftEye from "../assets/onead/motion/cora/leftEye.png";
import cora_rightEye from "../assets/onead/motion/cora/rightEye.png";
import cora_leftEyePupil from "../assets/onead/motion/cora/leftEyePupil.png";
import cora_rightEyePupil from "../assets/onead/motion/cora/rightEyePupil.png";
import cora_neutralMouth from "../assets/onead/motion/cora/neutralMouth.png";
import cora_openMouth from "../assets/onead/motion/cora/openMouth.png";
import cora_thinkingMouth from "../assets/onead/motion/cora/thinkingMouth.png";
import cora_thinkingHand from "../assets/onead/motion/cora/thinkingHand.png";
import cora_overlay from "../assets/onead/motion/cora/overlay.png";
import echo_base from "../assets/onead/motion/echo/base.png";
import echo_leftEye from "../assets/onead/motion/echo/leftEye.png";
import echo_rightEye from "../assets/onead/motion/echo/rightEye.png";
import echo_leftEyePupil from "../assets/onead/motion/echo/leftEyePupil.png";
import echo_rightEyePupil from "../assets/onead/motion/echo/rightEyePupil.png";
import echo_neutralMouth from "../assets/onead/motion/echo/neutralMouth.png";
import echo_openMouth from "../assets/onead/motion/echo/openMouth.png";
import echo_thinkingMouth from "../assets/onead/motion/echo/thinkingMouth.png";
import echo_overlay from "../assets/onead/motion/echo/overlay.png";

export type MotionCharacter = Exclude<CharacterId, "duck">;
const rigs = rigData as Record<MotionCharacter, FaceRig>;
const urls: Record<MotionCharacter, { [Key in keyof CharacterImages]: string }> = {
  archie: { base: archie_base, leftEye: archie_leftEye, rightEye: archie_rightEye, leftEyePupil: archie_leftEyePupil, rightEyePupil: archie_rightEyePupil, neutralMouth: archie_neutralMouth, openMouth: archie_openMouth, thinkingMouth: archie_thinkingMouth, overlay: archie_overlay },
  ben: { base: ben_base, leftEye: ben_leftEye, rightEye: ben_rightEye, leftEyePupil: ben_leftEyePupil, rightEyePupil: ben_rightEyePupil, neutralMouth: ben_neutralMouth, openMouth: ben_openMouth, thinkingMouth: ben_thinkingMouth, overlay: ben_overlay },
  cora: { base: cora_base, leftEye: cora_leftEye, rightEye: cora_rightEye, leftEyePupil: cora_leftEyePupil, rightEyePupil: cora_rightEyePupil, neutralMouth: cora_neutralMouth, openMouth: cora_openMouth, thinkingMouth: cora_thinkingMouth, thinkingHand: cora_thinkingHand, overlay: cora_overlay },
  echo: { base: echo_base, leftEye: echo_leftEye, rightEye: echo_rightEye, leftEyePupil: echo_leftEyePupil, rightEyePupil: echo_rightEyePupil, neutralMouth: echo_neutralMouth, openMouth: echo_openMouth, thinkingMouth: echo_thinkingMouth, overlay: echo_overlay },
};
const pending = new Map<MotionCharacter, Promise<{ images: CharacterImages; rig: FaceRig }>>();
export function loadCharacterImages(character: MotionCharacter) {
  const cached = pending.get(character);
  if (cached) return cached;
  const task = Promise.all(Object.entries(urls[character]).map(([key, src]) => new Promise<[string, HTMLImageElement]>((resolve, reject) => {
    const image = new Image(); image.onload = () => resolve([key, image]);
    image.onerror = () => reject(new Error(`Unable to load ${character} layer: ${key}`)); image.src = src;
  }))).then(entries => ({ images: Object.fromEntries(entries) as CharacterImages, rig: rigs[character] }))
    .catch(error => { pending.delete(character); throw error; });
  pending.set(character, task); return task;
}
