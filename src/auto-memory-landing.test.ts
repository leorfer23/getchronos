/**
 * No Chronos spawn loads Claude Code's auto memory, and a workspace's repo-less job never runs in $HOME.
 *
 * Auto memory loads `<config dir>/projects/<slug of the cwd>/memory/MEMORY.md` into a session's first
 * request (https://code.claude.com/docs/en/memory). Headless jobs on the operator's own profile ran with
 * cwd = $HOME, so they loaded HIS personal index — which names every client. Every claude spawn now sets
 * CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 after the workspace's own vars, and a workspace's job with no repo
 * lands in that workspace's landing dir (spawn-guard.ts workspaceLandingDir), never $HOME.
 *
 * Runs go through the REAL execute() on the mock backend (CLAUDE.md gotcha 2): its init event reports
 * the cwd the process really started in, and `!env:` the env it really got.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// $HOME is this file's own temp dir — "a job in $HOME" must never mean the operator's — and every folder
// it makes lands under it. Set before anything reads os.homedir().
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mc-aml-")));
const HOME = path.join(tmp, "home");
fs.mkdirSync(HOME);
process.env.HOME = HOME;
process.env.CHRONOS_LANDING_ROOT = path.join(tmp, "landing");

const { claudeBackend, NO_AUTO_MEMORY } = await import("./backends/claude.js");
const { mockBackend } = await import("./backends/mock.js");
const { PERSONA_ENV } = await import("./telegram/agent.js");
const { db, events, jobs, repos, runs, workspaces, workspaceVars } = await import("./store.js");
const { dispatch } = await import("./dispatcher.js");
const { checkCwd, isHomeDir, workspaceLandingDir } = await import("./spawn-guard.js");
const { ownLandingDir } = await import("./landing-dir.js");

let n = 0;
const mkWs = (extra: Record<string, unknown> = {}) =>
  workspaces.create({ slug: `aml${++n}`, name: `Client ${n}`, config_dir: path.join(tmp, `cfg-${n}`), sandbox_mode: "off", ...extra } as any);

beforeEach(() => {
  db.exec("DELETE FROM run_events; DELETE FROM runs; DELETE FROM jobs;");
});

async function finished(runId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = runs.get(runId)!;
    if (r.status !== "queued" && r.status !== "running") return r;
    if (Date.now() > deadline) throw new Error(`run ${runId} still ${r.status} after ${timeoutMs}ms`);
    await new Promise((res) => setTimeout(res, 25));
  }
}
const payloads = (runId: string, type: string) => events.list(runId).filter((e) => e.type === type).map((e) => JSON.parse(e.payload));
const startedIn = (runId: string) => payloads(runId, "system").find((p) => p.subtype === "init")?.cwd as string | undefined;
const spawnedWith = (runId: string, name: string) => payloads(runId, "mock_env").find((p) => p.name === name)?.value ?? null;
async function run(jobId: string) {
  const r = dispatch(jobId, "test", 0);
  assert.ok(!("error" in r), JSON.stringify(r));
  const id = (r as { run_id: string }).run_id;
  assert.equal((await finished(id)).status, "success");
  return id;
}

test("every claude spawn turns Claude Code's auto memory off: headless, terminal, one-shot, persona", () => {
  assert.equal(NO_AUTO_MEMORY.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  assert.equal(claudeBackend.env({ name: "nightly" } as any, "/cfg").CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1", "a headless run");
  assert.equal(claudeBackend.env({} as any, "/cfg").CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1", "a Desk terminal");
  assert.equal(claudeBackend.oneShot({ prompt: "p", configDir: "/cfg" }).env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1", "a one-shot (fallbacks, verifier, gates)");
  assert.equal(PERSONA_ENV.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1", "Robert and the executives");
});

test("a workspace's own vars cannot switch it back on: the backend's env is laid over them", async () => {
  const ws = mkWs();
  workspaceVars.set(ws.id, "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "0", null); // "0" would FORCE it on
  const env = mockBackend.env;
  mockBackend.env = () => ({ ...NO_AUTO_MEMORY }); // the mock stands in for claude's env, nothing else
  try {
    const cwd = fs.mkdtempSync(path.join(tmp, "cwd-"));
    const job = jobs.create({ name: "nightly-report", goal: "summarize\n!env: CLAUDE_CODE_DISABLE_AUTO_MEMORY", cwd, sandbox: "off", backend: "mock", retry_max: 0, workspace_id: ws.id } as any);
    assert.equal(spawnedWith(await run(job.id), "CLAUDE_CODE_DISABLE_AUTO_MEMORY"), "1");
  } finally {
    mockBackend.env = env;
  }
});

test("a repo-less job of a workspace lands in its landing dir — default_dir, else its repo, else its own folder — never $HOME", () => {
  const bare = mkWs();
  const j1 = jobs.create({ name: "monthly-summary", goal: "g", workspace_id: bare.id, backend: "mock" } as any);
  assert.equal(j1.cwd, ownLandingDir(bare.id));
  assert.ok(fs.statSync(j1.cwd).isDirectory());
  assert.equal(fs.statSync(j1.cwd).mode & 0o777, 0o700);
  const explicit = jobs.create({ name: "asked-for-home", goal: "g", workspace_id: bare.id, cwd: HOME, backend: "mock" } as any);
  assert.equal(explicit.cwd, ownLandingDir(bare.id), "$HOME asked outright still lands in the workspace's folder");

  const farm = path.join(tmp, "farm");
  fs.mkdirSync(farm);
  const withDir = mkWs({ default_dir: farm });
  assert.equal(jobs.create({ name: "x", goal: "g", workspace_id: withDir.id, backend: "mock" } as any).cwd, farm);

  const repoDir = path.join(tmp, "the-repo");
  fs.mkdirSync(repoDir);
  const withRepo = mkWs();
  repos.create({ workspace_id: withRepo.id, name: "the-repo", path: repoDir } as any);
  assert.equal(workspaceLandingDir(withRepo.id), repoDir, "a single-repo workspace's repo is its landing spot");

  for (const w of [bare, withDir, withRepo]) assert.equal(isHomeDir(workspaceLandingDir(w.id)), false);
  // No workspace: the operator's own job, which keeps his home.
  assert.equal(jobs.create({ name: "reaper", goal: "g", backend: "mock" } as any).cwd, HOME);
});

test("a job saved with cwd = $HOME before this runs in the workspace's landing dir; a workspace-less one stays", async () => {
  const ws = mkWs();
  const job = jobs.create({ name: "legacy-summary", goal: "summarize", workspace_id: ws.id, sandbox: "off", backend: "mock", retry_max: 0 } as any);
  db.prepare("UPDATE jobs SET cwd = ? WHERE id = ?").run(HOME, job.id); // the row as it was saved before
  assert.equal(fs.realpathSync(startedIn(await run(job.id))!), fs.realpathSync(ownLandingDir(ws.id)));

  const mine = jobs.create({ name: "refresh-checkouts", goal: "refresh", sandbox: "off", backend: "mock", retry_max: 0 } as any);
  assert.equal(fs.realpathSync(startedIn(await run(mine.id))!), HOME, "no workspace to wall: the operator's own job is untouched");
});

test("a workspace's own folder is a valid cwd for it, and walled off from every other workspace", () => {
  const a = mkWs();
  const b = mkWs();
  const dirA = workspaceLandingDir(a.id);
  assert.equal(checkCwd(dirA, a.id).ok, true);
  assert.equal(checkCwd(dirA, b.id).ok, false);
  const denyB = workspaces.isolationDenyDirs(b.id);
  assert.ok(denyB.includes(ownLandingDir(a.id)), "A's folder is denied to B's agents");
  assert.ok(!denyB.includes(ownLandingDir(b.id)), "never its own");
  assert.ok(!workspaces.isolationDenyDirs(a.id).includes(ownLandingDir(a.id)));
});

test("the draft outbox's send process (a direct claude spawn) carries it too, over the workspace's own vars", async () => {
  const { sendSlackViaProfile } = await import("./draft-sender.js");
  const ws = mkWs();
  workspaceVars.set(ws.id, "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "0", null);
  const out = path.join(tmp, "sender-env.json");
  const bin = path.join(tmp, "fake-sender");
  fs.writeFileSync(bin, `#!${process.execPath}
require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({ v: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null }));
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`, { mode: 0o755 });
  await sendSlackViaProfile(ws, { channel_id: "D0SELF0001", thread_ts: null, text: "hi", hash: `sha256:${"0".repeat(64)}` }, { approval_id: "a", secret: "s", passed: () => false }, { bin, timeoutMs: 5000 });
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).v, "1");
});
