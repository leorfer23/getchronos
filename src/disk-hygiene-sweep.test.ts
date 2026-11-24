import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, repos, sessions, workspaces } from "./store.js";
import { sweepWorktrees } from "./disk-hygiene-sweep.js";
import { localDate } from "./disk-hygiene.js";

// End to end on a temp root and the in-memory DB: which trees the daily sweep moves, which it never does.
const DAY = 86_400_000;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv }).toString().trim();

function ageTree(dir: string, days: number) {
  const t = new Date(Date.now() - days * DAY);
  const walk = (p: string) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
    fs.lutimesSync(p, t, t);
  };
  walk(dir);
}

test("sweepWorktrees moves old orphans and finished trees, never a used, recent, open-PR or main tree", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "disk-sweep-")));
  const repoPath = path.join(root, "repo");
  fs.mkdirSync(repoPath);
  git(repoPath, "init", "-q", "-b", "main");
  git(repoPath, "commit", "-q", "--allow-empty", "-m", "init");
  const wtRoot = path.join(root, ".chronos-worktrees", "repo");
  const names = ["orphan-old", "orphan-used", "orphan-recent", "pr-merged", "pr-open"];
  for (const n of names) git(repoPath, "worktree", "add", "-q", path.join(wtRoot, n), "-b", n);
  // The sandboxed prune's work: registrations gone, folders left.
  for (const n of ["orphan-old", "orphan-used", "orphan-recent"]) fs.rmSync(path.join(repoPath, ".git", "worktrees", n), { recursive: true });
  for (const n of names) ageTree(path.join(wtRoot, n), 10);
  ageTree(path.join(wtRoot, "orphan-recent"), 1);

  const ws = workspaces.create({ slug: `dh-${Math.random().toString(16).slice(2, 8)}`, name: "DH", config_dir: path.join(root, "cfg") });
  repos.create({ workspace_id: ws.id, name: "repo", path: repoPath });
  sessions.create({ workspace_id: ws.id, cwd: path.join(wtRoot, "orphan-used") } as any);
  const prRow = (cwd: string, state: string) =>
    db.prepare(`INSERT INTO session_prs (url, session_id, workspace_id, cwd, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(`https://example.test/pr/${path.basename(cwd)}`, "s1", ws.id, cwd, state, new Date().toISOString(), new Date().toISOString());
  prRow(path.join(wtRoot, "pr-merged"), "merged");
  prRow(path.join(wtRoot, "pr-open"), "open");

  const dry = await sweepWorktrees(Date.now(), true);
  assert.equal(dry.moved, 2);
  assert.ok(names.every((n) => fs.existsSync(path.join(wtRoot, n))), "a dry run moves nothing");

  const r = await sweepWorktrees(Date.now());
  assert.equal(r.moved, 2);
  const trash = path.join(wtRoot, ".trash", localDate(Date.now()));
  assert.deepEqual(fs.readdirSync(trash).sort(), ["manifest.json", "orphan-old", "pr-merged"]);
  for (const n of ["orphan-used", "orphan-recent", "pr-open"]) assert.ok(fs.existsSync(path.join(wtRoot, n)), `${n} kept`);
  assert.ok(fs.existsSync(path.join(repoPath, ".git")), "main checkout untouched");
  // The moved finished tree's registration is dropped (its folder is really gone); the open one stays listed.
  const listed = git(repoPath, "worktree", "list", "--porcelain");
  assert.ok(!listed.includes("pr-merged") && listed.includes("pr-open"));
  assert.equal(r.byWorkspace.get(ws.id)?.moved, 2);
  const manifest = JSON.parse(fs.readFileSync(path.join(trash, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.map((m: any) => m.branch).sort(), [null, "pr-merged"]);

  // Seven days on, the quarantine day is purged.
  const later = await sweepWorktrees(Date.now() + 8 * DAY);
  assert.equal(later.purged, 2);
  assert.ok(!fs.existsSync(trash));
});
