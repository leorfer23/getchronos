/**
 * The memory loop, closed (src/memory-candidates.ts, src/dream-pass.ts rules, src/memory-loop.ts,
 * src/memory-trial.ts, src/dream.ts): signals and the retro's proposals reach the dream bundle; a plan's
 * rules land in the index on a 7-day trial under every gate (caps, the daily rule cap, never-again, trial
 * lines untouchable); the eval gate undoes a pass that makes memory harder to find; a pass runs at most once
 * a day, only on new signal, never on a broken login, within the day's budget; each trial is kept or
 * reverted on evidence. Undo gives everything back. And the wall: one workspace's signals, rules and trials
 * never reach another's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { activity, db, dreamRuns, evalItems, evalRuns, jobs, memoryClocks, memoryKpis, memorySignals, memoryTrials, notes, runs, sessions, workspaces } from "./store.js";
import { retroProposals } from "./store/retro.js";
import { createNote, updateNote } from "./notes.js";
import { applyPlan, dreamContext, DreamError, insertRules, LOOP_ACTOR, undoRun, type DreamPlan } from "./dream-pass.js";
import { bundleSignals, RULES_PER_DAY, RULES_TOPIC } from "./memory-candidates.js";
import { applyWithGate, DAILY_USD_CAP, GATE_ITEMS, loginBroken, loopReady, loopSpendToday, nextPassBudget, PASS_USD_MAX } from "./memory-loop.js";
import * as routes from "./dream-routes.js";
import { judgeTrials, RECUR_REVERT } from "./memory-trial.js";
import { dreamAll, startDream } from "./dream.js";
import { measureDay } from "./memory-kpis.js";
import { trialsRoute } from "./memory-kpis.js";
import { INDEX_SLUG } from "./memory-tree.js";
import { entryHash, parseMarker } from "./memory-tiers.js";
import type { Workspace } from "./types.js";

const HEAD = "# Memory index\n\nOne line per rule, grouped by topic. `→ memory-x` = details in that memo (`mc memo get memory-x`).\n";
const mkWs = (name: string): Workspace =>
  workspaces.create({ slug: `${name}-${randomUUID().slice(0, 6)}`, name, config_dir: `/tmp/memory-loop-test/${name}-${randomUUID()}` } as any);
const memo = (ws: Workspace, slug: string, body: string, context = false) => createNote({ workspace_id: ws.id, slug, title: slug, body, context });
const index = (ws: Workspace) => notes.bySlug(ws.id, INDEX_SLUG)?.body ?? "";
const iso = (ms: number) => new Date(ms).toISOString();
const NOW = new Date(2026, 10, 24, 13, 0);
const ago = (h: number, from = NOW) => iso(from.getTime() - h * 3600_000);

function signal(ws: Workspace, kind: "correction" | "ask" | "miss" | "vote" | "verifier", text: string, o: { detail?: string; session?: string | null; at?: string; matched?: string | null; ref?: string } = {}) {
  return memorySignals.add({ workspace_id: ws.id, kind, key: `${kind}:${randomUUID()}`, text, detail: o.detail ?? null, session_id: o.session ?? null, at: o.at ?? ago(5), matched: o.matched ?? null, ref: o.ref ?? null, ref_kind: o.ref ? "note" : null })!;
}
const proposal = (ws: Workspace, text: string, evidence: number, match = text) =>
  retroProposals.add({ workspace_id: ws.id, run_id: null, kind: "rule", source: "correction", key: `rule:${randomUUID()}`, text, detail: `answers: "${match}"`, match, evidence })!;

/** A workspace with an index, and the bundle of a pass opened on it. */
function open(ws: Workspace, now = NOW) {
  if (!notes.bySlug(ws.id, INDEX_SLUG)) memo(ws, INDEX_SLUG, `${HEAD}\n## Git\n- Squash-merge every pull request\n`, true);
  return dreamContext(ws, null, now);
}
const errOf = (fn: () => unknown): DreamError => {
  try { fn(); } catch (e) { if (e instanceof DreamError) return e; throw e; }
  assert.fail("expected a DreamError");
};
const idOf = (b: ReturnType<typeof open>, text: RegExp) => b.signals.corrections.find((c) => text.test(c.text))!.id;

// ───────────────────────────── the bundle ─────────────────────────────

test("bundle signals: corrections grouped, asks with what memory held, misses, stale votes, verifier checks, the retro's strongest proposals", () => {
  const ws = mkWs("bundle");
  const s1 = sessions.create({ workspace_id: ws.id, cwd: "/tmp", created_by: "operator", backend: "claude-code" } as any).id;
  const s2 = sessions.create({ workspace_id: ws.id, cwd: "/tmp", created_by: "operator", backend: "claude-code" } as any).id;
  const note = memo(ws, "memory-exports", "# Memory: exports\n\n- Exports are CSV files on the shared drive\n");
  signal(ws, "correction", "always put the csv in downloads", { session: s1 });
  signal(ws, "correction", "always put the csv in downloads please", { session: s2 });
  signal(ws, "correction", "stop pinging me every five minutes", { session: s1 });
  signal(ws, "ask", "Which format for the export?", { detail: "CSV on the shared drive", matched: JSON.stringify([{ kind: "note", ref: note.id }]) });
  signal(ws, "miss", "invoice ledger table");
  signal(ws, "miss", "invoice ledger table");
  signal(ws, "vote", "the drive moved", { detail: "vote_stale", ref: note.id });
  signal(ws, "vote", "up", { detail: "vote_up", ref: note.id });
  signal(ws, "verifier", "tests");
  signal(ws, "correction", "an old correction nobody took in", { at: ago(24 * 20) });
  for (let i = 0; i < 12; i++) proposal(ws, `Rule number ${i} worth trying here today`, i);
  const b = open(ws);
  const sg = b.signals;
  assert.equal(sg.corrections.length, 2, "the same thing said twice is one group");
  assert.deepEqual(sg.corrections.map((c) => [c.times, c.terminals]), [[2, 2], [1, 1]]);
  assert.ok(!sg.corrections.some((c) => /nobody took in/.test(c.text)), "a signal older than 14 days has had its chance");
  assert.deepEqual(sg.asks[0].memory_had, ["memory-exports"]);
  assert.deepEqual(sg.misses.map((m) => [m.query, m.times]), [["invoice ledger table", 2]]);
  assert.deepEqual(sg.votes.map((v) => [v.memo, v.vote, v.why]), [["memory-exports", "stale", "the drive moved"]], "an up vote needs nothing done");
  assert.deepEqual(sg.verifier.map((v) => v.checks), ["tests"]);
  assert.equal(sg.rules_left_today, RULES_PER_DAY);
  assert.equal(sg.proposals.length, RULES_PER_DAY * 2, "at most twice what today can take");
  assert.equal(sg.proposals[0].evidence, 11, "the strongest first");
  const shown = JSON.parse(dreamRuns.get(b.run)!.signals!);
  assert.equal(shown.signals.length, 9, "every fresh signal the bundle showed, the up vote included, is taken in at apply");
  assert.equal(shown.proposals.length, 10);
});

// ───────────────────────────── rules on trial ─────────────────────────────

test("a plan's rule lands in the index on trial: marker, topic, trial row with the words it answers; signals taken in; proposals settled", async () => {
  const ws = mkWs("rules");
  signal(ws, "correction", "always put the csv in downloads");
  signal(ws, "correction", "always put the csv in downloads please");
  const adopted = proposal(ws, "Answer with the number first, then the context", 4);
  const passed = proposal(ws, "Never use the word synergy in a summary", 1);
  const b = open(ws);
  const corr = idOf(b, /downloads/);
  const pid = b.signals.proposals.find((p) => /number first/.test(p.rule))!.id;
  const plan: DreamPlan = { run: b.run, hot: "", rules: [
    { rule: "Save every export to ~/Downloads and say the path", topic: "Files", from: [corr] },
    { rule: "Lead every answer with the number, then the context", from: [pid] },
  ] };
  const out = await applyWithGate(ws, plan, { now: NOW });
  assert.equal(out.undone, null);
  assert.match(out.receipt, /\+2 rules \(2 on trial\)/);
  const idx = index(ws);
  assert.match(idx, /## Files\n- Save every export to ~\/Downloads and say the path <!--t:2026-11-2\d-->/);
  assert.match(idx, new RegExp(`## ${RULES_TOPIC}\\n- Lead every answer with the number, then the context <!--t:`));
  const trials = memoryTrials.list(ws.id);
  assert.equal(trials.length, 2);
  const files = trials.find((t) => t.topic === "Files")!;
  assert.deepEqual(JSON.parse(files.answers!).sort(), ["always put the csv in downloads", "always put the csv in downloads please"], "citing one id of a group answers the whole group");
  assert.equal(files.hash, entryHash("Save every export to ~/Downloads and say the path"));
  assert.equal(Date.parse(files.ends_at) - Date.parse(files.started_at), 7 * 86_400_000);
  assert.equal(memorySignals.list(ws.id, { unconsumed: true }).length, 0, "the pass took its signals in");
  assert.equal(retroProposals.get(adopted.id)!.status, "approved");
  assert.equal(retroProposals.get(adopted.id)!.decided_by, LOOP_ACTOR);
  assert.equal(retroProposals.get(passed.id)!.status, "dismissed", "a proposal the pass saw and passed on is set aside for good");
  assert.equal(parseMarker("Save x <!--t:2026-11-24-->")!.trial, true);
});

test("rules refused: unknown or missing ids, over the daily cap, a line the index has, words reverted before, markers in the words", () => {
  const ws = mkWs("refuse");
  for (const text of ["never deploy on fridays", "stop pinging me every hour", "put the csv files in downloads", "shorter slack drafts please",
    "always tag the reviewer", "use the staging database first", "write the failing test before the fix"]) signal(ws, "correction", text);
  memoryTrials.add({ workspace_id: ws.id, hash: "h", text: "Always copy the operator on every customer email", topic: RULES_TOPIC, started_at: ago(24 * 30), ends_at: ago(24 * 23) });
  db.prepare("UPDATE memory_trials SET status='reverted', reason='no effect — asked again 3×' WHERE workspace_id=?").run(ws.id);
  const b = open(ws);
  const id = b.signals.corrections[0].id;
  const bad = (rules: DreamPlan["rules"]) => errOf(() => applyPlan(ws, { run: b.run, hot: "", rules }, { now: NOW }));
  assert.match(bad([{ rule: "A rule that cites nothing at all here", from: [] }]).message, /"from" must name/);
  assert.match(bad([{ rule: "A rule that cites another bundle", from: ["s00000000"] }]).message, /not a signal or proposal of this pass/);
  assert.match(bad([{ rule: "Squash-merge every pull request always", from: [id] }]).message, /the index already says this/);
  assert.match(bad([{ rule: "Always copy the operator on every customer email", from: [id] }]).message, /never proposed again in these words/);
  assert.match(bad([{ rule: "Sneak a marker in <!--P--> here", from: [id] }]).message, /no markers/);
  const words = ["Deploy only from Monday to Thursday", "Send progress updates at most hourly", "Save csv exports in the downloads folder",
    "Keep slack drafts under five lines", "Tag the reviewer on every pull request", "Try the staging database before production"];
  const many = words.map((rule, i) => ({ rule, from: [b.signals.corrections[i].id] }));
  assert.equal(many.length, RULES_PER_DAY + 1);
  const cap = bad(many);
  assert.equal(cap.status, 409);
  assert.match(cap.message, new RegExp(`at most ${RULES_PER_DAY} new rules a day`));
  // Earlier passes today count toward the cap.
  for (let i = 0; i < RULES_PER_DAY; i++) memoryTrials.add({ workspace_id: ws.id, hash: `x${i}`, text: `today ${i}`, topic: RULES_TOPIC, started_at: iso(NOW.getTime() - 60_000), ends_at: iso(NOW.getTime() + 7 * 86_400_000) });
  assert.equal(bundleSignals(ws.id, NOW).bundle.rules_left_today, 0);
  assert.equal(bad([{ rule: "One more rule for today then", from: [id] }]).status, 409);
});

test("a rule on trial is the loop's: the dreamer may not change or drop its line, may not mark one itself, and the clocks never demote it", async () => {
  const ws = mkWs("trial-line");
  signal(ws, "correction", "never send the draft yourself");
  const b = open(ws);
  await applyWithGate(ws, { run: b.run, hot: "", rules: [{ rule: "Leave Slack messages as drafts, never send", from: [b.signals.corrections[0].id] }] }, { now: NOW });
  const withTrial = index(ws);
  // The next day, a pass that rewrites the index without the trial line, or with it reworded, is refused.
  const later = new Date(NOW.getTime() + 86_400_000);
  const b2 = open(ws, later);
  assert.match(errOf(() => applyPlan(ws, { run: b2.run, hot: "", index: `${HEAD}\n## Git\n- Squash-merge every pull request\n` }, { now: later })).message, /is a rule on trial — keep its line exactly/);
  assert.match(errOf(() => applyPlan(ws, { run: b2.run, hot: "", index: withTrial.replace("never send", "never ever send") }, { now: later })).message, /is a rule on trial/);
  assert.match(errOf(() => applyPlan(ws, { run: b2.run, hot: "", index: withTrial + "- My own rule <!--t:2026-11-25-->\n" }, { now: later })).message, /only the server puts a rule on trial/);
  // A month on, with an ancient clock, the trial line is still not demoted: it waits for its verdict.
  const line = memoryTrials.list(ws.id)[0];
  memoryClocks.set(ws.id, line.hash, "2026-01-01", "2026-01-01");
  const month = new Date(NOW.getTime() + 40 * 86_400_000);
  const b3 = open(ws, month);
  applyPlan(ws, { run: b3.run, hot: "", index: withTrial }, { now: month });
  assert.match(index(ws), /Leave Slack messages as drafts, never send <!--t:/);
});

test("undo gives a pass back whole: its rules leave the index and the trial rows go, its signals are new again, its proposals wait again", async () => {
  const ws = mkWs("undo");
  signal(ws, "correction", "never paste tokens into tickets");
  const p = proposal(ws, "Ask before deleting anything in production", 3);
  const b = open(ws);
  await applyWithGate(ws, { run: b.run, hot: "", rules: [{ rule: "Never paste a token into a ticket or chat", from: [b.signals.corrections[0].id] }] }, { now: NOW });
  assert.equal(retroProposals.get(p.id)!.status, "dismissed");
  undoRun(ws, b.run, NOW);
  assert.doesNotMatch(index(ws), /Never paste a token/);
  assert.equal(memoryTrials.list(ws.id).length, 0);
  assert.equal(memorySignals.list(ws.id, { unconsumed: true }).length, 1);
  assert.equal(retroProposals.get(p.id)!.status, "pending");
});

test("insertRules: under its topic after the last line, or a new section at the end", () => {
  const body = `${HEAD}\n## Git\n- Squash-merge only\n\n## Data\n- Orders live in orders_v2\n`;
  const out = insertRules(body, [{ text: "Rebase before merging", topic: "git" }, { text: "Draft, never send", topic: "Slack" }], "2026-11-24");
  assert.equal(out, `${HEAD}\n## Git\n- Squash-merge only\n- Rebase before merging <!--t:2026-11-24-->\n\n## Data\n- Orders live in orders_v2\n\n## Slack\n- Draft, never send <!--t:2026-11-24-->\n`);
});

// ───────────────────────────── the eval gate ─────────────────────────────

test("the eval gate: a pass that makes memory harder to find is undone at once; one that does not stands; a tiny eval set gates nothing", async () => {
  const ws = mkWs("gate");
  const kafka = memo(ws, "memory-kafka", "# Memory: kafka\n\n- When kafka consumer lag spikes restart the partition rebalancer\n");
  for (let i = 0; i < 12; i++) evalItems.upsert(ws.id, { source: "opened", query: `kafka consumer lag spikes ${i}`, expect: [{ kind: "note", ref: kafka.id }], key: `k${i}` });
  const b = open(ws);
  const out = await applyWithGate(ws, { run: b.run, hot: "", branches: { "memory-kafka": null } }, { now: NOW });
  assert.ok(out.undone, "retiring the branch agents find their answer in is undone");
  assert.match(out.undone!, /eval hit@3 100%→0% on 12 items/);
  const run = dreamRuns.get(b.run)!;
  assert.equal(run.status, "undone");
  assert.match(run.receipt!, /undone: memory got harder to find/);
  assert.equal(JSON.parse(run.eval!).undone, true);
  assert.equal(notes.bySlug(ws.id, "memory-kafka")!.id, kafka.id, "the retired branch is back under the id the eval and the usage history name");
  assert.ok(activity.list({ topic: "memory.dream.undo", limit: 20 }).some((a: any) => a.workspace_id === ws.id && a.actor === LOOP_ACTOR));
  assert.deepEqual(evalRuns.list(ws.id).map((r) => r.trigger).sort(), ["pass-after", "pass-before"]);
  // A harmless pass (a new fact in another branch) stands, with its numbers on the run.
  const b2 = open(ws, new Date(NOW.getTime() + 86_400_000));
  const ok = await applyWithGate(ws, { run: b2.run, hot: "", branches: { "memory-git": "# Memory: git\n\n- Squash-merge every pull request\n" } }, { now: new Date(NOW.getTime() + 86_400_000) });
  assert.equal(ok.undone, null);
  assert.deepEqual(ok.eval, { items: 12, before: 1, after: 1, gated: true });
  // Below 10 items the eval cannot tell a drop from noise: no gate.
  const small = mkWs("gate-small");
  const n = memo(small, "memory-kafka", "# Memory: kafka\n\n- kafka lag restart\n");
  evalItems.upsert(small.id, { source: "opened", query: "kafka lag", expect: [{ kind: "note", ref: n.id }], key: "one" });
  const sb = open(small);
  const r = await applyWithGate(small, { run: sb.run, hot: "", branches: { "memory-kafka": null } }, { now: NOW });
  assert.equal(r.undone, null);
  assert.equal(r.eval!.gated, false);
});

// ───────────────────────────── when a pass runs ─────────────────────────────

test("loopReady: only on new signal — 3 signals, 10 inbox lines, a stale vote or a waiting proposal; at most once a day", () => {
  const ws = mkWs("ready");
  assert.equal(loopReady(ws, NOW).ready, false, "a brand-new workspace has nothing to learn from");
  signal(ws, "miss", "a");
  signal(ws, "ask", "b?");
  const quiet = loopReady(ws, NOW);
  assert.equal(quiet.ready, false);
  assert.match(quiet.reason, /quiet: 2 new signals/);
  signal(ws, "correction", "c");
  assert.match(loopReady(ws, NOW).reason, /3 new signals/);
  const v = mkWs("ready-vote");
  signal(v, "vote", "up", { detail: "vote_up" });
  assert.equal(loopReady(v, NOW).ready, false, "an up vote needs no pass");
  signal(v, "vote", "out of date", { detail: "vote_stale" });
  assert.equal(loopReady(v, NOW).ready, true);
  const p = mkWs("ready-proposal");
  proposal(p, "Save every export to ~/Downloads", 2);
  assert.match(loopReady(p, NOW).reason, /1 retro proposal waiting/);
  // Ran today → not again today, whatever came in since.
  const r = dreamRuns.create({ workspace_id: ws.id, source: "slot" });
  dreamRuns.patch(r.id, { status: "applied", finished_at: ago(1) });
  assert.equal(loopReady(ws, NOW).reason, "already ran today");
  assert.equal(loopReady(ws, new Date(NOW.getTime() + 86_400_000)).ready, true);
  // A week without a pass: one signal is enough.
  const old = mkWs("ready-stale");
  const o = dreamRuns.create({ workspace_id: old.id, source: "slot" });
  dreamRuns.patch(o.id, { status: "applied", finished_at: ago(24 * 8) });
  signal(old, "miss", "one query");
  assert.match(loopReady(old, NOW).reason, /7\+ days since the last pass/);
});

test("a broken login pauses the workspace's loop until something works there again", () => {
  const ws = mkWs("login");
  for (let i = 0; i < 3; i++) signal(ws, "correction", `correction ${i} said here`);
  const job = jobs.create({ name: `dream:${ws.slug}`, goal: "x", workspace_id: ws.id, trigger_type: "manual" } as any);
  const run = runs.create(job.id, "manual");
  db.prepare("UPDATE runs SET status='failed', error=?, started_at=? WHERE id=?").run("OAuth session expired — run /login", ago(30), run.id);
  const d = dreamRuns.create({ workspace_id: ws.id, source: "slot" });
  dreamRuns.patch(d.id, { job_id: job.id, run_id: run.id });
  db.prepare("UPDATE dream_runs SET created_at=? WHERE id=?").run(ago(30), d.id);
  const r = loopReady(ws, NOW);
  assert.equal(r.ready, false);
  assert.equal(r.paused, true);
  assert.match(r.reason, /paused: the last memory pass failed to log in/);
  // Superseding the dead pass keeps its job's error, so the pause survives the job row being reaped.
  startDream(ws, { source: "manual", now: NOW, dispatch: (() => ({ error: "not now" })) as any });
  assert.match(dreamRuns.get(d.id)!.error!, /OAuth session expired/);
  // The operator logs in again and opens a terminal there: the loop resumes.
  sessions.create({ workspace_id: ws.id, cwd: "/tmp", created_by: "operator", backend: "claude-code" } as any);
  assert.equal(loginBroken(ws.id).broken, false);
});

test("dreamAll: ready workspaces by signal, a paused one said, a quiet one silent, none past the day's budget", () => {
  for (const w of workspaces.list()) db.prepare("UPDATE workspaces SET archived=1 WHERE id=?").run(w.id); // this test's workspaces only
  const strong = mkWs("all-strong"), weak = mkWs("all-weak"), quiet = mkWs("all-quiet");
  for (let i = 0; i < 6; i++) signal(strong, "correction", `strong correction ${i} said`);
  for (let i = 0; i < 3; i++) signal(weak, "correction", `weak correction ${i} said`);
  signal(quiet, "miss", "one");
  const order: string[] = [];
  const dispatch = ((jobId: string) => { order.push(jobs.get(jobId)!.workspace_id!); return { run_id: randomUUID(), status: "queued" }; }) as any;
  const out = dreamAll("slot", "2026-11-24@13", NOW, { dispatch, spent: () => 0 });
  assert.deepEqual(order, [strong.id, weak.id]);
  assert.ok(!out.some((r) => r.workspace === quiet.slug), "a quiet workspace is skipped without a line");
  // Each slot pass carries its share of the day's budget, which the CLI holds it to.
  const budgets = jobs.list().filter((j) => j.name.startsWith("dream:") && [strong.id, weak.id].includes(j.workspace_id!)).map((j) => j.max_budget_usd);
  assert.deepEqual(budgets, [PASS_USD_MAX, PASS_USD_MAX]);
  const broke = dreamAll("slot", "2026-11-24@22", new Date(NOW.getTime() + 86_400_000), { dispatch, spent: () => DAILY_USD_CAP - 0.1 });
  assert.ok(broke.length && broke.every((r) => /for today is spent/.test(r.skipped ?? "")), JSON.stringify(broke));
});

test("the day's budget: what loop jobs cost, a running pass counted at its budget; passes get a share of what is left", () => {
  const ws = mkWs("budget");
  const day = new Date();
  const mk = (name: string, cost: number | null, status: string, budget: number | null) => {
    const j = jobs.create({ name, goal: "x", workspace_id: ws.id, trigger_type: "manual", max_budget_usd: budget } as any);
    const r = runs.create(j.id, "manual");
    db.prepare("UPDATE runs SET started_at=?, cost_usd=?, status=? WHERE id=?").run(new Date(day.getTime() - 60_000).toISOString(), cost, status, r.id);
  };
  const before = loopSpendToday(day);
  mk(`dream:${ws.slug}`, 0.8, "success", 1.5);
  mk(`dream:${ws.slug}`, null, "running", 1.2);
  mk(`ticket:${ws.slug}`, 5, "success", null);
  assert.equal(Math.round((loopSpendToday(day) - before) * 100) / 100, 2, "0.80 spent + 1.20 held by the running pass; a ticket build is not memory maintenance");
  assert.equal(nextPassBudget(0), PASS_USD_MAX);
  assert.equal(nextPassBudget(DAILY_USD_CAP - 0.5), 0.5);
  assert.equal(nextPassBudget(DAILY_USD_CAP - 0.1), null);
});

// ───────────────────────────── trials judged ─────────────────────────────

function onTrial(ws: Workspace, rule: string, answers: string[], startedDaysAgo: number) {
  const started = new Date(NOW.getTime() - startedDaysAgo * 86_400_000);
  const day = started.toISOString().slice(0, 10);
  const body = index(ws) || `${HEAD}\n## Git\n- Squash-merge every pull request\n`;
  const next = insertRules(body, [{ text: rule, topic: RULES_TOPIC }], day);
  const n = notes.bySlug(ws.id, INDEX_SLUG);
  if (n) updateNote(n.id, { body: next }); else memo(ws, INDEX_SLUG, next, true);
  return memoryTrials.add({ workspace_id: ws.id, hash: entryHash(rule), text: rule, topic: RULES_TOPIC, answers: JSON.stringify(answers), started_at: iso(started.getTime()), ends_at: iso(started.getTime() + 7 * 86_400_000) });
}
const terminal = (ws: Workspace, createdAt: string) => {
  const s = sessions.create({ workspace_id: ws.id, cwd: "/tmp", created_by: "operator", backend: "claude-code" } as any);
  db.prepare("UPDATE sessions SET created_at=? WHERE id=?").run(createdAt, s.id);
  return s.id;
};

test("judgeTrials: kept when the correction stopped; reverted (and archived, and never again) when it came back in terminals that carried the rule", () => {
  const ws = mkWs("judge");
  const keep = onTrial(ws, "Save every export to ~/Downloads and say the path", ["always put the csv in downloads"], 8);
  const drop = onTrial(ws, "Keep Slack drafts to three short lines", ["too long, make the draft shorter"], 8);
  const young = onTrial(ws, "Say the PR number in every hand-off", ["which pr is it"], 2);
  // Before the rule: does not count. After, in terminals opened after it: counts.
  signal(ws, "correction", "always put the csv in downloads", { session: terminal(ws, ago(24 * 9)), at: ago(24 * 6) });
  const t1 = terminal(ws, ago(24 * 5)), t2 = terminal(ws, ago(24 * 3));
  signal(ws, "correction", "too long, make the draft shorter", { session: t1, at: ago(24 * 5 - 1) });
  signal(ws, "correction", "too long — make the draft shorter please", { session: t2, at: ago(24 * 3 - 1) });
  const j = judgeTrials(ws, NOW);
  assert.deepEqual(j, { kept: 1, reverted: 1, open: 1 });
  assert.equal(memoryTrials.get(keep.id)!.status, "kept");
  assert.match(index(ws), /- Save every export to ~\/Downloads and say the path\n/, "kept: the marker comes off");
  assert.ok(memoryClocks.map(ws.id).get(keep.hash), "and it ages like any other line from today");
  const reverted = memoryTrials.get(drop.id)!;
  assert.equal(reverted.status, "reverted");
  assert.match(reverted.reason!, new RegExp(`asked again ${RECUR_REVERT}×`));
  assert.doesNotMatch(index(ws), /three short lines/);
  assert.match(notes.bySlug(ws.id, "memory-archive")!.body, /Keep Slack drafts to three short lines — from memory-index · trial reverted/);
  assert.equal(memoryTrials.get(young.id)!.status, "trial", "two days in: still on trial");
  assert.ok(activity.list({ topic: "memory.trial", limit: 20 }).filter((a: any) => a.workspace_id === ws.id).length >= 2);
  // Never again in those words.
  signal(ws, "correction", "shorter drafts please");
  const b = open(ws);
  assert.match(errOf(() => applyPlan(ws, { run: b.run, hot: "", rules: [{ rule: "Keep Slack drafts to three short lines", from: [b.signals.corrections[0].id] }] }, { now: NOW })).message, /never proposed again/);
});

test("judgeTrials: the operator's hand wins — a line he removed is reverted as overridden, a marker he took off is kept", () => {
  const ws = mkWs("override");
  const gone = onTrial(ws, "Write every summary in Spanish", ["in spanish please"], 1);
  const mine = onTrial(ws, "Attach screenshots to every UI hand-off", ["where are the screenshots"], 1);
  const n = notes.bySlug(ws.id, INDEX_SLUG)!;
  updateNote(n.id, { body: n.body.split("\n").filter((l) => !l.includes("Spanish")).map((l) => l.replace(/ <!--t:[^>]+-->/, "")).join("\n") });
  judgeTrials(ws, NOW);
  assert.equal(memoryTrials.get(gone.id)!.status, "reverted");
  assert.match(memoryTrials.get(gone.id)!.reason!, /overridden/);
  assert.equal(memoryTrials.get(mine.id)!.status, "kept");
  // A pass under way: judged at the next slot, not now.
  const ws2 = mkWs("override-busy");
  onTrial(ws2, "Rebase before every merge here", ["rebase first"], 8);
  dreamRuns.create({ workspace_id: ws2.id, source: "slot" });
  assert.equal(judgeTrials(ws2, NOW).skipped, "a memory pass is under way");
});

test("the day's line names the loop's verdicts: rules +N (k kept, r reverted)", async () => {
  const ws = mkWs("line");
  const day = "2026-11-24";
  onTrial(ws, "Save every export to ~/Downloads and say the path", ["x"], 8);
  onTrial(ws, "Keep Slack drafts to three short lines", ["too long, make the draft shorter"], 8);
  const t1 = terminal(ws, ago(24 * 5)), t2 = terminal(ws, ago(24 * 3));
  signal(ws, "correction", "too long, make the draft shorter", { session: t1, at: ago(24 * 5 - 1) });
  signal(ws, "correction", "too long, make the draft shorter", { session: t2, at: ago(24 * 3 - 1) });
  judgeTrials(ws, NOW);
  const m = await measureDay(ws, day, { deps: { locate: () => null } });
  assert.match(m.row!.line, /rules \+0 \(1 kept, 1 reverted\)/);
});

// ───────────────────────────── the wall ─────────────────────────────

test("the wall: one workspace's bundle, rules and trials never carry another's; another's ids are not citable; another's token reads nothing", async () => {
  const a = mkWs("wall-a"), b = mkWs("wall-b");
  for (let i = 0; i < 3; i++) signal(a, "correction", `QUOKKAALPHA correction ${i}`);
  for (let i = 0; i < 3; i++) signal(b, "correction", `ZEPHYRBRAVO correction ${i}`);
  proposal(b, "ZEPHYRBRAVO proposal for the rule", 5);
  const ba = open(a), bb = open(b);
  assert.ok(!JSON.stringify(ba).includes("ZEPHYRBRAVO"));
  assert.ok(!JSON.stringify(bb).includes("QUOKKAALPHA"));
  // B's signal id in A's plan: not a signal of A's bundle.
  const bId = bb.signals.corrections[0].id;
  assert.match(errOf(() => applyPlan(a, { run: ba.run, hot: "", rules: [{ rule: "A rule citing the other workspace", from: [bId] }] }, { now: NOW })).message, /not a signal or proposal of this pass/);
  await applyWithGate(a, { run: ba.run, hot: "", rules: [{ rule: "QUOKKAALPHA rule for agents here", from: [ba.signals.corrections[0].id] }] }, { now: NOW });
  assert.equal(memorySignals.list(b.id, { unconsumed: true }).length, 3, "A's pass took in none of B's signals");
  assert.equal(memoryTrials.list(b.id).length, 0);
  assert.doesNotMatch(index(b), /QUOKKAALPHA/);
  assert.equal(judgeTrials(b, new Date(NOW.getTime() + 8 * 86_400_000)).kept, 0, "judging B touches none of A's trials");
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(x: unknown) { this.body = x; return this; } };
  trialsRoute({ params: { id: a.id }, query: {}, get: (h: string) => (h.toLowerCase() === "x-mc-workspace-token" ? workspaces.get(b.id)!.token! : undefined) } as any, res);
  assert.equal(res.statusCode, 404);
  void memoryKpis;
});

test("POST …/dream/apply: refusals answer at once; a good plan answers once the gate has scored it — at most GATE_ITEMS items", async () => {
  const ws = mkWs("route-gate");
  const n = memo(ws, "memory-kafka", "# Memory: kafka\n\n- When kafka consumer lag spikes restart the partition rebalancer\n");
  for (let i = 0; i < GATE_ITEMS + 30; i++) evalItems.upsert(ws.id, { source: "opened", query: `kafka consumer lag ${i}`, expect: [{ kind: "note", ref: n.id }], key: `g${i}` });
  const b = open(ws);
  const tok = { "x-mc-workspace-token": workspaces.get(ws.id)!.token! };
  const res = () => { const r: any = { statusCode: 200 }; r.status = (c: number) => { r.statusCode = c; return r; }; r.json = (x: unknown) => { r.body = x; return r; }; return r; };
  const bad = res();
  routes.applyRoute({ params: { id: ws.id }, query: {}, body: { run: b.run }, get: (h: string) => (tok as any)[h.toLowerCase()] } as any, bad);
  assert.equal(bad.statusCode, 400, "no hot: refused before any scoring");
  const ok = res();
  routes.applyRoute({ params: { id: ws.id }, query: {}, body: { run: b.run, hot: "" }, get: (h: string) => (tok as any)[h.toLowerCase()] } as any, ok);
  for (let i = 0; i < 2000 && !ok.body; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.body.eval, { items: GATE_ITEMS, before: 1, after: 1, gated: true });
});
