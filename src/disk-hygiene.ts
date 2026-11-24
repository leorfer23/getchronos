import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Disk hygiene, the store-free half: which worktree folders may go to quarantine, which quarantine days
// may be purged, and which DB backups may be deleted — each a pure decision over facts, plus the few fs
// effects that act on one. The glue that reads sessions/PRs and runs it daily is disk-hygiene-sweep.ts.
//
// Worktrees go in two stages so a mistake is reversible: a folder is MOVED (rename, same volume — instant)
// into its own repo's worktree root, `<root>/.trash/<local date>/<name>`, with a manifest line saying
// what it was and why; a quarantine day is DELETED only `purgeDays` later. The trash sits inside the
// repo's worktree root on purpose: that root is already denied to every other workspace's sandbox
// (store/workspaces.ts isolationDenyDirs), so a quarantined tree stays exactly as walled as it was.

const execFileAsync = promisify(execFile);
const DAY_MS = 86_400_000;

export const TRASH_DIR = ".trash";
export const MANIFEST = "manifest.json";

// ---------------------------------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------------------------------

/** What a folder under a worktree root is, as far as git goes. */
export type WorktreeGit =
  /** Its `.git` file names a registration (`<repo>/.git/worktrees/<id>`) that no longer exists: git cannot see it. */
  | { kind: "orphan"; why: string }
  /** A worktree git still lists. */
  | { kind: "registered"; adminDir: string }
  /** `.git` is a directory: a clone someone put here — never ours to move. */
  | { kind: "repo" }
  /** No `.git`, an unreadable one, or one that names something odd: left alone. */
  | { kind: "unknown"; why: string };

const isMissing = (e: any) => e?.code === "ENOENT" || e?.code === "ENOTDIR";

export async function readWorktreeGit(dir: string): Promise<WorktreeGit> {
  let st: fs.Stats;
  try {
    st = await fsp.lstat(path.join(dir, ".git"));
  } catch (e: any) {
    return { kind: "unknown", why: isMissing(e) ? "no .git" : `.git unreadable (${e?.code ?? e})` };
  }
  if (st.isDirectory()) return { kind: "repo" };
  if (!st.isFile()) return { kind: "unknown", why: ".git is not a file" };
  let text: string;
  try {
    text = await fsp.readFile(path.join(dir, ".git"), "utf8");
  } catch (e: any) {
    return { kind: "unknown", why: `.git unreadable (${e?.code ?? e})` };
  }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return { kind: "unknown", why: ".git names no gitdir" };
  const adminDir = path.resolve(dir, m[1]);
  // A linked worktree's registration lives in `<common dir>/worktrees/<id>`; anything else is not ours.
  if (path.basename(path.dirname(adminDir)) !== "worktrees") return { kind: "unknown", why: `.git names ${adminDir}, not a worktree registration` };
  try {
    await fsp.stat(adminDir);
    return { kind: "registered", adminDir };
  } catch (e: any) {
    if (!isMissing(e)) return { kind: "unknown", why: `registration unreadable (${e?.code ?? e})` };
    // Only an orphan when the repo's own git dir is still there — a whole repo moved away is not "pruned".
    try {
      await fsp.stat(path.dirname(adminDir));
    } catch {
      try {
        await fsp.stat(path.dirname(path.dirname(adminDir)));
      } catch {
        return { kind: "unknown", why: `its repository ${path.dirname(path.dirname(adminDir))} is gone` };
      }
    }
    return { kind: "orphan", why: `git metadata missing (${adminDir} is gone)` };
  }
}

/** Folders never walked when asking "when did anything here last change": caches, not work. */
const QUIET_SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", ".cache", "coverage", "graphify-out"]);

/**
 * The newest mtime of anything in `dir` (the folder itself included), skipping dependency/build caches.
 * Null when it cannot tell — unreadable, or more than `cap` entries — and a caller treats null as
 * "recent", so a tree it could not inspect is never moved.
 */
export async function newestMtime(dir: string, cap = 50_000): Promise<number | null> {
  let newest = 0;
  let seen = 0;
  const queue = [dir];
  while (queue.length) {
    const d = queue.shift()!;
    let st: fs.Stats;
    try {
      st = await fsp.lstat(d);
    } catch {
      return null;
    }
    newest = Math.max(newest, st.mtimeMs);
    if (!st.isDirectory()) continue;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      if (++seen > cap) return null;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (QUIET_SKIP.has(e.name)) {
          // The cache folder's own mtime still counts (an `npm ci` is a change), just not its contents.
          try { newest = Math.max(newest, (await fsp.lstat(p)).mtimeMs); } catch {}
          continue;
        }
        queue.push(p);
      } else {
        try { newest = Math.max(newest, (await fsp.lstat(p)).mtimeMs); } catch { return null; }
      }
    }
  }
  return newest;
}

export type WorktreeFacts = {
  path: string;
  git: WorktreeGit;
  isSymlink: boolean;
  /** The folder IS one of the repos' main checkouts. */
  isMainCheckout: boolean;
  /** A live session, or one that ended/started under `sessionGraceHours` ago, or an active run, uses it. */
  inUse: boolean;
  /** Null = could not tell (see newestMtime) → never moved. */
  newestMtimeMs: number | null;
  /** Registered worktrees only: what Chronos knows of the PR opened from it. */
  pr?: "done" | "open" | "none";
  /** Registered worktrees only, filled when the cheap checks pass. */
  dirty?: boolean;
  unpushed?: number;
};

export type WorktreeVerdict = { action: "quarantine" | "keep"; reason: string };

/**
 * The rule. Moves a folder only when ALL hold: not a link, not a main checkout, not a clone, nothing uses
 * it, nothing in it changed for `quietDays`, and either git has lost it (orphan) or it is a worktree whose
 * PR is merged/closed with no uncommitted changes and no unpushed commits. Anything unknown is kept.
 */
export function judgeWorktree(f: WorktreeFacts, nowMs: number, quietDays: number): WorktreeVerdict {
  if (f.isSymlink) return { action: "keep", reason: "a link, not a folder" };
  if (f.isMainCheckout) return { action: "keep", reason: "the main checkout" };
  if (f.git.kind === "repo") return { action: "keep", reason: "a clone, not a worktree" };
  if (f.git.kind === "unknown") return { action: "keep", reason: f.git.why };
  if (f.inUse) return { action: "keep", reason: "a session or run uses it" };
  if (f.newestMtimeMs == null) return { action: "keep", reason: "could not tell when it last changed" };
  if (nowMs - f.newestMtimeMs < quietDays * DAY_MS) return { action: "keep", reason: `changed in the last ${quietDays} day(s)` };
  if (f.git.kind === "orphan") return { action: "quarantine", reason: f.git.why };
  if (f.pr !== "done") return { action: "keep", reason: f.pr === "open" ? "its PR is still open" : "no merged/closed PR on record" };
  if (f.dirty !== false) return { action: "keep", reason: f.dirty ? "uncommitted changes" : "state not read" };
  if (f.unpushed !== 0) return { action: "keep", reason: f.unpushed == null ? "state not read" : `${f.unpushed} unpushed commit(s)` };
  return { action: "quarantine", reason: "PR merged/closed, clean, nothing unpushed" };
}

/** Local calendar date, YYYY-MM-DD. */
export function localDate(ms: number): string {
  const d = new Date(ms);
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

export type ManifestEntry = {
  from: string;
  to: string;
  branch: string | null;
  last_mtime: string | null;
  reason: string;
  bytes: number;
  moved_at: string;
  workspace_id?: string | null;
};

/**
 * Move `dir` (a direct child of `root`) into `<root>/.trash/<today>/` and record it in that day's
 * manifest. Rename only — a cross-volume move would be a copy of gigabytes, so it is refused instead.
 */
export async function quarantineDir(root: string, dir: string, entry: Omit<ManifestEntry, "from" | "to" | "moved_at">, nowMs: number): Promise<{ to: string } | { error: string }> {
  if (path.dirname(path.resolve(dir)) !== path.resolve(root)) return { error: `${dir} is not directly under ${root}` };
  const day = path.join(root, TRASH_DIR, localDate(nowMs));
  let to = path.join(day, path.basename(dir));
  for (let i = 2; fs.existsSync(to); i++) to = path.join(day, `${path.basename(dir)}-${i}`);
  try {
    await fsp.mkdir(day, { recursive: true });
    await fsp.rename(dir, to);
  } catch (e: any) {
    return { error: e?.code === "EXDEV" ? "on another volume — not moved" : String(e?.message ?? e) };
  }
  const line: ManifestEntry = { from: dir, to, moved_at: new Date(nowMs).toISOString(), ...entry };
  const file = path.join(day, MANIFEST);
  let list: ManifestEntry[] = [];
  try { list = JSON.parse(await fsp.readFile(file, "utf8")); } catch {}
  if (!Array.isArray(list)) list = [];
  list.push(line);
  try { await fsp.writeFile(file, JSON.stringify(list, null, 2) + "\n"); } catch {}
  return { to };
}

/** Quarantine days (`YYYY-MM-DD` folder names) old enough to purge: `purgeDays` after that local midnight. */
export function trashDaysToPurge(names: string[], nowMs: number, purgeDays: number): string[] {
  return names.filter((n) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(n);
    if (!m) return false;
    const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    return Number.isFinite(t) && nowMs - t >= purgeDays * DAY_MS;
  });
}

/** Bytes a folder takes on disk (`du -sk`, no shell). 0 when it cannot tell. */
export async function diskBytes(p: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("du", ["-sk", p], { encoding: "utf8", timeout: 120_000, maxBuffer: 1 << 20 });
    return (Number(stdout.trim().split(/\s+/)[0]) || 0) * 1024;
  } catch (e: any) {
    // du exits 1 when one file inside is unreadable but still prints the total.
    const out = String(e?.stdout ?? "");
    return (Number(out.trim().split(/\s+/)[0]) || 0) * 1024;
  }
}

/**
 * Delete the quarantine days of one worktree root that are `purgeDays` old. Only real folders directly
 * in `<root>/.trash` with a date name are touched. Returns what went, with bytes per workspace from
 * the manifests (so each workspace is told only about its own trees).
 */
export async function purgeTrash(root: string, nowMs: number, purgeDays: number, sizeOf = diskBytes): Promise<{ purged: number; bytes: number; byWorkspace: Map<string | null, { purged: number; bytes: number }> }> {
  const trash = path.join(root, TRASH_DIR);
  const out = { purged: 0, bytes: 0, byWorkspace: new Map<string | null, { purged: number; bytes: number }>() };
  let names: string[];
  try {
    names = await fsp.readdir(trash);
  } catch {
    return out;
  }
  for (const name of trashDaysToPurge(names, nowMs, purgeDays)) {
    const day = path.join(trash, name);
    try {
      if (!(await fsp.lstat(day)).isDirectory()) continue;
    } catch {
      continue;
    }
    let manifest: ManifestEntry[] = [];
    try { manifest = JSON.parse(await fsp.readFile(path.join(day, MANIFEST), "utf8")); } catch {}
    const bytes = await sizeOf(day);
    try {
      await fsp.rm(day, { recursive: true, force: true });
    } catch (e: any) {
      console.warn(`[disk] could not purge ${day}: ${e?.message ?? e}`);
      continue;
    }
    const entries = Array.isArray(manifest) && manifest.length ? manifest : [{ workspace_id: null, bytes } as ManifestEntry];
    const known = entries.reduce((s, e) => s + (e.bytes || 0), 0);
    for (const e of entries) {
      const ws = e.workspace_id ?? null;
      const cur = out.byWorkspace.get(ws) ?? { purged: 0, bytes: 0 };
      cur.purged++;
      // Manifest sizes were taken at move time; scale them to what the day really held.
      cur.bytes += known > 0 ? Math.round((bytes * (e.bytes || 0)) / known) : Math.round(bytes / entries.length);
      out.byWorkspace.set(ws, cur);
    }
    out.purged += entries.length;
    out.bytes += bytes;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------------------------------

export const NIGHTLY_RE = /^chronos-\d{4}-\d{2}-\d{2}\.db$/;
export const HOURLY_RE = /^chronos-\d{8}-\d{2}\.db$/;
export const PREDEPLOY_RE = /^predeploy-\d{8}-\d{6}\.db$/;

export type BackupTier = "hourly" | "nightly" | "predeploy";
export type BackupFile = {
  /** Path relative to the backups dir (`hourly/chronos-…db` or `predeploy-…db`). */
  rel: string;
  tier: BackupTier | "stray" | "other";
  mtimeMs: number;
  size: number;
};

/** The hourly snapshot's name for this moment: LOCAL date and LOCAL hour (it used to mix the UTC date in). */
export function hourlyKey(ms: number): string {
  const d = new Date(ms);
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}`;
}

/** What one file in the backups dir is. `-shm`/`-wal` files whose `.db` is gone are strays. */
export function classifyBackup(rel: string, present: Set<string>): BackupFile["tier"] {
  const dir = path.dirname(rel);
  const name = path.basename(rel);
  const side = /^(.*\.db)-(shm|wal)$/.exec(name);
  if (side) return present.has(path.join(dir, side[1])) ? "other" : "stray";
  if (dir === "hourly") return HOURLY_RE.test(name) ? "hourly" : "other";
  if (dir !== ".") return "other";
  if (NIGHTLY_RE.test(name)) return "nightly";
  if (PREDEPLOY_RE.test(name)) return "predeploy";
  return "other";
}

/** Every file in `dir` and `dir/hourly`, classified. Links and folders are skipped. */
export function scanBackups(dir: string): BackupFile[] {
  const raw: Array<{ rel: string; st: fs.Stats }> = [];
  for (const sub of [".", "hourly"]) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(dir, sub));
    } catch {
      continue;
    }
    for (const n of names) {
      const rel = path.join(sub, n);
      try {
        const st = fs.lstatSync(path.join(dir, rel));
        if (st.isFile()) raw.push({ rel, st });
      } catch {}
    }
  }
  const present = new Set(raw.map((r) => r.rel));
  return raw.map((r) => ({ rel: r.rel, tier: classifyBackup(r.rel, present), mtimeMs: r.st.mtimeMs, size: r.st.size }));
}

export type BackupLimits = { hourly: number; nightly: number; predeploy: number; capBytes: number };
export type BackupPlan = { remove: BackupFile[]; keptBytes: number; overCap: boolean };

// Newest first by mtime — never by name: the hourly names once mixed a UTC date with a local hour.
const newestFirst = (a: BackupFile, b: BackupFile) => b.mtimeMs - a.mtimeMs || (a.rel < b.rel ? 1 : a.rel > b.rel ? -1 : 0);

/**
 * Which backup files to delete: strays; each tier beyond its keep count (newest kept, by mtime); then,
 * while the whole dir is over `capBytes`, the oldest tier file left — never the newest of a tier, never
 * a file this does not recognise (those still count toward the total). A deleted `.db` takes its own
 * `-shm`/`-wal` with it.
 */
export function planBackupPrune(files: BackupFile[], lim: BackupLimits): BackupPlan {
  const remove = new Set<BackupFile>();
  for (const f of files) if (f.tier === "stray") remove.add(f);
  const tiers: Record<BackupTier, number> = { hourly: lim.hourly, nightly: lim.nightly, predeploy: lim.predeploy };
  const newestOf = new Set<BackupFile>();
  for (const [tier, keep] of Object.entries(tiers) as Array<[BackupTier, number]>) {
    const list = files.filter((f) => f.tier === tier).sort(newestFirst);
    if (list.length) newestOf.add(list[0]);
    for (const f of list.slice(Math.max(1, keep))) remove.add(f);
  }
  const sidecars = (f: BackupFile) => files.filter((s) => s.rel === `${f.rel}-shm` || s.rel === `${f.rel}-wal`);
  for (const f of [...remove]) for (const s of sidecars(f)) remove.add(s);
  let total = files.filter((f) => !remove.has(f)).reduce((s, f) => s + f.size, 0);
  const oldestFirst = files.filter((f) => f.tier in tiers && !remove.has(f) && !newestOf.has(f)).sort((a, b) => newestFirst(b, a));
  for (const f of oldestFirst) {
    if (total <= lim.capBytes) break;
    remove.add(f);
    total -= f.size;
    for (const s of sidecars(f)) if (!remove.has(s)) { remove.add(s); total -= s.size; }
  }
  return { remove: [...remove], keptBytes: total, overCap: total > lim.capBytes };
}

/** Apply a plan under `dir`. Returns what was really deleted. */
export function applyBackupPlan(dir: string, plan: BackupPlan): { removed: number; bytes: number } {
  let removed = 0;
  let bytes = 0;
  for (const f of plan.remove) {
    const p = path.join(dir, f.rel);
    if (!path.resolve(p).startsWith(path.resolve(dir) + path.sep)) continue;
    try {
      fs.rmSync(p, { force: true });
      removed++;
      bytes += f.size;
    } catch (e: any) {
      console.warn(`[disk] could not delete backup ${f.rel}: ${e?.message ?? e}`);
    }
  }
  return { removed, bytes };
}

export const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
