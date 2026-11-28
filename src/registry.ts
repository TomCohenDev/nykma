/**
 * Every ad, one line each. `bun run <script> <id>` finds them here. All fields: `Ad` in src/engine/ad.ts.
 *
 *
 * The ads listed here are the ones the repo already holds. A new ad is the user's own and stays on this machine: its
 * folders are gitignored, and its line goes in src/ads/local.ts (also gitignored, made from local.example.ts), which
 * is added below when it exists. A fresh clone has no local.ts and builds without it (spec.md §12).
 */
import { defineAd, type Ad } from "./engine";
import { videosOf } from "./engine/ad";

const ads: Ad[] = [
];

// This machine's own ads, from the gitignored src/ads/local.ts. A glob, so a clone without the file still builds.
const local = import.meta.glob<{ ads?: Ad[] }>("./ads/local.ts", { eager: true });
ads.push(...(local["./ads/local.ts"]?.ads ?? []));

export const videos = ads.flatMap(videosOf);

export const findVideo = (id: string) => videos.find((video) => video.id === id);

// A change to an ad's code stops here: the desk's frames (src/board/frame.tsx) draw the new registry in place. A page
// that doesn't listen reloads itself, instead of Vite reloading every open page, the desk with them.
if (import.meta.hot)
  import.meta.hot.accept((next) => {
    const listeners = (globalThis as { __nykmaRegistry?: Set<(next: unknown) => void> }).__nykmaRegistry;
    if (next && listeners?.size) listeners.forEach((listen) => listen(next));
    else location.reload();
  });
