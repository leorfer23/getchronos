/**
 * A workspace's own landing folder, owned by Chronos: where a repo-less run of that workspace lands
 * when the workspace has neither a `default_dir` nor a repo (spawn-guard.ts workspaceLandingDir) —
 * instead of the operator's $HOME, where Claude Code would read his home CLAUDE.md as the project's and
 * his home auto-memory index, and where the run could write anything of his the sandbox did not deny.
 *
 * Builtins only, so the store can name every other workspace's folder in a sandbox deny list without
 * an import cycle. Keyed by workspace id, so a renamed workspace keeps its folder (and its wall).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** `CHRONOS_LANDING_ROOT` overrides (tests point it at a temp dir). */
export function landingRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CHRONOS_LANDING_ROOT || path.join(os.homedir(), ".mc", "landing");
}

/** The folder's path for this workspace (it may not exist yet). */
export function ownLandingDir(wsId: string, root = landingRoot()): string {
  return path.join(root, String(wsId).replace(/[^\w-]+/g, "_").slice(0, 80) || "workspace");
}

/** The folder, created 0700 if missing. Returns its path either way; a failed mkdir surfaces at spawn. */
export function ensureOwnLandingDir(wsId: string, root = landingRoot()): string {
  const dir = ownLandingDir(wsId, root);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // the spawn's own cwd check reports it
  }
  return dir;
}
