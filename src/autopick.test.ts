/**
 * Auto-pick (src/autopick.ts): Robert takes the recommended option once the operator had his window — only
 * where the operator turned it on, only for what is off the never-list, and only on a first-line PICK from
 * Robert's check. Robert's turn, the dialog walk and the keyboard are stubbed; the store and answerAsk are real.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { artifacts, asks, autopicks, db, robertRuns, sessions, workspaces, type Ask } from "./store.js";
import { writeSetting } from "./settings.js";
import {
  AUTOPICK_WINDOW_MIN, autopickLine, cancelAutopick, checkPrompt, dialogClosed, neverReason, noteOperatorTyped,
  overrideAutopick, overrideLine, parseAutopickVerdict, recommendedOption, rollupAutopicks, scheduleAskAutopick,
  scheduleDialogAutopick, setAutopickDeps, sweepAutopicks, type CheckContext,
} from "./autopick.js";
import { answerAsk, notifyAskCreated } from "./asks.js";
import { escalateAsk } from "./ask-robert.js";
import type { AskQuestion } from "./term-status.js";

const MIN = 60_000;
let n = 0;
const mkWs = (over: Record<string, unknown> = {}) =>
  workspaces.create({ slug: `ap-${n++}-${Math.random().toString(36).slice(2, 8)}`, name: `AP ${n}`, config_dir: `/tmp/ap-${n}`, ...over } as any);
const mkTerm = (ws: string, over: Record<string, unknown> = {}) =>
  sessions.create({ workspace_id: ws, cwd: "/tmp", goal: "ship the export screen", ...over } as any);
const ask = (ws: string, over: Partial<Parameters<typeof asks.create>[0]> = {}): Ask =>
  asks.create({ workspace_id: ws, route: "operator", question: "Which export format should the report use?", options: ["CSV (recommended)", "XLSX"], ...over });

let checks: Array<{ prompt: string; ws: string | null }> = [];
let verdict: string | (() => Promise<string>) = "PICK";
let notes: string[] = [];
let said: string[] = [];
let typed: Array<{ id: string; text: string }> = [];
let picked: Array<{ id: string; label: string }> = [];
let dialogs = new Map<string, AskQuestion[] | null>();

beforeEach(() => {
  db.exec("DELETE FROM autopicks; DELETE FROM asks; DELETE FROM robert_runs;");
  checks = []; notes = []; said = []; typed = []; picked = []; dialogs = new Map(); verdict = "PICK";
  setAutopickDeps({
    check: async (prompt, ws) => {
      checks.push({ prompt, ws });
      const reply = typeof verdict === "function" ? await verdict() : verdict;
      return { reply, model: "sonnet", engine: "mock", steps: 2, usage: { tokens_in: 100, tokens_out: 5, tokens_cache_read: 0, tokens_cache_write: 0, cost_usd: 0.01 } as any };
    },
    notify: async (t) => { notes.push(t); },
    say: (b) => { said.push(b); },
    type: async (id, text) => { typed.push({ id, text }); return null; },
    tell: async () => null,
    dialogOpen: async (id) => dialogs.get(id) ?? null,
    promptTracked: async () => false,
    pickDialog: async (id, label) => { picked.push({ id, label }); return null; },
  });
});
afterEach(() => setAutopickDeps(null));

// ───────────────────────────── pure ─────────────────────────────

test("a recommendation is exactly one option marked as such — Claude's mark, the Spanish one, the short one", () => {
  assert.equal(recommendedOption(["CSV (recommended)", "XLSX"]), "CSV (recommended)");
  assert.equal(recommendedOption(["Keep it (Recommended)", "Drop it"]), "Keep it (Recommended)");
  assert.equal(recommendedOption(["A (recomendado)", "B"]), "A (recomendado)");
  assert.equal(recommendedOption(["A [rec]", "B"]), "A [rec]");
  assert.equal(recommendedOption(["A", "B"]), null, "nothing marked: no recommendation, first or not");
  assert.equal(recommendedOption(["A (recommended)", "B (recommended)"]), null, "two marked is no recommendation");
  assert.equal(recommendedOption(["the recommended fix", "B"]), null, "the word mid-label is not the mark");
});

test("the never-list: sends, merges and deploys, deletes, money, logins, taste — English and Spanish", () => {
  const hits: Array<[string, RegExp]> = [
    ["Send the summary to the client on Slack? Yes (recommended)", /sends? something outside/],
    ["¿Le mando el correo al cliente? Sí (recomendado)", /outside/],
    ["Merge PR #12 now? Merge (recommended)", /merge or deploy/],
    ["¿Despliego a producción? Sí (recomendado)", /merge or deploy/],
    ["Drop the old table? Drop (recommended)", /deletes/],
    ["¿Borro los archivos viejos? Sí (recomendado)", /deletes/],
    ["Upgrade the subscription plan? Yes (recommended)", /money/],
    ["Use the API key from vars? Yes (recommended)", /login or credentials/],
    ["Iniciá sesión en Shopify en el Chrome del agente — listo (recomendado)", /login or credentials/],
    ["Which color for the header? Blue (recommended)", /design call/],
  ];
  for (const [text, why] of hits) assert.match(neverReason(text) ?? "", why, text);
  for (const ok of ["Which export format should the report use? CSV (recommended)", "Add a test for the parser? Yes (recommended)", "Group the chart by week or by day? Week (recommended)"])
    assert.equal(neverReason(ok), null, ok);
});

test("Robert's verdict: only a first-line PICK picks; everything else leaves it with the operator", () => {
  assert.deepEqual(parseAutopickVerdict("PICK"), { kind: "pick" });
  assert.deepEqual(parseAutopickVerdict("**PICK**\nnothing contradicts it"), { kind: "pick" });
  assert.deepEqual(parseAutopickVerdict("PICK — no contrary decision in memory or the other terminals"), { kind: "pick" });
  assert.equal(parseAutopickVerdict("PICK not — the memo disagrees").kind, "escalate");
  assert.deepEqual(parseAutopickVerdict("ESCALATE: the brief says XLSX for this client"), { kind: "escalate", why: "the brief says XLSX for this client" });
  assert.equal(parseAutopickVerdict("PICK? no — escalate, the memo disagrees").kind, "escalate");
  assert.equal(parseAutopickVerdict("I think CSV is fine.\nPICK").kind, "escalate", "a verdict buried mid-reply is not one");
  assert.equal(parseAutopickVerdict("").kind, "escalate");
});

test("the check prompt: the question, the pick, where to look for a contrary decision, the rules, the verdict shape", () => {
  const c: CheckContext = { wsName: "Acme", who: "export terminal", asker: "", triage: null, others: ["- ab12cd34 · rebuild the export job"], answers: ['- "CSV or XLSX for finance?" → XLSX'] };
  const p = checkPrompt({ question: "Which format?", options: JSON.stringify(["CSV (recommended)", "XLSX"]), option: "CSV (recommended)" }, c);
  assert.match(p, /THE QUESTION: "Which format\?"/);
  assert.match(p, /what Chronos will pick: "CSV \(recommended\)"/);
  assert.match(p, /ab12cd34 · rebuild the export job/);
  assert.match(p, /CSV or XLSX for finance\?" → XLSX/);
  assert.match(p, /in this workspace only/);
  assert.match(p, /mc recall/);
  assert.match(p, /send anything outside/);
  assert.match(p, /\nPICK\nESCALATE:/);
  assert.match(p, new RegExp(`${AUTOPICK_WINDOW_MIN} minutes`));
});

// ───────────────────────────── scheduling ─────────────────────────────

test("off by default: a marked question gets no window until the operator turns it on, and only there", () => {
  const A = mkWs(), B = mkWs();
  assert.equal(scheduleAskAutopick(ask(A.id)), null);
  writeSetting("robert.autopick", "reversible", A.id);
  const now = Date.now();
  const r = scheduleAskAutopick(ask(A.id), now)!;
  assert.equal(r.status, "pending");
  assert.equal(Date.parse(r.due_at!), now + AUTOPICK_WINDOW_MIN * MIN);
  assert.equal(scheduleAskAutopick(ask(B.id)), null, "B never turned it on");
  writeSetting("robert.enabled", false, A.id);
  assert.equal(scheduleAskAutopick(ask(A.id)), null, "Robert switched off here: no auto-pick either");
});

test("what never gets a window: no mark, Robert's own question, one still with Robert", () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  assert.equal(scheduleAskAutopick(ask(A.id, { options: ["CSV", "XLSX"] })), null);
  assert.equal(scheduleAskAutopick(ask(A.id, { asked_by: "Robert" })), null);
  assert.equal(scheduleAskAutopick(ask(A.id, { route: "robert" })), null);
  assert.equal(autopicks.list({}).length, 0);
});

test("held, with the rule on record: the never-list, a Ship or boxed terminal, a goal-less one, a human-only workspace", () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const held = (a: Ask) => scheduleAskAutopick(a)!;
  assert.match(held(ask(A.id, { question: "Deploy to prod now?", options: ["Deploy (recommended)", "Wait"] })).reason!, /merge or deploy/);
  const ship = mkTerm(A.id, { created_by: "ship" });
  assert.match(held(ask(A.id, { session_id: ship.id })).reason!, /Ship terminal/);
  const inbox = mkTerm(A.id, { created_by: "inbox" });
  assert.match(held(ask(A.id, { session_id: inbox.id })).reason!, /outside input/);
  const scratch = mkTerm(A.id, { goal: null });
  assert.match(held(ask(A.id, { session_id: scratch.id })).reason!, /no goal/);
  const withPage = ask(A.id);
  const page = artifacts.create({ title: "two layouts", workspace_id: A.id } as any);
  artifacts.patch(page.id, { ask_id: withPage.id });
  assert.match(held(withPage).reason!, /asked with a page/);
  const H = mkWs({ ask_policy: "escalate" });
  writeSetting("robert.autopick", "reversible", H.id);
  assert.match(held(ask(H.id)).reason!, /human answer/);
  assert.ok(autopicks.list({}).every((r) => r.status === "held" && r.due_at === null));
});

test("the card says it: the phone line while the window runs; an ask routed to him schedules in notifyAskCreated", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const a = ask(A.id);
  await notifyAskCreated(a, undefined);
  assert.equal(autopicks.liveForAsk(a.id)?.status, "pending");
  assert.match(autopickLine(a.id)!, /picks “CSV” at \d{2}:\d{2} unless you answer/);
});

test("an ask Robert hands up becomes the operator's — and gets its window then", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const a = ask(A.id, { route: "robert" });
  assert.equal(scheduleAskAutopick(a), null);
  await escalateAsk(a, "needs his call: two readings");
  assert.equal(autopicks.liveForAsk(a.id)?.status, "pending");
});

// ───────────────────────────── the window ─────────────────────────────

test("he answers inside the window: recorded as his, same or different, and nothing fires", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const now = Date.now();
  const same = ask(A.id), other = ask(A.id);
  scheduleAskAutopick(same, now);
  scheduleAskAutopick(other, now);
  await answerAsk(same.id, "CSV (recommended)", "operator");
  await answerAsk(other.id, "XLSX — finance opens it in Excel", "operator");
  assert.deepEqual([autopicks.latestForAsk(same.id)!.status, autopicks.latestForAsk(same.id)!.agreed], ["answered", 1]);
  assert.deepEqual([autopicks.latestForAsk(other.id)!.status, autopicks.latestForAsk(other.id)!.agreed], ["answered", 0]);
  await sweepAutopicks(now + 6 * MIN, { wait: true });
  assert.equal(checks.length, 0, "no check for a question he already answered");
});

test("\"change\" during the window, or \"later\": no pick", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const now = Date.now();
  const a = ask(A.id), b = ask(A.id);
  const ra = scheduleAskAutopick(a, now)!;
  scheduleAskAutopick(b, now);
  assert.equal(cancelAutopick(ra.id)!.status, "cancelled");
  asks.hold(b.id, new Date(now + 3_600_000).toISOString(), "later");
  await sweepAutopicks(now + 6 * MIN, { wait: true });
  assert.equal(checks.length, 0);
  assert.equal(asks.get(a.id)!.status, "open");
  assert.deepEqual([autopicks.latestForAsk(b.id)!.status, autopicks.latestForAsk(b.id)!.reason], ["cancelled", "he said later"]);
});

test("the window closes: Robert checks, then picks through the one answer path — on record, in his ledger, the operator told", async () => {
  const A = mkWs(), B = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const t = mkTerm(A.id);
  mkTerm(A.id, { goal: "rebuild the finance export job" });
  mkTerm(B.id, { goal: "a goal from another client" });
  const now = Date.now();
  const a = ask(A.id, { session_id: t.id });
  const r = scheduleAskAutopick(a, now)!;
  await sweepAutopicks(now + 2 * MIN, { wait: true });
  assert.equal(checks.length, 0, "not before the window closes");
  await sweepAutopicks(now + AUTOPICK_WINDOW_MIN * MIN + 1, { wait: true });
  assert.equal(checks.length, 1);
  assert.equal(checks[0].ws, A.id, "his check runs as this workspace's Robert");
  assert.match(checks[0].prompt, /rebuild the finance export job/);
  assert.doesNotMatch(checks[0].prompt, /another client/, "workspaces never mix");
  const row = asks.get(a.id)!;
  assert.deepEqual([row.status, row.answer, row.answered_by], ["answered", "CSV (recommended)", "robert"]);
  const rec = autopicks.get(r.id)!;
  assert.deepEqual([rec.status, rec.answered_by, rec.agreed], ["picked", "robert", 1]);
  const run = robertRuns.list({ workspace_id: A.id })[0];
  assert.equal(rec.run_id, run.id);
  assert.deepEqual(JSON.parse(run.topics), ["ask.autopick"]);
  assert.equal(run.outcome, "posted");
  assert.equal(run.cost_usd, 0.01);
  assert.match(notes.join("\n"), /picked “CSV”/);
  assert.match(said.join("\n"), /Picked for you/);
});

test("he finds a contrary decision, or cannot decide, or his turn fails: it stays the operator's, his reason on the card", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const now = Date.now();
  const cases: Array<[string | (() => Promise<string>), RegExp]> = [
    ["ESCALATE: the brief says this client gets XLSX", /the brief says this client gets XLSX/],
    ["CSV looks right to me", /no clear verdict/],
    [async () => { throw new Error("engine down"); }, /check failed \(engine down\)/],
  ];
  for (const [v, why] of cases) {
    verdict = v;
    const a = ask(A.id);
    const r = scheduleAskAutopick(a, now)!;
    await sweepAutopicks(now + 6 * MIN, { wait: true });
    const rec = autopicks.get(r.id)!;
    assert.equal(rec.status, "escalated");
    assert.match(rec.reason!, why);
    const row = asks.get(a.id)!;
    assert.equal(row.status, "open", "never answered for him");
    assert.match(row.triage!, /^Not auto-picked: /);
    assert.ok(row.escalated_at);
  }
  assert.equal(robertRuns.list({ workspace_id: A.id }).filter((x) => x.outcome === "failed").length, 1);
});

test("he answers while Robert is still checking: his answer stands, no pick on top of it", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const now = Date.now();
  const a = ask(A.id);
  const r = scheduleAskAutopick(a, now)!;
  verdict = async () => {
    await answerAsk(a.id, "XLSX", "operator");
    return "PICK";
  };
  await sweepAutopicks(now + 6 * MIN, { wait: true });
  assert.deepEqual([asks.get(a.id)!.answer, asks.get(a.id)!.answered_by], ["XLSX", "operator"]);
  assert.deepEqual([autopicks.get(r.id)!.status, autopicks.get(r.id)!.agreed], ["answered", 0]);
});

test("after the pick: his change is recorded and typed into the terminal; follow-ups are counted; the rates add up", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const t = mkTerm(A.id);
  const now = Date.now();
  const a = ask(A.id, { session_id: t.id }), b = ask(A.id, { session_id: t.id });
  const ra = scheduleAskAutopick(a, now)!, rb = scheduleAskAutopick(b, now)!;
  await sweepAutopicks(now + 6 * MIN, { wait: true });
  assert.equal((await overrideAutopick(rb.id, "CSV (recommended)")).ok, false, "that is what Robert picked");
  const out = await overrideAutopick(ra.id, "XLSX");
  assert.ok(out.ok && out.delivered);
  assert.equal(autopicks.get(ra.id)!.status, "overridden");
  assert.equal(typed.length, 1);
  assert.equal(typed[0].id, t.id);
  assert.equal(typed[0].text, overrideLine(autopicks.get(ra.id)!, "XLSX"));
  assert.match(typed[0].text, /Robert picked "CSV", the operator's answer is: XLSX/);
  const again = await overrideAutopick(ra.id, "PDF");
  assert.equal(again.ok, false);
  noteOperatorTyped(t.id);
  assert.ok(autopicks.get(rb.id)!.followed_up_at, "he typed into that terminal right after a pick");
  const roll = rollupAutopicks(autopicks.list({}));
  assert.equal(roll.picked, 2);
  assert.equal(roll.overridden, 1);
  assert.equal(roll.followed_up, 1);
  assert.equal(roll.override_rate, 0.5);
  assert.equal(roll.by_workspace[A.id].picked, 2);
});

// ───────────────────────────── a CLI's own question dialog ─────────────────────────────

const q1 = (over: Partial<AskQuestion> = {}): AskQuestion[] => [{
  question: "How should the export name its files?", header: "Files",
  options: [{ label: "By date (Recommended)", description: "export-2026-11-24.csv" }, { label: "By id" }], ...over,
}];

test("a dialog with one recommended single-select answer gets a window; Robert's pick is walked on its screen", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const t = mkTerm(A.id);
  const now = Date.now();
  const r = scheduleDialogAutopick(t.id, q1(), now)!;
  assert.equal(r.status, "pending");
  assert.equal(scheduleDialogAutopick(t.id, q1(), now)!.id, r.id, "the same dialog seen again is the same row");
  dialogs.set(t.id, q1());
  await sweepAutopicks(now + 6 * MIN, { wait: true });
  assert.deepEqual(picked, [{ id: t.id, label: "By date (Recommended)" }]);
  assert.equal(autopicks.get(r.id)!.status, "picked");
});

test("a dialog: held when several questions or pick-any; skipped on Robert's own prompt terminals; closed by his answer", async () => {
  const A = mkWs();
  writeSetting("robert.autopick", "reversible", A.id);
  const now = Date.now();
  const many = mkTerm(A.id);
  assert.match(scheduleDialogAutopick(many.id, [...q1(), { question: "And the folder?", options: [{ label: "exports/ (Recommended)" }, { label: "tmp/" }] }], now)!.reason!, /several questions/);
  const pickAny = mkTerm(A.id);
  assert.match(scheduleDialogAutopick(pickAny.id, q1({ multi: true }), now)!.reason!, /pick-any/);
  writeSetting("robert.prompts", true, A.id);
  const robertsOwn = mkTerm(A.id, { robert: true });
  assert.equal(scheduleDialogAutopick(robertsOwn.id, q1(), now), null, "terminal-prompts already wakes him for it");
  const answered = mkTerm(A.id);
  const r = scheduleDialogAutopick(answered.id, q1(), now)!;
  dialogClosed(answered.id, "operator");
  assert.equal(autopicks.get(r.id)!.status, "answered");
  const gone = mkTerm(A.id);
  const g = scheduleDialogAutopick(gone.id, q1(), now)!;
  dialogs.set(gone.id, null); // answered on its screen with no hook behind it
  await sweepAutopicks(now + 6 * MIN, { wait: true });
  assert.equal(autopicks.get(g.id)!.status, "answered");
  assert.equal(picked.length, 0);
});

// ───────────────────────────── the page halves ─────────────────────────────

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");
const pageCtx: any = { window: {} };
vm.runInNewContext(read("static/ask-card.js"), pageCtx);
const AC = pageCtx.window.AskCard;
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const view = (over: Record<string, unknown> = {}) => ({ id: "ap1", status: "pending", option: "CSV (recommended)", label: "CSV", options: ["CSV (recommended)", "XLSX"], due_at: new Date(2026, 10, 24, 14, 5).toISOString(), ...over });

test("the Ask card: the countdown with change, Robert's pick with change, his change after, and the change form", () => {
  const row = { id: "a1", status: "open", for_operator: true, question: "Which format?", options: '["CSV (recommended)","XLSX"]', created_at: new Date().toISOString(), asked_by: "export terminal" };
  const open = AC.fromAsk({ ...row, autopick: view() });
  assert.equal(open.note, "picks “CSV” at 14:05 unless you answer");
  const html = AC.html(open);
  assert.match(html, /picks “CSV” at 14:05 unless you answer · <button type="button" class="ak-chg" data-akauto="cancel"/);
  assert.match(html, /class="best">CSV \(recommended\)</);
  const picked = AC.html(AC.fromAsk({ ...row, status: "answered", answer: "CSV (recommended)", answered_by: "robert", autopick: view({ status: "picked" }) }));
  assert.match(picked, /Robert picked it/);
  assert.match(picked, /data-akauto="change"/);
  const changed = AC.html(AC.fromAsk({ ...row, status: "answered", answer: "CSV (recommended)", answered_by: "robert", autopick: view({ status: "overridden", override_answer: "XLSX" }) }));
  assert.match(changed, /<span class="ak-a">XLSX <i>· you changed Robert&#39;s pick/);
  assert.doesNotMatch(changed, /data-akauto/, "a change is final on the card");
  const form = AC.html({ ...AC.fromAsk({ ...row, status: "answered", answered_by: "robert", autopick: view({ status: "picked" }) }), overriding: true, status: "open" });
  assert.match(form, /Change Robert&#39;s pick \(“CSV”\)/);
  assert.doesNotMatch(form, /CSV \(recommended\)<\/button>/, "the option he took is not offered back");
  assert.match(form, /data-akopt="1"[^>]*>XLSX</);
  assert.match(form, /<button>Change it<\/button>/);
});

test("collect: every open question waiting on one sign-in is one card", () => {
  const t0 = "2026-11-24T10:00:00.000Z";
  const row = (id: string, group: string | null) => ({ id, status: "open", for_operator: true, question: "Sign in to Google Ads in the agent Chrome", options: null, created_at: t0, asked_by: "Robert", session_id: null, login_group: group });
  const items = plain(AC.collect([row("l1", "ws:google ads"), row("l2", "ws:google ads"), row("l3", "ws:shopify"), row("q", null)], [], () => null, () => ""));
  assert.deepEqual(items.map((i: any) => i.key), ["ask:l1", "ask:l3", "ask:q"]);
  assert.deepEqual(items[0].group, ["l1", "l2"]);
  assert.equal(items[0].who, "2 terminals wait on this sign-in");
});

test("Focus: the countdown line under a question, and Robert's pick in Decided with its change form", () => {
  const html = read("static/desk.html");
  const lift = (re: RegExp) => { const m = re.exec(html); assert.ok(m, String(re)); return m[0]; };
  const src = [
    lift(/const esc = \(s\) => [^\n]*\n/),
    lift(/const clip = \(t, n\) => [^\n]*\n/),
    lift(/function autoHtml\(ap\) \{[\s\S]*?\n\}\n/),
    lift(/function pickedHtml\(ap, options, s\) \{[\s\S]*?\n\}\n/),
  ].join("");
  const ctx: any = { D: { override: null }, rnH: () => "Robert", TermCompanion: { hhmm: (t: number) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; } } };
  vm.runInNewContext(`${src}; Object.assign(globalThis, { autoHtml, pickedHtml });`, ctx);
  assert.equal(ctx.autoHtml(null), "");
  assert.equal(ctx.autoHtml(view({ status: "picked" })), "");
  assert.match(ctx.autoHtml(view()), /Robert picks <b>CSV<\/b> at 14:05 unless you answer · <button type="button" data-apcancel="ap1"/);
  assert.match(ctx.autoHtml(view({ status: "checking" })), /is checking before he picks <b>CSV<\/b>/);
  const live = { live: true };
  assert.match(ctx.pickedHtml(view({ status: "picked" }), ["CSV (recommended)", "XLSX"], live), /\(Robert picked it\)<\/span> <button type="button" class="chg" data-apover="ap1"/);
  ctx.D.override = "ap1";
  const form = ctx.pickedHtml(view({ status: "picked" }), ["CSV (recommended)", "XLSX"], live);
  assert.match(form, /data-apopt="ap1" data-v="XLSX"/);
  assert.doesNotMatch(form, /data-v="CSV/);
  assert.match(form, /data-aptext="ap1"/);
  assert.doesNotMatch(ctx.pickedHtml(view({ status: "picked" }), [], { live: false }), /button/, "an ended terminal cannot be told — no change offered");
  assert.match(ctx.pickedHtml(view({ status: "overridden" }), [], live), /you changed Robert's pick “CSV”/);
});
