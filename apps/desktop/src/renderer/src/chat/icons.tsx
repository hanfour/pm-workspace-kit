import { CHARACTER_ART, type Expression } from "./character-art";
import { getCharacter, type CharacterId } from "./characters";
import { AnimatedAvatar } from "./AnimatedAvatar";

const paths = {
  search: "m20 20-4.5-4.5 M17 10.5a6.5 6.5 0 1 1-13 0a6.5 6.5 0 0 1 13 0",
  plus: "M12 5v14 M5 12h14", close: "m6 6 12 12 M18 6 6 18",
  chevron: "m9 5 7 7-7 7", down: "m6 9 6 6 6-6",
  arrow: "M12 19V5 m-6 6 6-6 6 6", back: "M19 12H5 m6-6-6 6 6 6",
  more: "M5 12h.01 M12 12h.01 M19 12h.01",
  settings: "m10 3-.6 2.2-2 .9-2-.6-2 3.5 1.5 1.6v2.3L3.4 15l2 3.5 2-.6 2 .9L10 21h4l.6-2.2 2-.9 2 .6 2-3.5-1.5-1.6v-2.3L20.6 9l-2-3.5-2 .6-2-.9L14 3Z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  folder: "M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z",
  file: "M14 3H5v18h14V8Z M14 3v6h5 M8 13h8 M8 17h6",
  pin: "m16 3 5 5-3 1-3 5-1 4-8-8 4-1 5-3Z M8 16l-5 5",
  check: "m5 12 4 4L19 6", copy: "M9 9h11v12H9Z M15 5V2H3v13h3",
  person: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21v-2a8 8 0 0 1 16 0v2",
  download: "M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5",
  edit: "m15 4 5 5 M4 20l5-1L21 7a2.1 2.1 0 0 0-5-5L4 15Z",
  trash: "M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7",
  monitor: "M3 3h18v14H3Z M12 17v4 M8 21h8",
  info: "M12 11v6 M12 7h.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
  connect: "m9 15 6-6 M7 14l-2 2a3.5 3.5 0 0 0 5 5l3-3 M11 6l3-3a3.5 3.5 0 0 1 5 5l-2 2",
  spark: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z",
} as const;
export type IconName = keyof typeof paths;
export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export function Avatar({ character, size = 44, className = "", expression, motion = "none" }: {
  character: CharacterId; size?: number; className?: string; expression?: Expression;
  motion?: "none" | "idle" | "thinking" | "replying" | "done";
}) {
  const selected = getCharacter(character);
  if (!expression && motion !== "none") return <AnimatedAvatar key={selected.id} character={selected.id} size={size} className={`bot-avatar character-avatar ${className}`} activity={motion} />;
  const face = expression ?? (motion === "replying" || motion === "done" ? "joy" : "neutral");
  return <img className={`bot-avatar character-avatar ${className}`}
    style={{ width: size, height: size }} src={CHARACTER_ART[selected.id][face]}
    alt="" aria-hidden="true" draggable={false} decoding="async" data-character={selected.id} data-motion={motion} data-expression={face} />;
}
