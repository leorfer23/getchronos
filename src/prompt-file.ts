/**
 * An agent's appended system prompt goes to the CLI as a FILE, never as argv text.
 *
 * `claude --append-system-prompt <text>` put a terminal's whole brief — its workspace's ★ memos, skill
 * index, Robert's persona memory — in its process command line, and any process on the Mac can read
 * every other process's command line (`ps -axww`): a sandboxed agent of one workspace could read the
 * briefs of every other workspace's live agents. The sandbox only walls files.
 *
 * So each spawn writes its text to a file of its own — 0600, in a 0700 dir under this root, one per
 * process — and passes `--append-system-prompt-file <path>` (Claude Code documents both flags, in
 * interactive and print mode: https://code.claude.com/docs/en/cli-reference). Every sandboxed agent is
 * denied the whole root and allowed exactly the file its own argv names (sandbox.ts), so no agent reads
 * another's brief, even within its workspace. The CLI reads the file once, at startup — checked against
 * 2.1.331, print and interactive: a file deleted after boot left every later request unchanged — so the
 * file is removed when its process exits, and a daemon (or host) boot sweeps what a crash left behind.
 *
 * Builtins only: sandbox.ts names the root in every profile.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const APPEND_FLAG = "--append-system-prompt";
export const APPEND_FILE_FLAG = "--append-system-prompt-file";

/** `CHRONOS_PROMPTS_DIR` overrides (tests point it at a temp dir). */
export function promptsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CHRONOS_PROMPTS_DIR || path.join(os.homedir(), ".mc", "prompts");
}

/** The root and, when it resolves elsewhere, its real path — Seatbelt matches resolved paths. */
export function promptRoots(root = promptsRoot()): string[] {
  try {
    const real = fs.realpathSync(root);
    return real === root ? [root] : [root, real];
  } catch {
    return [root];
  }
}

const inside = (p: string, dir: string) => p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** The prompt files this argv names that live under the root — what its sandbox may read of it. */
export function promptFilesIn(args: readonly string[], root = promptsRoot()): string[] {
  const roots = promptRoots(root);
  const out: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== APPEND_FILE_FLAG) continue;
    const f = path.resolve(args[i + 1]);
    if (roots.some((r) => inside(f, r))) out.push(f);
  }
  return out;
}

export type PromptFile = {
  /** The argv to spawn: every `--append-system-prompt <text>` replaced by `--append-system-prompt-file <path>`. */
  args: string[];
  /** The files written (empty when the argv carried no appended prompt). */
  files: string[];
  /** Remove them. Idempotent; call it when the process exits (or fails to spawn). */
  cleanup: () => void;
};

/**
 * Move every `--append-system-prompt <text>` in `args` into a file. `scope` (a workspace id, or null for
 * the operator's own) only names the sub-folder; who may read a file is the sandbox's per-file rule.
 * A no-op for an argv with no appended prompt — any backend's argv may pass through.
 */
export function appendPromptToFile(args: readonly string[], o: { scope?: string | null; root?: string } = {}): PromptFile {
  const files: string[] = [];
  const out = [...args];
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i] !== APPEND_FLAG) continue;
    const root = o.root ?? promptsRoot();
    const sub = path.join(root, String(o.scope ?? "_operator").replace(/[^\w-]+/g, "_").slice(0, 80) || "_operator");
    for (const d of [root, sub]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(d, 0o700); } catch { /* not ours to change: the file itself is still 0600 */ }
    }
    // Real path, so the argv names the file exactly as the sandbox will see it.
    const file = path.join(fs.realpathSync(sub), `${randomUUID()}.md`);
    fs.writeFileSync(file, out[i + 1], { mode: 0o600, flag: "wx" });
    files.push(file);
    out.splice(i, 2, APPEND_FILE_FLAG, file);
  }
  let done = false;
  return {
    args: out,
    files,
    cleanup: () => {
      if (done) return;
      done = true;
      for (const f of files) {
        try { fs.unlinkSync(f); } catch { /* already gone */ }
      }
    },
  };
}

/**
 * Remove prompt files older than `olderThanMs` (default 10 minutes: past any CLI's startup read, so a
 * process another daemon on this Mac is starting right now keeps its own). Boot-time cleanup for what a
 * crash left behind; returns how many it removed.
 */
export function sweepPromptFiles(o: { root?: string; olderThanMs?: number; now?: number } = {}): number {
  const root = o.root ?? promptsRoot();
  const cutoff = (o.now ?? Date.now()) - (o.olderThanMs ?? 10 * 60_000);
  let removed = 0;
  let subs: fs.Dirent[] = [];
  try { subs = fs.readdirSync(root, { withFileTypes: true }); } catch { return 0; }
  for (const d of subs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".md")) continue;
      const f = path.join(dir, n);
      try {
        if (fs.statSync(f).mtimeMs < cutoff) { fs.unlinkSync(f); removed++; }
      } catch { /* raced with its own cleanup */ }
    }
  }
  return removed;
}
