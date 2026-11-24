/**
 * A Desk terminal's brief through a REAL pty (prompt-file.ts): two `guard` workspaces each open a fake
 * `claude`, which records what its own process sees — its argv, the prompt file it was handed, and
 * whether it can read the OTHER terminal's prompt file. The brief (here: a ★ memo carrying a marker)
 * must reach the CLI only as a 0600 file, never in the process's command line (what `ps -axww` shows
 * every process on the Mac), the other workspace's terminal must be refused that file by its sandbox,
 * and the file must be gone once the terminal exits.
 *
 * Every module is imported after the env points at the fake CLI (config.ts reads it at import), as in
 * run-asks.pty.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chronos-prompt-pty-")));
const dirs = { a: path.join(tmp, "acme"), b: path.join(tmp, "initech") };
for (const d of Object.values(dirs)) fs.mkdirSync(d);
process.env.CHRONOS_DROPS = path.join(tmp, "drops");
process.env.CHRONOS_PROMPTS_DIR = path.join(tmp, "prompts");
const MARK_A = "MARKER_ACME_MEMO_31f0";
const MARK_B = "MARKER_INITECH_MEMO_c9a2";

// The fake records into its own cwd (its workspace's dir); `probe-target` there names a file to try.
fs.writeFileSync(path.join(tmp, "claude"), `#!${process.execPath}
const fs = require("fs");
if (process.argv.includes("-p")) process.exit(0); // exit digest / title one-shots: answer nothing
const i = process.argv.indexOf("--append-system-prompt-file");
const file = i > -1 ? process.argv[i + 1] : null;
let text = null, mode = null;
try { text = fs.readFileSync(file, "utf8"); mode = fs.statSync(file).mode & 0o777; } catch (e) { text = "unreadable: " + e.code; }
let probe = "none";
try {
  const target = fs.readFileSync("probe-target", "utf8").trim();
  try { probe = "read: " + fs.readFileSync(target, "utf8"); } catch (e) { probe = "denied: " + e.code; }
} catch {}
fs.writeFileSync("seen.json", JSON.stringify({ argv: process.argv.slice(2), file, text, mode, probe }));
process.stdin.setRawMode(true);
process.stdout.write("fake claude ready\\r\\n> ");
process.stdin.on("data", () => {});
`, { mode: 0o755 });
process.env.CHRONOS_CLAUDE_BIN = path.join(tmp, "claude");

const sandboxWorks = (() => {
  if (process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec")) return false;
  try { execFileSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" }); return true; } catch { return false; }
})();
const seen = (dir: string) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8")); } catch { return null; }
};
async function until(what: string, fn: () => boolean, ms = 25_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for: ${what}`);
}

test("a terminal's brief reaches its CLI as a file only it can read — never in argv — and is gone when it exits", { skip: sandboxWorks ? false : "sandbox-exec cannot apply a profile here (not macOS, or a nested sandbox)" }, async () => {
  const { sessions, workspaces } = await import("./store.js");
  const { createNote } = await import("./notes.js");
  const { openSession, killSession } = await import("./terminal.js");
  const A = workspaces.create({ slug: "prompt-acme", name: "Acme", config_dir: path.join(tmp, "profile-a"), default_dir: dirs.a, sandbox_mode: "guard" } as any);
  const B = workspaces.create({ slug: "prompt-initech", name: "Initech", config_dir: path.join(tmp, "profile-b"), default_dir: dirs.b, sandbox_mode: "guard" } as any);
  createNote({ workspace_id: A.id, title: "Acme context", body: `Acme's numbers live in the warehouse. ${MARK_A}`, context: true });
  createNote({ workspace_id: B.id, title: "Initech context", body: `Initech bills monthly. ${MARK_B}`, context: true });
  try {
    const b = await openSession({ workspace_id: B.id, backend: "claude-code", model: "sonnet", cwd: dirs.b, goal: "b's work", role: "human", cols: 100, rows: 30 });
    await until("Initech's CLI to start", () => !!seen(dirs.b));
    const sb = seen(dirs.b);
    // Acme's terminal will try to read Initech's prompt file, by its exact path.
    fs.writeFileSync(path.join(dirs.a, "probe-target"), sb.file);
    const a = await openSession({ workspace_id: A.id, backend: "claude-code", model: "sonnet", cwd: dirs.a, goal: "a's work", role: "human", cols: 100, rows: 30 });
    await until("Acme's CLI to start", () => !!seen(dirs.a));
    const sa = seen(dirs.a);

    for (const [s, mark, other] of [[sa, MARK_A, MARK_B], [sb, MARK_B, MARK_A]] as const) {
      assert.ok(!s.argv.includes("--append-system-prompt"), "no prompt text flag on the command line");
      assert.ok(!s.argv.some((x: string) => x.includes(mark) || x.includes(other)), "no brief anywhere in argv");
      assert.ok(s.file && s.file.startsWith(fs.realpathSync(process.env.CHRONOS_PROMPTS_DIR!)), "a file under the walled root");
      assert.ok(s.text.includes(mark), "its own brief, read from its file inside its own sandbox");
      assert.ok(!s.text.includes(other), "and only its own workspace's");
      assert.equal(s.mode, 0o600);
    }
    assert.match(sa.probe, /^denied: EPERM/, "another workspace's terminal is refused the file by its sandbox");
    assert.ok(!sa.probe.includes(MARK_B));

    killSession(a.id);
    await until("Acme's prompt file to be removed when its terminal exits", () => !fs.existsSync(sa.file), 10_000);
    assert.ok(fs.existsSync(sb.file), "Initech's, still running, keeps its own");
    killSession(b.id);
    await until("Initech's prompt file to be removed", () => !fs.existsSync(sb.file), 10_000);
  } finally {
    for (const row of sessions.list({ status: "live" })) killSession(row.id);
    await new Promise((r) => setTimeout(r, 2500)); // let focus tails and pty exits wind down
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
