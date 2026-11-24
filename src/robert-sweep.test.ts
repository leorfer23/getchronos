/**
 * The presence sweep: a busy workspace gets one queued look every interval, a quiet one gets
 * nothing, and a QUIET answer never reaches the Desk.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { db, kv, sessions, workspaces } from "./store.js";
import { drainScope, quietSweep, setWakeAsker, setWakeNotifier, setWakePoster, SWEEP_KEY, WAKE_ATTEMPT_CAP } from "./wake-queue.js";
import { setSweepProbe, sweepOnce, sweepSay, SWEEP_RECHECK_MS, workingIn } from "./robert-sweep.js";
import { writeSetting } from "./settings.js";
import type { TermStatus } from "./term-status.js";

const st = (phase: TermStatus["phase"], over: Partial<TermStatus> = {}): TermStatus => ({
  phase, line: "", word: phase, needs_you: false, since: Date.now(), on: null, eta_at: null,
  subagents: 0, progress: null, hooked: true, ...over,
});
let screens = new Map<string, TermStatus>();
setSweepProbe((id) => screens.get(id) ?? null);
setWakeNotifier(async () => {});

let n = 0;
const ws = () => workspaces.create({ slug: "sweep" + ++n, name: "Sweep " + n, config_dir: "/tmp/sweep" + n });
const term = (wsId: string, phase: TermStatus["phase"], over: Partial<TermStatus> = {}, goal = "ship it") => {
  const s = sessions.create({ workspace_id: wsId, goal, cwd: "/tmp" } as any);
  screens.set(s.id, st(phase, over));
  return s;
};
const wakes = () => db.prepare("SELECT * FROM robert_wakes WHERE key LIKE ? ORDER BY generation").all(`${SWEEP_KEY}%`) as any[];
function reset() {
  db.prepare("DELETE FROM robert_wakes").run();
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM workspaces").run();
  screens = new Map();
}

test("workingIn: only goal-bearing terminals that are working count", () => {
  reset();
  const w = ws().id;
  term(w, "working");
  term(w, "waiting", { on: "ci" });
  term(w, "your_turn");
  term(w, "waiting", { on: "robert" });
  term(w, "working", {}, "");
  assert.equal(workingIn(w), 2, "working + waiting on CI; a stop or a scratch window is not work in flight");
});

test("sweepOnce: a busy workspace is queued on its own scope, a quiet one is not", () => {
  reset();
  const busy = ws();
  const quiet = ws();
  term(busy.id, "working");
  term(quiet.id, "your_turn");
  assert.deepEqual(sweepOnce(5), [busy.id]);
  const rows = wakes();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].workspace_id, busy.id, "the drain runs it on that workspace's Robert and account");
  assert.match(JSON.parse(rows[0].payload).say, /PRESENCE SWEEP · Sweep \d+/);
});

test("sweepOnce: a sweep still queued absorbs the next one instead of stacking", () => {
  reset();
  const w = ws().id;
  term(w, "working");
  sweepOnce(5);
  sweepOnce(5);
  const rows = wakes();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hits, 2);
});

test("sweepOnce: a parked sweep is retired, not left to swallow every later one", () => {
  reset();
  const w = ws().id;
  term(w, "working");
  sweepOnce(5);
  db.prepare("UPDATE robert_wakes SET attempts = ? WHERE key LIKE ?").run(WAKE_ATTEMPT_CAP, `${SWEEP_KEY}%`);
  sweepOnce(5);
  const rows = wakes();
  assert.equal(rows.length, 2);
  assert.ok(rows[0].acked_at, "the parked one is off the queue");
  assert.equal(rows[1].acked_at, null, "a fresh sweep is queued");
});

test("sweepOnce: Robert off or the sweep off for a workspace skips it", () => {
  reset();
  const a = ws().id;
  const b = ws().id;
  term(a, "working");
  term(b, "working");
  writeSetting("robert.sweep", false, a);
  writeSetting("robert.enabled", false, b);
  assert.deepEqual(sweepOnce(5), []);
});

test("quietSweep: a turn answering QUIET is silent, whatever woke him; anything he did is shown", () => {
  const sweep = [{ key: `${SWEEP_KEY}x` }];
  assert.equal(quietSweep(sweep, "QUIET"), true);
  assert.equal(quietSweep(sweep, "`QUIET`."), true);
  assert.equal(quietSweep(sweep, "Pushed 1a2b3c4d to open the PR."), false);
  // The operator, 2026-11-24: a stop he looked at and had nothing to do about is not news either.
  assert.equal(quietSweep([...sweep, { key: "term-drive:abc" }], "QUIET"), true, "a stop with nothing done and nothing for him stays quiet");
  assert.equal(quietSweep([{ key: "term-drive:abc" }], "unblocked abc12345: resumed after sleep"), false);
  assert.equal(quietSweep([], "QUIET"), false, "no wakes, no turn to call quiet");
});

test("drainScope: a QUIET sweep is acked and never posted; a sweep that acted is posted", async () => {
  reset();
  const w = ws().id;
  term(w, "working");
  const posted: string[] = [];
  setWakePoster((p) => posted.push(p.body));
  setWakeAsker(async () => "QUIET");
  sweepOnce(5);
  assert.equal(await drainScope(w), "drained");
  assert.deepEqual(posted, []);
  assert.ok(wakes()[0].acked_at, "acked, so the next interval queues a fresh one");
  setWakeAsker(async () => "Told 1a2b3c4d to open the PR.");
  for (const v of screens.values()) v.line = "moved on"; // the fleet moved, so the next sweep looks again
  sweepOnce(5);
  assert.equal(await drainScope(w), "drained");
  assert.deepEqual(posted, ["Told 1a2b3c4d to open the PR."]);
});

test("sweepOnce: after a QUIET look, an unmoved fleet costs no model turn until it moves or half an hour passes", async () => {
  reset();
  const w = ws().id;
  kv.del(`robert.sweepQuiet:${w}`);
  const t = term(w, "working", { line: "running tests" });
  let asked = 0;
  setWakeAsker(async () => { asked++; return "QUIET"; });
  setWakePoster(() => {});
  const t0 = Date.now();
  assert.deepEqual(sweepOnce(5, t0), [w]);
  await drainScope(w, t0);
  assert.equal(asked, 1);
  assert.deepEqual(sweepOnce(5, t0 + 5 * 60_000), [], "nothing moved since he found nothing to do");
  screens.get(t.id)!.line = "tests passed, opening the PR";
  assert.deepEqual(sweepOnce(5, t0 + 10 * 60_000), [w], "the card moved: he looks");
  await drainScope(w, t0 + 10 * 60_000);
  assert.deepEqual(sweepOnce(5, t0 + 15 * 60_000), []);
  assert.deepEqual(sweepOnce(5, t0 + 10 * 60_000 + SWEEP_RECHECK_MS), [w], "and an unmoved fleet still gets a look every half hour");
  kv.del(`robert.sweepQuiet:${w}`);
});

test("sweepOnce: a sweep that acted never silences the next one", async () => {
  reset();
  const w = ws().id;
  kv.del(`robert.sweepQuiet:${w}`);
  term(w, "working");
  setWakeAsker(async () => "Told 1a2b3c4d to rerun CI.");
  setWakePoster(() => {});
  sweepOnce(5);
  await drainScope(w);
  assert.deepEqual(sweepOnce(5), [w]);
});

test("sweepSay: tells him the cadence, the count and the QUIET contract", () => {
  const say = sweepSay("Initech", 3, 5);
  assert.match(say, /5-minute check while 3 terminal\(s\)/);
  assert.match(say, /exactly QUIET/);
});
