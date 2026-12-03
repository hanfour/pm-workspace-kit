import type { CharacterId } from "./characters";

import archie_neutral from "../assets/onead/faces/archie-neutral.png";
import archie_joy from "../assets/onead/faces/archie-joy.png";
import archie_sadness from "../assets/onead/faces/archie-sadness.png";
import archie_anger from "../assets/onead/faces/archie-anger.png";
import archie_surprise from "../assets/onead/faces/archie-surprise.png";
import archie_fear from "../assets/onead/faces/archie-fear.png";
import ben_neutral from "../assets/onead/faces/ben-neutral.png";
import ben_joy from "../assets/onead/faces/ben-joy.png";
import ben_sadness from "../assets/onead/faces/ben-sadness.png";
import ben_anger from "../assets/onead/faces/ben-anger.png";
import ben_surprise from "../assets/onead/faces/ben-surprise.png";
import ben_fear from "../assets/onead/faces/ben-fear.png";
import cora_neutral from "../assets/onead/faces/cora-neutral.png";
import cora_joy from "../assets/onead/faces/cora-joy.png";
import cora_sadness from "../assets/onead/faces/cora-sadness.png";
import cora_anger from "../assets/onead/faces/cora-anger.png";
import cora_surprise from "../assets/onead/faces/cora-surprise.png";
import cora_fear from "../assets/onead/faces/cora-fear.png";
import duck_neutral from "../assets/onead/faces/duck-neutral.png";
import duck_joy from "../assets/onead/faces/duck-joy.png";
import duck_sadness from "../assets/onead/faces/duck-sadness.png";
import duck_anger from "../assets/onead/faces/duck-anger.png";
import duck_surprise from "../assets/onead/faces/duck-surprise.png";
import duck_fear from "../assets/onead/faces/duck-fear.png";
import echo_neutral from "../assets/onead/faces/echo-neutral.png";
import echo_joy from "../assets/onead/faces/echo-joy.png";
import echo_sadness from "../assets/onead/faces/echo-sadness.png";
import echo_anger from "../assets/onead/faces/echo-anger.png";
import echo_surprise from "../assets/onead/faces/echo-surprise.png";
import echo_fear from "../assets/onead/faces/echo-fear.png";

export const EXPRESSIONS = [
  { id: "neutral", label: "中性" }, { id: "joy", label: "喜悅" },
  { id: "sadness", label: "悲傷" }, { id: "anger", label: "憤怒" },
  { id: "surprise", label: "驚訝" }, { id: "fear", label: "恐懼" },
] as const;
export type Expression = typeof EXPRESSIONS[number]["id"];

export const CHARACTER_ART: Record<CharacterId, Record<Expression, string>> = {
  archie: { neutral: archie_neutral, joy: archie_joy, sadness: archie_sadness, anger: archie_anger, surprise: archie_surprise, fear: archie_fear },
  ben: { neutral: ben_neutral, joy: ben_joy, sadness: ben_sadness, anger: ben_anger, surprise: ben_surprise, fear: ben_fear },
  cora: { neutral: cora_neutral, joy: cora_joy, sadness: cora_sadness, anger: cora_anger, surprise: cora_surprise, fear: cora_fear },
  duck: { neutral: duck_neutral, joy: duck_joy, sadness: duck_sadness, anger: duck_anger, surprise: duck_surprise, fear: duck_fear },
  echo: { neutral: echo_neutral, joy: echo_joy, sadness: echo_sadness, anger: echo_anger, surprise: echo_surprise, fear: echo_fear },
};
