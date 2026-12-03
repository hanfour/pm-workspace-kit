import { useEffect, useRef, useState } from "react";
import { CHARACTER_ART } from "./character-art";
import type { CharacterId } from "./characters";
import { loadDuckImages } from "./duck-art";
import { animateDuck } from "./duck-renderer";
import { loadCharacterImages } from "./character-motion-art";
import { drawCharacter } from "./character-renderer";
import { animateFace, type FaceActivity } from "./face-animator";

export function AnimatedAvatar({ character, size, className, activity }: { character: CharacterId; size: number; className: string; activity: FaceActivity }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const animator = useRef<ReturnType<typeof animateFace> | null>(null);
  const latestActivity = useRef(activity);
  latestActivity.current = activity;
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let disposed = false;
    const prepared = character === "duck"
      ? loadDuckImages().then(images => ({ kind: "duck" as const, images }))
      : loadCharacterImages(character).then(data => ({ kind: "layered" as const, ...data }));
    void prepared.then(data => {
      if (disposed || !canvas.current) return;
      animator.current = data.kind === "duck" ? animateDuck(canvas.current, data.images, latestActivity.current)
        : animateFace(canvas.current, latestActivity.current, (ctx, pose) => drawCharacter(ctx, data.images, data.rig, pose));
      setReady(true);
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => { disposed = true; animator.current?.destroy(); animator.current = null; };
  }, [character]);
  useEffect(() => { animator.current?.setState(activity); }, [activity]);
  const style = { width: size, height: size, backgroundImage: `url(${CHARACTER_ART[character].neutral})`, backgroundSize: "cover" };
  if (failed) return <img className={className} style={style} src={CHARACTER_ART[character].neutral} alt="" aria-hidden="true" data-character={character} data-motion="none" data-expression="neutral" />;
  return <canvas ref={canvas} className={className} style={style} aria-hidden="true" data-character={character} data-motion={activity} data-expression={activity === "replying" || activity === "done" ? "joy" : "neutral"} data-ready={ready} />;
}
