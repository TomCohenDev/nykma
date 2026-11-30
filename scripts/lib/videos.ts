import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { createServer } from "vite";
import type { Ratio, Video } from "../../src/engine/index.ts";
import { parse, walk } from "./source.ts";

export const ROOT = resolve(import.meta.dirname, "../..");

export const publicFile = (src: string) => join(ROOT, "public", src);

export function outDir(slug: string) {
  const dir = join(ROOT, "out", slug);
  mkdirSync(dir, { recursive: true });
  return dir;
}

type AstNode = { type: string; start: number; end: number; [key: string]: any };

const slugOf = (node: AstNode): string | undefined => {
  if (node?.type !== "CallExpression" || node.callee?.type !== "Identifier" || node.callee.name !== "defineAd") return undefined;
  const slug = node.arguments?.[0]?.properties?.find((p: AstNode) => p.key?.name === "slug" || p.key?.value === "slug");
  return typeof slug?.value?.value === "string" ? slug.value.value : undefined;
};

/**
 * The registry's (or local.ts's) code with only the ads whose slug is in `slugs`: the other `defineAd(...)` lines of its
 * `ads` list come out, and so does each ad import nothing left uses. Undefined when there's nothing to take out. The
 * file on disk is untouched; this is what a script's own Vite server is given instead.
 */
export function keepAds(code: string, file: string, slugs: Set<string>): string | undefined {
  const program = parse(file, code) as AstNode | undefined;
  if (!program) return undefined;
  const cuts: [number, number][] = [];
  walk(program, (node) => {
    if (node.type !== "ArrayExpression" || !node.elements.length || !node.elements.every((el: AstNode) => slugOf(el))) return;
    for (const el of node.elements as AstNode[]) {
      if (slugs.has(slugOf(el)!)) continue;
      let end = el.end;
      while (/\s/.test(code[end] ?? "")) end++;
      cuts.push([el.start, code[end] === "," ? end + 1 : el.end]);
    }
    return false;
  });
  if (!cuts.length) return undefined;
  const cut = (at: number) => cuts.some(([a, b]) => at >= a && at < b);
  // Names still used outside the imports and the cut lines.
  const imports = (program.body as AstNode[]).filter((node) => node.type === "ImportDeclaration");
  const used = new Set<string>();
  walk(program, (node) => {
    if (node.type === "ImportDeclaration") return false;
    if (node.type === "Identifier" && !cut(node.start)) used.add(node.name);
  });
  for (const node of imports) {
    const from = String(node.source.value);
    if (!/^\.\/(ads\/)?[a-z0-9-]+\//.test(from) || from.startsWith("./engine")) continue;
    if (node.specifiers.some((s: AstNode) => used.has(s.local.name))) continue;
    cuts.push([node.start, code[node.end] === "\n" ? node.end + 1 : node.end]);
  }
  let out = code;
  for (const [a, b] of cuts.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + out.slice(b);
  return out;
}

/** Every slug a target could name: "lidim-cover-16x9" could be lidim, lidim-cover or lidim-cover-16x9. */
const slugsFor = (target: string) => new Set(target.split("-").map((_, i, parts) => parts.slice(0, i + 1).join("-")));

/**
 * The registry, loaded through Vite so that Node sees exactly what the browser sees. With `target`, only the ads it
 * could name are loaded (keepAds), so a render doesn't wait for every other ad's code; resolveVideos falls back to the
 * whole list when that finds nothing.
 */
export async function listVideos(target?: string): Promise<Video[]> {
  const only = target ? slugsFor(target) : undefined;
  const server = await createServer({
    root: ROOT,
    appType: "custom",
    logLevel: "warn",
    server: { middlewareMode: true, hmr: false, ws: false },
    // One read, so nothing watches. `watch: null` here would be dropped: Vite merges this over vite.config.ts and skips
    // nulls, so its `watch` stayed, and every render, still and validate spent 14 to 100 s setting up watchers over the
    // repo (123,000 files in public/ads) before it loaded an ad. Set after the merge, the null holds.
    plugins: [
      { name: "nykma-no-watch", config: (config) => void ((config.server ??= {}).watch = null) },
      {
        name: "nykma-only-ads",
        enforce: "pre",
        transform: (code, id) => {
          const file = id.split("?")[0].replace(/\\/g, "/");
          return only && /\/src\/(registry|ads\/local)\.ts$/.test(file) ? keepAds(code, file, only) : undefined;
        },
      },
    ],
    optimizeDeps: { noDiscovery: true },
    // Its own dependency cache. Its optimizer settings differ from the dev server's, so sharing node_modules/.vite made
    // every render, still or validate rebuild that cache with only React in it, and the open desk went blank with
    // "Outdated Optimize Dep".
    cacheDir: join(ROOT, "node_modules/.vite-scripts"),
  });
  try {
    return (await server.ssrLoadModule("/src/registry.ts")).videos;
  } finally {
    await server.close();
  }
}

export async function resolveVideos(target: string, { ratio }: { ratio?: string } = {}): Promise<Video[]> {
  // "smoke", "smoke-A" and, with --ratio, "smoke-16x9" all name a family of ratios.
  const familyOf = (videos: Video[]) => {
    const exact = videos.find((video) => video.id === target);
    const family = videos.filter((video) => {
      const name = video.take ? `${video.slug}-${video.take}` : video.slug;
      return name === target || video.slug === target || (exact && name === (exact.take ? `${exact.slug}-${exact.take}` : exact.slug));
    });
    return { videos, exact, family };
  };
  let found = familyOf(await listVideos(target));
  if (!found.family.length) found = familyOf(await listVideos()); // Not one ad's name after all: the whole list, to say so.
  const { videos, exact, family } = found;
  if (!family.length) {
    throw new Error(`no video or ad "${target}". Have: ${videos.map((video) => video.id).join(", ")}`);
  }

  const chosen = ratio === "all"
    ? family
    : ratio
      ? family.filter((video) => video.ratio === (ratio as Ratio))
      : exact
        ? [exact]
        : family.filter((video, i) => i === family.findIndex((other) => other.take === video.take));
  if (!chosen.length) throw new Error(`"${target}" has no ratio "${ratio}"`);

  for (const video of chosen) {
    if (!video.frames) {
      throw new Error(`${video.id} takes its length from public/ads/${video.slug}/gen/timeline.json, which doesn't exist yet. Run: ${process.platform === "win32" ? ".venv/Scripts/python" : ".venv/bin/python"} py/mv.py build ${video.slug}`);
    }
  }
  return chosen;
}

/** Parses `<id|slug> [--ratio all] [--frames 0,90,240]` plus any extra flags. */
export function cli(options: ParseArgsOptionsConfig = {}) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { ratio: { type: "string" }, frames: { type: "string" }, ...options },
  });
  const target = positionals[0];
  if (!target) throw new Error("which ad? Give an id or slug, e.g. smoke-16x9");
  const frames = typeof values.frames === "string" ? values.frames.split(",").map(Number) : undefined;
  return { target, ratio: values.ratio as string | undefined, frames, values: values as Record<string, string | boolean | undefined>, positionals };
}
