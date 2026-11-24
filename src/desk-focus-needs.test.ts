/**
 * What Focus's status block says needs you (static/desk.html turnAsk / needRows), lifted out and run in a
 * vm. 2026-11-24: the board's bottom strip said "Nothing needs you right now — it's working." while the
 * agent's last turn ended "👉 Next: Connect the VPN and tell me 'listo'". The ask now comes from the same
 * closing "## 80/20" block src/focus.ts splits off as the turn's result (PR #157), next to the open asks,
 * the dialogs, the wall and the hand-off.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { phased } from "./focus.js";

const html = fs.readFileSync(path.join(process.cwd(), "static/desk.html"), "utf8");
const lift = (re: RegExp, what: string) => {
  const m = re.exec(html);
  assert.ok(m, `${what} is where this test looks for it`);
  return m[0];
};
const src = [
  lift(/const esc = \(s\) => [^\n]*\n/, "esc"),
  lift(/const SYS_LINE = [^\n]*\n/, "SYS_LINE"),
  lift(/const DAEMON_LINE = [^\n]*\n/, "DAEMON_LINE"),
  lift(/const NEXT_RE = [^\n]*\nconst DECIDE_RE = [^\n]*\nconst BLOCK_LINE_RE = [^\n]*\n/, "the 80/20 line patterns"),
  lift(/function block8020\(text\) \{[\s\S]*?\n\}\n/, "block8020"),
  lift(/function turnAsk\(evs\) \{[\s\S]*?\n\}\n/, "turnAsk"),
  lift(/function turnAskFor\(s\) \{[\s\S]*?\n\}\n/, "turnAskFor"),
  lift(/function turnAskShown\(s\) \{[\s\S]*?\n\}\n/, "turnAskShown"),
  lift(/function needOf\(s\) \{[\s\S]*?\n\}\n/, "needOf"),
  lift(/const mdInline = [^\n]*\n/, "mdInline"),
  lift(/const decideOptions = [^\n]*\n/, "decideOptions"),
  lift(/const DONE_SAY = [^\n]*\n/, "DONE_SAY"),
  lift(/function turnNeedHtml\(t\) \{[\s\S]*?\n\}\n/, "turnNeedHtml"),
  lift(/function needRows\(s\) \{[\s\S]*?\n\}\n/, "needRows"),
].join("");

// The page around them: the terminal on stage (F), the lines on their way (T), and the other things that
// can need you, each a stub the test sets.
function page(o: { events?: any[]; pending?: any[]; decisions?: any[]; handoff?: any; ran?: string } = {}) {
  const ctx: any = {
    F: { id: "t", events: o.events ?? [], loaded: true },
    phaseOf: (s: any) => (s.live ? s.status?.phase || "working" : "ended"), rn: (x: string) => x, SHIPPING: new Map(),
    T: { id: "t", pending: o.pending ?? [] },
    openDecisions: () => o.decisions ?? [],
    handoffDock: () => o.handoff ?? null,
    raResultHtml: () => o.ran ?? "",
  };
  vm.runInNewContext(`${src}\nObject.assign(globalThis, { block8020, turnAsk, needRows, decideOptions, needOf, turnAskShown });`, ctx);
  return ctx;
}
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
// A closing block the way the agent writes it, through the real transcript parser.
const reply = (text: string, ts = 1000) => phased(text, 10, ts);
const VPN = "- ❌ promote refused: the deploy host is only reachable over the VPN\n\n---\n## 80/20\n✅ **Result:** **PR #318 merged** — promote to prod left.\n"
  + "👉 **Next:**\n1. **Connect the VPN** and tell me “listo”\n🔀 **Git:** `feat/pickup-address` → https://github.com/o/r/pull/318 · merged";
const live = { id: "t", live: true };

test("the operator's case: the last turn's 👉 Next is what needs you, with the one button that answers it", () => {
  const ctx = page({ events: [{ kind: "user", text: "ship it", seq: 1 }, ...reply(VPN)] });
  const t = plain(ctx.turnAsk(ctx.F.events));
  assert.deepEqual(t.next, ["**Connect the VPN** and tell me “listo”"]);
  assert.deepEqual(t.decide, []);
  const n = ctx.needRows(live);
  assert.equal(n.k, "decide", "never \"nothing needs you\"");
  assert.equal(n.rows.length, 1);
  assert.match(n.rows[0], /<b>Your move<\/b>/);
  assert.match(n.rows[0], /<b>Connect the VPN<\/b> and tell me “listo”/, "its bold action stays bold");
  assert.match(n.rows[0], /class="go" data-tsay="Listo, seguí\."/, "one filled button");
  assert.doesNotMatch(n.rows[0], /Git|github/, "the 🔀 Git line ends the Next list");
});

test("it stands until you type to it: your next line answers it, the daemon's own lines do not", () => {
  const block = reply(VPN, 1000);
  assert.equal(page({ events: [...block, { kind: "user", text: "listo", seq: 9000, ts: 2000 }] }).needRows(live).k, null);
  for (const daemon of ["<task-notification>bg shell done</task-notification>", "/compact", "[chronos budget] over its share"]) {
    const ctx = page({ events: [...block, { kind: "user", text: daemon, seq: 9000, ts: 2000 }] });
    assert.equal(ctx.needRows(live).k, "decide", `"${daemon.slice(0, 20)}" is not you`);
  }
  // A line from the composer, still on its way into the transcript, already answered it.
  assert.equal(page({ events: block, pending: [{ text: "listo", at: 1500 }] }).needRows(live).k, null);
  assert.equal(page({ events: block, pending: [{ text: "older", at: 500 }] }).needRows(live).k, "decide");
});

test("a turn that asks nothing — only ✅ Result and 🔀 Git — needs nothing", () => {
  const ctx = page({ events: reply("Done.\n\n---\n## 80/20\n✅ **Result:** **Tests green** — nothing left.\n🔀 **Git:** `fix/x` → https://github.com/o/r/pull/1 · open") });
  assert.equal(ctx.turnAsk(ctx.F.events), null);
  assert.deepEqual(plain(ctx.needRows(live)), { rows: [], k: null, turn: null });
});

test("❓ Decide: its bold options become the answers, its pick first and filled", () => {
  const ctx = page({ events: reply("---\n## 80/20\n✅ **Result:** Two ways to cut it over.\n❓ **Decide:** **Dual-write for a release** or **cut over at once**? I'd dual-write.\n⚠️ **Watch out:** two other flows read v1") });
  const t = plain(ctx.turnAsk(ctx.F.events));
  assert.deepEqual(t.decide, ["**Dual-write for a release** or **cut over at once**? I'd dual-write."], "⚠️ Watch out ends the list");
  assert.deepEqual(plain(ctx.decideOptions(t.decide.join(" "))), ["Dual-write for a release", "cut over at once"]);
  assert.deepEqual(plain(ctx.decideOptions("**Dual-write** or **cut over**? I'd **dual-write**.")), ["Dual-write", "cut over"], "its pick restated is not a third button");
  const row = ctx.needRows(live).rows[0];
  assert.match(row, /<b>Your call<\/b>/);
  assert.match(row, /<button type="button" class="go" data-tsay="Dual-write for a release"/);
  assert.match(row, /<button type="button" class="" data-tsay="cut over at once"/);
});

test("a decision with no options to pick is answered in words", () => {
  const ctx = page({ events: reply("---\n## 80/20\n✅ **Result:** Ready.\n❓ **Decide:** which day suits the release?") });
  assert.match(ctx.needRows(live).rows[0], /class="go" data-ftype>Reply…/);
});

test("several things to do: listed, three at most, one Listo for all of them", () => {
  const ctx = page({ events: reply("---\n## 80/20\n✅ **Result:** Half done.\n👉 **Next:**\n1. **Log in** to the console\n2. **Approve** the key\n3. **Paste** the token in vars\n4. **Tell me**") });
  const row = ctx.needRows(live).rows[0];
  assert.equal((row.match(/<li>/g) || []).length, 3);
  assert.match(row, /\+1 more in Talk/);
  assert.equal((row.match(/data-tsay=/g) || []).length, 1);
});

test("an older Summary-style reply carries no 80/20 ask", () => {
  const ctx = page({ events: reply("Did the thing.\n\n**Summary:** PR opened. Next: wait for CI.") });
  assert.equal(ctx.turnAsk(ctx.F.events), null);
});

test("what speaks first: a question or a command to run replaces the turn's ask; a declared wall gives way to it", () => {
  const block = reply(VPN);
  const ask = { k: "ask", html: "<div class=\"fx-q\">Keep v1?</div>" };
  let n = page({ events: block, decisions: [ask] }).needRows(live);
  assert.deepEqual(plain(n.rows), [ask.html], "its open question is the clearer ask");
  assert.equal(n.k, "decide");
  const wall = { k: "blocked", html: "<div class=\"fx-q blocked\">blocked</div>" };
  n = page({ events: block, decisions: [wall] }).needRows(live);
  assert.equal(n.rows.length, 1);
  assert.match(n.rows[0], /Your move/, "the wall's own 80/20 says what to do about it");
  n = page({ decisions: [wall] }).needRows(live);
  assert.deepEqual([n.k, n.rows.length], ["blocked", 1], "no 80/20: the wall stands");
});

test("a filed hand-off asking for the merge answers its turn; a bare PR does not hide the turn's ask", () => {
  const block = reply(VPN);
  let n = page({ events: block, handoff: { k: "approve", filed: true, html: "<approve/>" } }).needRows(live);
  assert.deepEqual([n.k, plain(n.rows)], ["approve", ["<approve/>"]]);
  n = page({ events: block, handoff: { k: "approve", filed: false, html: "<approve/>" } }).needRows(live);
  assert.equal(n.k, "approve");
  assert.equal(n.rows.length, 2);
  n = page({ events: block, handoff: { k: "ship", html: "<shipping/>" } }).needRows(live);
  assert.deepEqual([n.k, n.rows.length], ["ship", 2]);
});

test("an ended terminal needs nothing", () => {
  assert.deepEqual(plain(page({ events: reply(VPN) }).needRows({ id: "t", live: false })), { rows: [], k: null });
});

test("the rail row and the header read the same ask as the status block: on stage from its events, elsewhere from the daemon", () => {
  // On stage, working by its phase, its last turn asking: the row's pill and chip say it needs you.
  let ctx = page({ events: reply(VPN) });
  const onStage = { id: "t", live: true, status: { phase: "working" } };
  assert.deepEqual(plain(ctx.needOf(onStage)), { k: "decide", word: "your move", turn: { kind: "next", text: "**Connect the VPN** and tell me “listo”" } });
  // Answered from the composer (on its way into the transcript): the row lets go with Focus.
  ctx = page({ events: reply(VPN, 1000), pending: [{ text: "listo", at: 2000 }] });
  assert.equal(ctx.needOf(onStage), null);
  // Any other row: the daemon's reading (src/term-status.ts turnAskOf).
  ctx = page();
  const other = { id: "o", live: true, status: { phase: "working", turn_ask: { kind: "decide", text: "Dual-write or cut over?", more: 0 } } };
  assert.deepEqual(plain(ctx.needOf(other)), { k: "decide", word: "your call", turn: { kind: "decide", text: "Dual-write or cut over?", more: 0 } });
  // A wall, its own question, or a hand-off to approve still name themselves first.
  assert.equal(ctx.needOf({ ...other, status: { ...other.status, phase: "blocked" } }).k, "blocked");
  assert.equal(ctx.needOf({ ...other, status: { ...other.status, asks: 1 } }).word, "answer");
  assert.equal(ctx.needOf({ ...other, handoff: { ask: "merge" } }).k, "approve");
  assert.equal(ctx.needOf({ ...other, live: false }), null);
});

// Robert's auto-picks (#168) live in the goal card's Decisions line: the folded line names his newest pick with
// its "change"; the rows, opened, carry each pick and, on "change", the other options and a box for words.
test("Robert's picks: on the folded Decisions line with their change, and in the rows once opened", () => {
  const src2 = [
    lift(/const esc = \(s\) => [^\n]*\n/, "esc"),
    lift(/const clip = \(t, n\) => [^\n]*\n/, "clip"),
    lift(/function pickedHtml\(ap, options, s\) \{[\s\S]*?\n\}\n/, "pickedHtml"),
    lift(/function decidedRows\(s\) \{[\s\S]*?\n\}\n/, "decidedRows"),
    lift(/function pickLine\(hist, s\) \{[\s\S]*?\n\}\n/, "pickLine"),
  ].join("");
  const ask = (ap: any) => ({ id: "a1", status: "answered", question: "Which cache should the comparison use?", answer: "Warm cache (recommended)",
    answered_by: "robert", answered_at: "2026-11-24T12:00:00Z", options: ["Warm cache (recommended)", "Cold cache"], autopick: ap });
  const run = (D: any, s: any) => {
    const ctx: any = { D, rnH: () => "Robert" };
    vm.runInNewContext(`${src2}\nglobalThis.out = (() => { const rows = decidedRows(s); return { rows, line: pickLine(rows, s) }; })();`, Object.assign(ctx, { s }));
    return ctx.out;
  };
  const live = { id: "t", live: true };
  const picked = { id: "ap1", status: "picked", label: "Warm cache", option: "Warm cache (recommended)" };
  let out = run({ id: "t", asks: [ask(picked)], dialogPicks: [], override: null, drafts: new Map() }, live);
  assert.equal(out.rows.length, 1);
  assert.match(out.rows[0].html, /\(Robert picked it\)<\/span> <button type="button" class="chg" data-apover="ap1"/);
  assert.match(out.line, /Robert picked <b>Warm cache<\/b> · <button type="button" class="chg" data-apover="ap1"/, "folded, the pick is still on screen with its change");
  // "change" opened: the other options and words of his own, right in the row.
  out = run({ id: "t", asks: [ask(picked)], dialogPicks: [], override: "ap1", drafts: new Map() }, live);
  assert.match(out.rows[0].html, /data-apopt="ap1" data-v="Cold cache"/);
  assert.match(out.rows[0].html, /<input data-aptext="ap1"/);
  // Changed: what he said instead, and no more change.
  out = run({ id: "t", asks: [ask({ ...picked, status: "overridden", override_answer: "Cold cache" })], dialogPicks: [], override: null, drafts: new Map() }, live);
  assert.match(out.line, /you changed Robert's pick to <b>Cold cache<\/b>/);
  assert.doesNotMatch(out.line + out.rows[0].html, /data-apover/);
  // A dialog Robert picked leaves no asks row: it is a row all the same. An ended terminal cannot be changed.
  out = run({ id: "t", asks: [], dialogPicks: [{ ...picked, id: "ap2", question: "Which runner?", options: ["Vitest", "Jest"], decided_at: "2026-11-24T12:01:00Z" }], override: null, drafts: new Map() }, { id: "t", live: false });
  assert.equal(out.rows.length, 1);
  assert.match(out.line, /Robert picked <b>Warm cache<\/b><\/div>$/);
});
