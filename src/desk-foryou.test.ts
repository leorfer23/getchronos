/**
 * "Para vos" and 🏢 Empresa on the Desk (static/desk-foryou.js, static/desk-company.js), run in a vm the
 * way src/desk-outbox.test.ts runs the draft card: what a row says and which buttons it has, what a key
 * does on a row, the optimistic act (hide → 5 s → POST, Deshacer, restore on failure), the request board's
 * grouping and the sparkline. The routes behind them are src/company-routes.test.ts; the lock's cut of
 * the list is src/desk-scope.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ctx: any = { window: {}, Promise, Set };
vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), "static/desk-foryou.js"), "utf8"), ctx);
vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), "static/desk-company.js"), "utf8"), ctx);
const F = ctx.window.ForYou;
const C = ctx.window.Company;
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

// The shape src/company/for-operator.ts answers with.
const entry = (o: Record<string, unknown> = {}) => ({
  ref: "w1:proposal:3", workspace_id: "w1", workspace: "acme", kind: "proposal",
  title: "Subir el tope de sales-owner a US$60", context: ["P-3 [budget] de sales-owner: más presupuesto", "Llegó al 100 % el día 20"],
  age: "2h", at: "2026-12-05T10:00:00Z",
  actions: [{ id: "approve", label: "Aprobar", primary: true }, { id: "reject", label: "Rechazar", primary: false }],
  link: { proposal_n: 3 }, rank: 3, ...o,
});
const stuck = entry({ ref: "w1:stuck:7", kind: "stuck", title: "seo-owner espera tu respuesta: ¿qué landing?", actions: [{ id: "answer", label: "Responder", primary: true }, { id: "cancel", label: "Cancelar", primary: false }] });
const request = entry({ ref: "w2:request:9", workspace_id: "w2", workspace: "bolt", kind: "request", title: "¿Mandamos el mail a los 40 leads?", actions: [{ id: "opt:1", label: "Sí, hoy", primary: true }, { id: "opt:0", label: "Esperar", primary: false }] });

test("the badge: 'Para vos' with the count, hot only when there is something", () => {
  assert.deepEqual(plain(F.badge({ total: 3, by_workspace: { acme: 3 } })), { n: 3, text: "Para vos · 3", hot: true });
  assert.deepEqual(plain(F.badge({ total: 0, by_workspace: {} })), { n: 0, text: "Para vos", hot: false });
  assert.equal(F.badge(null).hot, false);
});

test("a row: workspace chip, kind, one-line title, ≤2 lines of context, age, buttons with the primary first and highlighted", () => {
  const html = F.rowHtml(entry({ context: ["a", "b", "c"] }), { ws: "Acme", color: "var(--p-work)", on: true });
  assert.match(html, /class="fy-row on" data-fy="w1:proposal:3"/);
  assert.match(html, /<span class="fy-ws">Acme<\/span>/);
  assert.match(html, /Propuesta/);
  assert.match(html, /<span class="fy-age">2h<\/span>/);
  assert.match(html, /<div class="fy-ctx">a<br>b<\/div>/, "two context lines, never a third");
  const btns = [...html.matchAll(/<button class="btn( primary)?" data-fya="([^"]+)"/g)].map((m) => [m[2], !!m[1]]);
  assert.deepEqual(btns, [["approve", true], ["reject", false]]);
  assert.doesNotMatch(F.rowHtml(entry(), { chip: false }), /fy-ws/, "inside one workspace's panel the chip is noise");
  // What the daemon wrote is text, never markup.
  assert.match(F.rowHtml(entry({ title: "<img src=x onerror=alert(1)>" })), /&lt;img src=x/);
});

test("a failed act puts its reason on the row; the words box shows only for an action that needs words", () => {
  assert.match(F.rowHtml(entry(), { err: "P-3 is not proposed" }), /fy-err">No se pudo: P-3 is not proposed/);
  assert.equal(F.needsNote({ id: "answer" }), true);
  for (const id of ["approve", "reject", "opt:0", "done", "cancel", "raise:60", "seen", "ask_owner", "take"]) assert.equal(F.needsNote({ id }), false, id);
  assert.doesNotMatch(F.rowHtml(stuck), /fy-note/);
  const withNote = F.rowHtml(stuck, { note: "answer" });
  assert.match(withNote, /<form class="fy-note" data-fynote="answer"><input class="fy-note-in"/);
  assert.match(withNote, />Responder<\/button><\/form>/);
});

test("the list: rows in the daemon's order, focus on one, and the empty state", () => {
  const html = F.listHtml([entry(), request], { focus: 1, wsName: (e: any) => e.workspace.toUpperCase() });
  assert.equal((html.match(/class="fy-row on"/g) || []).length, 1);
  assert.ok(html.indexOf("w1:proposal:3") < html.indexOf("w2:request:9"));
  assert.match(html, /fy-ws">BOLT</);
  assert.match(F.listHtml([], {}), /Nada para vos 🎉/);
  assert.match(F.listHtml([], { empty: "Sin propuestas abiertas." }), /Sin propuestas abiertas\./);
});

test("keys: Enter = primary, Y/N only where approve/reject exist, 1–4 a button, J/K move, U undo, chords are not ours", () => {
  const k = (key: string, e: any, mods?: any) => plain(F.keyIntent(key, e, mods));
  assert.deepEqual(k("Enter", entry()), { t: "act", action: { id: "approve", label: "Aprobar", primary: true } });
  assert.equal(k("y", entry()).action.id, "approve");
  assert.equal(k("N", entry()).action.id, "reject");
  assert.equal(k("y", request), null, "a request has options, not approve — Y does nothing there");
  assert.equal(k("n", request), null);
  assert.equal(k("Enter", request).action.id, "opt:1", "the recommended option");
  assert.equal(k("2", request).action.id, "opt:0");
  assert.equal(k("3", request), null);
  assert.deepEqual(k("j", null), { t: "move", d: 1 });
  assert.deepEqual(k("ArrowUp", entry()), { t: "move", d: -1 });
  assert.deepEqual(k("u", null), { t: "undo" });
  assert.equal(k("Enter", null), null, "no row, nothing to press");
  assert.equal(k("Enter", entry(), { meta: true }), null);
  assert.equal(k("x", entry()), null);
  // J at the bottom stays at the bottom; the first J from nowhere lands on the first row.
  assert.equal(F.step(2, 1, 3), 2);
  assert.equal(F.step(0, -1, 3), 0);
  assert.equal(F.step(-1, 1, 3), 0);
  assert.equal(F.step(-1, -1, 3), 2);
  assert.equal(F.step(0, 1, 0), -1);
});

/** A clock the test turns by hand. */
function clock() {
  let t = 0, id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout: (fn: () => void, ms: number) => { timers.set(++id, { at: t + ms, fn }); return id; },
    clearTimeout: (i: number) => void timers.delete(i),
    advance(ms: number) { t += ms; for (const [i, x] of [...timers]) if (x.at <= t) { timers.delete(i); x.fn(); } },
    get pending() { return timers.size; },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test("acting hides the row at once and posts only after 5 s; Deshacer inside the 5 s posts nothing", async () => {
  const c = clock();
  const posts: unknown[] = [];
  const acts = F.makeActs({ ...c, post: (ref: string, a: string, note: string | null) => { posts.push([ref, a, note]); return Promise.resolve({ ok: true, counts: { total: 1 } }); } });
  const items = [entry(), request];
  acts.act(items[0], 0, items[0].actions[0], null);
  assert.deepEqual(plain(F.visible(items, acts.hidden).map((e: any) => e.ref)), ["w2:request:9"]);
  assert.equal(acts.pending().action.id, "approve");
  assert.match(F.undoHtml(acts.pending()), /Aprobar · Subir el tope.*Deshacer/);
  c.advance(4999);
  assert.equal(posts.length, 0);
  const back = acts.undo();
  assert.equal(back.entry.ref, "w1:proposal:3");
  assert.equal(acts.pending(), null);
  assert.equal(F.visible(items, acts.hidden).length, 2, "the row is back where it was");
  c.advance(10_000);
  assert.equal(posts.length, 0, "undone means never sent");
  assert.equal(acts.undo(), null);
  assert.equal(F.undoHtml(null), "");
});

test("after 5 s the act is sent once; a second act sends the waiting one at once; flush sends what waits", async () => {
  const c = clock();
  const posts: any[] = [];
  const done: string[] = [];
  const acts = F.makeActs({ ...c, post: (ref: string, a: string, note: string | null) => { posts.push([ref, a, note]); return Promise.resolve({ ok: true }); }, onDone: (p: any) => done.push(p.entry.ref) });
  acts.act(entry(), 0, entry().actions[0], null);
  c.advance(5000);
  await tick();
  assert.deepEqual(posts, [["w1:proposal:3", "approve", null]]);
  assert.deepEqual(done, ["w1:proposal:3"]);
  assert.equal(acts.hidden.size, 0, "settled: the refetch, not the hidden set, keeps it gone");
  c.advance(10_000);
  assert.equal(posts.length, 1, "never twice");

  acts.act(request, 1, request.actions[0], null);
  acts.act(stuck, 0, stuck.actions[0], "la de precios");
  assert.deepEqual(posts.slice(1), [["w2:request:9", "opt:1", null]], "the earlier one went the moment a new one came");
  assert.equal(acts.pending().entry.ref, "w1:stuck:7");
  acts.flush();
  assert.deepEqual(posts.slice(2), [["w1:stuck:7", "answer", "la de precios"]]);
  assert.equal(c.pending, 0, "no timer left behind");
});

test("a refused act brings the row back with the reason; restore never duplicates it", async () => {
  const c = clock();
  const fails: any[] = [];
  const acts = F.makeActs({ ...c, post: () => Promise.reject(new Error('{"error":"P-3 is not proposed"}')), onFail: (p: any, err: Error) => fails.push([p.entry.ref, p.index, err.message]) });
  const items = [request, entry()];
  acts.act(items[1], 1, items[1].actions[1], null);
  assert.equal(F.visible(items, acts.hidden).length, 1);
  c.advance(5000);
  await tick();
  assert.deepEqual(fails, [["w1:proposal:3", 1, '{"error":"P-3 is not proposed"}']]);
  assert.equal(F.visible(items, acts.hidden).length, 2, "the row is visible again");
  // A refetch dropped it meanwhile: it goes back at its old place, once.
  const after = F.restore([request], items[1], 1);
  assert.deepEqual(plain(after.map((e: any) => e.ref)), ["w2:request:9", "w1:proposal:3"]);
  assert.equal(F.restore(after, items[1], 0).length, 2);
  assert.deepEqual(plain(F.without(after, "w2:request:9").map((e: any) => e.ref)), ["w1:proposal:3"]);
});

test("a post that throws synchronously is a failure, not a lost row", async () => {
  const c = clock();
  let failed = 0;
  const acts = F.makeActs({ ...c, post: () => { throw new Error("offline"); }, onFail: () => failed++ });
  acts.act(entry(), 0, entry().actions[0], null);
  acts.flush();
  await tick();
  assert.equal(failed, 1);
  assert.equal(acts.hidden.size, 0);
});

// ───────────── 🏢 Empresa ─────────────

test("objective progress: share of the way from baseline to target, for down objectives too, null without a reading", () => {
  assert.equal(C.pct({ baseline: 0, target: 1000, current: 250 }), 25);
  assert.equal(C.pct({ baseline: 40, target: 20, current: 30 }), 50, "down: 40 → 20, now 30 = halfway");
  assert.equal(C.pct({ baseline: 0, target: 10, current: 15 }), 100, "clamped");
  assert.equal(C.pct({ baseline: 0, target: 10, current: -3 }), 0);
  assert.equal(C.pct({ baseline: 0, target: 10, current: null }), null);
  assert.equal(C.pct({ baseline: 5, target: 5, current: 5 }), 100);
});

test("the sparkline path: oldest left, highest value at the top, inset 1px; flat is the middle; <2 points is nothing", () => {
  assert.equal(C.sparkPath([1, 3, 2], 96, 24), "M1 23 L48 1 L95 12");
  assert.equal(C.sparkPath([5, 5], 10, 20), "M1 10 L9 10");
  assert.equal(C.sparkPath([7], 96, 24), "");
  assert.equal(C.sparkPath([], 96, 24), "");
  assert.equal(C.sparkPath([1, "x", 3], 10, 10), "M1 9 L9 1", "a value that is not a number is skipped");
  // Readings arrive newest first (GET /objectives); the card draws them oldest first.
  const html = C.objectiveHtml({ slug: "mrr", title: "MRR", unit: "US$", baseline: 0, target: 1000, current: 300, owner: "sales-owner", period_start: "2026-12-01", period_end: "2026-12-31", status: "active",
    readings: [{ value: 300 }, { value: 200 }, { value: 100 }] });
  assert.match(html, /<path d="M1 23 L48 12 L95 1"\/>/);
  assert.match(html, /300 \/ 1000 US\$/);
  assert.match(html, /width:30%/);
  assert.match(C.objectiveHtml({ slug: "x", title: "X", baseline: 0, target: 5, current: null, readings: [] }), /sin lectura/);
});

test("the request board: grouped by target seat (seats with open work first), then status, open before closed", () => {
  const it = (n: number, to: string, status: string) => ({ n, to_actor: to, from_actor: "robert", status, title: "t" + n, created_at: "2026-12-05T10:00:00Z" });
  const g = plain(C.groupItems([it(1, "seo-owner", "done"), it(2, "sales-owner", "working"), it(3, "sales-owner", "input_required"), it(4, "sales-owner", "done"), it(5, "seo-owner", "cancelled"), it(6, "ads", "submitted")]));
  assert.deepEqual(g.map((x: any) => [x.seat, x.open]), [["ads", 1], ["sales-owner", 2], ["seo-owner", 0]]);
  assert.deepEqual(g[1].statuses.map((s: any) => [s.status, s.items.map((i: any) => i.n)]), [["input_required", [3]], ["working", [2]], ["done", [4]]]);
  const html = C.boardHtml([it(2, "sales-owner", "working"), it(4, "sales-owner", "done")], Date.parse("2026-12-05T12:00:00Z"));
  assert.match(html, /<div class="co-grp"><span class="co-st st-working">En curso · 1/);
  assert.match(html, /<details class="co-grp"><summary><span class="co-st st-done">Hecho · 1/, "closed work folds away");
  assert.match(html, /data-con="2"/);
  assert.match(C.boardHtml([]), /Ningún pedido/);
});

test("a request's detail: thread of notes, Cancelar only while it is open, evidence only as http(s) links", () => {
  const item = { n: 4, title: "Landing de precios", status: "working", from_actor: "operator", to_actor: "seo-owner", created_at: "2026-12-05T10:00:00Z", body: "la de B2B", evidence: ["https://x.test/a", "javascript:alert(1)"], options: [] };
  const notes = [{ by: "operator", kind: "status", text: "submitted to seo-owner", at: "2026-12-05T10:00:00Z" }, { by: "seo-owner", kind: "comment", text: "voy", at: "2026-12-05T11:00:00Z" }];
  const html = C.itemDetailHtml(item, notes, Date.parse("2026-12-05T12:00:00Z"));
  assert.match(html, /data-cocancel="4"/);
  assert.equal((html.match(/class="co-note /g) || []).length, 2);
  assert.match(html, /href="https:\/\/x\.test\/a"/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(C.itemDetailHtml({ ...item, status: "done", result: "listo" }, []), /data-cocancel/);
});

test("seats: live dot, spend vs budget once /spend exists, a plain cap before that", () => {
  const seat = { name: "sales-owner", title: "Ventas", status: "active", live: true, budget_month_usd: 50, charter: "vender" };
  const sp = C.spendMap({ spend: [{ seat: "sales-owner", spend_usd: 45, budget_month_usd: 50 }] });
  assert.deepEqual(plain(sp), { "sales-owner": { spend: 45, budget: 50 } });
  const html = C.seatHtml(seat, sp["sales-owner"]);
  assert.match(html, /co-dot live/);
  assert.match(html, /US\$45\.00 de US\$50/);
  assert.match(html, /co-bar warn"><i style="width:90%"/);
  assert.match(C.seatHtml(seat, { spend: 60, budget: 50 }), /co-bar over"><i style="width:100%"/);
  assert.match(C.seatHtml({ ...seat, live: false }, undefined), /tope US\$50\/mes/);
  assert.match(C.seatHtml({ ...seat, budget_month_usd: null }, undefined), /sin tope/);
  assert.deepEqual(plain(C.spendMap(null)), {});
});

test("the log query and a proposal as a 'Para vos' row with the recommended button first", () => {
  assert.equal(C.logQuery({ actor: "", kind: "" }), "?limit=50");
  assert.equal(C.logQuery({ actor: "seo-owner", kind: "handoff", before: 120 }), "?limit=50&actor=seo-owner&kind=handoff&before=120");
  const p = { n: 3, kind: "budget", by: "sales-owner", title: "Más presupuesto", summary: "Subir a US$60", recommended: "reject", rationale: "", created_at: "2026-12-05T10:00:00Z" };
  const e = plain(C.proposalEntry(p, { id: "w1", slug: "acme" }));
  assert.equal(e.ref, "w1:proposal:3", "the same ref the act endpoint takes");
  assert.deepEqual(e.actions.map((a: any) => [a.id, a.primary]), [["reject", true], ["approve", false]]);
  assert.deepEqual(e.context, ["P-3 [budget] de sales-owner: Más presupuesto"]);
});

// The one rule kept as text, because the text is the rule (CLAUDE.md "Desk CSS").
test("the company CSS: theme tokens only, no animation or transition", () => {
  const css = fs.readFileSync(path.join(process.cwd(), "static/desk.html"), "utf8");
  const block = css.slice(css.indexOf("── the company: Para vos"), css.indexOf("── end company ──")).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(block.length > 500, "the company CSS block is where this test looks for it");
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, "no literal colours");
  assert.doesNotMatch(block, /\b(animation|transition)\s*:/, "no animation or transition");
});
