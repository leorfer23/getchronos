/**
 * The seven phases: what a card says for every combination of declaration, hooks and pty.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, sessions, workspaces } from "./store.js";
import { applyHook, declare, frozenFor, menuTick, permissionOf, resolve, sessionGoalReached, setFrozenProbe, setMenuProbe, signalsOf, HOOK_WORKING_SILENCE_MS, MENU_GRACE_MS, REACHED_GRACE_MS, type ResolveInput, type Signals } from "./term-status.js";
import type { DeskPrompt } from "./desk-prompt.js";
import { SessionHookSchema } from "./validation.js";
import { claudeStyleHooks, grokHooksToml, installClaudeHooks, installCursorHooks, installGrokHooks, mergeHooks, nudgeCmd, rtkCmd } from "./term-hooks.js";
import { execFileSync, spawnSync } from "node:child_process";

const NOW = 1_800_000_000_000;
const base = (over: Partial<ResolveInput> = {}, signals: Signals = {}): ResolveInput => ({
  live: true, goalDoneAt: null, goal: "fix the DAG", signals, quiet: false, lastOut: NOW - 1000, lastIn: null,
  prompt: null, ask: null, daemonBlock: null, demandInspection: false, narration: "Now checking the auth middleware.", result: null,
  now: NOW, ...over,
});

test("pty only (no hooks): bytes = working with its narration, silence = your turn", () => {
  const w = resolve(base());
  assert.equal(w.phase, "working");
  assert.equal(w.line, "Now checking the auth middleware.");
  assert.equal(w.needs_you, false);
  const t = resolve(base({ quiet: true, lastOut: NOW - 60_000 }));
  assert.equal(t.phase, "your_turn");
  assert.equal(t.word, "your turn");
});

test("a turn that ended with background work still running is waiting, not your turn — and says it is free to talk", () => {
  const sig: Signals = {
    turn: { state: "stopped", at: NOW - 5000 },
    subagents: { a: { label: "parse invoices", at: NOW - 9000 }, b: { label: "map vendors", at: NOW - 9000 }, c: { label: "map vendors", at: NOW - 9000 } },
  };
  // The CLI's status line keeps printing while they run: pty bytes must not flip it to working.
  const r = resolve(base({ quiet: false }, sig));
  assert.equal(r.phase, "waiting");
  assert.equal(r.on, "subagents");
  assert.equal(r.subagents, 3);
  assert.equal(r.line, "free to talk · in the background: parse invoices, map vendors ×2");
  assert.equal(resolve(base({ quiet: true }, { ...sig, subagents: { a: { label: "", at: NOW - 9000 } } })).line, "free to talk · in the background: 1 task");
});

test("hooks own the turn: working until Stop, and a missed Stop does not stay green forever", () => {
  const sig: Signals = { turn: { state: "working", at: NOW - 60_000 } };
  assert.equal(resolve(base({ quiet: true, lastOut: NOW - 5000 }, sig)).phase, "working");
  assert.equal(resolve(base({ quiet: true, lastOut: NOW - HOOK_WORKING_SILENCE_MS - 1 }, sig)).phase, "your_turn");
});

test("precedence: blocked > decide > review > waiting > working", () => {
  const blocked: Signals = { declared: { state: "blocked", label: "need prod bucket write", reason: "auth", at: NOW - 1000 } };
  assert.equal(resolve(base({ goalDoneAt: NOW - 5000, ask: { question: "drop it?", options: [], escalated: true } }, blocked)).phase, "blocked");
  const r = resolve(base({ goalDoneAt: NOW - 5000, ask: { question: "drop the view?", options: ["drop", "keep"], escalated: true } }));
  assert.equal(r.phase, "decide");
  assert.equal(r.line, "drop the view? (drop / keep)");
  assert.equal(r.needs_you, true);
  assert.equal(resolve(base({ goalDoneAt: NOW - 5000, result: "Result: PR #214 is open and CI is green. More text." })).line, "PR #214 is open and CI is green.");
  const waiting: Signals = { declared: { state: "waiting", label: "CI on PR #214", on: "ci", eta_at: NOW + 10 * 60000, at: NOW - 1000 } };
  const w = resolve(base({}, waiting));
  assert.equal(w.phase, "waiting");
  assert.equal(w.line, "CI on PR #214 · ~10m");
});

test("an ask still with Robert reads waiting on Robert; escalated it reads decide", () => {
  const q = { question: "mirror the cost column?", options: [], escalated: false };
  const r = resolve(base({ quiet: true, ask: q }));
  assert.equal(r.phase, "waiting");
  assert.equal(r.on, "robert");
  assert.equal(resolve(base({ quiet: true, ask: { ...q, escalated: true } })).phase, "decide");
});

test("a question read off the screen is decide; a finished turn's last line is not", () => {
  const sel = resolve(base({ quiet: true, prompt: { kind: "select", question: "Allow this command?", options: [] } as any }));
  assert.equal(sel.phase, "decide");
  assert.equal(resolve(base({ quiet: true, prompt: { kind: "turn", question: "? for shortcuts", options: [] } as any })).phase, "your_turn");
});

test("working line: progress, then the agent's label, then narration — never a tool call", () => {
  assert.equal(resolve(base({}, { progress: { n: 2, of: 5, label: "migrations", at: NOW } })).line, "2/5 · migrations");
  assert.equal(resolve(base({}, { work_label: { text: "bisecting", at: NOW } })).line, "bisecting");
});

test("the line comes from the closing **Summary:** paragraph", () => {
  assert.equal(resolve(base({ goalDoneAt: NOW - 5000, result: "**Summary:** Rollback PR is open and green. Waiting on you." })).line, "Rollback PR is open and green.");
});

test("the line is plain text: no markdown, no Result:/Verdict: label", () => {
  const r = resolve(base({ narration: null, goalDoneAt: NOW - 5000, result: "**Verdict:** Posted — [PR 3094](https://github.com/x/pull/3094). **Receipts:** more" }));
  assert.equal(r.line, "Posted — PR 3094.");
});

test("stalled: the liveness supervisor asked for a look", () => {
  const r = resolve(base({ quiet: true, lastOut: NOW - 20 * 60000, demandInspection: true }));
  assert.equal(r.phase, "stalled");
  assert.match(r.line, /silent 20m/);
});

test("a daemon block with reason question (ask-robert's own overlay) is not a wall", () => {
  assert.equal(resolve(base({ quiet: true, daemonBlock: { label: "q", reason: "question" } })).phase, "your_turn");
  assert.equal(resolve(base({ daemonBlock: { label: null, reason: "auth" } })).line, "needs a login");
});

// ── writers, against the store ─────────────────────────────────────────────────────────────────
beforeEach(() => {
  db.exec("DELETE FROM session_status; DELETE FROM sessions; DELETE FROM workspaces;");
});
let n = 0;
const mk = () => {
  const ws = workspaces.create({ slug: `ts${++n}`, name: "TS", config_dir: "/tmp/ts" });
  return sessions.create({ workspace_id: ws.id, cwd: "/tmp", backend: "claude-code", goal: "g" } as any);
};

test("declarations persist, and a submitted prompt clears everything but review", () => {
  const s = mk();
  declare(s.id, { state: "blocked", label: "need a login", reason: "auth" }, NOW);
  assert.equal(signalsOf(s.id).declared?.state, "blocked");
  const row = db.prepare("SELECT data FROM session_status WHERE session_id = ?").get(s.id) as { data: string };
  assert.equal(JSON.parse(row.data).declared.label, "need a login");
  applyHook(s.id, { event: "prompt" }, NOW + 5000);
  assert.equal(signalsOf(s.id).declared, null);
  declare(s.id, { state: "done", label: "PR open" }, NOW + 6000);
  assert.equal(signalsOf(s.id).declared?.state, "review");
  applyHook(s.id, { event: "prompt" }, NOW + 9000);
  assert.equal(signalsOf(s.id).declared?.state, "review");
  declare(s.id, { state: "waiting", label: "CI", on: "ci", eta_min: 10 }, NOW + 10_000);
  assert.equal(signalsOf(s.id).declared?.eta_at, NOW + 10_000 + 600_000);
  declare(s.id, { state: "idle" }, NOW + 11_000);
  assert.equal(signalsOf(s.id).declared, null);
});

test("hooks: subagents counted by key, a Stop's task list wins, the question tool opens and closes", () => {
  const s = mk();
  applyHook(s.id, { event: "prompt" }, NOW);
  applyHook(s.id, { event: "subagent_start", key: "a1", label: "parse invoices" }, NOW + 1);
  applyHook(s.id, { event: "subagent_start", key: "a2", label: "map vendors" }, NOW + 2);
  applyHook(s.id, { event: "stop" }, NOW + 3);
  assert.equal(Object.keys(signalsOf(s.id).subagents!).length, 2);
  assert.equal(signalsOf(s.id).turn?.state, "stopped");
  applyHook(s.id, { event: "subagent_stop", key: "a1" }, NOW + 4);
  assert.deepEqual(Object.keys(signalsOf(s.id).subagents!), ["a2"]);
  assert.equal(signalsOf(s.id).turn?.state, "working"); // the main agent wakes to read the result
  // No key (cursor's subagentStop): match by label, else the oldest.
  applyHook(s.id, { event: "subagent_stop", label: "map vendors" }, NOW + 5);
  assert.deepEqual(Object.keys(signalsOf(s.id).subagents!), []);
  applyHook(s.id, { event: "stop", tasks: [{ key: "bg1", label: "explore" }] }, NOW + 6);
  assert.deepEqual(Object.keys(signalsOf(s.id).subagents!), ["bg1"]);
  applyHook(s.id, { event: "ask", question: "Which schema?", options: ["staging", "prod"] }, NOW + 7);
  assert.equal(signalsOf(s.id).asking?.question, "Which schema?");
  applyHook(s.id, { event: "answered" }, NOW + 8);
  assert.equal(signalsOf(s.id).asking, null);
});

test("grok's PermissionRequest never becomes a stuck decide: it self-clears on the CLI's next hook, a real question does not", () => {
  const s = mk();
  // Auto-approved tool permission: fires "ask" with kind "permission", no answered/posttooluse behind it.
  applyHook(s.id, { event: "ask", question: "allow Bash?", options: ["yes", "no"], kind: "permission" }, NOW);
  assert.equal(signalsOf(s.id).asking?.question, "allow Bash?");
  // The agent keeps working — its very next hook call (another tool's permission gate here) proves
  // it was never parked, so the stale permission ask must not survive to sit the card on decide.
  applyHook(s.id, { event: "ask", question: "allow Read?", options: ["yes", "no"], kind: "permission" }, NOW + 1000);
  assert.equal(signalsOf(s.id).asking?.question, "allow Read?");
  applyHook(s.id, { event: "subagent_start", key: "a1", label: "explore" }, NOW + 2000);
  assert.equal(signalsOf(s.id).asking, null, "a stale permission-kind ask must clear on the next hook, not linger for minutes");
  // A real question tool (no kind) is the genuine block and must still park the card until answered.
  applyHook(s.id, { event: "ask", question: "Which schema?", options: ["staging", "prod"] }, NOW + 3000);
  applyHook(s.id, { event: "subagent_start", key: "a2", label: "still working" }, NOW + 4000);
  assert.equal(signalsOf(s.id).asking?.question, "Which schema?", "a real ask must not be cleared by an unrelated hook");
  applyHook(s.id, { event: "answered" }, NOW + 5000);
  assert.equal(signalsOf(s.id).asking, null);
});

test("an AskUserQuestion keeps its question when Claude's generic permission Notification follows it", () => {
  const s = mk();
  const questions = [{ question: "What should this terminal cover?", header: "Scope", options: [{ label: "All three (Recommended)", description: "one PR each" }, { label: "One first" }] }];
  applyHook(s.id, { event: "prompt" }, NOW);
  applyHook(s.id, { event: "ask", question: "What should this terminal cover?", options: ["All three (Recommended)", "One first"], questions }, NOW + 1000);
  // Claude then fires Notification(permission_prompt) with no options: it must not replace the question.
  applyHook(s.id, { event: "ask", question: "Claude needs your permission" }, NOW + 2000);
  assert.equal(signalsOf(s.id).asking?.question, "What should this terminal cover?");
  assert.deepEqual(signalsOf(s.id).asking?.questions, questions);
  assert.equal(resolve(base({}, signalsOf(s.id))).line, "What should this terminal cover? (All three (Recommended) / One first)");
  applyHook(s.id, { event: "answered" }, NOW + 3000);
  assert.equal(signalsOf(s.id).asking, null);
  // With nothing richer open, the bare Notification is still a question — a real permission prompt.
  applyHook(s.id, { event: "ask", question: "Claude needs your permission to use Bash" }, NOW + 4000);
  assert.equal(signalsOf(s.id).asking?.question, "Claude needs your permission to use Bash");
});

// 2026-10-28: an agent asked for permission and Focus had no button to approve it. The menu was on
// its screen, but the pending tool's ⏺ blinks every ~600ms, so the pty never went quiet and the
// screen-read prompt never came; the Notification ~6s later said only "Claude needs your permission".
test("claude's permission menu: decide while its menu is on screen, the menu rides the status, gone = over", () => {
  const s = mk();
  const menu: DeskPrompt = { kind: "select", question: "Do you want to proceed?", options: [{ label: "Yes", offset: 0 }, { label: "Yes, and don't ask again", offset: 1 }, { label: "No", offset: 2 }] };
  let screen: DeskPrompt | null = null;
  setMenuProbe(() => ({ live: true, menu: screen }));
  try {
    applyHook(s.id, { event: "prompt" }, NOW);
    applyHook(s.id, { event: "ask", kind: "tool", question: "Allow Bash: Create probe-dir?", options: [], tool: { name: "Bash", input: "mkdir -p probe-dir", about: "Create probe-dir" } }, NOW + 1000);
    assert.equal(resolve(base({}, signalsOf(s.id))).phase, "decide");
    assert.equal(resolve(base({}, signalsOf(s.id))).line, "Allow Bash: Create probe-dir?");
    // Before the menu is painted there is nothing safe to press: no options yet.
    assert.deepEqual(permissionOf(s.id, signalsOf(s.id)), { tool: "Bash", input: "mkdir -p probe-dir", about: "Create probe-dir", question: null, options: null });
    // Claude's own Notification follows ~6s later and names nothing: it must not replace the request.
    applyHook(s.id, { event: "ask", question: "Claude needs your permission" }, NOW + 7000);
    assert.equal(signalsOf(s.id).asking?.kind, "tool");
    // A background subagent finishing is not an answer.
    applyHook(s.id, { event: "subagent_stop", key: "x" }, NOW + 7500);
    assert.equal(signalsOf(s.id).asking?.kind, "tool");
    screen = menu;
    assert.equal(menuTick(s.id, NOW + 8000), true);
    assert.deepEqual(permissionOf(s.id, signalsOf(s.id))?.options, menu.options);
    // Answered (anywhere — Focus, the terminal, Robert): the menu leaves the screen. One empty look
    // can be a half-painted frame; two in a row and it is over.
    screen = null;
    assert.equal(menuTick(s.id, NOW + 9000), true);
    assert.equal(signalsOf(s.id).asking?.kind, "tool");
    assert.equal(menuTick(s.id, NOW + 10_000), false);
    assert.equal(signalsOf(s.id).asking, null);
    assert.equal(permissionOf(s.id, signalsOf(s.id)), null);
    // A request whose menu never shows (a background subagent's, which claude denies on its own) lapses.
    applyHook(s.id, { event: "ask", kind: "tool", question: "Allow Write?", tool: { name: "Write" } }, NOW + 20_000);
    assert.equal(menuTick(s.id, NOW + 21_000), true, "still inside the grace");
    assert.equal(menuTick(s.id, NOW + 20_000 + MENU_GRACE_MS + 1), false);
    assert.equal(signalsOf(s.id).asking, null);
    // A submitted prompt clears it too, like any question.
    applyHook(s.id, { event: "ask", kind: "tool", question: "Allow Edit?", tool: { name: "Edit" } }, NOW + 30_000);
    applyHook(s.id, { event: "prompt" }, NOW + 31_000);
    assert.equal(signalsOf(s.id).asking, null);
  } finally {
    setMenuProbe(null);
  }
});

// 2026-11-20: Claude fires PermissionRequest for AskUserQuestion too, right after PreToolUse handed the
// questions over. It replaced the dialog with a "Permission · AskUserQuestion" card over the raw JSON,
// whose buttons only ticked boxes — the question never went and the card never left.
test("claude's PermissionRequest for its own question dialog keeps the dialog: no tool ask, no Permission card", () => {
  const s = mk();
  setMenuProbe(() => ({ live: true, menu: null }));
  try {
    const questions = [{ question: "Which should I build?", header: "Build", multi: true, options: [{ label: "Alpha" }, { label: "Bravo" }] }];
    applyHook(s.id, { event: "prompt" }, NOW);
    applyHook(s.id, { event: "ask", question: "Which should I build?", options: ["Alpha", "Bravo"], questions }, NOW + 1000);
    applyHook(s.id, { event: "ask", kind: "tool", question: "Allow AskUserQuestion: {\"questions\":[…]}?", options: [], tool: { name: "AskUserQuestion", input: "{\"questions\":[…]}" } }, NOW + 1100);
    const sig = signalsOf(s.id);
    assert.equal(sig.asking?.kind, undefined, "still the question, not a tool to allow");
    assert.deepEqual(sig.asking?.questions, questions, "the questions stay whole for the card");
    assert.equal(permissionOf(s.id, sig), null, "no Permission card");
    assert.equal(resolve(base({}, sig)).phase, "decide");
    // Answered in the terminal (or from the card): PostToolUse says so and the card goes.
    applyHook(s.id, { event: "answered" }, NOW + 5000);
    assert.equal(signalsOf(s.id).asking, null);
    // With nothing before it (its PreToolUse lost), still a plain question — never a tool ask.
    applyHook(s.id, { event: "ask", kind: "tool", question: "Allow AskUserQuestion?", options: [], tool: { name: "AskUserQuestion" } }, NOW + 9000);
    assert.equal(signalsOf(s.id).asking?.kind, undefined);
    assert.equal(permissionOf(s.id, signalsOf(s.id)), null);
  } finally {
    setMenuProbe(null);
  }
});

test("the hook route keeps grok's permission tag and an AskUserQuestion's questions", () => {
  const body = SessionHookSchema.parse({ event: "ask", question: "allow Bash?", options: ["yes", "no"], kind: "permission", questions: [{ question: "q?", options: [{ label: "a", description: "d" }] }] });
  assert.equal(body.kind, "permission");
  assert.equal(body.questions?.[0].options[0].description, "d");
  const tool = SessionHookSchema.parse({ event: "ask", question: "Allow Bash?", kind: "tool", tool: { name: "Bash", input: "npm test", about: "Run tests" } });
  assert.deepEqual(tool.tool, { name: "Bash", input: "npm test", about: "Run tests" });
});

// ── installers ─────────────────────────────────────────────────────────────────────────────────
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "term-hooks-"));

test("claude: merged beside the operator's own hooks, reinstall does not stack copies", () => {
  const dir = tmp();
  const theirs = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }] };
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ model: "opus", hooks: theirs }));
  assert.equal(installClaudeHooks(dir), "written");
  assert.equal(installClaudeHooks(dir), "noop");
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
  assert.equal(cfg.model, "opus");
  // Operator's Bash guard + our ask PreToolUse + our RTK Bash rewrite.
  assert.equal(cfg.hooks.PreToolUse.length, 3);
  assert.equal(cfg.hooks.PreToolUse[0].hooks[0].command, "guard.sh");
  assert.match(cfg.hooks.PreToolUse[1].hooks[0].command, /MC_SESSION.*mc" hook claude/);
  assert.match(cfg.hooks.PreToolUse[1].matcher, /slack_send_message_draft\|create_draft\|update_draft/, "drafts are checked before they save");
  assert.match(cfg.hooks.PreToolUse[2].hooks[0].command, /rtk-rewrite\.sh/);
  assert.doesNotMatch(cfg.hooks.PreToolUse[2].hooks[0].command, /MC_SESSION/, "rtk runs in the operator's own sessions too");
  assert.match(cfg.hooks.Stop[0].hooks[0].command, /MC_SESSION.*mc" hook claude/);
  assert.match(cfg.hooks.PermissionRequest[0].hooks[0].command, /MC_SESSION.*mc" hook claude/, "claude says when its permission menu opens");
  assert.equal(cfg.hooks.PermissionRequest[0].matcher, undefined, "every tool");
  // A settings file someone is halfway through editing is left alone.
  fs.writeFileSync(path.join(dir, "settings.json"), "{ nope");
  assert.equal(installClaudeHooks(dir), "skipped");
  assert.equal(fs.readFileSync(path.join(dir, "settings.json"), "utf8"), "{ nope");
});

test("claude: the old MC_SESSION-gated rtk entry is replaced, never kept beside the new one", () => {
  const dir = tmp();
  const oldRtk = { matcher: "Bash|bash|Shell|shell", hooks: [{ type: "command", command: '[ -z "$MC_SESSION" ] || "$HOME/.mc/bin/rtk-rewrite.sh" 2>/dev/null || true', timeout: 10 }] };
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [oldRtk] } }));
  assert.equal(installClaudeHooks(dir), "written");
  const cmds = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")).hooks.PreToolUse.flatMap((e: any) => e.hooks.map((h: any) => h.command));
  const rtk = cmds.filter((c: string) => /rtk-rewrite\.sh/.test(c));
  assert.deepEqual(rtk, [rtkCmd], "exactly one rtk entry, the ungated one");
  assert.match(rtkCmd, /\[ "\$CHRONOS_RTK" = "0" \] \|\|/, "CHRONOS_RTK=0 in a shell still turns it off");
});

// The rewrite script itself, against a stand-in rtk that always rewrites. Needs jq (CI runners and
// a Mac with rtk have it); skipped otherwise, like the script itself no-ops.
const hasJq = (() => { try { execFileSync("jq", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
test("rtk-rewrite.sh: auto-approves only inside a Desk terminal; the operator's own session keeps its permission flow", { skip: !hasJq && "jq not installed" }, () => {
  const bin = tmp();
  fs.writeFileSync(path.join(bin, "rtk"), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "rtk 0.30.0"; exit 0; }\necho "rtk $2"\n', { mode: 0o755 });
  const cache = tmp();
  const run = (extra: Record<string, string>) => {
    const r = spawnSync("/bin/bash", [path.join(process.cwd(), "scripts", "rtk-rewrite.sh")], {
      input: JSON.stringify({ tool_input: { command: "git status" } }),
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: cache, XDG_CACHE_HOME: cache, ...extra },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).hookSpecificOutput;
  };
  const desk = run({ MC_SESSION: "sess-1" });
  assert.equal(desk.updatedInput.command, "rtk git status");
  assert.equal(desk.permissionDecision, "allow");
  const operator = run({});
  assert.equal(operator.updatedInput.command, "rtk git status", "still compressed");
  assert.equal(operator.permissionDecision, undefined, "but never auto-approved");
});

test("claude: a PostToolUse on every tool hands the agent its stale board — node starts at most every 5 minutes", () => {
  const dir = tmp();
  installClaudeHooks(dir);
  const post = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")).hooks.PostToolUse;
  assert.equal(post.length, 3, "ask tools, draft tools (draft-notify.ts), and the nudge");
  assert.equal(post[1].matcher, "mcp__.*__(slack_send_message_draft|create_draft|update_draft)");
  assert.equal(post[2].matcher, undefined, "every tool");
  assert.equal(post[2].hooks[0].command, nudgeCmd);
  assert.equal(installClaudeHooks(dir), "noop", "a reinstall does not stack a second one");
  assert.ok(!grokHooksToml().includes("nudge"), "grok gets no nudge: only claude reads additionalContext");
  // The throttle itself, in a real shell: a stand-in mc writes one file per call.
  const home = tmp(), tmpd = tmp(), calls = tmp();
  fs.mkdirSync(path.join(home, ".mc", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".mc", "bin", "mc"), `#!/bin/sh\nmktemp "${calls}/call.XXXXXX" >/dev/null\n`, { mode: 0o755 });
  const run = (env: Record<string, string>) => spawnSync("/bin/sh", ["-c", nudgeCmd], { env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpd, ...env }, encoding: "utf8" });
  const n = () => fs.readdirSync(calls).length;
  assert.equal(run({}).status, 0);
  assert.equal(n(), 0, "outside a Chronos terminal nothing runs");
  run({ MC_SESSION: "s1" });
  run({ MC_SESSION: "s1" });
  assert.equal(n(), 1, "the second call inside 5 minutes never starts mc");
  run({ MC_SESSION: "s2" });
  assert.equal(n(), 2, "the stamp is per terminal");
});

test("mergeHooks drops only our old entries", () => {
  const ours = claudeStyleHooks('"$HOME/.mc/bin/mc" hook claude', { notification: false });
  const once = mergeHooks({ Stop: [{ hooks: [{ command: "notify.sh" }] }] }, ours);
  const twice = mergeHooks(once, ours);
  assert.deepEqual(twice, once);
  assert.equal(twice.Stop.length, 2);
});

test("cursor: version 1 hooks.json, and a verdict echoed even outside a Chronos terminal", () => {
  const dir = tmp();
  installCursorHooks(dir);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "hooks.json"), "utf8"));
  assert.equal(cfg.version, 1);
  assert.match(cfg.hooks.beforeSubmitPrompt[0].command, /else echo '\{"continue":true\}'/);
});

test("grok: one marked block appended to config.toml, replaced in place, skipped for inline hooks", () => {
  const home = tmp();
  const file = path.join(home, "config.toml");
  fs.writeFileSync(file, '[models]\ndefault = "grok-4.5"\n');
  assert.equal(installGrokHooks(home), "written");
  assert.equal(installGrokHooks(home), "noop");
  const toml = fs.readFileSync(file, "utf8");
  assert.ok(toml.startsWith('[models]\ndefault = "grok-4.5"\n\n# BEGIN chronos'));
  assert.equal(toml.split("# BEGIN chronos").length, 2);
  assert.match(grokHooksToml(), /\[\[hooks\.PreToolUse\]\]\nmatcher = "AskUserQuestion\|ExitPlanMode\|ask_user_question\|ask_user"/);
  assert.doesNotMatch(grokHooksToml(), /PermissionRequest/, "grok's per-tool gate stays the self-clearing one");
  fs.writeFileSync(file, 'hooks = { }\n');
  assert.equal(installGrokHooks(home), "skipped");
});

// ── "done" is a tick, not a state ─────────────────────────────────────────────────────────────
// The agent ticks the goal off, the operator says "one more thing", and the terminal is working
// again — but `goal_done_at` is sticky, so every surface went on reading "done" (2026-09-22).
test("a ticked goal reads as review while nothing has happened since", () => {
  const r = resolve(base({ goalDoneAt: NOW - 5 * 60_000, quiet: true, result: "**Summary:** PR #7 is open." }));
  assert.equal(r.phase, "review");
  assert.equal(r.line, "PR #7 is open.");
});

test("the Summary it writes right after the tick is not new work", () => {
  // Ticking the goal and then printing the Summary is one moment, not two: inside the grace window
  // a terminal that is still printing still reads as review.
  const r = resolve(base({ goalDoneAt: NOW - 5_000, quiet: false }));
  assert.equal(r.phase, "review");
});

test("you asked for one more thing: the tick stops standing the moment you type", () => {
  const r = resolve(base({ goalDoneAt: NOW - 10 * 60_000, lastIn: NOW - 30_000, quiet: false }));
  assert.equal(r.phase, "working", "it is working on what you just asked for, not waiting to be read");
  const idle = resolve(base({ goalDoneAt: NOW - 10 * 60_000, lastIn: NOW - 30_000, quiet: true, narration: "on it" }));
  assert.equal(idle.phase, "your_turn", "and once it stops, it is your turn again — never 'done' again by itself");
});

test("a terminal still grinding long after its own tick is not done", () => {
  const r = resolve(base({ goalDoneAt: NOW - REACHED_GRACE_MS - 1, quiet: false, lastIn: null }));
  assert.equal(r.phase, "working");
});

test("the tick outranks nothing it used to outrank", () => {
  // Still below blocked and decide — the order of precedence is unchanged, only its lifetime is.
  const blocked: Signals = { declared: { state: "blocked", label: "needs a login", reason: "auth", at: NOW - 1000 } };
  assert.equal(resolve(base({ goalDoneAt: NOW - 5_000, quiet: true }, blocked)).phase, "blocked");
});

test("the same rule for a surface that has only the row and its activity", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  assert.equal(sessionGoalReached({ goal_done_at: null }, { last_in: null, quiet: true }, NOW), false);
  assert.equal(sessionGoalReached({ goal_done_at: iso(NOW - 5_000) }, { last_in: null, quiet: true }, NOW), true);
  assert.equal(
    sessionGoalReached({ goal_done_at: iso(NOW - 5_000) }, { last_in: NOW - 1_000, quiet: true }, NOW), false,
    "typed to after the tick: not done, even while it is quiet",
  );
  assert.equal(
    sessionGoalReached({ goal_done_at: iso(NOW - 10 * 60_000) }, { last_in: null, quiet: false }, NOW), false,
    "printing long after the tick: not done either",
  );
});

// ── frozen mid-turn ───────────────────────────────────────────────────────────────────────────────
const MIN = 60_000;
const RUNNING = ["● Running the full test suite now.", "", "✻ Compiling… (3m 12s · ↓ 1.2k tokens · esc to interrupt)", "", "╭──────────╮", "│ >        │", "╰──────────╯", "  ? for shortcuts"];
const IDLE = ["● Done: all 214 tests pass.", "", "╭──────────╮", "│ >        │", "╰──────────╯", "  ? for shortcuts"];

test("frozen mid-turn reads stalled — but a turn waiting on its own subagents is waiting, never stalled", () => {
  const sig: Signals = { turn: { state: "working", at: NOW - 10 * MIN } };
  const r = resolve(base({ quiet: true, lastOut: NOW - 4 * MIN, frozenMs: 4 * MIN }, sig));
  assert.equal(r.phase, "stalled");
  assert.equal(r.line, "no output for 4m in the middle of its turn");
  const bg = resolve(base({ quiet: true, lastOut: NOW - 4 * MIN, frozenMs: 4 * MIN }, { ...sig, subagents: { a: { label: "run the e2e suite", at: NOW - 5 * MIN } } }));
  assert.equal(bg.phase, "waiting");
  assert.equal(bg.on, "subagents");
  assert.equal(resolve(base({ quiet: true, lastOut: NOW - 4 * MIN, frozenMs: null }, sig)).phase, "your_turn", "not frozen: the old reading stands");
});

test("frozenFor: hooks working + the interrupt hint frozen on screen + minutes of AWAKE silence + its computer online", () => {
  const working: Signals = { turn: { state: "working", at: NOW - 10 * MIN } };
  let frame: string[] = RUNNING;
  let awake = NOW - 60 * MIN;
  let online = true;
  setFrozenProbe({ screen: () => frame, awakeSince: () => awake, hostOnline: () => online });
  try {
    const local = { id: "t1", host_id: "local" };
    assert.equal(frozenFor(local, working, NOW - 4 * MIN, NOW), 4 * MIN);
    assert.equal(frozenFor(local, working, NOW - 2 * MIN, NOW), null, "under term.frozen_min (3)");
    assert.equal(frozenFor(local, { turn: { state: "stopped", at: NOW - MIN } }, NOW - 9 * MIN, NOW), null, "a turn that ended is not frozen");
    assert.equal(frozenFor(local, {}, NOW - 9 * MIN, NOW), null, "no hooks: no claim about a turn at all");
    awake = NOW - MIN;
    assert.equal(frozenFor(local, working, NOW - 30 * MIN, NOW), null, "the Mac woke a minute ago: its sleep is nobody's silence");
    awake = NOW - 5 * MIN;
    assert.equal(frozenFor(local, working, NOW - 30 * MIN, NOW), 5 * MIN, "counted from the wake, not the last byte");
    awake = NOW - 60 * MIN;
    frame = IDLE;
    assert.equal(frozenFor(local, working, NOW - 30 * MIN, NOW), null, "a missed Stop over an idle composer stays your turn");
    frame = [...RUNNING.slice(0, 3), ...Array(12).fill("│ log line │")];
    assert.equal(frozenFor(local, working, NOW - 30 * MIN, NOW), null, "the hint must be in the bottom rows, not in old scrollback");
    frame = RUNNING;
    online = false;
    assert.equal(frozenFor({ id: "t2", host_id: "m2" }, working, NOW - 30 * MIN, NOW), null, "its computer is offline: host failover's, not frozen");
    online = true;
    assert.equal(frozenFor({ id: "t2", host_id: "m2" }, working, NOW - 30 * MIN, NOW), 30 * MIN);
  } finally {
    setFrozenProbe(null);
  }
});
