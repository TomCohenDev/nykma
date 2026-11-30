import type { Cam } from "./camera";
import { clamp, easings, lerp, prog, spring } from "./time";

/**
 * One camera for both kinds of video: a list of timed things to look at, and the camera moving between them. A product
 * video's targets come from its own actions (`zoomKeys` from the cursor's clicks, which the ad's code knows exactly); a
 * talking head's or a footage edit's come from what was found in the picture (a face, a screen, a word said). The result
 * is a `Cam` for `<CameraView>`: world point (cx, cy) at the view's centre, at zoom z.
 *
 *   const keys: FocusKey[] = [{ at: 0, rect: [0, 0, 1920, 1080] }, { at: 40, rect: [1200, 80, 420, 120], move: "spring" }];
 *   const cam = focusAt(f, keys, { world: [1920, 1080], view: [1080, 1080] });
 *   <CameraView cam={cam}>{ui at its own size}</CameraView>
 *
 * Every value is a function of the frame, and the view never shows past the world's edge.
 */

/** A rectangle in the world's px: x, y, width, height. */
export type Rect = readonly [x: number, y: number, w: number, h: number];

/**
 * How the camera gets to a target: `cut` jumps on the frame (a punch-in); `spring` glides and settles with no overshoot
 * (the screen-recorder look); `ease` takes `frames` (18 by default) in and out; `linear` is a slow push over `frames` (90).
 */
export type Move = "cut" | "spring" | "ease" | "linear";

/**
 * A target from frame `at`: a `rect` to fill the view with (plus `pad`), or a centre (`x`, `y`) and a `zoom`. A key with
 * only `zoom` keeps the centre it's at; with neither, it keeps everything (a hold).
 */
export type FocusKey = { at: number; rect?: Rect; x?: number; y?: number; zoom?: number; move?: Move; frames?: number };

/**
 * The camera spring of the open Screen Studio clones (Screen-Studio-Effects, ported from Cap): tension 300, mass 6.75,
 * friction 120. A damping ratio of about 1.33, so it glides in and settles without going past.
 */
export const CAMERA_SPRING = { stiffness: 300, damping: 120, mass: 6.75 };

type Opts = {
  /** The size of what's filmed, in its own px. */
  world: readonly [number, number];
  /** The size of the view, in px: the video's, by default the world's. */
  view?: readonly [number, number];
  /** Room around a `rect`, as a share of its size on each side. */
  pad?: number;
  /** The closest the camera goes, as a multiple of the zoom that shows the whole world. */
  maxZoom?: number;
  fps?: number;
  spring?: { stiffness: number; damping: number; mass: number };
};

/** The zoom at which the view is just covered by the world: closer than this shows past its edge. */
const coverOf = (world: readonly [number, number], view: readonly [number, number]) => Math.max(view[0] / world[0], view[1] / world[1]);

function target(key: FocusKey, prev: Cam, { world, view = world, pad = 0.12, maxZoom = 3 }: Opts): Cam {
  const cover = coverOf(world, view);
  if (key.rect) {
    const [x, y, w, h] = key.rect;
    const z = Math.min(view[0] / (w * (1 + 2 * pad)), view[1] / (h * (1 + 2 * pad)));
    return { cx: x + w / 2, cy: y + h / 2, z: clamp(z, cover, cover * maxZoom) };
  }
  return { cx: key.x ?? prev.cx, cy: key.y ?? prev.cy, z: key.zoom !== undefined ? clamp(key.zoom, cover, cover * maxZoom) : prev.z };
}

function progress(key: FocusKey, f: number, opts: Opts) {
  const move = key.move ?? "spring";
  if (move === "cut") return f >= key.at ? 1 : 0;
  if (move === "spring") return spring(f - key.at, { fps: opts.fps ?? 30, ...(opts.spring ?? CAMERA_SPRING) });
  const frames = key.frames ?? (move === "linear" ? 90 : 18);
  return prog(f, [key.at, key.at + frames], move === "linear" ? easings.linear : easings.inOutCubic);
}

/** Keeps the view inside the world. */
export function clampCam(cam: Cam, { world, view = world }: Pick<Opts, "world" | "view">): Cam {
  const z = Math.max(cam.z, coverOf(world, view));
  const hw = view[0] / (2 * z);
  const hh = view[1] / (2 * z);
  return { z, cx: clamp(cam.cx, hw, world[0] - hw), cy: clamp(cam.cy, hh, world[1] - hh) };
}

/**
 * The camera at frame f. Each key takes over from wherever the camera is when it starts, so a move that starts before the
 * last one settled carries on from mid-air rather than jumping. Zoom moves in log space, so pushes feel even.
 */
export function focusAt(f: number, keys: readonly FocusKey[], opts: Opts): Cam {
  const view = opts.view ?? opts.world;
  const whole: Cam = { cx: opts.world[0] / 2, cy: opts.world[1] / 2, z: coverOf(opts.world, view) };
  if (!keys.length) return whole;
  const sorted = [...keys].sort((a, b) => a.at - b.at);
  let cam = target(sorted[0], whole, opts);
  for (const key of sorted.slice(1)) {
    if (f < key.at) break;
    const to = target(key, cam, opts);
    const k = progress(key, f, opts);
    cam = { cx: lerp(cam.cx, to.cx, k), cy: lerp(cam.cy, to.cy, k), z: Math.exp(lerp(Math.log(cam.z), Math.log(to.z), k)) };
  }
  return clampCam(cam, { world: opts.world, view });
}

/** The smallest rectangle around all of them. */
export const unionRect = (rects: readonly Rect[]): Rect => {
  const x = Math.min(...rects.map((r) => r[0]));
  const y = Math.min(...rects.map((r) => r[1]));
  return [x, y, Math.max(...rects.map((r) => r[0] + r[2])) - x, Math.max(...rects.map((r) => r[1] + r[3])) - y];
};

/** Something the pointer does at frame `f`: a click, or a key typed into `rect`, the element it acts on, in world px. */
export type Action = { f: number; x: number; y: number; click?: boolean; rect?: Rect };

/**
 * Auto-zoom from what the pointer does, the way screen recorders do it from their click logs. Here the log is exact,
 * because the ad's own code places every element and times every action. Actions (clicks, and keys with a `rect`) within
 * `group` frames of each other are one stretch, and the camera springs in on what they act on, `lead` frames before the
 * first; after `idle` frames with nothing done it springs back out to the whole screen. Zoom stays within `maxZoom` of
 * the whole (the clones zoom 1.5-2x). Feed the result to `focusAt`; move any key by hand.
 */
export function zoomKeys(actions: readonly Action[], { world, view = world, group = 66, lead = 10, idle = 45, around = 120, maxZoom = 2.2 }: { world: readonly [number, number]; view?: readonly [number, number]; group?: number; lead?: number; idle?: number; around?: number; maxZoom?: number }): FocusKey[] {
  const done = actions.filter((a) => a.click || a.rect).sort((a, b) => a.f - b.f);
  const keys: FocusKey[] = [{ at: 0, rect: [0, 0, world[0], world[1]], move: "cut" }];
  const stretches: Action[][] = [];
  for (const a of done) {
    const last = stretches.at(-1);
    if (last && a.f - last[last.length - 1].f <= group) last.push(a);
    else stretches.push([a]);
  }
  const cover = coverOf(world, view);
  stretches.forEach((s, i) => {
    const rect = unionRect(s.map((a) => a.rect ?? [a.x - around, a.y - around, 2 * around, 2 * around]));
    const z = Math.min(view[0] / (rect[2] * 1.24), view[1] / (rect[3] * 1.24), cover * maxZoom);
    keys.push({ at: Math.max(1, s[0].f - lead), x: rect[0] + rect[2] / 2, y: rect[1] + rect[3] / 2, zoom: Math.max(z, cover), move: "spring" });
    const end = s[s.length - 1].f;
    const next = stretches[i + 1]?.[0].f ?? Infinity;
    if (next - end > idle + lead) keys.push({ at: end + idle, rect: [0, 0, world[0], world[1]], move: "spring" });
  });
  return keys;
}
