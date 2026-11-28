/**
 * bun run setup [--extras] — everything a fresh clone needs, in one command. It installs the packages and the Chromium
 * that renders frames, then checks Node, ffmpeg and Claude Code and says how to install whatever is missing. Run it
 * again any time: it skips what's there. --extras also makes .venv with py/requirements.txt (ElevenLabs voices,
 * Whisper word times, yt-dlp, OpenCV), which nothing needs until an ad uses them.
 *
 * Plain JavaScript, unlike the other scripts, so it still runs (and says what to do) on a Node too old for them.
 * The checks match the desk's Settings → System (scripts/lib/desk.ts).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const extras = process.argv.includes("--extras");
const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
const results = [];

const quiet = (bin, args) => {
  const run = spawnSync(bin, args, { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
  return { ok: !run.error && run.status === 0, out: `${run.stdout ?? ""}`.trim() || `${run.stderr ?? ""}`.trim() };
};
/** Runs a command with its output on this terminal, so installs show their progress. */
const loud = (bin, args) => !spawnSync(bin, args, { cwd: ROOT, stdio: "inherit" }).status;
const report = (name, ok, detail, required = true) => {
  results.push({ name, ok, required });
  console.log(`${ok ? "  ok  " : required ? "  --  " : "  ..  "} ${name}: ${detail}`);
};

console.log("\nnykma setup\n");

// bun stands in for node when there's none, and the other scripts need a real Node with type stripping (22.6).
const [major, minor] = process.versions.node.split(".").map(Number);
if (process.versions.bun) report("Node", false, "not installed. Get the LTS from https://nodejs.org, then run bun run setup again.");
else if (major < 22 || (major === 22 && minor < 6)) report("Node", false, `${process.versions.node} is too old. Get 22.6 or newer from https://nodejs.org.`);
else report("Node", true, process.versions.node);

console.log("\nInstalling packages…");
report("Packages", loud("bun", ["install"]), "bun install");

console.log("\nInstalling the browser that renders frames…");
const playwright = join(ROOT, "node_modules/playwright/cli.js");
report("Chromium", existsSync(playwright) && loud(process.execPath, [playwright, "install", "chromium"]), "for renders and stills");

console.log("");
const ffmpegHow = {
  mac: quiet("brew", ["--version"]).ok ? "brew install ffmpeg" : "install Homebrew from https://brew.sh, then: brew install ffmpeg",
  windows: "winget install --id Gyan.FFmpeg, then open a new terminal",
  linux: "sudo apt install ffmpeg (or your system's package manager)",
}[os];
const ffmpeg = quiet("ffmpeg", ["-version"]);
report("ffmpeg", ffmpeg.ok, ffmpeg.ok ? ffmpeg.out.split("\n")[0].replace(/ Copyright.*/, "") : `missing, and every render needs it. Run: ${ffmpegHow}`);

let bin = "claude";
try {
  bin = JSON.parse(readFileSync(join(ROOT, "settings.json"), "utf8")).claude?.bin ?? bin;
} catch {}
// Started the way the desk starts it (claudeCommand in scripts/lib/claude.ts): on Windows an npm install leaves only a
// claude.cmd on the PATH, which Node can't spawn, so it's read for the package's own entry.
const claude = (() => {
  if (os !== "windows" || /\.exe$/i.test(bin)) return [bin];
  const named = /[\\/]/.test(bin);
  const dirs = named ? [dirname(bin)] : (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const stem = join(dir, (named ? bin.slice(dirname(bin).length + 1) : bin).replace(/\.(cmd|bat)$/i, ""));
    if (existsSync(`${stem}.exe`)) return [`${stem}.exe`];
    if (!existsSync(`${stem}.cmd`)) continue;
    const pkg = join(dir, "node_modules", "@anthropic-ai", "claude-code");
    try {
      const { bin: entries } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
      const entry = join(pkg, typeof entries === "string" ? entries : entries.claude);
      if (existsSync(entry)) return extname(entry).toLowerCase() === ".exe" ? [entry] : [process.execPath, entry];
    } catch {}
  }
  return [bin];
})();
const version = quiet(claude[0], [...claude.slice(1), "--version"]);
let account = {};
try {
  account = JSON.parse(quiet(claude[0], [...claude.slice(1), "auth", "status", "--json"]).out);
} catch {}
report(
  "Claude Code",
  version.ok && !!account.loggedIn,
  !version.ok
    ? "missing. It runs the agents and needs a Claude plan: https://claude.com/claude-code"
    : account.loggedIn
      ? `${version.out.split(" ")[0]}, signed in${account.email ? ` as ${account.email}` : ""}`
      : "installed, but not signed in. Run: claude auth login",
);

const venvPython = join(ROOT, os === "windows" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
if (extras) {
  console.log("\nSetting up the extras (voices, Whisper, yt-dlp, OpenCV)…");
  const candidates = os === "windows" ? [["py", "-3.13"], ["py", "-3.12"], ["py", "-3"], ["python"]] : [["python3.13"], ["python3.12"], ["python3.11"], ["python3.10"], ["python3"]];
  const python = existsSync(venvPython) ? [venvPython] : candidates.find(([b, ...a]) => quiet(b, [...a, "-c", "import sys; sys.exit(sys.version_info < (3, 10))"]).ok);
  if (!python) report("Extras", false, "need Python 3.10 or newer: https://www.python.org/downloads/", false);
  else {
    const made = existsSync(venvPython) || loud(python[0], [...python.slice(1), "-m", "venv", ".venv"]);
    report("Extras", made && loud(venvPython, ["-m", "pip", "install", "-r", "py/requirements.txt"]), "in .venv", false);
  }
} else report("Extras", existsSync(venvPython), existsSync(venvPython) ? "in .venv" : "optional, for voices and word times. Run: bun run setup --extras", false);

const missing = results.filter((result) => result.required && !result.ok);
console.log(missing.length ? `\nAlmost: fix ${missing.map((result) => result.name).join(", ")} above, then run bun run setup again.\n` : "\nReady. Open the desk with: bun run dev\n");
process.exit(missing.length ? 1 : 0);
