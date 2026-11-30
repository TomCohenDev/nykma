// bun run cuts <id> [--ratio all] [--threshold 0.3]   Every cut in the rendered MP4, looked at and listened to: a sheet of
// the frames either side of each cut with the sound wave under them (out/<slug>/<id>-cuts-<n>.png), and cuts.md beside
// them with what the sound does at each one. The agent can't watch or hear the video; this is how it sees a jump in the
// picture, a word a cut clipped, or a cut that drops to silence before the user does.
//
// The cuts are the story's (scene starts, transitions, and inside a talking head's scene every jump cut, from its voice
// cues) and the picture's own: frames whose content changes at once (ffmpeg's scene score over --threshold, 0.3).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawn } from "node:child_process";
import { chromium, type Browser } from "playwright";
import type { Video } from "../src/engine/index.ts";
import { cli, outDir, resolveVideos, run } from "./lib/index.ts";
import { queueFolder } from "./lib/queue.ts";

const ROWS = 6; // cuts per sheet
const TILE_H = 210;
const OFFSETS = [-45, -15, -2, -1, 0, 1, 15, 45]; // frames from the cut: 1.5 s and 0.5 s out, and the two frames either side
const RATE = 16000;
const BLOCK = 160; // 10 ms
/** The voice's fades at a cut are 2 frames each side (`voiceCues`); a frame past them it should be quiet again. */
const FADE = 2;

type Cut = { frame: number; kind: string };

const { target, ratio, values } = cli({ threshold: { type: "string" } });
const threshold = Number(values.threshold ?? 0.3);

function mp4Of(video: Video) {
  const folder = queueFolder(video.slug);
  const queued = folder ? join(folder, `${video.id}.mp4`) : undefined;
  const out = join(outDir(video.slug), `${video.id}.mp4`);
  if (queued && existsSync(queued) && (!existsSync(out) || statSync(queued).mtimeMs >= statSync(out).mtimeMs)) return queued;
  return existsSync(out) ? out : undefined;
}

/** The story's cuts: scene starts, transitions, and the jump cuts inside a scene (a voice played in several trimmed parts). */
function storyCuts(video: Video): Cut[] {
  const cuts: Cut[] = [];
  const playing = video.scenes.filter((s) => s.onStory).sort((a, b) => a.from - b.from);
  playing.forEach((s, i) => {
    if (i > 0) cuts.push({ frame: s.from, kind: `scene ${playing[i - 1].id} → ${s.id}` });
  });
  for (const t of video.transitions) {
    const at = cuts.find((c) => c.frame === t.start || c.kind.endsWith(`→ ${t.scene}`));
    if (at) at.kind += ` (${t.type}, ${t.frames} f)`;
  }
  const groups = new Map<string, number[]>();
  for (const cue of video.cues) {
    if (!cue.trim || basename(cue.src) === "tone.wav") continue;
    const key = `${cue.scene ?? ""}|${cue.src}`;
    groups.set(key, [...(groups.get(key) ?? []), cue.at ?? 0]);
  }
  for (const [key, starts] of groups) {
    if (starts.length < 2) continue;
    const scene = key.split("|")[0];
    for (const at of starts.sort((a, b) => a - b).slice(1)) if (!cuts.some((c) => c.frame === at)) cuts.push({ frame: at, kind: `jump cut in ${scene || "the ad"}` });
  }
  return cuts;
}

/** Frames where the picture changes at once, from the MP4. */
async function pictureCuts(file: string, video: Video): Promise<number[]> {
  const out = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vf", `scale=320:-2,select='gt(scene\\,${threshold})',showinfo`, "-an", "-f", "null", "-"]);
  return [...out.matchAll(/pts_time:([\d.]+)/g)].map(([, t]) => Math.round(Number(t) * video.fps));
}

/** The MP4's sound as mono samples at 16 kHz. */
function samples(file: string): Promise<Float32Array> {
  return new Promise((done, fail) => {
    const child = spawn("ffmpeg", ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(RATE), "-f", "f32le", "-"], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", fail);
    child.on("close", (code) => {
      if (code) return fail(new Error("ffmpeg couldn't read the sound"));
      const all = Buffer.concat(chunks);
      done(new Float32Array(all.buffer, all.byteOffset, Math.floor(all.length / 4)));
    });
  });
}

/** dB of each 10 ms. */
function levels(audio: Float32Array) {
  const n = Math.floor(audio.length / BLOCK);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = i * BLOCK; j < (i + 1) * BLOCK; j++) sum += audio[j] * audio[j];
    out[i] = 10 * Math.log10(sum / BLOCK + 1e-12);
  }
  return out;
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? -120;
};

/** What the sound does at a cut, as notes. */
function listen(db: Float64Array, cut: number, fps: number, speech: number): string[] {
  const block = (s: number) => db[Math.max(0, Math.min(db.length - 1, Math.floor(s * 100)))];
  const span = (a: number, b: number) => Array.from({ length: Math.max(1, Math.round((b - a) * 100)) }, (_, i) => block(a + i / 100));
  const t = cut / fps;
  const notes: string[] = [];
  const sides = Math.min(percentile(span(t - 0.5, t - 0.1), 0.5), percentile(span(t + 0.1, t + 0.5), 0.5));
  const dip = Math.min(...span(t - FADE / fps, t + FADE / fps));
  if (dip < -70 && sides > -45) notes.push(`drops to silence (${dip === -120 ? "−∞" : Math.round(dip)} dB) between sound either side`);
  const before = Math.max(...span(t - (FADE + 1.5) / fps, t - FADE / fps));
  const after = Math.max(...span(t + FADE / fps, t + (FADE + 1.5) / fps));
  if (before > speech - 6) notes.push(`still loud just before the cut (${Math.round(before)} dB): a word's end may be clipped`);
  if (after > speech - 6) notes.push(`already loud just after the cut (${Math.round(after)} dB): a word's start may be clipped`);
  return notes;
}

/**
 * The wanted frames, by number, decoded in one pass at w x h and kept as BMP data URLs. Counting decoded frames is exact,
 * where seeking can land a frame off and put the wrong one beside the cut.
 */
function framesOf(file: string, wanted: Set<number>, w: number, h: number): Promise<Map<number, string>> {
  return new Promise((done, fail) => {
    const size = w * h * 3;
    const child = spawn("ffmpeg", ["-v", "error", "-i", file, "-an", "-vf", `scale=${w}:${h}:flags=area`, "-f", "rawvideo", "-pix_fmt", "bgr24", "-"], { stdio: ["ignore", "pipe", "pipe"] });
    const got = new Map<number, string>();
    let pending: Buffer = Buffer.alloc(0);
    let n = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= size) {
        if (wanted.has(n)) got.set(n, bmp(pending.subarray(0, size), w, h));
        pending = pending.subarray(size);
        n++;
      }
    });
    child.on("error", fail);
    child.on("close", (code) => (code ? fail(new Error("ffmpeg couldn't read the picture")) : done(got)));
  });
}

/** A 24-bit top-down BMP of BGR pixels, as a data URL: Chromium shows it, and no image library is needed. */
function bmp(pixels: Buffer, w: number, h: number) {
  const row = Math.ceil((w * 3) / 4) * 4;
  const out = Buffer.alloc(54 + row * h);
  out.write("BM", 0);
  out.writeUInt32LE(out.length, 2);
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(w, 18);
  out.writeInt32LE(-h, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++) pixels.copy(out, 54 + y * row, y * w * 3, (y + 1) * w * 3);
  return `data:image/bmp;base64,${out.toString("base64")}`;
}

async function wave(file: string, from: number, seconds: number, width: number, path: string) {
  await run("ffmpeg", ["-v", "error", "-y", "-ss", from.toFixed(3), "-t", seconds.toFixed(3), "-i", file,
    "-filter_complex", `aformat=channel_layouts=mono,showwavespic=s=${width}x90:colors=#8fd3ff:scale=sqrt`, "-frames:v", "1", path]);
}

const dataUrl = (path: string) => (existsSync(path) ? `data:image/png;base64,${readFileSync(path).toString("base64")}` : "");
const esc = (text: string) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

async function sheet(browser: Browser, rows: string, path: string) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.setContent(`<!doctype html><style>
    body { margin: 0; padding: 12px; width: max-content; background: #111; color: #ddd; font: 15px system-ui; }
    .row { margin-bottom: 18px; } .head { padding: 4px 0; } .head b { color: #fff; } .warn { color: #ffb86b; }
    .tiles { display: flex; gap: 4px; align-items: flex-end; } figure { margin: 0; text-align: center; font-size: 12px; color: #999; }
    figure.cut > * { outline: 3px solid #ff5470; } img { display: block; height: ${TILE_H}px; }
    .wave { position: relative; margin-top: 4px; } .wave img { height: 90px; width: 100%; } .mark { position: absolute; top: 0; bottom: 0; width: 2px; background: #ff5470; }
  </style>${rows}`);
  await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())));
  await page.screenshot({ path, fullPage: true });
  await page.close();
}

const videos = await resolveVideos(target, { ratio });
const browser = await chromium.launch();
try {
  for (const video of videos) {
    const file = mp4Of(video);
    if (!file) {
      console.error(`${video.id}: no render. Run: bun run render ${video.id}`);
      process.exitCode = 1;
      continue;
    }
    const cuts = storyCuts(video);
    for (const frame of await pictureCuts(file, video)) {
      if (frame <= 0 || frame >= video.frames) continue;
      if (!cuts.some((c) => Math.abs(c.frame - frame) <= 2)) cuts.push({ frame, kind: "picture change" });
    }
    cuts.sort((a, b) => a.frame - b.frame);
    const out = outDir(video.slug);
    for (const old of readdirSync(out).filter((name) => name.startsWith(`${video.id}-cuts`))) rmSync(join(out, old));
    if (!cuts.length) {
      console.log(`${video.id}: no cuts, story or picture.`);
      continue;
    }

    const db = levels(await samples(file));
    const speech = percentile([...db].filter((v) => v > -60), 0.9);
    const dir = join(out, ".cuts");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const tileW = Math.round((TILE_H * video.width) / video.height / 2) * 2;
    const width = OFFSETS.length * (tileW + 4) - 4;
    const at = (cut: number, o: number) => Math.min(video.frames - 1, Math.max(0, cut + o));
    const shots = await framesOf(file, new Set(cuts.flatMap((c) => OFFSETS.map((o) => at(c.frame, o)))), tileW, TILE_H);

    const table = ["| # | Frame | Time | What | The sound |", "|---|---|---|---|---|"];
    const rows: string[] = [];
    let flagged = 0;
    for (const [i, cut] of cuts.entries()) {
      const notes = listen(db, cut.frame, video.fps, speech);
      if (notes.length) flagged++;
      table.push(`| ${i + 1} | ${cut.frame} | ${(cut.frame / video.fps).toFixed(2)} s | ${cut.kind} | ${notes.join("; ") || "clean"} |`);
      const from = Math.max(0, cut.frame / video.fps - 1.5);
      const seconds = Math.min(video.frames / video.fps, cut.frame / video.fps + 1.5) - from;
      const wav = join(dir, `w${i}.png`);
      await wave(file, from, seconds, width, wav);
      const tiles = OFFSETS.map((o) => {
        const shot = shots.get(at(cut.frame, o));
        const img = shot ? `<img src="${shot}" style="width:${tileW}px">` : `<div style="width:${tileW}px;height:${TILE_H}px;background:#222"></div>`;
        return `<figure class="${o === 0 ? "cut" : ""}">${img}<figcaption>${o === 0 ? "cut" : `${o > 0 ? "+" : ""}${o} f`}</figcaption></figure>`;
      });
      const mark = ((cut.frame / video.fps - from) / seconds) * 100;
      rows.push(`<div class="row"><div class="head"><b>#${i + 1}</b> frame ${cut.frame} · ${(cut.frame / video.fps).toFixed(2)} s · ${esc(cut.kind)}${notes.length ? ` · <span class="warn">${esc(notes.join("; "))}</span>` : ""}</div>
        <div class="tiles">${tiles.join("")}</div><div class="wave"><img src="${dataUrl(wav)}"><div class="mark" style="left:${mark}%"></div></div><div style="font-size:12px;color:#777">sound from ${from.toFixed(2)} s to ${(from + seconds).toFixed(2)} s; the red line is the cut</div></div>`);
    }
    const sheets: string[] = [];
    for (let k = 0; k * ROWS < rows.length; k++) {
      const path = join(out, `${video.id}-cuts-${k + 1}.png`);
      await sheet(browser, rows.slice(k * ROWS, (k + 1) * ROWS).join(""), path);
      sheets.push(path);
    }
    rmSync(dir, { recursive: true, force: true });
    const md = [`# Cuts: ${video.id}`, "", `${cuts.length} cuts, ${flagged} with something in the sound to listen to. Sheets: ${sheets.map((s) => `\`${basename(s)}\``).join(", ")} in out/${video.slug}/.`, "",
      "Look at each row: the picture either side of the cut (a head that jumps, a frame that flashes) and the wave under it (a word cut off, a gap of silence). The sound column is measured; the picture is for you to judge.", "", ...table, ""];
    writeFileSync(join(out, `${video.id}-cuts.md`), md.join("\n"));
    console.log(`${video.id}: ${cuts.length} cuts, ${flagged} to listen to -> out/${video.slug}/${video.id}-cuts.md, ${sheets.length} sheet${sheets.length === 1 ? "" : "s"}`);
    for (const line of table.slice(2).filter((l) => !l.endsWith("| clean |"))) console.log(`  ${line}`);
  }
} finally {
  await browser.close();
}
