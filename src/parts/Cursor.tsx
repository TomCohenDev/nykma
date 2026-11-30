import type { CSSProperties, ReactNode } from "react";
import { useFrame } from "../engine";
import type { Rect } from "./focus";
import { between, easings, lerp, prog, spring, type Ease } from "./time";

/**
 * One stop of a pointer's path, in the parent's pixels. `click` fires when it arrives at frame `f`. `rect` is the element
 * it acts on, from the same code that draws it: `zoomKeys` (./focus) zooms the camera onto it, so the cursor's keys are
 * the ad's action log.
 */
export type CursorKey = { f: number; x: number; y: number; click?: boolean; rect?: Rect; ease?: Ease };

export function cursorAt(f: number, keys: readonly CursorKey[]) {
  const [a, b, k] = between(f, keys);
  return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k) };
}

/**
 * The springs a pointer travels on, both critically damped (no overshoot). A move sets off `lead` frames before it's due
 * and is there by then; a click's leg is quicker, so the pointer is still when it presses. The Screen Studio clones'
 * cursor springs (170/1/20, and 700/1/30 near a click) smooth a recorded pointer's small jitters; on a long authored
 * move their damping ratio of about 0.6 overshoots by over 10%, so these keep the stiffness and settle without it.
 */
export const CURSOR_SPRINGS = {
  move: { stiffness: 170, damping: 26, mass: 1, lead: 20 },
  click: { stiffness: 400, damping: 40, mass: 1, lead: 13 },
};

/** The pointer on springs: each leg into a key starts `lead` frames before it (never before the last key) and settles on it. */
export function cursorSpring(f: number, keys: readonly CursorKey[], fps = 30) {
  if (!keys.length) return { x: 0, y: 0 };
  let x = keys[0].x;
  let y = keys[0].y;
  for (let i = 1; i < keys.length; i++) {
    const key = keys[i];
    const { lead, ...s } = key.click ? CURSOR_SPRINGS.click : CURSOR_SPRINGS.move;
    const start = Math.max(keys[i - 1].f, key.f - lead);
    if (f < start) break;
    const k = spring(f - start, { fps, ...s });
    x = lerp(x, key.x, k);
    y = lerp(y, key.y, k);
  }
  return { x, y };
}

type Props = {
  keys: readonly CursorKey[];
  /** "ease": keyframes, each leg eased (`ease` on a key shapes it). "spring": `cursorSpring`, the screen-recorder feel. */
  move?: "ease" | "spring";
  size?: number; // Pointer height in pixels.
  color?: string;
  outline?: string;
  rippleColor?: string;
  rippleSize?: number; // Largest ripple diameter.
  rippleFrames?: number;
  children?: ReactNode; // Your own pointer, tip at (0, 0).
  style?: CSSProperties;
};

/** A keyframed pointer with click ripples. */
export function Cursor({ keys, move = "ease", size = 40, color = "#fff", outline = "#000", rippleColor = "currentColor", rippleSize = 120, rippleFrames = 18, children, style }: Props) {
  const f = useFrame();
  const { x, y } = move === "spring" ? cursorSpring(f, keys) : cursorAt(f, keys);
  const clicks = keys.filter((key) => key.click);
  const press = Math.max(0, ...clicks.map((key) => 1 - Math.abs(f - key.f) / 4)); // Dips for a few frames around each click.
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, pointerEvents: "none", transform: `translate(${x}px, ${y}px)`, ...style }}>
      {clicks.map((key) => {
        if (f < key.f || f >= key.f + rippleFrames) return null;
        const p = prog(f, [key.f, key.f + rippleFrames], easings.outCubic);
        const d = rippleSize * p;
        return (
          <div
            key={key.f}
            style={{ position: "absolute", left: key.x - x - d / 2, top: key.y - y - d / 2, width: d, height: d, borderRadius: "50%", boxSizing: "border-box", border: `${Math.max(rippleSize / 24, 1)}px solid ${rippleColor}`, opacity: 1 - p }}
          />
        );
      })}
      <div style={{ position: "absolute", left: 0, top: 0, transformOrigin: "0 0", transform: `scale(${1 - 0.14 * press})` }}>
        {children ?? (
          <svg width={size} height={size} viewBox="0 0 24 24" style={{ display: "block", overflow: "visible" }}>
            <path d="M1 1 L1 19.5 L6 15 L9.5 22.5 L13 21 L9.6 13.6 L16.2 13.6 Z" fill={color} stroke={outline} strokeWidth={1.4} strokeLinejoin="round" />
          </svg>
        )}
      </div>
    </div>
  );
}
