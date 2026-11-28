/**
 * One headless `claude -p` call, for the scripts that ask a model something on the side (review, claims). It returns
 * stdout, which with `--output-format json` is the reply, even for a run that failed. And how to start Claude Code at all.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, extname, join } from "node:path";

/**
 * The command for the Claude Code binary in Settings (or NYKMA_CLAUDE, which may carry arguments: "node fake.js").
 * On Windows an npm install puts only a claude.cmd shim on the PATH, which Node won't spawn without a shell, and a
 * shell would mangle the agent's arguments. So a shim is read for the package it runs, and that package's own entry
 * is started instead: its claude.exe, or its JavaScript through this Node. Anything else is started as it is.
 */
export function claudeCommand(configured = "claude"): { bin: string; args: string[] } {
  const [bin, ...args] = configured.split(" ");
  if (process.platform !== "win32" || /\.exe$/i.test(bin)) return { bin, args };
  const named = /[\\/]/.test(bin);
  const dirs = named ? [dirname(bin)] : (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const stemOf = (dir: string) => join(dir, (named ? bin.slice(dirname(bin).length + 1) : bin).replace(/\.(cmd|bat)$/i, ""));
  for (const dir of dirs) {
    const stem = stemOf(dir);
    if (existsSync(`${stem}.exe`)) return { bin: `${stem}.exe`, args };
    if (!existsSync(`${stem}.cmd`)) continue;
    const pkg = join(dir, "node_modules", "@anthropic-ai", "claude-code");
    try {
      const { bin: entries } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
      const entry = join(pkg, typeof entries === "string" ? entries : entries.claude);
      if (existsSync(entry)) return extname(entry).toLowerCase() === ".exe" ? { bin: entry, args } : { bin: process.execPath, args: [entry, ...args] };
    } catch {}
  }
  return { bin, args };
}

export function askClaude(args: string[], input: string, cwd: string, timeout = 5 * 60 * 1000) {
  return new Promise<string>((done, fail) => {
    const claude = claudeCommand();
    const child = spawn(claude.bin, [...claude.args, ...args], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error(`no answer after ${timeout / 60000} minutes`));
    }, timeout);
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.stdin.on("error", () => {}); // If it dies at once, "close" reports it.
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      fail(new Error(error.code === "ENOENT" ? "`claude` isn't on PATH. Install Claude Code and log in, then run this again." : error.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // With --output-format json a failed run still reports on stdout, and that's the better message.
      if (code === 0 || output.trim().startsWith("{")) done(output);
      else fail(new Error(`claude exited ${code}: ${(errors || output).trim().slice(-600) || "no output"}`));
    });
    child.stdin.end(input);
  });
}

/** The front matter's `model:` and the prompt below it, from an agent file's text. */
export function promptParts(text: string, file: string) {
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  const model = front?.[1].match(/^model:\s*(\S+)/m)?.[1];
  if (!front || !model) throw new Error(`${file} needs front matter with model:`);
  return { model, system: front[2].trim() };
}
