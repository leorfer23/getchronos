/**
 * An agent's appended system prompt never rides in its command line (prompt-file.ts). Any process on the
 * Mac can list every other process's argv (`ps -axww`) and the sandbox only walls files, so a terminal's
 * whole brief — its workspace's memos, Robert's persona memory — sat in plain view of every other
 * workspace's agents. Now it is a 0600 file one process may read: every sandboxed agent is denied the
 * root that holds them, and allowed exactly the file its own argv names.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mc-pf-")));
process.env.CHRONOS_PROMPTS_DIR = path.join(tmp, "prompts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PF = await import("./prompt-file.js");
const { buildProfile, sandboxWrap, sandboxAvailable } = await import("./sandbox.js");
const { fallbackLaunch } = await import("./manager-fallback.js");
const { mockBackend } = await import("./backends/mock.js");
const { db, events, jobs, runs, workspaces } = await import("./store.js");
const { dispatch } = await import("./dispatcher.js");

const SECRET_A = "MARKER_ACME_BRIEF_d41c — the warehouse numbers";
const SECRET_B = "MARKER_INITECH_BRIEF_7e09";
const root = () => fs.realpathSync(process.env.CHRONOS_PROMPTS_DIR!);
const argvWith = (text: string) => ["--dangerously-skip-permissions", "--model", "sonnet", "--append-system-prompt", text, "--add-dir", "/x"];

test("the text leaves argv for a 0600 file under the root, one folder per workspace; cleanup removes it", () => {
  const p = PF.appendPromptToFile(argvWith(SECRET_A), { scope: "ws-acme" });
  try {
    assert.deepEqual(p.args.filter((a) => a !== p.files[0]), ["--dangerously-skip-permissions", "--model", "sonnet", "--append-system-prompt-file", "--add-dir", "/x"]);
    assert.ok(!p.args.some((a) => a.includes("MARKER_ACME")), "the brief appears nowhere in argv");
    assert.equal(p.files.length, 1);
    const f = p.files[0];
    assert.equal(p.args[p.args.indexOf("--append-system-prompt-file") + 1], f);
    assert.equal(path.dirname(f), path.join(root(), "ws-acme"));
    assert.equal(fs.readFileSync(f, "utf8"), SECRET_A, "byte for byte what the flag carried");
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(root()).mode & 0o777, 0o700);
    assert.deepEqual(PF.promptFilesIn(p.args), [f]);
  } finally {
    p.cleanup();
  }
  assert.equal(fs.existsSync(p.files[0]), false);
  p.cleanup(); // idempotent
  const mine = PF.appendPromptToFile(argvWith("x"));
  assert.equal(path.basename(path.dirname(mine.files[0])), "_operator", "no workspace: the operator's own folder");
  mine.cleanup();
});

test("an argv with no appended prompt passes through untouched — any backend may go through it", () => {
  const grok = ["-p", "goal", "--rules", "standing notes"];
  const p = PF.appendPromptToFile(grok, { scope: "ws" });
  assert.deepEqual(p.args, grok);
  assert.deepEqual(p.files, []);
  p.cleanup();
});

test("only a file under the root is something a sandbox may be granted from an argv", () => {
  const p = PF.appendPromptToFile(argvWith("x"), { scope: "a" });
  try {
    assert.deepEqual(PF.promptFilesIn(["--append-system-prompt-file", "/etc/master.passwd"]), []);
    assert.deepEqual(PF.promptFilesIn(["--append-system-prompt-file", path.join(root(), "..", "escape.md")]), []);
    assert.deepEqual(PF.promptFilesIn(p.args), p.files);
  } finally {
    p.cleanup();
  }
});

test("the boot sweep removes what a crash left behind, not a file a starting CLI is about to read", () => {
  const old = PF.appendPromptToFile(argvWith("old"), { scope: "a" });
  const fresh = PF.appendPromptToFile(argvWith("fresh"), { scope: "b" });
  const hourAgo = new Date(Date.now() - 3_600_000);
  fs.utimesSync(old.files[0], hourAgo, hourAgo);
  assert.equal(PF.sweepPromptFiles(), 1);
  assert.equal(fs.existsSync(old.files[0]), false);
  assert.equal(fs.existsSync(fresh.files[0]), true);
  fresh.cleanup();
  assert.equal(PF.sweepPromptFiles({ root: path.join(tmp, "nowhere") }), 0);
});

const isMac = sandboxAvailable();
test("every sandbox profile denies the whole root and re-allows only the files its own argv names", { skip: isMac ? false : "no sandbox-exec here: no profile to read" }, () => {
  const a = PF.appendPromptToFile(argvWith(SECRET_A), { scope: "acme" });
  const b = PF.appendPromptToFile(argvWith(SECRET_B), { scope: "initech" });
  try {
    for (const mode of ["guard", "strict"] as const) {
      // A workspace trusted with a path that covers the root (its sandbox_allow) still cannot open it.
      const prof = sandboxWrap(mode, tmp, [], path.join(tmp, "cfg"), [], "/usr/bin/true", a.args, false, [], [path.join(tmp)]).profile!;
      const lines = prof.split("\n");
      const denyAt = lines.findIndex((l) => l.startsWith("(deny file-read* file-write*") && l.includes(`"${root()}"`));
      const allowOwnAt = lines.findIndex((l) => l.startsWith("(allow file-read*") && l.includes(`(literal "${a.files[0]}")`));
      const regrantAt = lines.findIndex((l) => l.startsWith("(allow file-read*") && l.includes(`"${tmp}"`));
      assert.ok(denyAt > -1, `${mode}: the root is denied`);
      assert.ok(denyAt > regrantAt, `${mode}: after the workspace's own re-grant (SBPL: last match wins)`);
      assert.ok(allowOwnAt > denyAt, `${mode}: its own file allowed back, after the deny`);
      assert.ok(!prof.includes(b.files[0]), `${mode}: another agent's file is never named`);
      assert.ok(!prof.includes("MARKER_"), `${mode}: no prompt text in the profile either`);
    }
    // No prompt in its argv → the root is still denied, nothing re-allowed.
    const none = buildProfile("guard", tmp, [], path.join(tmp, "cfg"), [])!;
    assert.match(none, new RegExp(`\\(deny file-read\\* file-write\\* \\(subpath "${root().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)`));
    assert.ok(!/\(allow file-read\* \(literal/.test(none));
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

const sandboxWorks = (() => {
  if (process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec")) return false;
  try { execFileSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" }); return true; } catch { return false; }
})();
test("under the real sandbox: an agent reads its own prompt file and not another workspace's", { skip: sandboxWorks ? false : "sandbox-exec cannot apply a profile here (not macOS, or a nested sandbox)" }, () => {
  const a = PF.appendPromptToFile(argvWith(SECRET_A), { scope: "acme" });
  const b = PF.appendPromptToFile(argvWith(SECRET_B), { scope: "initech" });
  try {
    const cat = (file: string) => {
      // A's wall, derived from A's own argv (its --append-system-prompt-file) exactly as every spawn's is;
      // `sh -c 'cat "$0"'` stands in for A's CLI reading at startup and ignores the flags after it.
      const w = sandboxWrap("guard", tmp, [], path.join(tmp, "cfg"), [], "/bin/sh", ["-c", 'cat "$0"', file, ...a.args], false, [], []);
      return spawnSync(w.cmd, w.cmdArgs, { encoding: "utf8" });
    };
    const own = cat(a.files[0]);
    assert.equal(own.status, 0, own.stderr);
    assert.equal(own.stdout, SECRET_A);
    const theirs = cat(b.files[0]);
    assert.notEqual(theirs.status, 0, "another workspace's brief must not be readable");
    assert.match(theirs.stderr, /Operation not permitted/);
    assert.ok(!theirs.stdout.includes("MARKER_INITECH"));
    // Nor can it look around: not the root, not another workspace's folder, not even its own folder
    // (a sibling terminal's file sits there) — it may stat the folders on its own file's path, no more.
    const ls = (dir: string) => {
      const w = sandboxWrap("guard", tmp, [], path.join(tmp, "cfg"), [], "/bin/sh", ["-c", 'ls "$0"', dir, ...a.args], false, [], []);
      return spawnSync(w.cmd, w.cmdArgs, { encoding: "utf8" });
    };
    for (const dir of [root(), path.join(root(), "initech"), path.join(root(), "acme")]) {
      const r = ls(dir);
      assert.notEqual(r.status, 0, `listing ${dir} must be refused`);
      assert.match(r.stderr, /Operation not permitted/, dir);
      assert.ok(!r.stdout.includes(".md"), dir);
    }
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("a fallback turn (claude on the chain) gets its persona as a file too, removed by its cleanup", () => {
  const spec = { cmd: "/usr/bin/true", args: ["-p", "hi", ...argvWith(SECRET_A)], env: {} };
  const l = fallbackLaunch({ sandbox: "off", wsId: "ws-acme" } as any, "claude-code", spec, tmp, path.join(tmp, "cfg"));
  const i = l.cmdArgs.indexOf("--append-system-prompt-file");
  assert.ok(i > -1);
  assert.ok(!l.cmdArgs.some((a) => a.includes("MARKER_ACME")));
  const f = l.cmdArgs[i + 1];
  assert.equal(fs.readFileSync(f, "utf8"), SECRET_A);
  l.cleanup();
  assert.equal(fs.existsSync(f), false);
});

test("a headless run through the real executor: its process sees a file, never the text, and the file is gone after", async () => {
  const ws = workspaces.create({ slug: "pf-acme", name: "Acme", config_dir: path.join(tmp, "cfg-acme"), sandbox_mode: "off" } as any);
  const cwd = fs.mkdtempSync(path.join(tmp, "cwd-"));
  // The mock CLI, given an appended prompt the way claude's buildArgs gives one: it reports what it got.
  const probe = `
    const i = process.argv.indexOf("--append-system-prompt-file");
    const file = i > -1 ? process.argv[i + 1] : null;
    let text = null; try { text = require("fs").readFileSync(file, "utf8"); } catch {}
    const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
    out({ type: "system", subtype: "init", session_id: "s" });
    out({ type: "probe", argv: process.argv.slice(1), file, text });
    out({ type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, session_id: "s" });
  `;
  const buildArgs = mockBackend.buildArgs;
  // `--` so node hands the flag to the script instead of reading it as one of its own options.
  mockBackend.buildArgs = (job) => ["-e", probe, "--", "--append-system-prompt", job.append_system ?? ""];
  try {
    const job = jobs.create({ name: "nightly", goal: "g", append_system: SECRET_A, cwd, sandbox: "off", backend: "mock", retry_max: 0, workspace_id: ws.id } as any);
    const r = dispatch(job.id, "test", 0);
    assert.ok(!("error" in r), JSON.stringify(r));
    const runId = (r as { run_id: string }).run_id;
    for (let t = Date.now(); ; ) {
      const st = runs.get(runId)!.status;
      if (st !== "queued" && st !== "running") { assert.equal(st, "success", runs.get(runId)!.error ?? ""); break; }
      if (Date.now() - t > 10_000) throw new Error("run did not finish");
      await new Promise((res) => setTimeout(res, 25));
    }
    const seen = events.list(runId).filter((e) => e.type === "probe").map((e) => JSON.parse(e.payload))[0];
    assert.ok(seen, "the probe ran");
    assert.ok(!seen.argv.some((a: string) => a.includes("MARKER_ACME")), "the brief is not in the process's argv");
    assert.ok(seen.text.includes(SECRET_A), "the process read it from its file");
    assert.equal(path.dirname(seen.file), path.join(root(), ws.id));
    for (let t = Date.now(); fs.existsSync(seen.file) && Date.now() - t < 2000; ) await new Promise((res) => setTimeout(res, 20));
    assert.equal(fs.existsSync(seen.file), false, "removed once the run's process closed");
  } finally {
    mockBackend.buildArgs = buildArgs;
    db.exec("DELETE FROM run_events; DELETE FROM runs; DELETE FROM jobs;");
  }
});
