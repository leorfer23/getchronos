/**
 * Company engine PR 3 (COMPANY.md → Budgets, Proposals, Visibility): seat spend (closed workers and the
 * local month boundary included), the three 409 gates and the operator's bypass over the real API, the
 * 80/100 % notices once per seat per month, applying approved proposals (each kind, both decide paths,
 * idempotent), the digest's content and its daily tick.
 */
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const PORT = await new Promise<number>((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});
process.env.CHRONOS_PORT = String(PORT);

const { startServer } = await import("./api.js");
const { CONFIG } = await import("./config.js");
const { db, kv, workspaces, sessions, companyAgents, companyObjectives, companyItems, companyLog, companyProposals } = await import("./store.js");
const spend = await import("./company/spend.js");
const { act, setSpendSource } = await import("./company/for-operator.js");
const { buildDigest, maybeCompanyDigest, digestKvKey } = await import("./company/digest.js");
const { moveItem } = await import("./company/items.js");

const base = `http://127.0.0.1:${PORT}/api`;
let server: any;
before(() => { server = startServer(); });
after(() => { server?.close?.(); setSpendSource(null); fs.rmSync(tmp, { recursive: true, force: true }); });
// agent_name is unique among LIVE terminals across workspaces: each test's Leads end with it.
afterEach(() => { db.prepare("UPDATE sessions SET status = 'ended', agent_name = NULL WHERE status = 'live'").run(); });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc-company-budgets-"));
let k = 0;
const mkWs = (tag: string) => workspaces.create({ slug: `cb-${tag}-${Date.now()}-${k++}`, name: tag, config_dir: path.join(tmp, `cfg-${tag}-${k}`), default_dir: path.join(tmp, tag) } as any);
const json = { "content-type": "application/json" };
const admin = { ...json, "x-mc-admin": CONFIG.adminToken };
const op = { ...admin, "x-mc-operator": "1" };

async function call(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let out: any = null;
  try { out = await r.json(); } catch {}
  return { status: r.status, json: out };
}

/** An ended (frozen) or live session with a cost, created at `at`. */
function mk(ws: string, o: { seat?: string; lead?: string; cost: number; at?: Date; live?: boolean; role?: string }) {
  const s = sessions.create({ workspace_id: ws, cwd: tmp, role: o.role ?? (o.lead ? "worker" : o.seat ? "lead" : "human"), agent_name: o.seat ?? null, lead_id: o.lead ?? null } as any);
  db.prepare("UPDATE sessions SET cost_usd = ?, turns = 1, created_at = ? WHERE id = ?").run(o.cost, (o.at ?? new Date()).toISOString(), s.id);
  if (!o.live) sessions.end(s.id);
  return s.id;
}
const outboxCount = (ws: string) => (db.prepare("SELECT COUNT(*) AS c FROM robert_outbox WHERE workspace_id = ? AND source = 'company'").get(ws) as { c: number }).c;
const budgetRows = (ws: string) => companyLog.list(ws, { kind: "budget", limit: 50 }).filter((r) => r.actor === "robert");

// ───────────────────────────── spend ─────────────────────────────

test("spend: a seat's Leads (ended — the seat survives agent_name being cleared) plus ALL their workers, live and closed, in the local calendar month", () => {
  const W = mkWs("spend");
  const other = mkWs("other");
  const now = new Date(2026, 10, 15, 12, 0, 0); // 15 Nov 2026, local
  const inMonth = new Date(2026, 10, 1, 0, 30); // 1 Nov 00:30 local
  const before = new Date(2026, 9, 31, 23, 30); // 31 Oct 23:30 local — last month
  const next = new Date(2026, 11, 1, 0, 0); // 1 Dec 00:00 local — next month

  const lead = mk(W.id, { seat: "sales", cost: 3, at: inMonth });
  assert.equal(sessions.get(lead)!.agent_name, null, "agent_name is cleared on end");
  assert.equal(sessions.get(lead)!.seat, "sales", "seat is kept");
  mk(W.id, { lead, cost: 2, at: inMonth }); // closed worker
  mk(W.id, { lead, cost: 1.5, at: now, live: true }); // live worker (no transcript → frozen columns)
  mk(W.id, { lead, cost: 100, at: before }); // a worker from last month
  mk(W.id, { lead, cost: 100, at: next }); // and next month
  const oldLead = mk(W.id, { seat: "sales", cost: 50, at: before }); // a Lead of last month…
  mk(W.id, { lead: oldLead, cost: 0.5, at: inMonth }); // …whose worker started this month counts
  mk(W.id, { seat: "seo", cost: 9, at: inMonth }); // another seat
  mk(W.id, { cost: 7, at: inMonth }); // a plain terminal
  mk(other.id, { seat: "sales", cost: 11, at: inMonth }); // same seat name, other workspace

  const s = spend.computeSeatSpend(W.id, "sales", now);
  assert.equal(s.spend_usd, 7, "3 + 2 + 1.5 + 0.5");
  assert.equal(s.sessions, 4);
  assert.equal(s.live, 1);
  assert.equal(spend.computeSeatSpend(W.id, "seo", now).spend_usd, 9);
  assert.equal(spend.computeSeatSpend(other.id, "sales", now).spend_usd, 11);
  assert.equal(spend.computeSeatSpend(W.id, "sales", new Date(2026, 9, 20)).spend_usd, 150, "October: the old Lead and the early worker");
  assert.equal(spend.monthBounds(now).end.getDate(), 1);
  assert.equal(spend.localMonthKey(inMonth), "2026-11");
  assert.equal(spend.localMonthKey(before), "2026-10");
});

test("the over-budget message is COMPANY.md's, word for word", () => {
  assert.equal(
    spend.overBudgetMessage("sales", 45, 40, new Date(2026, 11, 5)),
    "seat sales is over its monthly budget (US$45 of US$40) — raise it on the Desk or wait for 2027-01-01",
  );
  assert.equal(spend.levelOf(31.9, 40), "ok");
  assert.equal(spend.levelOf(32, 40), "warn");
  assert.equal(spend.levelOf(40, 40), "over");
  assert.equal(spend.levelOf(1000, null), "ok");
});

// ───────────────────────────── gates ─────────────────────────────

test("gates: POST /sessions with an over-budget agent_name, its Lead opening a worker, and typing into its Lead are 409 — the operator's hand still types", async () => {
  const W = mkWs("gates");
  companyAgents.create(W.id, { name: "sales", budget_month_usd: 10 });
  companyAgents.create(W.id, { name: "free" }); // no budget: never refused
  const lead = sessions.create({ workspace_id: W.id, role: "lead", cwd: tmp, agent_name: "sales" } as any);
  db.prepare("UPDATE sessions SET cost_usd = 12, turns = 3 WHERE id = ?").run(lead.id);
  spend.clearSpendCache();
  const asLead = { ...json, "x-mc-lead": sessions.leadToken(lead.id)!, "x-mc-workspace-token": workspaces.get(W.id)!.token };
  const msg = /^seat sales is over its monthly budget \(US\$12 of US\$10\) — raise it on the Desk or wait for \d{4}-\d{2}-01$/;

  const open = await call("POST", "/sessions", admin, { workspace_id: W.id, cwd: tmp, agent_name: "sales", role: "lead", backend: "mock" });
  assert.equal(open.status, 409);
  assert.match(open.json.error, msg);

  const worker = await call("POST", "/sessions", asLead, { backend: "mock", goal: "slice" });
  assert.equal(worker.status, 409, JSON.stringify(worker.json));
  assert.match(worker.json.error, msg);

  // Robert / the launchers (admin, no operator hand) and the Lead's own credential: refused.
  for (const [h, body] of [[admin, { text: "wake up" }], [admin, { text: "go", by: "robert" }]] as const) {
    const r = await call("POST", `/sessions/${lead.id}/input`, h, body);
    assert.equal(r.status, 409);
    assert.match(r.json.error, msg);
  }
  // The operator: past the gate (the terminal is not live in a test, so it stops there).
  for (const [h, body] of [[op, { text: "hola" }], [admin, { text: "hola", by: "operator" }]] as const) {
    const r = await call("POST", `/sessions/${lead.id}/input`, h, body);
    assert.doesNotMatch(String(r.json?.error ?? ""), /monthly budget/);
  }
  // A seat with no budget, and an unknown name, are never refused.
  assert.equal(spend.seatBudgetRefusal(W.id, "free"), null);
  assert.equal(spend.seatBudgetRefusal(W.id, "nobody"), null);
  // Raising the budget opens the gate at once (the budget is read fresh; spend is what is cached).
  companyAgents.patch(W.id, "sales", { budget_month_usd: 100 });
  assert.equal(spend.seatBudgetRefusal(W.id, "sales"), null);
  // Nothing running was killed.
  assert.equal(sessions.get(lead.id)!.status, "live");
});

// ───────────────────────────── notices ─────────────────────────────

test("80 % and 100 % notices: one budget log row + one Robert outbox line per seat per month each, also after a restart", () => {
  const W = mkWs("notice");
  companyAgents.create(W.id, { name: "sales", budget_month_usd: 10 });
  const now = new Date();
  const lead = sessions.create({ workspace_id: W.id, role: "lead", cwd: tmp, agent_name: "sales" } as any);
  db.prepare("UPDATE sessions SET cost_usd = 8.5, turns = 1 WHERE id = ?").run(lead.id);
  spend.clearSpendCache();
  for (let i = 0; i < 3; i++) assert.equal(spend.seatBudgetRefusal(W.id, "sales", now), null);
  spend.budgetNoticesTick(now);
  assert.equal(budgetRows(W.id).length, 1);
  assert.match(budgetRows(W.id)[0].summary, /at 85 % of its monthly budget/);
  assert.equal(outboxCount(W.id), 1);

  db.prepare("UPDATE sessions SET cost_usd = 10.5 WHERE id = ?").run(lead.id);
  spend.clearSpendCache(); // a restart: the cache is gone, the markers are not
  for (let i = 0; i < 3; i++) assert.ok(spend.seatBudgetRefusal(W.id, "sales", now));
  spend.budgetNoticesTick(now);
  assert.equal(budgetRows(W.id).length, 2);
  assert.match(budgetRows(W.id)[0].summary, /over its monthly budget/);
  assert.equal(outboxCount(W.id), 2);

  // Next month is a new month: the seat may be told again.
  const seat = companyAgents.get(W.id, "sales")!;
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 3, 10);
  assert.equal(spend.noteBudget(W.id, seat, 12, "over", nextMonth), true);
  assert.equal(spend.noteBudget(W.id, seat, 12, "over", nextMonth), false);
  // Jumping straight to 100 % claims the 80 % marker too: no late 80 % line after a raise.
  assert.equal(spend.noteBudget(W.id, seat, 9, "warn", nextMonth), false);
  assert.equal(budgetRows(W.id).length, 3);
});

test("Para vos gets the real spend: a seat at 100 % is a budget entry without any test hook", () => {
  setSpendSource(null);
  const W = mkWs("paravos");
  companyAgents.create(W.id, { name: "sales", budget_month_usd: 5 });
  mk(W.id, { seat: "sales", cost: 6 });
  spend.clearSpendCache();
  const d = buildDigest(workspaces.get(W.id)!, 1);
  assert.equal(d.para_vos[0]?.kind, "budget");
  assert.equal(d.para_vos[0]?.ref, `${W.id}:budget:sales`);
});

// ───────────────────────────── proposals apply ─────────────────────────────

test("approve applies: budget / objective / charter (structured) by the daemon at once; deciding again is a no-op", async () => {
  const W = mkWs("apply");
  companyAgents.create(W.id, { name: "sales", budget_month_usd: 40 });
  companyObjectives.create(W.id, { slug: "mrr", title: "MRR", target: 1000, period_start: "2026-12-01", period_end: "2026-12-31", owner: "sales" });
  const lead = sessions.create({ workspace_id: W.id, role: "lead", cwd: tmp, agent_name: "sales" } as any);
  const asLead = { ...json, "x-mc-lead": sessions.leadToken(lead.id)! };
  const cw = `/company/${W.id}`;
  const propose = async (body: unknown) => {
    const r = await call("POST", `${cw}/proposals`, asLead, body);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.proposal.n as number;
  };
  const pb = await propose({ kind: "budget", title: "More budget", summary: "60 — outreach doubled", change: { seat: "sales", budget_month_usd: 60 } });
  const po = await propose({ kind: "objective", title: "Higher MRR", summary: "1500 — two partners signed", change: { slug: "mrr", target: 1500 } });
  const pc = await propose({ kind: "charter", title: "Charter", summary: "add never-spam", change: { seat: "sales", charter: "Sell. Never spam." } });

  for (const n of [pb, po, pc]) {
    const d = await call("POST", `${cw}/proposals/${n}/decide`, op, { decision: "approve" });
    assert.equal(d.status, 200, JSON.stringify(d.json));
    assert.equal(d.json.applied.mode, "daemon");
    assert.equal(d.json.proposal.status, "applied");
    assert.equal(d.json.proposal.applied_by, "daemon");
  }
  assert.equal(companyAgents.get(W.id, "sales")!.budget_month_usd, 60);
  assert.equal(companyObjectives.get(W.id, "mrr")!.target, 1500);
  assert.equal(companyAgents.get(W.id, "sales")!.charter, "Sell. Never spam.");
  const applied = () => companyLog.list(W.id, { actor: "daemon", limit: 50 }).length;
  assert.equal(applied(), 3);

  const again = await call("POST", `${cw}/proposals/${pb}/decide`, op, { decision: "approve" });
  assert.equal(again.status, 200);
  assert.equal(again.json.already, true);
  assert.equal(applied(), 3, "never applied twice");
  assert.equal(companyAgents.get(W.id, "sales")!.budget_month_usd, 60);
});

test("other kinds become an 'apply P-n' request to the proposer; closing it done marks the proposal applied — same through the operator's one-tap act", async () => {
  const W = mkWs("applyreq");
  companyAgents.create(W.id, { name: "seo" });
  const lead = sessions.create({ workspace_id: W.id, role: "lead", cwd: tmp, agent_name: "seo" } as any);
  const asLead = { ...json, "x-mc-lead": sessions.leadToken(lead.id)! };
  const cw = `/company/${W.id}`;
  const h = await call("POST", `${cw}/proposals`, asLead, { kind: "handbook", title: "Handbook: link policy", summary: "never buy links", change: "Add a 'never buy links' line" });
  const n = h.json.proposal.n;
  // handbook is robert's by default.
  const d = await call("POST", `${cw}/proposals/${n}/decide`, admin, { decision: "approve" });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  assert.equal(d.json.applied.mode, "request");
  const item = companyItems.get(W.id, d.json.applied.item_n)!;
  assert.equal(item.to_actor, "seo");
  assert.equal(item.from_actor, "robert");
  assert.match(item.title, new RegExp(`^apply P-${n}: `));
  assert.equal(companyProposals.get(W.id, n)!.status, "approved");

  // Deciding again does not open a second request.
  const d2 = await call("POST", `${cw}/proposals/${n}/decide`, admin, { decision: "approve" });
  assert.equal(d2.json.applied.item_n, item.n);
  assert.equal(d2.json.applied.already, true);

  // The seat closes it: P-n is applied, by the seat.
  const done = await call("POST", `${cw}/items/${item.n}/done`, asLead, { text: "added to the handbook" });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  const p = companyProposals.get(W.id, n)!;
  assert.equal(p.status, "applied");
  assert.equal(p.applied_by, "seo");

  // A charter proposal with free text, approved through the operator's act: also a request.
  const c = await call("POST", `${cw}/proposals`, asLead, { kind: "charter", title: "Broaden scope", summary: "also own the blog", change: "own the blog too" });
  const r = act(`${W.id}:proposal:${c.json.proposal.n}`, "approve");
  assert.deepEqual(r, { ok: true, already: false, ref: `${W.id}:proposal:${c.json.proposal.n}` });
  const req = companyItems.list(W.id, { to: "seo", status: ["submitted"] }).find((i) => i.title.startsWith(`apply P-${c.json.proposal.n}:`));
  assert.ok(req, "the act path applies through the same function");
  assert.equal(req!.from_actor, "operator");
  // Failing it leaves the proposal approved.
  const failed = moveItem({ actor: "seo", kind: "lead", ws: W.id, session_id: lead.id, lead_id: lead.id, readOnly: false }, W.id, req!.n, "fail", { text: "out of scope" });
  assert.ok(failed.ok);
  assert.equal(companyProposals.get(W.id, c.json.proposal.n)!.status, "approved");
  // Acting again: already, no second request.
  assert.equal((act(`${W.id}:proposal:${c.json.proposal.n}`, "approve") as any).already, true);
  assert.equal(companyItems.list(W.id, { status: ["submitted", "working", "input_required", "done", "failed", "cancelled"], limit: 200 }).filter((i) => i.title.startsWith(`apply P-${c.json.proposal.n}:`)).length, 1);
});

test("company.approvers moves who decides a kind", async () => {
  const W = mkWs("approvers");
  companyAgents.create(W.id, { name: "seo" });
  const lead = sessions.create({ workspace_id: W.id, role: "lead", cwd: tmp, agent_name: "seo" } as any);
  const asLead = { ...json, "x-mc-lead": sessions.leadToken(lead.id)! };
  const { writeSetting } = await import("./settings.js");
  writeSetting("company.approvers", '{"handbook":"operator"}', W.id);
  const h = await call("POST", `/company/${W.id}/proposals`, asLead, { kind: "handbook", title: "x", summary: "y" });
  const r = await call("POST", `/company/${W.id}/proposals/${h.json.proposal.n}/decide`, admin, { decision: "approve" });
  assert.equal(r.status, 403, "robert no longer decides handbook here");
  assert.match(r.json.error, /decided by the operator/);
  assert.throws(() => writeSetting("company.approvers", '{"handbook":"ceo"}', W.id), /operator or robert/);
});

// ───────────────────────────── digest ─────────────────────────────

test("digest: Para vos first, then KPI deltas, requests (opened/closed/stale), hand-offs, learnings, proposals, spend — on fixture data", async () => {
  setSpendSource(null);
  const W = mkWs("digest");
  const w = workspaces.get(W.id)!;
  const now = new Date();
  const iso = (msAgo: number) => new Date(now.getTime() - msAgo).toISOString();
  const H = 3600_000;
  companyAgents.create(W.id, { name: "sales", budget_month_usd: 40 });
  companyAgents.create(W.id, { name: "seo" });
  const o = companyObjectives.create(W.id, { slug: "mrr", title: "MRR", unit: "usd", baseline: 0, target: 1000, period_start: "2020-01-01", period_end: "2099-12-31", owner: "sales" });
  db.prepare("INSERT INTO company_kpi_readings (workspace_id,objective_id,value,source,note,by,at) VALUES (?,?,?,?,?,?,?)").run(W.id, o.id, 400, "", "", "sales", iso(30 * H));
  companyObjectives.patch(W.id, "mrr", { current: 520 });
  mk(W.id, { seat: "sales", cost: 10 });
  spend.clearSpendCache();

  const lead = sessions.create({ workspace_id: W.id, role: "lead", cwd: tmp, agent_name: "sales" } as any);
  const asLead = { ...json, "x-mc-lead": sessions.leadToken(lead.id)! };
  const cw = `/company/${W.id}`;
  const mkItem = async (body: unknown) => (await call("POST", `${cw}/items`, asLead, body)).json.item;
  const ask = await mkItem({ to: "operator", title: "Price for Pro", ask: "¿Qué precio para Pro?", options: ["US$40", "US$50"], recommended: "US$50" });
  const r2 = await mkItem({ to: "seo", title: "Landing copy" });
  const r3 = await mkItem({ to: "seo", title: "Old audit" });
  const r4 = await mkItem({ to: "seo", title: "Keyword list" });
  // R-r2 working for 3 days (stale), R-r3 closed today, R-r4 created 2 days ago (outside the 1-day window).
  db.prepare("UPDATE company_items SET status = 'working', updated_at = ? WHERE workspace_id = ? AND n = ?").run(iso(72 * H), W.id, r2.n);
  db.prepare("UPDATE company_items SET status = 'done', result = 'ok', closed_at = ? WHERE workspace_id = ? AND n = ?").run(iso(2 * H), W.id, r3.n);
  db.prepare("UPDATE company_items SET created_at = ? WHERE workspace_id = ? AND n = ?").run(iso(48 * H), W.id, r4.n);
  await call("POST", `${cw}/log`, asLead, { kind: "handoff", summary: "Day one", learned: ["Short emails convert better"] });
  await call("POST", `${cw}/proposals`, asLead, { kind: "budget", title: "More", summary: "60 — doubled outreach", change: { seat: "sales", budget_month_usd: 60 } });

  const d = buildDigest(w, 1, now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const st = (x: Date) => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())} ${pad(x.getHours())}:${pad(x.getMinutes())}`;
  const month = spend.monthBounds(now);
  assert.deepEqual(d.lines, [
    `🏢 ${w.slug} — company day (${st(new Date(now.getTime() - 86_400_000))} → ${st(now)})`,
    "Para vos (2):",
    `  · request · ¿Qué precio para Pro? (0m) — [US$50] · US$40`,
    `  · proposal · 60 — doubled outreach (0m) — [Aprobar] · Rechazar`,
    "KPIs:",
    "  · mrr: 520/1000 usd (+120 vs 1 day ago) · sales",
    `Requests: 3 opened · 1 closed (1 done, 0 failed, 0 cancelled) · 1 stale`,
    `  · R-${r2.n} sales → seo: Landing copy (working 3d)`,
    "Hand-offs: sales 1",
    "Learnings: 1",
    "  · sales: Short emails convert better",
    "Proposals waiting: 1",
    "  · P-1 [budget] by sales → operator: 60 — doubled outreach",
    `Spend ${month.key} (resets ${spend.spendReport(W.id, now).resets}): US$10`,
    "  · sales: US$10 of US$40 (25 %) · 2 terminal(s), 1 live", // the ended one with US$10 and the live Lead
    "  · seo: US$0 (no budget) · 0 terminal(s)",
  ]);
  assert.equal(d.text, d.lines.join("\n"));
  assert.equal(ask.to_actor, "operator");

  // The route: anyone in the workspace; days is 1 or 7.
  const tok = { ...json, "x-mc-workspace-token": workspaces.get(W.id)!.token };
  assert.equal((await call("GET", `${cw}/digest?days=7`, asLead)).json.days, 7);
  assert.equal((await call("GET", `${cw}/digest?days=3`, asLead)).status, 400);
  assert.equal((await call("GET", `/company/${mkWs("x").id}/digest`, asLead)).status, 404);
  const sp = await call("GET", `${cw}/spend`, tok);
  assert.equal(sp.status, 200);
  assert.equal(sp.json.seats.find((s: any) => s.seat === "sales").spend_usd, 10);
});

test("digest tick: from 08:00 local, once per day per enabled workspace (durable marker), the week's on Mondays", () => {
  const W = mkWs("tick");
  const w = workspaces.get(W.id)!;
  const said: { body: string; episode?: string | null }[] = [];
  const deps = { say: ((m: any) => { said.push(m); return "delivered"; }) as any, list: () => [w], enabled: (id: string) => id === W.id };
  const tue7 = new Date(2026, 11, 8, 7, 59); // Tuesday 8 Dec, 07:59
  const tue9 = new Date(2026, 11, 8, 9, 5);
  assert.deepEqual(maybeCompanyDigest(tue7, deps), [], "not before 08:00");
  assert.deepEqual(maybeCompanyDigest(tue9, deps), [W.id]);
  assert.deepEqual(maybeCompanyDigest(new Date(2026, 11, 8, 18), deps), [], "once a day");
  assert.equal(kv.get(digestKvKey(W.id)), "2026-12-08", "the marker is in kv — a restart reads it back");
  assert.equal(said.length, 1);
  assert.match(said[0].body, /company day/);
  assert.equal(said[0].episode, "company-digest:2026-12-08");
  const rows = companyLog.list(W.id, { kind: "system", limit: 10 });
  assert.equal(rows.length, 1);
  assert.match(rows[0].summary, /^daily digest 2026-12-08/);
  // Monday: the 7-day one.
  assert.deepEqual(maybeCompanyDigest(new Date(2026, 11, 14, 8, 0), deps), [W.id]);
  assert.match(said[1].body, /company week/);
  // Off → nothing.
  assert.deepEqual(maybeCompanyDigest(new Date(2026, 11, 15, 9), { ...deps, enabled: () => false }), []);
});
