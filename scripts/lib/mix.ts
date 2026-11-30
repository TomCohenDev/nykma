import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cueSpan, type Cue } from "../../src/engine/cue.ts";
import type { Video } from "../../src/engine/index.ts";
import { probeSeconds, run } from "./media.ts";
import { publicFile } from "./videos.ts";

const RATE = 48000;

/** One filter chain per cue, summed, and cut to the ad's length. */
export async function mixCues(video: Video, cues: Cue[], mixPath: string, dir: string) {
  const files = [...new Set(cues.map((cue) => publicFile(cue.src)))];
  const seconds = new Map(await Promise.all(files.map(async (file) => [file, await probeSeconds(file)] as const)));

  const chains: string[] = [];
  for (const cue of cues) {
    const file = publicFile(cue.src);
    const span = cueSpan(cue, video.fps, video.frames, seconds.get(file)!);
    if (!span) continue;
    const { start, offset, length, fadeIn, fadeOut, volume } = span;
    const steps = [
      `aresample=${RATE}`,
      "aformat=sample_fmts=fltp:channel_layouts=stereo",
      `atrim=start=${offset}:end=${offset + length}`,
      "asetpts=PTS-STARTPTS",
      fadeIn && `afade=t=in:d=${fadeIn}`,
      fadeOut && `afade=t=out:st=${length - fadeOut}:d=${fadeOut}`,
      `volume=${volume}`,
      `adelay=${Math.round(start * 1000)}:all=1`,
    ];
    chains.push(`[${files.indexOf(file)}:a]${steps.filter(Boolean).join(",")}[c${chains.length}]`);
  }
  if (!chains.length) return false;

  const graph = `${chains.join(";\n")};\n${chains.map((_, i) => `[c${i}]`).join("")}amix=inputs=${chains.length}:normalize=0:duration=longest[out]`;
  const script = join(dir, "mix.filter");
  writeFileSync(script, graph);
  await run("ffmpeg", ["-y", "-v", "error", ...files.flatMap((file) => ["-i", file]), "-/filter_complex", script, "-map", "[out]", "-c:a", "pcm_f32le", mixPath]);
  return true;
}

