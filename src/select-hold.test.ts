/**
 * Text selected on the Focus board survives the board's repaint: the repaint waits while a press or a
 * selection is inside the board, runs once it goes, and never waits past MAX_MS.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ctx: any = { console };
vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), "static/select-hold.js"), "utf8"), ctx);
const SelectHold = ctx.SelectHold;

// A tiny tree: board > p > text, plus a node outside the board.
function node(parent: any = null, type = 1): any {
  const n: any = { nodeType: type, parentNode: parent, kids: [] as any[] };
  n.contains = (x: any) => { for (let c = x; c; c = c.parentNode) if (c === n) return true; return false; };
  if (parent) parent.kids.push(n);
  return n;
}
function rig() {
  const board = node(), p = node(board), text = node(p, 3), outside = node(), outText = node(outside, 3);
  let sel: any = null, t = 1_000;
  const timers: { at: number; fn: () => void }[] = [];
  const h = SelectHold.create({
    getSelection: () => sel,
    now: () => t,
    setTimer: (fn: () => void, ms: number) => { timers.push({ at: t + ms, fn }); return timers.length; },
    clearTimer: () => {},
  });
  const select = (anchor: any, s = "hello") => { sel = { isCollapsed: !s, rangeCount: 1, anchorNode: anchor, focusNode: anchor, toString: () => s }; };
  const clear = () => { sel = { isCollapsed: true, rangeCount: 0, anchorNode: null, focusNode: null, toString: () => "" }; };
  const runDue = () => { const due = timers.splice(0).filter((x) => x.at <= t); for (const x of due) x.fn(); };
  return { h, board, text, outText, select, clear, runDue, tick: (ms: number) => { t += ms; } };
}

test("no selection → the repaint runs now", () => {
  const r = rig();
  assert.equal(r.h.defer(r.board, () => assert.fail("must not be queued")), false);
});

test("a selection inside the board holds the repaint until it is cleared, then runs it once", () => {
  const r = rig();
  let ran = 0;
  r.select(r.text);
  assert.equal(r.h.defer(r.board, () => ran++), true);
  assert.equal(r.h.defer(r.board, () => ran++), true); // a second update replaces the first, not adds
  r.h.change();
  assert.equal(ran, 0, "still selected");
  r.clear(); r.h.change();
  assert.equal(ran, 1);
});

test("a selection elsewhere on the page does not hold the board", () => {
  const r = rig();
  r.select(r.outText);
  assert.equal(r.h.defer(r.board, () => {}), false);
});

test("a press inside the board (a drag starting) holds it; the release paints if nothing got selected", () => {
  const r = rig();
  let ran = 0;
  r.h.down({ target: r.text });
  assert.equal(r.h.defer(r.board, () => ran++), true);
  r.clear(); r.h.up(); r.runDue();
  assert.equal(ran, 1);
});

test("a forgotten selection never freezes the board past MAX_MS", () => {
  const r = rig();
  let ran = 0;
  r.select(r.text);
  assert.equal(r.h.defer(r.board, () => ran++), true);
  r.tick(SelectHold.MAX_MS + 1); r.runDue();
  assert.equal(ran, 1);
  assert.equal(r.h.held(r.board), false);
});
