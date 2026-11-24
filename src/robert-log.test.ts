/**
 * The Robert panel's page logic (static/robert-log.js), run in a vm the way desk-companion.js is: the page
 * and these assertions read the SAME source. What it pins: a turn nobody typed never draws live, a look
 * never draws at all, a row Robert posted on his own is not a chat bubble, and the one status line.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ctx: any = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), "static/robert-log.js"), "utf8"), ctx);
const RL = ctx.window.RobertLog;
const plain = (v: any) => JSON.parse(JSON.stringify(v));

test("a step or push from a turn the operator did not start is unprompted — his typed, phone and voice turns are not", () => {
  const known = new Map([["t-phone", {}]]);
  assert.equal(RL.unprompted({ topic: "agent.step", turn: "t-wake", label: "woken" }, known, null), true);
  assert.equal(RL.unprompted({ topic: "agent.step", turn: "t-watch", label: "watch" }, known, null), true);
  assert.equal(RL.unprompted({ topic: "agent.push", turn: "t-x", source: "robert" }, known, null), true, "a post of his own, desk posts on");
  assert.equal(RL.unprompted({ topic: "agent.step", turn: "t-mine", label: null }, known, "t-mine"), false, "the turn this page is waiting on");
  assert.equal(RL.unprompted({ topic: "agent.step", turn: "t-phone", label: null }, known, null), false, "a turn the phone started (drawn on agent.asked)");
  assert.equal(RL.unprompted({ topic: "agent.step", turn: "t-v", label: "front" }, known, null), false, "his voice");
  assert.equal(RL.unprompted({ topic: "agent.push", turn: "t-other", you: "how is it going?" }, known, null), false, "a push that carries his words");
});

test("of a turn's steps, only the moves stay", () => {
  const out = plain(RL.moves([{ kind: "read", text: "Looked at the terminal" }, { kind: "act", text: "Told it" }, { kind: "warn", text: "x" }, null]));
  assert.deepEqual(out.map((s: any) => s.text), ["Told it"]);
  assert.deepEqual(plain(RL.moves(undefined)), []);
});

test("one timeline, oldest first: his messages with their replies, and the log lines — never a row only Robert wrote", () => {
  const msgs = [
    { id: 1, you: "how is the flaky test?", reply: "on it", created_at: "2026-11-24T09:00:00.000Z" },
    { id: 2, you: "", reply: "Robert on his own: closed X", source: "robert", created_at: "2026-11-24T09:10:00.000Z" },
    { id: 3, you: "", reply: "", source: "divider", created_at: "2026-11-24T09:20:00.000Z" },
    { id: 4, you: "open a terminal", reply: "opened", created_at: "2026-11-24T09:30:00.000Z" },
  ];
  const lines = [ // newest first, as the route sends them
    { id: 30, at: "2026-11-24T09:40:00.000Z", text: "Closed it" },
    { id: 20, at: "2026-11-24T09:05:00.000Z", text: "Told it" },
  ];
  const t = plain(RL.timeline(msgs, lines));
  assert.deepEqual(t.map((x: any) => (x.kind === "msg" ? "msg:" + x.m.id : "line:" + x.l.id)), ["msg:1", "line:20", "msg:4", "line:30"]);
  assert.deepEqual(plain(RL.timeline(null, null)), []);
});

test("watching counts live terminals outside workspaces where Robert is off", () => {
  const sessions = [{ live: true, workspace_id: "a" }, { live: true, workspace_id: "b" }, { live: false, workspace_id: "a" }, { live: true, workspace_id: null }];
  assert.equal(RL.watching(sessions, []), 3);
  assert.equal(RL.watching(sessions, ["b"]), 2);
  assert.equal(RL.watching(null, null), 0);
});

test("the status line: how many he watches and when he last checked", () => {
  const now = new Date(2026, 10, 24, 10, 0, 0).getTime();
  assert.equal(RL.status(7, new Date(2026, 10, 24, 9, 41).toISOString(), now), "watching 7 terminals · last check 09:41");
  assert.equal(RL.status(1, null, now), "watching 1 terminal");
  assert.equal(RL.status(0, new Date(2026, 10, 22, 8, 5).toISOString(), now), "no terminals to watch · last check Sun 08:05");
  assert.equal(RL.when(new Date(2026, 9, 1, 8, 5).toISOString(), now), "Oct 1");
  assert.equal(RL.when("not a date", now), "");
});
