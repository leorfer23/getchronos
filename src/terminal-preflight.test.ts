/**
 * The terminal-start environment check (terminal-preflight.ts): only what is missing reaches the
 * agent, in one line, from probes that are bounded and cached — no real browser, python or launchctl.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  _resetPreflightCache, agentPath, chromeTarget, gatherPreflight, parseModuleSpec, preflightLine, probePort,
  terminalPreflight, whichOn, type PreflightDeps, type PreflightInput,
} from "./terminal-preflight.js";
import { ensureClaudeWorktreesDir } from "./agent-prep.js";
import { FOCUS_CONTRACT, artifactChoiceBlock } from "./terminal.js";
import { writeSetting } from "./settings.js";
import { workspaces } from "./store.js";

beforeEach(() => _resetPreflightCache());

const mods = (...s: string[]) => s.map((x) => parseModuleSpec(x)!);

function fakeDeps(o: Partial<PreflightDeps> & { onPath?: string[]; up?: boolean; missing?: string[] | null } = {}) {
  const calls = { probe: 0, py: 0, start: [] as string[], fixMc: 0 };
  const onPath = new Set(o.onPath ?? ["mc", "python3"]);
  const deps: PreflightDeps = {
    probe: async () => { calls.probe++; return o.up ?? true; },
    which: (bin) => (onPath.has(bin) ? `/bin/${bin}` : null),
    pyMissing: async () => { calls.py++; return o.missing === undefined ? [] : o.missing; },
    start: (l) => { calls.start.push(l); },
    now: () => 1_000,
    budgetMs: 200,
    ...o,
  };
  return { deps, calls, onPath };
}

const input = (o: Partial<PreflightInput> = {}): PreflightInput => ({ PATH: "/bin", chrome: null, autostart: false, modules: [], ...o });

// ── the line ──────────────────────────────────────────────────────────────────────────────────

test("a healthy machine adds nothing to the prompt", () => {
  assert.equal(preflightLine({}), "");
  assert.equal(preflightLine({ mc: true, chrome: { port: 9300, label: "x.y", up: true }, pythonMissing: [] }), "");
  assert.equal(preflightLine({ chrome: null, pythonMissing: null }), "", "an unanswered probe says nothing");
});

test("everything missing fits on ONE line, each part with what to do instead", () => {
  const line = preflightLine({
    mc: false,
    chrome: { port: 9300, label: "org.example.chrome-a", up: false },
    pythonMissing: mods("openpyxl", "fitz=pymupdf"),
    uv: true,
    walls: [{ name: "BI admin", note: "viewer role only" }],
  });
  assert.ok(!line.includes("\n"), "one line");
  assert.match(line, /^Environment at terminal start — not available now: /);
  assert.match(line, /`mc` \(not on PATH\)/);
  assert.match(line, /launchctl kickstart gui\/\$\(id -u\)\/org\.example\.chrome-a/);
  assert.match(line, /127\.0\.0\.1:9300/);
  assert.match(line, /uv run --no-project --with openpyxl --with pymupdf python3/, "pip names, not import names");
  assert.match(line, /cannot import openpyxl, fitz/);
  assert.match(line, /BI admin \(viewer role only\) — absent by design/);
});

test("without uv the fix is pip --user (and dropping -I, which ignores the user site)", () => {
  const line = preflightLine({ pythonMissing: mods("pandas"), uv: false });
  assert.match(line, /python3 -m pip install --user pandas/);
  assert.match(line, /drop `-I`/);
});

test("a Chrome with no label: say who can start it; one being started: say nothing", () => {
  assert.match(preflightLine({ chrome: { port: 9300, label: null, up: false } }), /ask the operator to start it/);
  assert.equal(preflightLine({ chrome: { port: 9300, label: "a.b", up: false, started: true } }), "");
});

// ── shapes that may reach the prompt ──────────────────────────────────────────────────────────

test("module specs: import names and pip names only", () => {
  assert.deepEqual(parseModuleSpec("openpyxl"), { mod: "openpyxl", pip: "openpyxl" });
  assert.deepEqual(parseModuleSpec("fitz=PyMuPDF"), { mod: "fitz", pip: "PyMuPDF" });
  assert.deepEqual(parseModuleSpec("google.cloud.bigquery=google-cloud-bigquery"), { mod: "google.cloud.bigquery", pip: "google-cloud-bigquery" });
  for (const bad of ["", "os; rm -rf", "a=b=c", "1abc", "x=$(id)", "a b"]) assert.equal(parseModuleSpec(bad), null, bad);
});

test("chrome target: a real port; a label only in launchd's shape", () => {
  assert.deepEqual(chromeTarget(9300, "org.example.chrome"), { port: 9300, label: "org.example.chrome" });
  assert.deepEqual(chromeTarget("9300", null), { port: 9300, label: null });
  assert.deepEqual(chromeTarget(9300, "x; launchctl remove y"), { port: 9300, label: null });
  for (const p of [null, undefined, 0, 70000, 1.5, "abc"]) assert.equal(chromeTarget(p, "a"), null, String(p));
});

// ── gathering ─────────────────────────────────────────────────────────────────────────────────

test("no agent Chrome declared: nothing is probed", async () => {
  const { deps, calls } = fakeDeps();
  const f = await gatherPreflight(input(), deps);
  assert.equal(calls.probe, 0);
  assert.equal(f.chrome, null);
});

test("Chrome down is reported, not started, unless the workspace asked for autostart", async () => {
  const { deps, calls } = fakeDeps({ up: false });
  const f = await gatherPreflight(input({ chrome: { port: 9300, label: "a.b" } }), deps);
  assert.deepEqual(f.chrome, { port: 9300, label: "a.b", up: false, started: false });
  assert.deepEqual(calls.start, []);

  _resetPreflightCache();
  const g = await gatherPreflight(input({ chrome: { port: 9300, label: "a.b" }, autostart: true }), deps);
  assert.deepEqual(calls.start, ["a.b"]);
  assert.equal(preflightLine(g), "", "being started: nothing to tell");
});

test("autostart with no label cannot start anything — it is reported", async () => {
  const { deps, calls } = fakeDeps({ up: false });
  const f = await gatherPreflight(input({ chrome: { port: 9300, label: null }, autostart: true }), deps);
  assert.deepEqual(calls.start, []);
  assert.match(preflightLine(f), /ask the operator/);
});

test("python is asked once and cached; a different module list asks again", async () => {
  const { deps, calls } = fakeDeps({ missing: ["pandas"] });
  const a = await gatherPreflight(input({ modules: mods("openpyxl", "pandas") }), deps);
  const b = await gatherPreflight(input({ modules: mods("openpyxl", "pandas") }), deps);
  assert.equal(calls.py, 1);
  assert.deepEqual(a.pythonMissing, mods("pandas"));
  assert.deepEqual(b.pythonMissing, mods("pandas"));
  await gatherPreflight(input({ modules: mods("openpyxl") }), deps);
  assert.equal(calls.py, 2);
});

test("python that does not answer is not cached and says nothing", async () => {
  const { deps, calls } = fakeDeps({ missing: null });
  const f = await gatherPreflight(input({ modules: mods("pandas") }), deps);
  assert.equal(f.pythonMissing, null);
  await gatherPreflight(input({ modules: mods("pandas") }), deps);
  assert.equal(calls.py, 2);
});

test("no python3 on the PATH: nothing to check, nothing said", async () => {
  const { deps, calls } = fakeDeps({ onPath: ["mc"] });
  const f = await gatherPreflight(input({ modules: mods("pandas") }), deps);
  assert.equal(calls.py, 0);
  assert.equal(preflightLine(f), "");
});

test("a probe that hangs costs the budget, not the spawn", async () => {
  // The budget timer is unref'd (it must never hold the daemon open) and a hung probe owns no handle,
  // so on a quiet runner nothing keeps the event loop alive and node cancels the file mid-await
  // ("Promise resolution is still pending but the event loop has already resolved"). Hold it here.
  const keep = setInterval(() => {}, 1_000);
  try {
    const { deps } = fakeDeps({ budgetMs: 30, probe: () => new Promise(() => {}), pyMissing: () => new Promise(() => {}) });
    const t0 = Date.now();
    const f = await gatherPreflight(input({ chrome: { port: 9300, label: "a.b" }, modules: mods("pandas") }), deps);
    assert.ok(Date.now() - t0 < 500, "bounded");
    assert.equal(f.chrome, null);
    assert.equal(f.pythonMissing, null);
  } finally {
    clearInterval(keep);
  }
});

test("mc missing: Chronos reinstalls it and looks again before saying anything", async () => {
  const { deps, calls, onPath } = fakeDeps({ onPath: [] });
  deps.fixMc = () => { calls.fixMc++; onPath.add("mc"); };
  const f = await gatherPreflight(input(), deps);
  assert.equal(calls.fixMc, 1);
  assert.equal(f.mc, true);
  const { deps: d2 } = fakeDeps({ onPath: [], fixMc: () => {} });
  assert.equal((await gatherPreflight(input(), d2)).mc, false);
});

test("uv is looked up only when a module is missing", async () => {
  const { deps } = fakeDeps({ onPath: ["mc", "python3", "uv"], missing: ["pandas"] });
  assert.equal((await gatherPreflight(input({ modules: mods("pandas") }), deps)).uv, true);
  _resetPreflightCache();
  const { deps: d2 } = fakeDeps({ onPath: ["mc", "python3", "uv"], missing: [] });
  assert.equal((await gatherPreflight(input({ modules: mods("pandas") }), d2)).uv, undefined);
});

test("declared walls come from the workspace's capabilities, unavailable ones only", async () => {
  const { deps } = fakeDeps();
  const caps = JSON.stringify([{ name: "warehouse write", available: false, note: "read role" }, { name: "gh", available: true }]);
  const f = await gatherPreflight(input({ capabilities: caps }), deps);
  assert.deepEqual(f.walls, [{ name: "warehouse write", note: "read role" }]);
});

// ── settings: per workspace, never another's ──────────────────────────────────────────────────

test("each workspace's Chrome comes from its own settings; one without any probes nothing", async () => {
  const a = workspaces.create({ slug: `pf-a-${process.pid}`, name: "PF A", config_dir: "/tmp/pf-a" } as any);
  const b = workspaces.create({ slug: `pf-b-${process.pid}`, name: "PF B", config_dir: "/tmp/pf-b" } as any);
  writeSetting("desk.agent_chrome_port", 9311, a.id);
  writeSetting("desk.agent_chrome_label", "org.example.chrome-a", a.id);
  writeSetting("desk.preflight_python", [], null);
  try {
    const probed: number[] = [];
    const { deps } = fakeDeps({ up: false, probe: async (p) => { probed.push(p); return false; } });
    const lineA = await terminalPreflight(a, { PATH: "/bin", deps });
    const lineB = await terminalPreflight(b, { PATH: "/bin", deps });
    assert.deepEqual(probed, [9311]);
    assert.match(lineA, /org\.example\.chrome-a/);
    assert.equal(lineB, "");
    writeSetting("desk.preflight", false, a.id);
    assert.equal(await terminalPreflight(a, { PATH: "/bin", deps }), "", "off: nothing");
  } finally {
    writeSetting("desk.preflight", null, a.id);
    writeSetting("desk.preflight_python", null, null);
  }
});

test("a label that could run something else is refused at write time", () => {
  const w = workspaces.create({ slug: `pf-c-${process.pid}`, name: "PF C", config_dir: "/tmp/pf-c" } as any);
  assert.throws(() => writeSetting("desk.agent_chrome_label", "a; rm x", w.id), /letters, digits/);
  assert.throws(() => writeSetting("desk.preflight_python", ["os;x"], null), /not a module name/);
  assert.throws(() => writeSetting("desk.agent_chrome_port", 9300, null), /belongs to a workspace/);
});

// ── the real probes, against loopback and a fake PATH ─────────────────────────────────────────

test("probePort: a listener is up, a closed port is down", async () => {
  const srv = net.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const port = (srv.address() as net.AddressInfo).port;
  assert.equal(await probePort(port), true);
  await new Promise((r) => srv.close(r));
  assert.equal(await probePort(port), false);
});

test("whichOn finds executables on the PATH it is given, nothing else", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pf-which-"));
  fs.writeFileSync(path.join(d, "mc"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(d, "notexec"), "x", { mode: 0o644 });
  assert.equal(whichOn("mc", `/nonexistent:${d}`), path.join(d, "mc"));
  assert.equal(whichOn("notexec", d), null);
  assert.equal(whichOn("mc", "/nonexistent"), null);
  assert.equal(agentPath("/h", "/usr/bin"), "/h/.mc/bin:/usr/bin");
});

// ── .claude/worktrees for claude's own subagent worktrees ─────────────────────────────────────

test("a main checkout gets .claude/worktrees ahead of the spawn, excluded locally", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pf-repo-"));
  execFileSync("git", ["init", "-q", repo]);
  assert.equal(await ensureClaudeWorktreesDir(repo), "created");
  assert.ok(fs.statSync(path.join(repo, ".claude", "worktrees")).isDirectory());
  assert.match(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8"), /^\.claude\/worktrees\/$/m);
  assert.equal(await ensureClaudeWorktreesDir(repo), "noop", "idempotent");
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "pf-plain-"));
  assert.equal(await ensureClaudeWorktreesDir(plain), "noop", "not a checkout: untouched");
  assert.ok(!fs.existsSync(path.join(plain, ".claude")));
});

// ── the standing lessons ──────────────────────────────────────────────────────────────────────

test("every terminal is told `mc` is a shell command, not a tool", () => {
  assert.match(FOCUS_CONTRACT, /`mc` is a shell command: run it through your shell tool \(Bash\)/);
});

test("a Claude terminal is told to read a claude.ai artifact before republishing it", () => {
  assert.match(artifactChoiceBlock("claude-code"), /`read` it with the Artifact tool first/);
});
