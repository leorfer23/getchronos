import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { CONFIG } from "./config.js";
import { inRepo } from "./repo-root.js";
import { activity, db, kv, repos } from "./store.js";
import { isGitRepo, pruneWorktrees, worktreeRootFor, worktreeStateAt } from "./worktree-core.js";
import {
  applyBackupPlan, diskBytes, gb, judgeWorktree, newestMtime, planBackupPrune, purgeTrash, quarantineDir,
  readWorktreeGit, scanBackups, type WorktreeFacts,
} from "./disk-hygiene.js";

// The daemon's half of disk hygiene (pure rules in disk-hygiene.ts): at most once a day, move orphaned
// and finished worktrees of this computer's repos into quarantine, purge quarantine days that are
// old enough, and hold the backups dir under its retention + size ceiling. One log line per sweep,
// and one Desk activity line per workspace whose trees moved or were purged — its own numbers only.

const LAST_KEY = "disk_hygiene.last_ms";
let running = false;

const real = (p: string) => {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
};
const inside = (child: string, dir: string) => child === dir || child.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** Folders a live session, a session active in the last `graceHours`, or an active/recent run sits in. */
export function pathsInUse(nowMs: number, graceHours: number): string[] {
  const cutoff = new Date(nowMs - graceHours * 3_600_000).toISOString();
  const rows = db
    .prepare(
      `SELECT cwd, worktree_path FROM sessions WHERE ended_at IS NULL OR ended_at >= ? OR created_at >= ?`
    )
    .all(cutoff, cutoff) as Array<{ cwd: string | null; worktree_path: string | null }>;
  const runRows = db
    .prepare(
      `SELECT j.cwd AS cwd FROM runs r JOIN jobs j ON r.job_id = j.id
        WHERE j.cwd IS NOT NULL AND (r.status IN ('running','queued','parked') OR r.started_at >= ?)`
    )
    .all(cutoff) as Array<{ cwd: string | null }>;
  const out = new Set<string>();
  for (const r of rows) for (const p of [r.cwd, r.worktree_path]) if (p) out.add(real(p));
  for (const r of runRows) if (r.cwd) out.add(real(r.cwd));
  return [...out];
}

/** What Chronos recorded of PRs opened from inside `dir`: any open → "open"; all merged/closed → "done". */
function prStateFor(dir: string): "done" | "open" | "none" {
  const rows = db.prepare(`SELECT cwd, state FROM session_prs`).all() as Array<{ cwd: string | null; state: string }>;
  const mine = rows.filter((r) => r.cwd && inside(real(r.cwd), dir));
  if (!mine.length) return "none";
  if (mine.some((r) => r.state === "open")) return "open";
  return mine.every((r) => r.state === "merged" || r.state === "closed") ? "done" : "none";
}

export type WorktreeSweepResult = { moved: number; movedBytes: number; purged: number; purgedBytes: number; kept: number; byWorkspace: Map<string | null, { moved: number; movedBytes: number; purged: number; purgedBytes: number }> };

/** One pass over every local repo's worktree root. `dryRun` judges and sizes, moves and purges nothing. */
export async function sweepWorktrees(nowMs = Date.now(), dryRun = false): Promise<WorktreeSweepResult & { plan: Array<{ path: string; action: string; reason: string }> }> {
  const cfg = CONFIG.diskHygiene;
  const res: WorktreeSweepResult & { plan: Array<{ path: string; action: string; reason: string }> } = { moved: 0, movedBytes: 0, purged: 0, purgedBytes: 0, kept: 0, byWorkspace: new Map(), plan: [] };
  const bump = (ws: string | null, k: "moved" | "movedBytes" | "purged" | "purgedBytes", n: number) => {
    const cur = res.byWorkspace.get(ws) ?? { moved: 0, movedBytes: 0, purged: 0, purgedBytes: 0 };
    cur[k] += n;
    res.byWorkspace.set(ws, cur);
  };
  const all = repos.list().filter((r) => r?.path && fs.existsSync(r.path));
  const mains = new Set(all.map((r) => real(r.path)));
  const inUse = pathsInUse(nowMs, cfg.sessionGraceHours);
  const seenRoots = new Set<string>();
  for (const repo of all) {
    const root = worktreeRootFor(real(repo.path));
    if (seenRoots.has(root) || !fs.existsSync(root)) continue;
    seenRoots.add(root);
    // The root itself must be a real folder: a link here could aim the sweep anywhere.
    try { if (!(await fsp.lstat(root)).isDirectory()) continue; } catch { continue; }
    if (!(await isGitRepo(repo.path))) continue;
    let movedHere = 0;
    let names: string[] = [];
    try { names = await fsp.readdir(root); } catch { continue; }
    for (const name of names) {
      if (name.startsWith(".")) continue; // the trash, and anything hidden, is not a worktree
      const dir = path.join(root, name);
      let st: fs.Stats;
      try { st = await fsp.lstat(dir); } catch { continue; }
      if (!st.isDirectory() && !st.isSymbolicLink()) continue;
      const facts: WorktreeFacts = {
        path: dir,
        git: st.isSymbolicLink() ? { kind: "unknown", why: "a link" } : await readWorktreeGit(dir),
        isSymlink: st.isSymbolicLink(),
        isMainCheckout: mains.has(real(dir)),
        inUse: inUse.some((p) => inside(p, real(dir))),
        newestMtimeMs: null,
      };
      // Cheap checks first: judged as if old, PR done and clean — still kept means kept regardless, no tree walk.
      let verdict = judgeWorktree({ ...facts, newestMtimeMs: 0, pr: "done", dirty: false, unpushed: 0 }, nowMs, cfg.worktreeQuietDays);
      if (verdict.action === "quarantine") {
        facts.newestMtimeMs = await newestMtime(dir);
        if (facts.git.kind === "registered") {
          facts.pr = prStateFor(real(dir));
          if (facts.pr === "done") {
            const s = await worktreeStateAt(repo.path, dir, repo.default_branch || "main");
            facts.dirty = s.dirty;
            facts.unpushed = s.unpushed;
          }
        }
        verdict = judgeWorktree(facts, nowMs, cfg.worktreeQuietDays);
      }
      res.plan.push({ path: dir, action: verdict.action, reason: verdict.reason });
      if (verdict.action !== "quarantine") { res.kept++; continue; }
      const bytes = await diskBytes(dir);
      if (dryRun) { res.moved++; res.movedBytes += bytes; bump(repo.workspace_id, "moved", 1); bump(repo.workspace_id, "movedBytes", bytes); continue; }
      let branch: string | null = null;
      if (facts.git.kind === "registered") {
        try { branch = (await fsp.readFile(path.join(facts.git.adminDir, "HEAD"), "utf8")).trim().replace(/^ref: refs\/heads\//, "") || null; } catch {}
      }
      const r = await quarantineDir(root, dir, {
        branch,
        last_mtime: facts.newestMtimeMs ? new Date(facts.newestMtimeMs).toISOString() : null,
        reason: verdict.reason,
        bytes,
        workspace_id: repo.workspace_id,
      }, nowMs);
      if ("error" in r) {
        console.warn(`[disk] kept ${dir}: ${r.error}`);
        res.kept++;
        continue;
      }
      movedHere++;
      res.moved++;
      res.movedBytes += bytes;
      bump(repo.workspace_id, "moved", 1);
      bump(repo.workspace_id, "movedBytes", bytes);
    }
    // A finished worktree moved out leaves its registration behind: drop it (guarded — only folders really gone).
    if (movedHere) await pruneWorktrees(repo.path, "disk-hygiene");
    if (!dryRun) {
      const p = await purgeTrash(root, nowMs, cfg.worktreePurgeDays);
      res.purged += p.purged;
      res.purgedBytes += p.bytes;
      for (const [ws, v] of p.byWorkspace) {
        // A day's manifest names each tree's workspace; a root is one repo's, so fall back to its owner.
        const owner = ws ?? repo.workspace_id;
        bump(owner, "purged", v.purged);
        bump(owner, "purgedBytes", v.bytes);
      }
    }
  }
  return res;
}

/** monitor.ts's BACKUP_DIR (beside the DB, else the repo's), or null for an in-memory DB — tests never sweep a real dir. */
export const backupDir = (): string | null =>
  !CONFIG.dbPath || CONFIG.dbPath === ":memory:"
    ? null
    : path.dirname(CONFIG.dbPath) !== "."
      ? path.join(path.dirname(CONFIG.dbPath), "backups")
      : inRepo("backups");

/** Hold the backups dir to its retention + ceiling. Quiet unless `say` or something was deleted. */
export function sweepBackups(dir: string | null = backupDir(), say = false): { removed: number; bytes: number; keptBytes: number; overCap: boolean } | null {
  if (!dir || !fs.existsSync(dir)) return null;
  const files = scanBackups(dir);
  const plan = planBackupPrune(files, {
    hourly: CONFIG.hourlyBackupRetain,
    nightly: CONFIG.backupRetain,
    predeploy: CONFIG.diskHygiene.predeployRetain,
    capBytes: CONFIG.diskHygiene.backupCapGb * 1024 ** 3,
  });
  const done = applyBackupPlan(dir, plan);
  if (say || done.removed)
    console.log(`[disk] backups: deleted ${done.removed} (${gb(done.bytes)}), now ${gb(plan.keptBytes)} of ${gb(CONFIG.diskHygiene.backupCapGb * 1024 ** 3)} cap${plan.overCap ? " — still over: the rest is newest-of-tier or files it does not manage" : ""}`);
  return { ...done, keptBytes: plan.keptBytes, overCap: plan.overCap };
}

/** The monitor's entry: once per `everyHours`, after the boot grace, never two at once. Fire-and-forget. */
export function maybeDiskHygiene(nowMs = Date.now()): void {
  const cfg = CONFIG.diskHygiene;
  if (!cfg.enabled || running) return;
  if (process.uptime() < cfg.bootGraceSec) return;
  const last = Number(kv.get(LAST_KEY) ?? 0);
  if (nowMs - last < cfg.everyHours * 3_600_000) return;
  kv.set(LAST_KEY, String(nowMs));
  running = true;
  void (async () => {
    try {
      sweepBackups(backupDir(), true);
    } catch (e: any) {
      console.warn("[disk] backup sweep", e?.message ?? e);
    }
    try {
      const r = await sweepWorktrees(nowMs);
      console.log(`[disk] worktrees: moved ${r.moved} (${gb(r.movedBytes)}), purged ${r.purged} (${gb(r.purgedBytes)})`);
      for (const [ws, v] of r.byWorkspace) {
        if (!ws || (!v.moved && !v.purged)) continue;
        activity.add({
          topic: "disk.hygiene",
          actor: "chronos",
          workspace_id: ws,
          detail: `worktrees: moved ${v.moved} (${gb(v.movedBytes)}), purged ${v.purged} (${gb(v.purgedBytes)})`,
        });
      }
    } catch (e: any) {
      console.warn("[disk] worktree sweep", e?.message ?? e);
    } finally {
      running = false;
    }
  })();
}

