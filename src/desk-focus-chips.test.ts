import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// Focus shows the quick-action chips — and only them — as a row on the composer. They used to go with
// the rest of the footer (2026-10-30, the moves he never used), which left ⌥1…⌥9 firing chips nobody
// could see; 2026-11-24, across 100 terminals not one chip had ever been tapped. renderBar and qaFire
// are lifted out of desk.html and run against stubs, the way the page runs them.
const desk = fs.readFileSync(path.join(process.cwd(), "static", "desk.html"), "utf8");
const slice = (from: string, to: string) => {
  const a = desk.indexOf(from), b = desk.indexOf(to, a);
  assert.ok(a > 0 && b > a, `desk.html still has ${from.slice(0, 40)}…`);
  return desk.slice(a, b);
};
const RENDER_BAR = slice("function renderBar() {", "// ── quick actions");
const QA_FIRE = slice("function qaFire(i, edit) {", "// Asking Robert about a terminal");

function liftBar(mode: "focus" | "term", state: string) {
  const el = { innerHTML: "" };
  const env = {
    S: { active: "s1", mode }, F: { arm: 0 },
    byId: () => ({ id: "s1", live: true, state, prompt: null }),
    compAskOwns: () => false, askOf: () => null, qaLastLine: () => ({ html: "+3 −1", title: "+3 −1" }),
    qaChips: () => ['<button class="qa">▶ Seguí<kbd>⌥2</kbd></button>'],
    esc: (t: string) => t, clip: (t: string) => t, qs: () => el,
  };
  new Function(...Object.keys(env), RENDER_BAR + "\nrenderBar();")(...Object.values(env));
  return el.innerHTML;
}

function liftFire(a: { kind: string; text: string }, composerLive = true) {
  const calls: string[] = [];
  const say = {
    value: "", focused: false, sel: [0, 0],
    dispatchEvent() {}, focus() { this.focused = true; }, setSelectionRange(x: number, y: number) { this.sel = [x, y]; },
  };
  const env = {
    S: { active: "s1", mode: "focus" },
    byId: () => ({ id: "s1", live: true, prompt: null }),
    qaVisible: () => [{ ...a, smart: false }],
    compFocusBack: () => {}, focusSay: () => calls.push("focus"), qaAskRobert: () => calls.push("robert"),
    stageAction: (x: string) => calls.push("stage:" + x), optionBody: (o: unknown) => o,
    answer: (_id: string, b: { text: string }) => calls.push("answer:" + b.text),
    talkSend: (_s: unknown, t: string) => calls.push("talk:" + t),
    qs: () => ({ classList: { contains: () => composerLive } }), say,
  };
  const fire = new Function(...Object.keys(env), QA_FIRE + "\nreturn qaFire;")(...Object.values(env));
  return { fire, calls, say };
}

test("Focus: the bar is the chips and nothing else — no moves, no question, no last command", () => {
  for (const state of ["done", "working", "blocked", "idle"]) {
    const html = liftBar("focus", state);
    assert.match(html, /▶ Seguí/, `chips show in Focus (${state})`);
    assert.doesNotMatch(html, /data-fa=|qa-last/, `no Stop / Close / Next / Continue or diff line in Focus (${state})`);
  }
});

test("Terminal mode keeps the whole bar: last command, chips and the moves", () => {
  const html = liftBar("term", "working");
  assert.match(html, /qa-last/);
  assert.match(html, /▶ Seguí/);
  assert.match(html, /data-fa="stop"/);
  assert.match(html, /data-fa="next"/);
});

test("Focus CSS hides the bar only in Fleet; an empty bar still collapses", () => {
  assert.match(desk, /body\.mode-fleet \.sbar \{ display:none; \}/);
  assert.doesNotMatch(desk, /body\.mode-focus \.sbar \{ display:none; \}|body\.mode-fleet \.sbar, body\.mode-focus \.sbar/);
  assert.match(desk, /\.sbar:empty \{ display:none; \}/);
});

test("a tap sends through the composer's door (Talk + send-now), not straight into the pty", () => {
  const { fire, calls } = liftFire({ kind: "text", text: "Keep going until it's done." });
  fire(0, false);
  assert.deepEqual(calls, ["talk:Keep going until it's done."]);
});

test("⇧-tap puts the sentence in the composer to finish it, and sends nothing", () => {
  const { fire, calls, say } = liftFire({ kind: "text", text: "Draft the message in Slack as a DRAFT only." });
  fire(0, true);
  assert.deepEqual(calls, []);
  assert.equal(say.value, "Draft the message in Slack as a DRAFT only. ");
  assert.ok(say.focused);
  assert.deepEqual(say.sel, [say.value.length, say.value.length], "cursor at the end, ready to add who it is for");
});

test("⇧ on a chip with nothing to edit just does the chip; without a composer it sends", () => {
  const robert = liftFire({ kind: "ask-robert", text: "Have a look" });
  robert.fire(0, true);
  assert.deepEqual(robert.calls, ["robert"]);
  const kill = liftFire({ kind: "kill", text: "" });
  kill.fire(0, true);
  assert.deepEqual(kill.calls, ["stage:close"]);
  const noComposer = liftFire({ kind: "text", text: "Continue" }, false);
  noComposer.fire(0, true);
  assert.deepEqual(noComposer.calls, ["talk:Continue"]);
});

test("⌥N and ⇧⌥N both reach the chip; the chip shows its chord", () => {
  assert.match(desk, /const qaKey = \(e\) => \{ const m = \/\^Digit\(\[1-9\]\)\$\/\.exec\(e\.code \|\| ""\); return m && e\.altKey && !e\.metaKey && !e\.ctrlKey \? Number\(m\[1\]\) : null; \};/);
  assert.match(desk, /qaFire\(\(qaVisible\(\) \|\| \[\]\)\.findIndex\(\(a\) => a\.n === qk\), e\.shiftKey\)/);
  assert.match(desk, /<kbd>⌥\$\{a\.n\}<\/kbd>/);
});
