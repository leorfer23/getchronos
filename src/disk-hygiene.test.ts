import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyBackup, hourlyKey, judgeWorktree, localDate, newestMtime, planBackupPrune, purgeTrash, quarantineDir, readWorktreeGit,
  scanBackups, applyBackupPlan, trashDaysToPurge, type BackupFile, type WorktreeFacts,
} from "./disk-hygiene.js";
import { pruneWorktrees } from "./worktree-core.js";

// Everything here lives under one mkdtemp root; nothing outside it is read or written.
const DAY = 86_400_000;
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "disk-hyg-")));
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv }).toString().trim();

/** `<root>/repo` with two worktrees under `<root>/.chronos-worktrees/repo/`. */
function repoWithWorktrees(names: string[]) {
  const root = tmp();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const wtRoot = path.join(root, ".chronos-worktrees", "repo");
  for (const n of names) git(repo, "worktree", "add", "-q", path.join(wtRoot, n), "-b", n);
  return { root, repo, wtRoot };
}

const age = (p: string, days: number) => {
  const t = new Date(Date.now() - days * DAY);
  fs.utimesSync(p, t, t);
};

// ── worktrees ──────────────────────────────────────────────────────────────────────────────────────

test("readWorktreeGit tells a registered worktree, an orphan, a clone and a plain folder apart", async () => {
  const { repo, wtRoot } = repoWithWorktrees(["a", "b"]);
  assert.equal((await readWorktreeGit(path.join(wtRoot, "a"))).kind, "registered");
  // What the sandboxed prune did: the registration goes, the folder stays.
  fs.rmSync(path.join(repo, ".git", "worktrees", "b"), { recursive: true });
  const orphan = await readWorktreeGit(path.join(wtRoot, "b"));
  assert.equal(orphan.kind, "orphan");
  assert.match((orphan as any).why, /git metadata missing/);
  assert.equal((await readWorktreeGit(repo)).kind, "repo");
  fs.mkdirSync(path.join(wtRoot, "plain"));
  assert.deepEqual(await readWorktreeGit(path.join(wtRoot, "plain")), { kind: "unknown", why: "no .git" });
});

test("readWorktreeGit: a worktree whose whole repo is gone is not an orphan to move", async () => {
  const { repo, wtRoot } = repoWithWorktrees(["a"]);
  fs.rmSync(repo, { recursive: true });
  assert.equal((await readWorktreeGit(path.join(wtRoot, "a"))).kind, "unknown");
});

const base = (over: Partial<WorktreeFacts> = {}): WorktreeFacts => ({
  path: "/x/.chronos-worktrees/r/a",
  git: { kind: "orphan", why: "git metadata missing" },
  isSymlink: false,
  isMainCheckout: false,
  inUse: false,
  newestMtimeMs: Date.now() - 10 * DAY,
  ...over,
});

test("judgeWorktree: an old, unused orphan goes to quarantine", () => {
  assert.deepEqual(judgeWorktree(base(), Date.now(), 3), { action: "quarantine", reason: "git metadata missing" });
});

test("judgeWorktree never moves: in use, recent, unknown age, main checkout, link, clone, plain folder", () => {
  const now = Date.now();
  const kept = (f: WorktreeFacts) => judgeWorktree(f, now, 3).action === "keep";
  assert.ok(kept(base({ inUse: true })));
  assert.ok(kept(base({ newestMtimeMs: now - 2 * DAY })));
  assert.ok(kept(base({ newestMtimeMs: null })));
  assert.ok(kept(base({ isMainCheckout: true })));
  assert.ok(kept(base({ isSymlink: true })));
  assert.ok(kept(base({ git: { kind: "repo" } })));
  assert.ok(kept(base({ git: { kind: "unknown", why: "no .git" } })));
});

test("judgeWorktree: a registered worktree moves only with its PR done, clean and nothing unpushed", () => {
  const now = Date.now();
  const reg = (o: Partial<WorktreeFacts>) => judgeWorktree(base({ git: { kind: "registered", adminDir: "/r/.git/worktrees/a" }, ...o }), now, 3);
  assert.equal(reg({ pr: "done", dirty: false, unpushed: 0 }).action, "quarantine");
  assert.equal(reg({ pr: "open", dirty: false, unpushed: 0 }).action, "keep");
  assert.equal(reg({ pr: "none", dirty: false, unpushed: 0 }).action, "keep");
  assert.equal(reg({ pr: "done", dirty: true, unpushed: 0 }).action, "keep");
  assert.equal(reg({ pr: "done", dirty: false, unpushed: 2 }).action, "keep");
  assert.equal(reg({ pr: "done" }).action, "keep", "state never read → kept");
});

test("newestMtime sees a recent source edit but ignores node_modules contents; unknown past the cap", async () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "src"));
  fs.mkdirSync(path.join(d, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(d, "src", "a.ts"), "x");
  fs.writeFileSync(path.join(d, "node_modules", "pkg", "i.js"), "x");
  for (const p of [path.join(d, "src", "a.ts"), path.join(d, "src"), path.join(d, "node_modules"), d]) age(p, 10);
  // A fresh file deep in node_modules does not count as work…
  assert.ok((await newestMtime(d))! < Date.now() - 9 * DAY);
  // …a fresh source edit does.
  fs.writeFileSync(path.join(d, "src", "a.ts"), "y");
  assert.ok((await newestMtime(d))! > Date.now() - DAY);
  assert.equal(await newestMtime(d, 1), null);
});

test("quarantineDir moves the folder into <root>/.trash/<date>/ with a manifest line, and refuses others", async () => {
  const { wtRoot } = repoWithWorktrees(["a"]);
  const now = Date.now();
  const r = await quarantineDir(wtRoot, path.join(wtRoot, "a"), { branch: "a", last_mtime: null, reason: "test", bytes: 10, workspace_id: "w1" }, now);
  assert.ok("to" in r);
  assert.equal((r as any).to, path.join(wtRoot, ".trash", localDate(now), "a"));
  assert.ok(!fs.existsSync(path.join(wtRoot, "a")));
  assert.ok(fs.existsSync(path.join((r as any).to, ".git")));
  const manifest = JSON.parse(fs.readFileSync(path.join(wtRoot, ".trash", localDate(now), "manifest.json"), "utf8"));
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].from, path.join(wtRoot, "a"));
  assert.equal(manifest[0].reason, "test");
  // A path that is not directly under the root is never moved.
  const outside = tmp();
  assert.ok("error" in (await quarantineDir(wtRoot, outside, { branch: null, last_mtime: null, reason: "x", bytes: 0 }, now)));
  assert.ok(fs.existsSync(outside));
});

test("trashDaysToPurge: only date-named days at least purgeDays old", () => {
  const now = new Date(2026, 10, 24, 12).getTime();
  assert.deepEqual(trashDaysToPurge(["2026-11-16", "2026-11-17", "2026-11-18", "notes", "2026-11-24"], now, 7).sort(), ["2026-11-16", "2026-11-17"]);
});

test("purgeTrash deletes old quarantine days only, and splits the bytes by workspace", async () => {
  const root = tmp();
  const now = new Date(2026, 10, 24, 12).getTime();
  const mk = (day: string, entries: any[]) => {
    const d = path.join(root, ".trash", day);
    fs.mkdirSync(path.join(d, "tree"), { recursive: true });
    fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify(entries));
  };
  mk("2026-11-10", [{ workspace_id: "w1", bytes: 300 }, { workspace_id: "w2", bytes: 100 }]);
  mk("2026-11-20", [{ workspace_id: "w1", bytes: 1 }]);
  fs.mkdirSync(path.join(root, "live-tree"));
  const r = await purgeTrash(root, now, 7, async () => 400);
  assert.equal(r.purged, 2);
  assert.equal(r.bytes, 400);
  assert.deepEqual(r.byWorkspace.get("w1"), { purged: 1, bytes: 300 });
  assert.deepEqual(r.byWorkspace.get("w2"), { purged: 1, bytes: 100 });
  assert.ok(!fs.existsSync(path.join(root, ".trash", "2026-11-10")));
  assert.ok(fs.existsSync(path.join(root, ".trash", "2026-11-20")));
  assert.ok(fs.existsSync(path.join(root, "live-tree")));
});

test("pruneWorktrees drops a registration whose folder is gone, but keeps all when one's folder still exists", async () => {
  const { repo, wtRoot } = repoWithWorktrees(["gone", "here"]);
  fs.rmSync(path.join(wtRoot, "gone"), { recursive: true });
  assert.equal(await pruneWorktrees(repo, "test"), 1);
  assert.ok(!fs.existsSync(path.join(repo, ".git", "worktrees", "gone")));
  // git cannot see `here`'s .git file (what a read-denying sandbox looks like to git), but the folder is there.
  fs.renameSync(path.join(wtRoot, "here", ".git"), path.join(wtRoot, "here", ".git-hidden"));
  assert.equal(await pruneWorktrees(repo, "test"), 0);
  assert.ok(fs.existsSync(path.join(repo, ".git", "worktrees", "here")), "registration kept");
});

// ── backups ────────────────────────────────────────────────────────────────────────────────────────

test("hourlyKey is the LOCAL date and hour", () => {
  const t = new Date(2026, 10, 23, 22, 30).getTime(); // 22:30 local: the old key took the UTC date here
  assert.equal(hourlyKey(t), "20261123-22");
});

test("classifyBackup knows the tiers and calls a -shm/-wal without its .db a stray", () => {
  const present = new Set(["hourly/chronos-20261124-01.db", "hourly/chronos-20261124-01.db-shm", "chronos-2026-07-13.db-shm"]);
  assert.equal(classifyBackup("hourly/chronos-20261124-01.db", present), "hourly");
  assert.equal(classifyBackup("hourly/chronos-20261124-01.db-shm", present), "other");
  assert.equal(classifyBackup("chronos-2026-07-13.db-shm", present), "stray");
  assert.equal(classifyBackup("chronos-2026-09-05.db", present), "nightly");
  assert.equal(classifyBackup("predeploy-20261123-115721.db", present), "predeploy");
  assert.equal(classifyBackup("predeploy-manual-20261029-103743.db", present), "other");
  assert.equal(classifyBackup(".secrets.bak-20261106", present), "other");
});

const f = (rel: string, tier: BackupFile["tier"], hoursAgo: number, size = 1): BackupFile => ({ rel, tier, mtimeMs: Date.now() - hoursAgo * 3_600_000, size });

test("planBackupPrune keeps the newest by mtime, not by name", () => {
  // The old bug: a file named for the next UTC day sorted as newest though it was the oldest.
  const files = [f("hourly/chronos-20261125-21.db", "hourly", 30), f("hourly/chronos-20261124-10.db", "hourly", 2), f("hourly/chronos-20261124-11.db", "hourly", 1)];
  const plan = planBackupPrune(files, { hourly: 2, nightly: 14, predeploy: 5, capBytes: Infinity });
  assert.deepEqual(plan.remove.map((x) => x.rel), ["hourly/chronos-20261125-21.db"]);
});

test("planBackupPrune: tier retention, strays, sidecars, then the cap oldest-first keeping each tier's newest and unknown files", () => {
  const files = [
    ...Array.from({ length: 5 }, (_, i) => f(`hourly/chronos-2026112${i}-00.db`, "hourly", 5 - i, 10)),
    f("hourly/chronos-20261120-00.db-wal", "other", 5, 1),
    f("chronos-2026-08-01.db", "nightly", 2000, 10),
    f("predeploy-20261101-000000.db", "predeploy", 500, 10),
    f("chronos-2026-07-13.db-shm", "stray", 3000, 1),
    f("pre-something.db", "other", 4000, 10),
  ];
  // No cap: hourly keeps 3 of 5 (the oldest two go, the first one with its -wal), the stray goes.
  let plan = planBackupPrune(files, { hourly: 3, nightly: 14, predeploy: 5, capBytes: Infinity });
  assert.deepEqual(plan.remove.map((x) => x.rel).sort(), ["chronos-2026-07-13.db-shm", "hourly/chronos-20261120-00.db", "hourly/chronos-20261120-00.db-wal", "hourly/chronos-20261121-00.db"].sort());
  // Cap 40: left are 3 hourly (30) + nightly + predeploy + other (30) = 60 → drop oldest tier files that
  // are not their tier's newest: only the two older hourlies qualify (nightly/predeploy are each newest).
  plan = planBackupPrune(files, { hourly: 3, nightly: 14, predeploy: 5, capBytes: 40 });
  const left = files.filter((x) => !plan.remove.includes(x)).map((x) => x.rel);
  assert.ok(left.includes("hourly/chronos-20261124-00.db"), "newest hourly kept");
  assert.ok(left.includes("chronos-2026-08-01.db") && left.includes("predeploy-20261101-000000.db"), "newest of each tier kept");
  assert.ok(left.includes("pre-something.db"), "unknown files are never deleted");
  assert.equal(plan.keptBytes, 40);
  assert.equal(plan.overCap, false);
  // An unreachable cap says so instead of deleting what it must keep.
  plan = planBackupPrune(files, { hourly: 3, nightly: 14, predeploy: 5, capBytes: 5 });
  assert.equal(plan.overCap, true);
});

test("scanBackups + applyBackupPlan delete only planned files inside the dir", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "hourly"));
  const names = ["hourly/chronos-20261124-01.db", "hourly/chronos-20261124-02.db", "chronos-2026-07-13.db-shm", "notes.txt"];
  names.forEach((n, i) => {
    fs.writeFileSync(path.join(dir, n), "x");
    age(path.join(dir, n), 10 - i);
  });
  const plan = planBackupPrune(scanBackups(dir), { hourly: 1, nightly: 14, predeploy: 5, capBytes: Infinity });
  const r = applyBackupPlan(dir, plan);
  assert.equal(r.removed, 2);
  assert.deepEqual(fs.readdirSync(path.join(dir, "hourly")), ["chronos-20261124-02.db"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["hourly", "notes.txt"]);
});
