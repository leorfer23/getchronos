/**
 * Did the answer land (src/answer-landing.ts)? A line typed as an answer into a stopped terminal is
 * looked at CONFIRM_MS later: taken (its CLI's hook moved the turn) · re-sent once with an Enter when it
 * sits unsent and nothing on screen would take that Enter as a pick · or marked on the terminal's row.
 * The terminal is scripted through the probe seam; no pty, no timers waited on (check() is called).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { sessions, workspaces } from "./store.js";
import { bus, type BusEvent } from "./bus.js";
import { applyHook, noteUndelivered, signalsOf, undeliveredLine, undeliveredOverlay } from "./term-status.js";
import { check, landed, lineStillThere, onInput, resetAnswerLanding, setLandingProbe, setLandingResend } from "./answer-landing.js";
import { actionLine } from "./robert-desk.js";
import { UNBLOCK_STEPS } from "./robert-unblock.js";

type Screen = { phase: string; turnAt: number | null; lastOut: number | null; lines: string[]; menu: boolean; live: boolean };
const screens = new Map<string, Screen>();
const at = (id: string) => screens.get(id)!;
setLandingProbe({
  live: (id) => screens.get(id)?.live ?? false,
  phase: (id) => screens.get(id)?.phase ?? null,
  turnAt: (id) => screens.get(id)?.turnAt ?? null,
  lastOut: (id) => screens.get(id)?.lastOut ?? null,
  screen: (id) => screens.get(id)?.lines ?? null,
  menu: (id) => screens.get(id)?.menu ?? false,
});
let enters: string[] = [];
setLandingResend((id) => { enters.push(id); return null; });

const ws = workspaces.create({ slug: "landing-" + Date.now(), name: "Acme", config_dir: "/tmp/landing" } as any);
function terminal(over: Partial<Screen> = {}): string {
  const s = sessions.create({ workspace_id: ws.id, goal: "fix the export", cwd: "/tmp" } as any);
  screens.set(s.id, { phase: "your_turn", turnAt: 1_000, lastOut: 1_000, lines: ["… earlier output", "╭────╮", "│ >  │", "╰────╯"], menu: false, live: true, ...over });
  return s.id;
}
const T = 1_000_000;
const typed = (id: string, text: string, by = "robert", submit = true) => onInput({ session_id: id, by, text, submit }, T);
function reset() {
  resetAnswerLanding();
  enters = [];
}

test("only an answer typed into a STOPPED terminal is checked — not keys, not a working one, not the daemon's own", () => {
  reset();
  const id = terminal();
  assert.equal(typed(id, "use the staging schema", "robert", false), false, "no Enter: not sent, nothing to check");
  assert.equal(typed(id, "<down><enter>", "operator"), false, "a key run is terminal-prompts' to confirm");
  assert.equal(typed(id, "y"), false, "a one-letter answer to a prompt is too");
  assert.equal(typed(id, "re-run the gate", "verifier"), false, "not an answer");
  assert.equal(typed(id, "use the staging schema", "daemon"), false, "its own re-sent Enter");
  const busy = terminal({ phase: "working" });
  assert.equal(typed(busy, "also add a test"), false, "a working CLI queues the line on purpose");
  for (const by of ["robert", "operator", "ask", "lead:ab12cd34", "net-nudge"]) assert.equal(typed(id, "use the staging schema", by), true, by);
});

test("taken: its CLI's hook moved the turn after the line — nothing else happens", () => {
  reset();
  const id = terminal();
  typed(id, "use the staging schema");
  at(id).turnAt = T + 400; // UserPromptSubmit
  assert.equal(check(id, T + 20_000), "landed");
  assert.deepEqual(enters, []);
  assert.equal(signalsOf(id).undelivered ?? null, null);
  assert.equal(check(id, T + 40_000), null, "settled");
});

test("an unsent line gets ONE Enter; taken after it → logged as Robert's move; not taken → marked on the row", async () => {
  reset();
  const id = terminal({ lines: ["… earlier output", "│ > use the staging schema for the export │"] });
  typed(id, "use the staging schema for the export");
  assert.equal(check(id, T + 20_000), "resent");
  assert.deepEqual(enters, [id], "one Enter");
  at(id).turnAt = T + 21_000;
  const steps: Extract<BusEvent, { topic: "agent.step" }>[] = [];
  const on = (e: BusEvent) => { if (e.topic === "agent.step") steps.push(e); };
  bus.on("event", on);
  try {
    assert.equal(check(id, T + 40_000), "landed");
  } finally {
    bus.off("event", on);
  }
  assert.equal(steps.length, 1);
  assert.equal(steps[0].ws, ws.id, "in the terminal's own workspace log");
  assert.deepEqual(actionLine(steps[0].step as any), { icon: "↩", text: UNBLOCK_STEPS.resent, sid: id.slice(0, 8) });

  // The same, but the Enter does not get it taken either: no second Enter, the row says so.
  const stuck = terminal({ lines: ["│ > use the staging schema for the export │"] });
  typed(stuck, "use the staging schema for the export");
  assert.equal(check(stuck, T + 20_000), "resent");
  assert.equal(check(stuck, T + 40_000), "marked");
  assert.equal(enters.filter((x) => x === stuck).length, 1, "once, never twice");
  assert.equal(signalsOf(stuck).undelivered?.text, "use the staging schema for the export");
});

test("a question dialog on screen never gets an Enter — it would pick whatever the cursor is on; the row is marked", () => {
  reset();
  const id = terminal({ phase: "decide", menu: true, lines: ["Which schema?", "❯ 1. staging", "  2. prod", "│ > use the staging schema │"] });
  typed(id, "use the staging schema", "ask");
  assert.equal(check(id, T + 20_000), "marked");
  assert.deepEqual(enters, []);
  const u = signalsOf(id).undelivered!;
  assert.equal(u.by, "ask");
  assert.match(undeliveredLine(u), /^your card answer did not land: “use the staging schema” — look before typing it again$/);
});

test("a line that vanished is never retyped: it may be queued or half-read — the row is marked instead", () => {
  reset();
  const id = terminal();
  typed(id, "rebase on main first", "lead:ab12cd34");
  assert.equal(check(id, T + 20_000), "marked");
  assert.deepEqual(enters, []);
  assert.match(undeliveredLine(signalsOf(id).undelivered!), /^its Lead's answer did not land/);
});

test("the mark goes once it takes any line, or when a new line is typed (a new attempt)", () => {
  reset();
  const id = terminal();
  noteUndelivered(id, { at: T, by: "operator", text: "ship it" });
  applyHook(id, { event: "prompt" }, T + 5_000);
  assert.equal(signalsOf(id).undelivered ?? null, null, "a prompt hook: it took a line");
  noteUndelivered(id, { at: T, by: "operator", text: "ship it" });
  typed(id, "ship it now please", "operator");
  assert.equal(signalsOf(id).undelivered ?? null, null, "typed again: the new line is the one being checked");
});

test("a CLI without hooks: printing after the line, with the line gone from its composer, is taken", () => {
  reset();
  const id = terminal({ turnAt: null, lastOut: T - 5_000 });
  typed(id, "continue with step three");
  at(id).lastOut = T + 3_000;
  at(id).lines = ["Working on step three…"];
  assert.equal(landed(id, T), true);
  at(id).lines = ["│ > continue with step three │"];
  assert.equal(landed(id, T), false, "printing, but the line still sits there unsent");
});

test("an ended terminal is nobody's to mark", () => {
  reset();
  const id = terminal();
  typed(id, "use the staging schema");
  at(id).live = false;
  assert.equal(check(id, T + 20_000), "gone");
  assert.equal(signalsOf(id).undelivered ?? null, null);
});

test("lineStillThere: the line on the frame's last rows, or a paste marker — not a line that scrolled away", () => {
  assert.equal(lineStillThere(["│ > use the staging schema for │", "│ the export                   │"], "use the staging schema for the export"), true);
  assert.equal(lineStillThere(["│ > [Pasted text #1 +40 lines] │"], "a long brief"), true);
  assert.equal(lineStillThere(["use the staging schema", ...Array(14).fill("other output")], "use the staging schema"), false);
  assert.equal(lineStillThere(null, "x"), false);
});

test("the row: its line says whose answer did not land, it wants the operator — and working clears that", () => {
  const u = { at: T, by: "robert", text: "use the staging schema" };
  const o = undeliveredOverlay("your_turn", u);
  assert.match(String(o.line), /'s answer did not land: “use the staging schema”/);
  assert.equal(o.needs_you, true);
  assert.deepEqual(o.undelivered, u);
  assert.deepEqual(undeliveredOverlay("working", u), {}, "working again: it took something");
  assert.deepEqual(undeliveredOverlay("decide", null), {});
  assert.match(undeliveredLine({ at: T, by: "operator", text: "x" }), /^your answer did not land/);
  assert.match(undeliveredLine({ at: T, by: "net-nudge", text: "Your last turn died…" }), /^the resume after a sleep did not land/);
});
