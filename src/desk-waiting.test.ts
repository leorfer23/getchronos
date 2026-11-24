/**
 * The rail's Waiting list (static/desk.html waitItems / waitWord), lifted out and run in a vm. 2026-11-24:
 * notes left the Desk and the ⏰ Open loops dialog folded into one list — what is parked until something
 * happens: `mc when` continuations, a note's booked follow-up, a terminal waiting on something outside it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const html = fs.readFileSync(path.join(process.cwd(), "static/desk.html"), "utf8");
const lift = (re: RegExp, what: string) => {
  const m = re.exec(html);
  assert.ok(m, `${what} is where this test looks for it`);
  return m[0];
};
const src = [
  lift(/const WAIT_ICON = [^\n]*\n/, "WAIT_ICON"),
  lift(/const spanWord = [^\n]*\n/, "spanWord"),
  lift(/function waitItems\(\{[\s\S]*?\n\}\n/, "waitItems"),
  lift(/function waitWord\(it, now\) \{[\s\S]*?\n\}\n/, "waitWord"),
].join("");
// The page's own title() and phaseOf(), reduced to what a row reads.
const STUBS = `const title = (s) => s.goal || "terminal"; const phaseOf = (s) => (s.live ? s.status?.phase || "working" : "ended");`;
const { waitItems, waitWord } = (() => {
  const ctx: any = {};
  vm.runInNewContext(`${STUBS}\n${src}\nObject.assign(globalThis, { waitItems, waitWord });`, ctx);
  // Copied into this realm: deepStrictEqual tells a vm's arrays and objects from ours.
  return {
    waitItems: (a: any): any[] => [...ctx.waitItems(a)],
    waitWord: (it: any, now: number) => ({ ...ctx.waitWord(it, now) }) as { t: string; cls: string },
  };
})();

const NOW = Date.parse("2026-11-24T12:00:00Z");
const iso = (minFromNow: number) => new Date(NOW + minFromNow * 60000).toISOString();
const term = (id: string, phase: string, extra: Record<string, unknown> = {}) =>
  ({ id, live: true, goal: "terminal " + id, workspace_id: "w1", created_at: iso(-60), status: { phase, line: phase + " line", since: NOW - 5 * 60000 }, ...extra });
const when = (id: string, extra: Record<string, unknown>) =>
  ({ id, kind: "terminal", status: "armed", label: "terminal abcd1234 finishes", workspace_id: "w1", created_at: iso(-30), session_id: null, ...extra });

test("a parked terminal is one row: the work it parks, what it waits for, and when it moves", () => {
  const s = term("s1", "your_turn");
  const rows = waitItems({ waits: [when("c1", { kind: "at", target: iso(180), note: "re-run the comparison", session_id: "s1" })], sessions: [s], now: NOW });
  assert.equal(rows.length, 1, "the continuation, not a second row for its terminal");
  const [r] = rows;
  assert.equal(r.kind, "when");
  assert.equal(r.title, "terminal s1");
  assert.equal(r.why, "re-run the comparison");
  assert.equal(r.sid, "s1", "a click opens the terminal");
  assert.deepEqual(waitWord(r, NOW), { t: "in 3h", cls: "soon" });
});

test("a terminal waiting on something outside it is listed; one already parked by `mc when` is not listed twice", () => {
  const ci = term("s1", "waiting", { status: { phase: "waiting", line: "waiting on CI for the probe branch", since: NOW - 12 * 60000 } });
  const parked = term("s2", "waiting");
  const busy = term("s3", "working");
  const rows = waitItems({ waits: [when("c1", { session_id: "s2" })], sessions: [ci, parked, busy], now: NOW });
  assert.deepEqual(rows.map((r: any) => r.key).sort(), ["c:c1", "s:s1"]);
  const r = rows.find((x: any) => x.key === "s:s1");
  assert.equal(r.why, "waiting on CI for the probe branch");
  assert.deepEqual(waitWord(r, NOW), { t: "12m", cls: "" }, "no time to move at: how long it has waited");
});

test("hide() keeps out what the rail keeps out (a removed row, a Lead's folded worker)", () => {
  const rows = waitItems({ sessions: [term("s1", "waiting"), term("s2", "waiting")], now: NOW, hide: (s: any) => s.id === "s2" });
  assert.deepEqual(rows.map((r: any) => r.id), ["s1"]);
});

test("a booked follow-up is a row until it fires; a plain note or a done one is not", () => {
  const jots = [
    { id: "j1", status: "open", title: "Check the vendor reply", follow_up_at: iso(20 * 60), follow_up_check: "did they confirm the columns?", workspace_id: "w1", created_at: iso(-90) },
    { id: "j2", status: "open", title: "An idea", follow_up_at: null, workspace_id: "w1" },
    { id: "j3", status: "open", title: "Already followed up", follow_up_at: iso(-10), followed_up_at: iso(-5), workspace_id: "w1" },
    { id: "j4", status: "done", title: "Done", follow_up_at: iso(30), workspace_id: "w1" },
    { id: "j5", status: "open", title: "Overdue", follow_up_at: iso(-15), workspace_id: "w1", created_at: iso(-90) },
  ];
  const rows = waitItems({ jots, now: NOW });
  assert.deepEqual(rows.map((r: any) => r.id), ["j5", "j1"], "soonest first: the overdue one leads");
  assert.equal(rows[1].why, "follow-up · did they confirm the columns?");
  assert.deepEqual(waitWord(rows[0], NOW), { t: "due", cls: "due" });
  assert.deepEqual(waitWord(rows[1], NOW), { t: "in 20h", cls: "" }, "accent only while it is within the next 12 hours");
});

test("only armed and met continuations wait; met moves now, and one whose terminal ended says so", () => {
  const waits = [
    when("c1", { status: "met", session_id: "s1" }),
    when("c2", { status: "fired" }),
    when("c3", { status: "cancelled" }),
    when("c4", { session_id: "gone-terminal-1234", kind: "pr", label: "PR #12 is approved" }),
    when("c5", { kind: "script", label: "staging deploy finishes", goal: "Smoke-test staging", session_id: null }),
  ];
  const rows = waitItems({ waits, sessions: [term("s1", "your_turn")], now: NOW });
  assert.deepEqual(rows.map((r: any) => r.id), ["c1", "c4", "c5"]);
  assert.equal(rows[0].why, "met — continuing");
  assert.deepEqual(waitWord(rows[0], NOW), { t: "now", cls: "now" });
  assert.equal(rows[1].gone, true);
  assert.equal(rows[1].sid, null, "an ended terminal is not opened by a click");
  assert.equal(rows[1].title, "terminal gone-ter");
  assert.equal(rows[1].why, "until PR #12 is approved");
  assert.equal(rows[2].title, "Smoke-test staging", "no terminal yet: the work it will open");
  assert.equal(rows[2].ico, "⚙");
});

test("the order: whatever moves soonest first, then the rest by how long they have waited", () => {
  const waits = [when("late", { kind: "at", target: iso(600) }), when("old", { created_at: iso(-300) }), when("soon", { kind: "at", target: iso(15) })];
  const sessions = [term("w", "waiting", { status: { phase: "waiting", line: "on CI", since: NOW - 60 * 60000 } })];
  const rows = waitItems({ waits, sessions, now: NOW });
  assert.deepEqual(rows.map((r: any) => r.id), ["soon", "late", "old", "w"]);
});

test("nothing parked, nothing listed", () => {
  assert.deepEqual(waitItems({ waits: [], jots: [], sessions: [term("s1", "working")], now: NOW }), []);
});
