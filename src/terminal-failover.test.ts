/**
 * A Desk terminal on a credit/usage wall: which frames are walls (and which are an agent talking
 * about one), which rung of the ladder each wall takes, and the orchestration around it — with the
 * pty, the spawner and Robert stubbed through setFailoverOps. The real-pty path is in
 * terminal-failover.pty.test.ts.
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { bus, type BusEvent } from "./bus.js";
import { CONFIG } from "./config.js";
import { db, sessions, workspaces } from "./store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { backendInstalled, backendReady } from "./backends/index.js";
import type { DeskPrompt } from "./desk-prompt.js";
import type { Session } from "./types.js";
import { claudeDirFor, loginDeadFor, resetLoginDead } from "./login-dead.js";
import {
  CONTINUE_TEXT,
  classifyWall,
  decideFailover,
  detectLoginWall,
  detectWall,
  failoverOwns,
  failoverPlan,
  failoverUsable,
  fallbackChain,
  loginDeadFallback,
  onTerminalQuiet,
  originalBrief,
  resetFailoverState,
  setFailoverOps,
  standInSeed,
  wallLine,
  type DecideInput,
} from "./terminal-failover.js";

// ── frames, shaped like Claude Code 2.1.x at 100 cols ──
const COMPOSER = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "> ",
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
];
const WORK = [
  "● Understanding: renumber the flyway migrations so V4.51 stops colliding with V4.51_1.",
  "",
  "● Now running the migration tests to confirm the renumbering.",
  "",
  "● Bash(npm test -- migrations)",
  "  ⎿  PASS src/migrations.test.ts (12 tests)",
  "",
];
const frame = (...wall: string[]) => [...WORK, ...wall, "", ...COMPOSER];

const FABLE_WALL = frame("  ⎿  You're out of usage credits. Switch to another model to continue.");
const SESSION_LIMIT = frame(
  "  ⎿  You've hit your limit · resets 3pm (America/Buenos_Aires)",
  "     /upgrade to increase your usage limit.",
);

test("detectWall: Claude's credit walls read as credit (a model swap can answer them)", () => {
  assert.deepEqual(detectWall(FABLE_WALL), {
    kind: "credit",
    line: "You're out of usage credits. Switch to another model to continue.",
  });
  assert.equal(detectWall(frame("  ⎿  You're out of usage credits. /model to switch models."))?.kind, "credit");
  assert.equal(detectWall(frame("  ⎿  You've hit your Sonnet limit · resets Sep 17, 9am"))?.kind, "credit");
  assert.equal(detectWall(frame("  ⎿  Fable 5 requires usage credits."))?.kind, "credit");
  // The mid-session dialog: title in a box, the offer as options, a footer under it.
  const dialog = [
    ...WORK,
    "╭──────────────────────────────────────────────────────────────╮",
    "│ You've reached your Fable limit                              │",
    "│ You've used your included Fable usage for this week.         │",
    "│ ❯ 1. Switch to Opus and continue                             │",
    "│   2. Not now                                                 │",
    "╰──────────────────────────────────────────────────────────────╯",
    "  Enter to confirm · Esc to cancel",
  ];
  assert.deepEqual(detectWall(dialog), { kind: "credit", line: "You've reached your Fable limit" });
});

test("detectWall: account-wide limits read as limit (Claude itself is capped)", () => {
  assert.deepEqual(detectWall(SESSION_LIMIT), { kind: "limit", line: "You've hit your limit · resets 3pm (America/Buenos_Aires)" });
  assert.equal(detectWall(frame("  ⎿  You've hit your session limit · resets 2:20pm (America/Buenos_Aires)"))?.kind, "limit");
  assert.equal(detectWall(frame("  ⎿  You've hit your weekly limit · resets Sep 17, 9am · progress saved"))?.kind, "limit");
  assert.equal(detectWall(frame("  ⎿  Your org is out of usage · contact your admin"))?.kind, "limit");
  assert.equal(
    detectWall(frame(`  ⎿  API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit."}}`))?.kind,
    "limit",
  );
  // Another CLI's plain error row, flush left.
  assert.equal(detectWall(["grok> fix the flaky test", "Error: quota exceeded for this account", "> "])?.kind, "limit");
});

test("detectWall: an agent TALKING about limits is never a wall", () => {
  // Prose in its own sentence, and the same words on a wrapped (indented) row of it.
  assert.equal(detectWall(frame("● Result: added handling for \"You've hit your limit\" so the rate limit resets are respected.")), null);
  assert.equal(detectWall(frame("● The CLI prints this line when the quota is gone:", "  You've hit your limit · resets 3pm")), null);
  // The operator's own prompt echo.
  assert.equal(detectWall(frame("> You've hit your limit — what does that mean?")), null);
  // A diff of the very test fixtures this feature ships.
  assert.equal(detectWall(frame("  ⎿  22 +    detectWall(frame(\"  ⎿  You've hit your limit · resets 3pm\"))")), null);
  // Warnings, not walls.
  assert.equal(detectWall(frame("  ⎿  You've used 90% of your session limit · resets 3pm")), null);
  assert.equal(detectWall(frame("  ⎿  You're now using usage credits")), null);
  // Prose mentioning quotas without an error prefix.
  assert.equal(detectWall(frame("Rate limit handling is now covered by tests.")), null);
});

test("detectWall: only the bottom of the CURRENT frame counts — a wall the work has moved past is stale", () => {
  const moved = [
    "  ⎿  You're out of usage credits. Switch to another model to continue.",
    "> /model opus",
    "  ⎿  Set model to opus",
    `> ${CONTINUE_TEXT}`,
    "● Picked it back up: the migration tests pass after the renumbering.",
    "",
    ...COMPOSER,
  ];
  assert.equal(detectWall(moved), null);
  // ...but when the swapped-to model walls too, the NEW wall at the bottom is what is read.
  const again = [...moved.slice(0, 4), "  ⎿  You've hit your limit · resets 3pm", "", ...COMPOSER];
  assert.deepEqual(detectWall(again), { kind: "limit", line: "You've hit your limit · resets 3pm" });
  // A wall far up the frame with lots under it is history, not the current state.
  assert.equal(detectWall(["  ⎿  You've hit your limit · resets 3pm", ...Array(10).fill("  plain output row"), "> "]), null);
});

test("detectWall: a turn still running (retrying a 429) is not a wall", () => {
  assert.equal(
    detectWall([...WORK, "  ⎿  API Error (429 rate_limit_error) · Retrying in 5 seconds… (attempt 2/10)", "✻ Thinking… (esc to interrupt)", ...COMPOSER]),
    null,
  );
  assert.equal(detectWall(null), null);
  assert.equal(detectWall([]), null);
});

test("wallLine / classifyWall agree with manager-fallback's own regexes", () => {
  assert.equal(wallLine("You've hit your limit · resets 3pm"), "You've hit your limit · resets 3pm");
  assert.equal(wallLine("  You've hit your limit"), null); // indented, no system glyph
  assert.equal(wallLine("● You've hit your limit"), null);
  assert.equal(classifyWall("You're out of usage credits. Switch to another model to continue."), "credit");
  assert.equal(classifyWall("You've hit your session limit · resets 2:20pm"), "limit");
});

// ── the ladder ──
const base = (over: Partial<DecideInput> = {}): DecideInput => ({
  wall: "credit",
  backend: "claude-code",
  model: "fable",
  modelTried: false,
  attempts: 0,
  max: 3,
  modelFallback: "opus",
  chain: ["grok", "cursor"],
  tried: ["claude-code"],
  usable: () => true,
  modelFor: (b) => (b === "grok" ? "grok-4.5" : null),
  ...over,
});

test("decideFailover: a credit wall on fable swaps the model in the same terminal, once", () => {
  assert.deepEqual(decideFailover(base()), { step: "model", to: "opus" });
  // An unknown (profile-default) model is not known to be opus — the swap is still worth one try.
  assert.deepEqual(decideFailover(base({ model: null })), { step: "model", to: "opus" });
  // Already tried → next backend.
  assert.deepEqual(decideFailover(base({ modelTried: true })), { step: "backend", to: "grok", model: "grok-4.5" });
});

test("decideFailover: opus walled, a session limit, or the swap disabled → new backend", () => {
  assert.deepEqual(decideFailover(base({ model: "opus" })), { step: "backend", to: "grok", model: "grok-4.5" });
  assert.deepEqual(decideFailover(base({ model: "claude-opus-4-8" })), { step: "backend", to: "grok", model: "grok-4.5" });
  assert.deepEqual(decideFailover(base({ wall: "limit" })), { step: "backend", to: "grok", model: "grok-4.5" });
  assert.deepEqual(decideFailover(base({ modelFallback: "" })), { step: "backend", to: "grok", model: "grok-4.5" });
  // A model swap is a claude thing: a grok terminal on a credit wall goes to the next backend.
  assert.deepEqual(
    decideFailover(base({ backend: "grok", model: "grok-4.5", tried: ["claude-code", "grok"] })),
    { step: "backend", to: "cursor", model: null },
  );
});

test("decideFailover: skips uninstalled and already-run backends, never loops, gives up at the end or the cap", () => {
  assert.deepEqual(
    decideFailover(base({ wall: "limit", usable: (b) => b !== "grok" })),
    { step: "backend", to: "cursor", model: null },
  );
  // `cursor` and `cursor-agent` are one CLI; `claude` is the terminal that walled.
  assert.equal(
    decideFailover(base({ wall: "limit", backend: "cursor", chain: ["cursor-agent", "claude", "grok"], tried: ["claude-code", "grok", "cursor-agent"] })).step,
    "give_up",
  );
  assert.equal(decideFailover(base({ wall: "limit", chain: ["nope", "claude"] })).step, "give_up");
  const cap = decideFailover(base({ attempts: 3 }));
  assert.equal(cap.step, "give_up");
  assert.match((cap as any).why, /cap reached/);
});

test("fallbackChain: workspace fallback first, then the configured chain, deduped", () => {
  assert.deepEqual(fallbackChain(undefined, ["grok", "cursor"]), ["grok", "cursor"]);
  assert.deepEqual(fallbackChain({ fallback_backend: "cursor" }, ["grok", "cursor"]), ["cursor", "grok"]);
  assert.deepEqual(fallbackChain({ fallback_backend: " " }, ["grok"]), ["grok"]);
});

test("failoverUsable: picker allowlist does not gate the ladder; cursor needs a key", () => {
  // Installed + non-cursor → always usable for failover (emergency degrade).
  assert.equal(failoverUsable("grok", null, () => true), true);
  assert.equal(failoverUsable("grok", null, () => false), false);
  // Cursor without a key would open a dead login screen — skip it so the chain can give_up cleanly
  // or the operator sees why, rather than burning a stand-in.
  const prev = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  try {
    assert.equal(failoverUsable("cursor", null, () => true), false);
    assert.equal(failoverUsable("cursor-agent", null, () => true), false);
    process.env.CURSOR_API_KEY = "crsr_test";
    assert.equal(failoverUsable("cursor", null, () => true), true);
  } finally {
    if (prev === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = prev;
  }
});

test("stand-in stays on the walled terminal's host (sticky across computers)", async () => {
  // Credit-wall failover must not silently move m2/m5 work to the brain — the worktree and files
  // live on that disk (HOSTS.md sticky / replaces).
  const s = terminal({ host_id: "h_m2" }, { frame: SESSION_LIMIT });
  assert.equal(await onTerminalQuiet(s.id, T0 + 10_000), "backend");
  assert.equal(opened[0].host_id, "h_m2");
  assert.equal(opened[0].replaces, s.id);
  assert.equal(opened[0].backend, "grok");
});

test("standInSeed carries the goal, the brief and the replay, and defangs the quoted wall", () => {
  const seed = standInSeed({
    from: "claude-code", fromModel: "opus", to: "grok",
    wall: { kind: "limit", line: "You've hit your limit · resets 3pm" },
    goal: "renumber the flyway migrations", brief: "Goal: renumber the flyway migrations\n\nStart now.",
    cwd: "/repo/.chronos-worktrees/shop/PER-12", replay: "## Previous attempt (replayed transcript)\n\"say: You're out of usage credits\"",
    ticketKey: "PER-12", branch: "mc/lf/per-12-renumber",
  });
  assert.match(seed, /previous agent \(claude-code\/opus\) hit its usage limit/);
  assert.match(seed, /Goal: renumber the flyway migrations/);
  assert.match(seed, /Ticket: PER-12/);
  assert.match(seed, /Branch: mc\/lf\/per-12-renumber/);
  assert.match(seed, /\/repo\/\.chronos-worktrees\/shop\/PER-12/);
  assert.match(seed, /Previous attempt/);
  assert.match(seed, /Do not start over/);
  // The stand-in's own echo of this seed must never read as a wall.
  assert.ok(!/You've hit your|You're out of/.test(seed));
  assert.ok(seed.split("\n").every((row) => wallLine(row) === null));
  assert.equal(originalBrief("FOCUS CONTRACT…\n\n--- Your task ---\nGoal: x"), "Goal: x");
  assert.equal(originalBrief(null), null);
});

// ── orchestration, with the daemon's hands stubbed ──
type Fake = { live: boolean; quiet: boolean; last_out: number; last_in: number; started_at: number; frame: string[]; prompt: DeskPrompt | null };
const T0 = Date.parse("2026-09-14T12:00:00.000Z");
let fakes: Map<string, Fake>;
let sent: Array<{ id: string; req: any }>;
let opened: any[];
let killed: Array<{ id: string; reason: string }>;
let wakes: any[];
let notes: string[];
let events: BusEvent[];
let timers: Array<{ ms: number; fn: () => void }>;
let installed: Set<string>;
let openFails: Set<string>;
let usageOut: Map<string, number>;

bus.on("event", (e: BusEvent) => { if (e.topic === "session.failover") events.push(e); });

beforeEach(() => {
  db.exec("DELETE FROM sessions; DELETE FROM workspaces;");
  resetFailoverState();
  resetLoginDead();
  usageOut = new Map();
  fakes = new Map(); sent = []; opened = []; killed = []; wakes = []; notes = []; events = []; timers = [];
  installed = new Set(["grok", "cursor"]);
  openFails = new Set();
  CONFIG.terminalFailover = true;
  CONFIG.terminalFallbackBackends = ["grok", "cursor"];
  CONFIG.terminalFailoverMax = 3;
  CONFIG.terminalFailoverTypingSec = 20;
  CONFIG.agent.modelFallback = "opus";
  CONFIG.agent.fallbackBackend = "grok";
  CONFIG.agent.fallbackModel = "grok-4.5";
  // Cursor stand-ins need a key (failoverUsable); Desk terminals get it from workspace vars, tests
  // from the daemon env.
  process.env.CURSOR_API_KEY ??= "crsr_test";
  setFailoverOps({
    activity: (id) => { const f = fakes.get(id); return f ? { ...f } : { live: false, quiet: true, last_out: null, last_in: null, started_at: null }; },
    frame: (id) => fakes.get(id)?.frame ?? null,
    prompt: (id) => fakes.get(id)?.prompt ?? null,
    send: (id, req) => { sent.push({ id, req }); return null; },
    open: async (opts) => {
      if (openFails.has(opts.backend!)) throw new Error(`${opts.backend} exploded`);
      opened.push(opts);
      const row = sessions.create({ ...opts, cwd: opts.cwd! });
      fakes.set(row.id, { live: true, quiet: false, last_out: T0, last_in: T0, started_at: T0, frame: [], prompt: null });
      return row;
    },
    kill: (id, reason) => { killed.push({ id, reason }); sessions.end(id, reason); fakes.get(id)!.live = false; },
    feed: () => ["understanding: renumber the migrations", "act: ran npm test -- migrations"],
    installed: (b) => installed.has(b),
    // Tests treat every host as having whatever the `installed` set says — production uses hostHasCli
    // against the computer's reported inventory so a stand-in on m2 never assumes the brain's PATH.
    hostCanRun: (_hostId, backend) => installed.has(backend),
    wake: (w) => { wakes.push(w); },
    notify: (text) => { notes.push(text); },
    usageOut: (id) => usageOut.get(id) ?? 0,
    later: (ms, fn) => { timers.push({ ms, fn }); return setTimeout(() => {}, 0); },
  });
});

function terminal(over: Partial<Session> = {}, fake: Partial<Fake> = {}): Session {
  const ws = workspaces.create({ slug: `fo-${Math.random().toString(36).slice(2, 8)}`, name: "Umbrella", config_dir: "/tmp/fo" } as any);
  const s = sessions.create({ workspace_id: ws.id, backend: "claude-code", model: "fable", goal: "renumber the flyway migrations", cwd: "/tmp/fo-repo", ...over } as any);
  sessions.setMeta(s.id, { first_prompt: "Goal: renumber the flyway migrations\n\nStart now." });
  fakes.set(s.id, { live: true, quiet: true, last_out: T0, last_in: T0, started_at: T0, frame: FABLE_WALL, prompt: { kind: "turn", question: "" }, ...fake });
  return sessions.get(s.id)!;
}
const runTimers = () => { const t = timers.splice(0); t.sort((a, b) => a.ms - b.ms).forEach((x) => x.fn()); };

test("credit wall → /model opus, then a separate continue, in the same terminal; the same frame never fires twice", async () => {
  const s = terminal();
  assert.equal(await onTerminalQuiet(s.id, T0 + 10_000), "model");
  runTimers();
  assert.deepEqual(sent.map((x) => x.req), [{ text: "/model opus" }, { text: CONTINUE_TEXT }]);
  assert.equal(events.length, 1);
  assert.equal((events[0] as any).step, "model");
  assert.equal((events[0] as any).to_model, "opus");
  assert.equal(opened.length, 0);
  assert.equal(wakes.length, 0, "a model swap is not worth a Robert turn");
  // Same frame, no new output since we acted → nothing.
  assert.equal(await onTerminalQuiet(s.id, T0 + 20_000), "stale");
  assert.equal(sent.length, 2);
});

test("the Fable dialog's own 'Switch to Opus and continue' is taken instead of typing into the menu", async () => {
  const s = terminal({}, {
    prompt: { kind: "select", question: "You've reached your Fable limit", options: [{ label: "Switch to Opus and continue", offset: 0 }, { label: "Not now", offset: 1 }] },
  });
  assert.equal(await onTerminalQuiet(s.id, T0 + 10_000), "model");
  runTimers();
  assert.deepEqual(sent.map((x) => x.req), [{ keys: ["enter"] }]);
});

test("model swap then opus walls too → a grok stand-in with the goal + replay; walled terminal STAYS OPEN for the operator", async () => {
  const s = terminal();
  await onTerminalQuiet(s.id, T0 + 10_000);
  runTimers();
  const f = fakes.get(s.id)!;
  f.last_out = T0 + 15_000; // the swap produced output…
  f.frame = SESSION_LIMIT;  // …and then the next wall
  assert.equal(await onTerminalQuiet(s.id, T0 + 30_000), "backend");

  assert.equal(opened.length, 1);
  const o = opened[0];
  assert.equal(o.backend, "grok");
  assert.equal(o.model, "grok-4.5");
  assert.equal(o.workspace_id, s.workspace_id);
  assert.equal(o.cwd, "/tmp/fo-repo");
  assert.equal(o.goal, "renumber the flyway migrations");
  assert.equal(o.replaces, s.id);
  assert.equal(o.created_by, "failover");
  assert.match(o.title, /^↪ grok · /);
  assert.match(o.seed, /Goal: renumber the flyway migrations/);
  assert.match(o.seed, /BEGIN REPLAYED TRANSCRIPT/);
  assert.match(o.seed, /ran npm test -- migrations/);

  const stand = sessions.list({ status: "live" }).find((x) => x.backend === "grok")!;
  assert.equal(killed.length, 0, "Chronos never auto-closes the walled Desk terminal");
  assert.equal(sessions.get(s.id)!.status, "live");
  assert.equal(sessions.get(s.id)!.end_reason, null);
  assert.match(sessions.get(s.id)!.placement ?? "", new RegExp(`continued in grok terminal ${stand.id.slice(0, 8)}`));
  assert.match(sessions.get(s.id)!.placement ?? "", /you close it/);

  const ev = events.find((e: any) => e.step === "backend") as any;
  assert.equal(ev.to_session_id, stand.id);
  assert.equal(ev.from_model, "opus");
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].topic, "session.failover");
  assert.match(wakes[0].payload.say, /LEFT the walled one open/);
  assert.equal(notes.length, 1);

  // The grok stand-in walls too → cursor. Then cursor walls → give up (cap 3: model, grok, cursor).
  const g = fakes.get(stand.id)!;
  Object.assign(g, { quiet: true, last_out: T0 + 40_000, frame: ["Error: rate limit exceeded — try again later", "> "] });
  assert.equal(await onTerminalQuiet(stand.id, T0 + 60_000), "backend");
  assert.equal(opened[1].backend, "cursor");
  const cur = sessions.list({ status: "live" }).find((x) => x.backend === "cursor")!;
  Object.assign(fakes.get(cur.id)!, { quiet: true, last_out: T0 + 70_000, frame: ["Error: usage limit reached for your plan", "> "] });
  assert.equal(await onTerminalQuiet(cur.id, T0 + 90_000), "give_up");
  assert.equal(opened.length, 2, "never back to claude or grok");
  assert.equal(sessions.get(cur.id)!.status, "live", "a give-up leaves the terminal for a human");
  assert.ok(wakes.some((w) => /give_up$/.test(w.key)));
});

test("a session limit skips the model step; an uninstalled or failing backend is skipped for the next", async () => {
  installed.delete("grok");
  const s = terminal({}, { frame: SESSION_LIMIT });
  assert.equal(await onTerminalQuiet(s.id, T0 + 10_000), "backend");
  assert.equal(sent.length, 0);
  assert.equal(opened[0].backend, "cursor");

  resetFailoverState();
  installed.add("grok");
  openFails.add("grok");
  const t = terminal({}, { frame: SESSION_LIMIT });
  assert.equal(await onTerminalQuiet(t.id, T0 + 10_000), "backend");
  assert.equal(opened.at(-1).backend, "cursor");
});

test("restricted picker allowlist still fails over onto the configured ladder (Acme footgun)", async () => {
  // Real bug: backends=["claude-code","cursor-agent"] + fallback_backend=grok → decideFailover
  // gave up with "ran on claude-code" because usable() required the picker allowlist, and `cursor`
  // ≠ `cursor-agent` on an exact-string match.
  const ws = workspaces.create({
    slug: `fo-acme-${Math.random().toString(36).slice(2, 8)}`,
    name: "Acme",
    config_dir: "/tmp/fo",
    backends: ["claude-code", "cursor-agent"],
    fallback_backend: "grok",
    fallback_model: "grok-4.5",
  } as any);
  const s = sessions.create({
    workspace_id: ws.id, backend: "claude-code", model: "opus",
    goal: "ship the cutover", cwd: "/tmp/fo-repo",
  } as any);
  sessions.setMeta(s.id, { first_prompt: "Goal: ship the cutover\n\nStart now." });
  fakes.set(s.id, {
    live: true, quiet: true, last_out: T0, last_in: T0, started_at: T0,
    frame: SESSION_LIMIT, prompt: { kind: "turn", question: "" },
  });
  assert.equal(await onTerminalQuiet(s.id, T0 + 10_000), "backend");
  assert.equal(opened[0].backend, "grok");
  assert.equal(opened[0].model, "grok-4.5");
  assert.equal(killed.length, 0, "walled terminal stays open");
  assert.equal(sessions.get(s.id)!.status, "live");
});

test("Claude's 'continuing automatically · esc to cancel' wall cancels the wait then opens a stand-in", async () => {
  const auto = frame("  ⎿  Usage limit reached · continuing automatically at 7pm · esc to cancel");
  const s = terminal({ model: "opus" }, { frame: auto });
  assert.equal(await onTerminalQuiet(s.id, T0 + 10_000), "backend");
  assert.ok(sent.some((x) => x.req.key === "esc"), "cancel the auto-wait before the stand-in starts");
  assert.equal(opened[0].backend, "grok");
});

test("guards: kill switch, operator typing, scratch terminals, no wall, not quiet", async () => {
  const s = terminal();
  CONFIG.terminalFailover = false;
  assert.equal(await onTerminalQuiet(s.id, T0 + 10_000), "off");
  assert.equal(failoverOwns(s.id), false);
  CONFIG.terminalFailover = true;
  assert.equal(failoverOwns(s.id), true);

  // The operator typed 3s ago: his terminal. Look again once the window has passed.
  fakes.get(s.id)!.last_in = T0 + 7_000;
  assert.equal(await onTerminalQuiet(s.id, T0 + 10_000), "typing");
  assert.equal(sent.length, 0);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms >= 17_000 - 1 && timers[0].ms <= 18_000);
  assert.equal(await onTerminalQuiet(s.id, T0 + 40_000), "model");

  const scratch = terminal({ goal: null });
  sessions.setMeta(scratch.id, {}); // no goal, and…
  db.prepare("UPDATE sessions SET first_prompt=NULL WHERE id=?").run(scratch.id);
  assert.equal(await onTerminalQuiet(scratch.id, T0 + 10_000), "not-agent");

  const fine = terminal({}, { frame: frame("● Result: migrations renumbered, tests green.") });
  assert.equal(await onTerminalQuiet(fine.id, T0 + 10_000), "no-wall");

  const busy = terminal({}, { quiet: false });
  assert.equal(await onTerminalQuiet(busy.id, T0 + 10_000), "not-live");
});

test("backendInstalled: registered AND on disk; end_reason survives the pty's own end and clears on revive", () => {
  assert.equal(backendInstalled("mock"), true); // bin = this node
  assert.equal(backendInstalled("no-such-backend"), false);
  const prev = CONFIG.grokBin;
  CONFIG.grokBin = "/nonexistent/grok";
  try { assert.equal(backendInstalled("grok"), false); } finally { CONFIG.grokBin = prev; }

  const s = sessions.create({ backend: "claude-code", cwd: "/tmp" });
  sessions.end(s.id, "out of credits → continued in grok terminal ab12cd34");
  sessions.end(s.id); // onExit, a moment later, with no reason of its own
  assert.equal(sessions.get(s.id)!.end_reason, "out of credits → continued in grok terminal ab12cd34");
  sessions.revive(s.id);
  assert.equal(sessions.get(s.id)!.end_reason, null);
});

test("ready = installed and not signed out: grok needs its auth file; the boot plan names only what this Mac can take", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tf-ready-"));
  const prev = CONFIG.grokBin;
  try {
    fs.writeFileSync(path.join(home, "grok"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    CONFIG.grokBin = path.join(home, "grok");
    assert.equal(backendInstalled("grok"), true);
    assert.equal(backendReady("grok", { GROK_HOME: home }), false, "installed, never logged in: a stand-in would open on a login screen");
    fs.writeFileSync(path.join(home, "auth.json"), "{}");
    assert.equal(backendReady("grok", { GROK_HOME: home }), false, "an auth file with no sign-in in it");
    fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ "https://auth.x.ai::c": { key: "dummy", refresh_token: "dummy" } }));
    assert.equal(backendReady("grok", { GROK_HOME: home }), true);
    assert.equal(backendReady("mock"), true, "no login signal → installed is enough");
    assert.equal(backendReady("no-such-backend"), false);
  } finally {
    CONFIG.grokBin = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
  // A Mac with only claude: the configured chain is named as what was looked for, never as the plan.
  assert.equal(
    failoverPlan(["grok", "cursor"], () => false, "opus", 3),
    "/model opus, then they wait for you — no stand-in CLI is installed and signed in here (looked for: grok, cursor — ⚙ Settings → Failover picks others)",
  );
  assert.equal(failoverPlan(["grok", "cursor", "codex"], (b) => b === "codex", "opus", 3), "/model opus → codex (cap 3)");
  assert.equal(failoverPlan(["grok", "no-such-cli"], (b) => b === "grok", "", 2), "grok (cap 2)");
});

// ── the login wall (stuck-alerts tells the operator; failover never acts on it) ──
test("detectLoginWall: a logged-out CLI at the bottom of the frame, by the same rules as a credit wall", () => {
  for (const wall of [
    "Invalid API key · Please run /login",
    "Not logged in · Please run /login",
    "OAuth token revoked · Please run /login",
    "This login reached its time limit · Please run /login",
    "  ⎿  API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"OAuth token has expired. Please obtain a new token or refresh your existing token.\"}}",
    "Authentication required. Please run 'agent login' first, or set CURSOR_API_KEY environment variable.",
  ]) {
    const hit = detectLoginWall([...WORK, wall, ...COMPOSER]);
    assert.ok(hit, wall);
    assert.equal(hit!.kind, "login");
    assert.equal(detectWall([...WORK, wall, ...COMPOSER]), null, `failover must not treat a login as a credit wall: ${wall}`);
  }
});

test("detectLoginWall: an agent talking about logins, or a login line with work under it, is not a wall", () => {
  assert.equal(detectLoginWall([...WORK, "● If the deploy says Not logged in · Please run /login, re-authenticate the CLI first.", ...COMPOSER]), null, "the agent's own sentence");
  assert.equal(detectLoginWall([...WORK, "  wrapped prose that mentions Please run /login in the middle", ...COMPOSER]), null, "an indented continuation");
  assert.equal(detectLoginWall(["Not logged in · Please run /login", ...WORK, ...COMPOSER]), null, "work under it: it moved on");
  assert.equal(detectLoginWall([...WORK, "Not logged in · Please run /login", "✻ Thinking… (esc to interrupt)", ...COMPOSER]), null, "a running turn");
  assert.equal(detectLoginWall([...WORK, ...COMPOSER]), null);
});

// ── a login known to be dead (login-dead.ts): remembered, alerted once, cleared by a real reply ──
const LOGIN_WALL = frame("  ⎿  Login reached its time limit · Please run /login");

test("a login wall marks the workspace's profile dead and alerts once per profile — not once per terminal", async () => {
  const a = terminal({}, { frame: LOGIN_WALL });
  assert.equal(await onTerminalQuiet(a.id, T0 + 10_000), "no-wall", "the walled terminal itself is still not moved");
  assert.equal(opened.length, 0);
  const dead = loginDeadFor(a.workspace_id, claudeDirFor(a.workspace_id), T0 + 10_000);
  assert.equal(dead?.line, "Login reached its time limit · Please run /login");
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Claude login dead/);
  assert.match(notes[0], /New agent terminals there open on grok/);
  // A second terminal in the same workspace on the same dead login: no second alert.
  const b = terminal({ workspace_id: a.workspace_id }, { frame: LOGIN_WALL });
  await onTerminalQuiet(b.id, T0 + 20_000);
  await onTerminalQuiet(a.id, T0 + 30_000);
  assert.equal(notes.length, 1, "one alert per profile until it is fixed");
});

test("another workspace never reads this workspace's dead login, even on the same profile dir", async () => {
  const a = terminal({}, { frame: LOGIN_WALL });
  await onTerminalQuiet(a.id, T0 + 10_000);
  const other = terminal();
  assert.equal(claudeDirFor(other.workspace_id), claudeDirFor(a.workspace_id), "same dir on purpose");
  assert.equal(loginDeadFor(other.workspace_id, claudeDirFor(other.workspace_id), T0 + 10_000), null);
  // Its own wall is its own alert.
  const b = terminal({ workspace_id: other.workspace_id }, { frame: LOGIN_WALL });
  await onTerminalQuiet(b.id, T0 + 20_000);
  assert.equal(notes.length, 2);
});

test("a real reply in a claude terminal opened AFTER the wall clears the mark and re-arms the alert; an older one does not", async () => {
  const a = terminal({}, { frame: LOGIN_WALL, started_at: T0 });
  await onTerminalQuiet(a.id, T0 + 10_000);
  const dir = claudeDirFor(a.workspace_id);
  // Older than the wall, still answering on an old token: proves nothing about new spawns.
  const old = terminal({ workspace_id: a.workspace_id }, { frame: frame(), started_at: T0 - 60_000 });
  usageOut.set(old.id, 500);
  await onTerminalQuiet(old.id, T0 + 20_000);
  assert.ok(loginDeadFor(a.workspace_id, dir, T0 + 20_000), "still dead");
  // Opened after the wall, no reply yet (the frame is clean but nothing was produced): still dead.
  const fresh = terminal({ workspace_id: a.workspace_id }, { frame: frame(), started_at: T0 + 15_000 });
  await onTerminalQuiet(fresh.id, T0 + 25_000);
  assert.ok(loginDeadFor(a.workspace_id, dir, T0 + 25_000));
  // …and once it answered: the login works.
  usageOut.set(fresh.id, 120);
  fakes.get(fresh.id)!.last_out = T0 + 26_000;
  await onTerminalQuiet(fresh.id, T0 + 30_000);
  assert.equal(loginDeadFor(a.workspace_id, dir, T0 + 30_000), null);
  // Dead again later: a new alert.
  const c = terminal({ workspace_id: a.workspace_id }, { frame: LOGIN_WALL });
  await onTerminalQuiet(c.id, T0 + 40_000);
  assert.equal(notes.length, 2);
});

test("a non-claude terminal or one on another computer never marks the brain's claude profile", async () => {
  const g = terminal({ backend: "grok" }, { frame: LOGIN_WALL });
  await onTerminalQuiet(g.id, T0 + 10_000);
  const r = terminal({ host_id: "h_m2" } as any, { frame: LOGIN_WALL });
  await onTerminalQuiet(r.id, T0 + 10_000);
  assert.equal(loginDeadFor(g.workspace_id, claudeDirFor(g.workspace_id), T0 + 10_000), null);
  assert.equal(loginDeadFor(r.workspace_id, claudeDirFor(r.workspace_id), T0 + 10_000), null);
  assert.equal(notes.length, 0);
});

test("a claude terminal on a HOST sitting on a login wall or the login picker marks that host + profile; a reply after it clears it", async () => {
  const { hostLoginDead, resetHostLoginDead } = await import("./login-dead.js");
  const { workspaceProfile } = await import("./hosts/auth-feedback.js");
  resetHostLoginDead();
  const r = terminal({ host_id: "h_m2", started_at: T0 } as any, { frame: frame("  ⎿  Login expired · Please run /login"), started_at: T0 });
  await onTerminalQuiet(r.id, T0 + 10_000);
  const profile = workspaceProfile(r.workspace_id);
  assert.equal(hostLoginDead("h_m2", profile, T0 + 10_000)?.reason, "Login expired");
  assert.equal(hostLoginDead("h_m5", profile, T0 + 10_000), null, "only the computer it hit");
  // The first-run picker is a profile nobody is logged into.
  resetHostLoginDead();
  const p = terminal({ host_id: "h_m5" } as any, { frame: [...WORK, " Select login method:", "", " ❯ 1. Claude account with subscription", "   2. Anthropic Console account"] });
  await onTerminalQuiet(p.id, T0 + 10_000);
  assert.ok(hostLoginDead("h_m5", profile, T0 + 10_000));
  // A terminal there opened after it, that got a reply: the login works again.
  const ok = terminal({ host_id: "h_m5", workspace_id: p.workspace_id } as any, { frame: frame(), started_at: Date.now() + 60_000 });
  usageOut.set(ok.id, 50);
  await onTerminalQuiet(ok.id, T0 + 20_000);
  assert.equal(hostLoginDead("h_m5", profile, T0 + 20_000), null);
  assert.equal(notes.length, 0, "host logins are told through host-drive, not the brain's login alert");
  resetHostLoginDead();
});

test("loginDeadFallback: the failover chain on this Mac, within the allowlist; nowhere when it is off or nothing is allowed and signed in", () => {
  const s = terminal();
  assert.deepEqual(loginDeadFallback(s.workspace_id), { to: "grok", model: "grok-4.5" });
  installed = new Set(["cursor"]);
  assert.deepEqual(loginDeadFallback(s.workspace_id), { to: "cursor", model: null });
  installed = new Set();
  assert.ok("why" in loginDeadFallback(s.workspace_id));
  installed = new Set(["grok"]);
  const strict = workspaces.create({ slug: `fo-s-${Math.random().toString(36).slice(2, 8)}`, name: "Strict", config_dir: "/tmp/fo", backends: ["claude-code"] } as any);
  assert.deepEqual(loginDeadFallback(strict.id), { why: "the workspace does not allow grok" }, "a new terminal keeps to the allowlist");
  CONFIG.terminalFailover = false;
  try {
    assert.deepEqual(loginDeadFallback(s.workspace_id), { why: "failover is off for this workspace" });
  } finally {
    CONFIG.terminalFailover = true;
  }
});

test("the alert says new terminals are refused when the workspace allows no fallback", async () => {
  const ws = workspaces.create({ slug: `fo-s-${Math.random().toString(36).slice(2, 8)}`, name: "Strict", config_dir: "/tmp/fo", backends: ["claude-code"] } as any);
  const a = terminal({ workspace_id: ws.id }, { frame: LOGIN_WALL });
  await onTerminalQuiet(a.id, T0 + 10_000);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /New agent terminals there are refused until it works again \(the workspace does not allow grok, cursor\)/);
});
