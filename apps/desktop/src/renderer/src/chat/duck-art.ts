import base from "../assets/onead/duck-motion/base.png";
import leftEye from "../assets/onead/duck-motion/leftEye.png";
import rightEye from "../assets/onead/duck-motion/rightEye.png";
import leftEyePupil from "../assets/onead/duck-motion/leftEyePupil.png";
import rightEyePupil from "../assets/onead/duck-motion/rightEyePupil.png";
import leftBrow from "../assets/onead/duck-motion/leftBrow.png";
import rightBrow from "../assets/onead/duck-motion/rightBrow.png";
import neutralMouth from "../assets/onead/duck-motion/neutralMouth.png";
import openMouth from "../assets/onead/duck-motion/openMouth.png";
import thinkingMouth from "../assets/onead/duck-motion/thinkingMouth.png";

const urls = { base, leftEye, rightEye, leftEyePupil, rightEyePupil, leftBrow, rightBrow, neutralMouth, openMouth, thinkingMouth };
export type DuckImages = Record<keyof typeof urls, HTMLImageElement>;
let pending: Promise<DuckImages> | undefined;
export function loadDuckImages(): Promise<DuckImages> {
  return pending ??= Promise.all(Object.entries(urls).map(([name, src]) => new Promise<[string, HTMLImageElement]>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve([name, image]);
    image.onerror = () => reject(new Error(`Unable to load Duck layer: ${name}`));
    image.src = src;
  }))).then(entries => Object.fromEntries(entries) as DuckImages).catch(error => { pending = undefined; throw error; });
}
