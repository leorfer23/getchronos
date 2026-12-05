/**
 * `/api/company/:ws/*` and `/api/company/for-operator` over real HTTP with the real store and authz
 * (company-routes.ts, company/for-operator-routes.ts). What is under test is WHO: the actor comes
 * from the credential (a Lead's worker acts as the Lead's seat), another workspace is a 404, the
 * operator's cross-workspace list is his hand only, and his one-tap act never applies twice.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";

const { CONFIG } = await import("./config.js");
const { workspaces, sessions, companyAgents, companyObjectives, companyItems, companyLog, companyProposals, notes } = await import("./store.js");
const { robertToken } = await import("./authz.js");
const { mountCompanyRoutes } = await import("./company-routes.js");
const { mountForOperatorRoutes } = await import("./company/for-operator-routes.js");
const { setSpendSource, budgetActions, offTrack } = await import("./company/for-operator.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc-company-routes-"));
const t0 = Date.now();
const A = workspaces.create({ slug: `coa-${t0}`, name: "Acme", config_dir: path.join(tmp, "cfg-a"), default_dir: path.join(tmp, "a") } as any);
const B = workspaces.create({ slug: `cob-${t0}`, name: "Initech", config_dir: path.join(tmp, "cfg-b"), default_dir: path.join(tmp, "b") } as any);
for (const ws of [A, B]) for (const name of ["sales", "seo"]) companyAgents.create(ws.id, { name, budget_month_usd: 40 });

const app = express();
app.use(express.json());
const api = express.Router();
mountForOperatorRoutes(api);
mountCompanyRoutes(api);
app.use("/api", api);
const server = http.createServer(app);
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => { server.close(); setSpendSource(null); fs.rmSync(tmp, { recursive: true, force: true }); });

const json = { "content-type": "application/json" };
const admin = { ...json, "x-mc-admin": CONFIG.adminToken };
const op = { ...admin, "x-mc-operator": "1" };
const tokA = { ...json, "x-mc-workspace-token": workspaces.get(A.id)!.token };
const tokB = { ...json, "x-mc-workspace-token": workspaces.get(B.id)!.token };
const robertA = { ...json, "x-mc-admin": robertToken(A.id, "rw", "operator") };
const leadA = sessions.create({ workspace_id: A.id, role: "lead", cwd: tmp, agent_name: "sales" } as any);
const asLeadA = { ...json, "x-mc-lead": sessions.leadToken(leadA.id)! };
const workerA = sessions.create({ workspace_id: A.id, role: "worker", cwd: tmp, lead_id: leadA.id } as any);
const asWorkerA = { ...tokA, "x-mc-session": workerA.id };
const plainA = sessions.create({ workspace_id: A.id, cwd: tmp } as any);
const asPlainA = { ...tokA, "x-mc-session": plainA.id };
const leadB = sessions.create({ workspace_id: B.id, role: "lead", cwd: tmp, agent_name: "seo" } as any);
const asLeadB = { ...json, "x-mc-lead": sessions.leadToken(leadB.id)! };

async function call(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let out: any = null;
  try { out = await r.json(); } catch {}
  return { status: r.status, json: out };
}
const ca = `/company/${A.id}`;

test("another workspace's company is a 404 for its token and its Lead; its own token gets through; no token is 401", async () => {
  for (const h of [tokB, asLeadB]) {
    assert.equal((await call("GET", `${ca}/summary`, h)).status, 404);
    assert.equal((await call("POST", `${ca}/items`, h, { to: "seo", title: "x" })).status, 404);
  }
  assert.equal((await call("GET", `/company/${B.id}/summary`, robertA)).status, 404, "a project Robert is walled into his workspace");
  assert.equal((await call("GET", `${ca}/summary`, json)).status, 401);
  assert.equal((await call("GET", `${ca}/summary`, { ...json, "x-mc-lead": "nope" })).status, 401);
  const ok = await call("GET", `/company/${A.slug}/summary`, tokA);
  assert.equal(ok.status, 200, "the slug works as well as the id");
  assert.ok(Array.isArray(ok.json.lines));
});

test("a worker of a seated Lead acts as the Lead's seat (with its own session on the trail); a plain terminal is session:<id8>", async () => {
  const made = await call("POST", `${ca}/items`, asWorkerA, { to: "seo", title: "Worker asks for SEO copy" });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(made.json.item.from_actor, "sales");
  assert.equal(made.json.item.created_by_session, workerA.id);
  assert.match(made.json.lines[0], /^R-\d+ sales → seo/);
  // An item addressed to the seat can be moved by the Lead's worker.
  const toSales = await call("POST", `${ca}/items`, admin, { to: "sales", title: "Robert asks sales" });
  assert.equal(toSales.status, 201);
  const claim = await call("POST", `${ca}/items/${toSales.json.item.n}/claim`, asWorkerA, {});
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  assert.equal(claim.json.item.claimed_session, workerA.id);
  // …and by the Lead itself, with its own credential.
  const need = await call("POST", `${ca}/items/${toSales.json.item.n}/need`, asLeadA, { text: "which region?" });
  assert.equal(need.status, 200);
  // A plain terminal may request but is never a target, and may not move the seat's work.
  const plain = await call("POST", `${ca}/items`, asPlainA, { to: "seo", title: "Plain terminal asks" });
  assert.equal(plain.json.item.from_actor, `session:${plainA.id.slice(0, 8)}`);
  assert.equal((await call("POST", `${ca}/items/${toSales.json.item.n}/fail`, asPlainA, { text: "x" })).status, 403);
  assert.equal((await call("POST", `${ca}/items`, asLeadA, { to: `session:${plainA.id.slice(0, 8)}`, title: "y" })).status, 400);
  // A workspace token that does not say which terminal it is may read, not write.
  assert.equal((await call("GET", `${ca}/items?status=all`, tokA)).status, 200);
  assert.equal((await call("POST", `${ca}/items`, tokA, { to: "seo", title: "who am I" })).status, 403);
  // Naming another workspace's terminal is refused.
  assert.equal((await call("POST", `${ca}/items`, { ...tokA, "x-mc-session": leadB.id }, { to: "seo", title: "z" })).status, 403);
});

test("seats and objectives: written by the operator or robert only; zod refuses bad bodies after the actor check", async () => {
  assert.equal((await call("POST", `${ca}/agents`, asLeadA, { name: "ops" })).status, 403);
  assert.equal((await call("POST", `${ca}/agents`, tokB, { name: "ops" })).status, 404);
  assert.equal((await call("POST", `${ca}/agents`, robertA, { name: "robert" })).status, 400);
  const made = await call("POST", `${ca}/agents`, robertA, { name: "ops", title: "Ops", charter: "Keep it up" });
  assert.equal(made.status, 201);
  assert.equal((await call("POST", `${ca}/agents`, robertA, { name: "ops" })).status, 409);
  assert.equal((await call("PATCH", `${ca}/agents/ops`, op, { status: "paused" })).json.agent.status, "paused");
  const obj = await call("POST", `${ca}/objectives`, admin, { slug: "mrr", title: "MRR", target: 1000, unit: "USD", period_start: "2026-12-01", period_end: "2026-12-31", owner: "sales" });
  assert.equal(obj.status, 201);
  assert.equal((await call("PATCH", `${ca}/objectives/mrr`, asLeadA, { target: 5 })).status, 403);
  // Readings: owner seat (through its worker), robert, operator — nobody else.
  assert.equal((await call("POST", `${ca}/objectives/mrr/readings`, asWorkerA, { value: 120, source: "https://stripe.test" })).status, 201);
  assert.equal((await call("POST", `${ca}/objectives/mrr/readings`, asPlainA, { value: 999 })).status, 403);
  assert.equal(companyObjectives.get(A.id, "mrr")!.current, 120);
  const kpi = await call("GET", `${ca}/objectives`, tokA);
  assert.match(kpi.json.lines.join("\n"), /mrr: 120\/1000 USD/);
});

test("POST /log handoff writes its derived rows: decisions, KPI readings, learnings (+ the learnings inbox)", async () => {
  if (!companyObjectives.get(A.id, "leads")) companyObjectives.create(A.id, { slug: "leads", title: "Leads", target: 50, period_start: "2026-12-01", period_end: "2026-12-31", owner: "sales" });
  if (!companyObjectives.get(A.id, "clicks")) companyObjectives.create(A.id, { slug: "clicks", title: "Clicks", target: 50, period_start: "2026-12-01", period_end: "2026-12-31", owner: "seo" });
  const before = companyLog.list(A.id, { actor: "sales", limit: 200 }).length;
  const refused = await call("POST", `${ca}/log`, asLeadA, { kind: "handoff", summary: "x", kpis: { clicks: 3 } });
  assert.equal(refused.status, 403, "not the owner of clicks");
  assert.equal(before, companyLog.list(A.id, { actor: "sales", limit: 200 }).length, "a refused hand-off writes nothing");
  const r = await call("POST", `${ca}/log`, asWorkerA, {
    kind: "handoff",
    summary: "Sent 12 outreach mails",
    next: ["follow up Monday"],
    blocked: ["no pricing page"],
    decisions: ["Target agencies first"],
    learned: ["Agencies answer faster on LinkedIn than by mail"],
    kpis: { leads: 7 },
    refs: ["https://crm.test/list"],
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.deepEqual(r.json.derived, { decisions: 1, kpis: 1, learnings: 1 });
  assert.equal(r.json.log.session_id, workerA.id);
  assert.deepEqual(r.json.log.body.next, ["follow up Monday"]);
  const kinds = companyLog.list(A.id, { actor: "sales", limit: 10 }).map((x) => x.kind);
  for (const k of ["handoff", "decision", "kpi", "learning"]) assert.ok(kinds.includes(k as any), k);
  assert.equal(companyObjectives.get(A.id, "leads")!.current, 7);
  const memo = notes.bySlug(A.id, "session-learnings");
  assert.ok(memo && /LinkedIn/.test(memo.body), "the learning reached the existing learnings inbox");
  assert.equal(companyLog.handoffSince(workerA.id, new Date(Date.now() - 3600_000).toISOString()), true);
  assert.equal((await call("POST", `${ca}/log`, asLeadA, { kind: "kpi", summary: "x" })).status, 400, "only handoff|decision|learning are posted");
});

test("proposals: pre-chewed on create; decided by the approver for the kind; deciding twice is `already`", async () => {
  assert.equal((await call("POST", `${ca}/proposals`, asLeadA, { kind: "process", title: "Weekly sync" })).status, 400, "summary required");
  const noAmount = await call("POST", `${ca}/proposals`, asLeadA, { kind: "budget", title: "More budget", summary: "Raise sales — more outreach" });
  assert.equal(noAmount.status, 400);
  assert.match(noAmount.json.error, /concrete new amount/);
  const budget = await call("POST", `${ca}/proposals`, asLeadA, { kind: "budget", title: "More budget", summary: "Raise sales to 80 — outreach doubled", change: { seat: "sales", budget_month_usd: 80 } });
  assert.equal(budget.status, 201);
  const proc = await call("POST", `${ca}/proposals`, asWorkerA, { kind: "process", title: "Weekly sync", summary: "Weekly sync — fewer stale requests", recommended: "reject" });
  assert.equal(proc.status, 201);
  // budget → the operator; process → robert. A Lead decides neither.
  assert.equal((await call("POST", `${ca}/proposals/${budget.json.proposal.n}/decide`, asLeadA, { decision: "approve" })).status, 403);
  assert.equal((await call("POST", `${ca}/proposals/${budget.json.proposal.n}/decide`, robertA, { decision: "approve" })).status, 403);
  const robertOk = await call("POST", `${ca}/proposals/${proc.json.proposal.n}/decide`, robertA, { decision: "reject", note: "not now" });
  assert.equal(robertOk.status, 200);
  assert.equal(robertOk.json.proposal.status, "rejected");
  const again = await call("POST", `${ca}/proposals/${proc.json.proposal.n}/decide`, robertA, { decision: "reject" });
  assert.equal(again.json.already, true);
  assert.equal((await call("POST", `${ca}/proposals/${proc.json.proposal.n}/decide`, robertA, { decision: "approve" })).status, 409);
  // Withdraw: the author only.
  const w = await call("POST", `${ca}/proposals`, asLeadA, { kind: "prompt", title: "Shorter prompt", summary: "Trim the persona — faster turns" });
  assert.equal((await call("POST", `${ca}/proposals/${w.json.proposal.n}/withdraw`, robertA, {})).status, 403);
  assert.equal((await call("POST", `${ca}/proposals/${w.json.proposal.n}/withdraw`, asWorkerA, {})).json.proposal.status, "withdrawn");
});

test("for-operator: his hand only — a Lead, a workspace token, Robert and admin without x-mc-operator are 403", async () => {
  for (const h of [asLeadA, tokA, robertA, admin, { ...op, "x-mc-session": workerA.id }]) {
    assert.equal((await call("GET", "/company/for-operator", h)).status, 403);
    assert.equal((await call("POST", "/company/for-operator/act", h, { ref: `${A.id}:proposal:1`, action: "approve" })).status, 403);
  }
  assert.equal((await call("GET", "/company/for-operator?counts=1", op)).status, 200);
});

test("for-operator: entries from two workspaces, each with buttons; acting is idempotent and works across workspaces", async () => {
  // A: a pre-chewed request to the operator. B: a charter proposal (approver: operator).
  const req = await call("POST", `${ca}/items`, asLeadA, { to: "operator", title: "Pricing for Pro", ask: "¿Qué precio para Pro?", options: ["US$40", "US$50"], recommended: "US$50" });
  assert.equal(req.status, 201, JSON.stringify(req.json));
  const missing = await call("POST", `${ca}/items`, asLeadA, { to: "operator", title: "Anything" });
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /pre-chewed/);
  const prop = await call("POST", `/company/${B.id}/proposals`, asLeadB, { kind: "charter", title: "SEO charter", summary: "Add 'never buy links' — protects the domain" });
  assert.equal(prop.status, 201);
  // A budget at 100 %: the daemon computes the buttons.
  setSpendSource((ws, seat) => (ws === B.id && seat === "sales" ? 45 : null));

  const list = await call("GET", "/company/for-operator", op);
  assert.equal(list.status, 200);
  const items = list.json.items as any[];
  const reqE = items.find((e) => e.ref === `${A.id}:request:${req.json.item.n}`);
  const propE = items.find((e) => e.ref === `${B.id}:proposal:${prop.json.proposal.n}`);
  const budE = items.find((e) => e.ref === `${B.id}:budget:sales`);
  assert.ok(reqE && propE && budE, JSON.stringify(items.map((e) => e.ref)));
  assert.equal(items[0].kind, "budget", "an over-budget seat is the most urgent");
  for (const e of items) {
    assert.ok(e.actions.length >= 1, `${e.ref} has a button`);
    assert.equal(e.actions[0].primary, true);
    assert.ok(e.context.length <= 2);
  }
  assert.equal(reqE.actions[0].label, "US$50", "the recommended option is first and primary");
  assert.deepEqual(budE.actions.map((a: any) => a.label), ["Subir a US$60", "Subir a US$80", "Pausar el puesto", "Esperar al mes que viene"]);
  assert.ok(list.json.counts.by_workspace[A.slug] >= 1 && list.json.counts.by_workspace[B.slug] >= 1);
  const counts = await call("GET", "/company/for-operator?counts=1", op);
  assert.deepEqual(Object.keys(counts.json), ["counts"]);

  // Act on B's proposal (another workspace — the operator sees them all), twice.
  const a1 = await call("POST", "/company/for-operator/act", op, { ref: propE.ref, action: "approve", note: "sí" });
  assert.equal(a1.status, 200);
  assert.equal(a1.json.already, false);
  const a2 = await call("POST", "/company/for-operator/act", op, { ref: propE.ref, action: "approve" });
  assert.equal(a2.json.already, true);
  assert.equal(companyProposals.get(B.id, prop.json.proposal.n)!.status, "approved");
  assert.equal(companyLog.list(B.id, { kind: "proposal", actor: "operator" }).length, 1, "one decision row, not two");

  // Pick an option on A's request, twice: one note, one answer.
  const p1 = await call("POST", "/company/for-operator/act", op, { ref: reqE.ref, action: reqE.actions[0].id });
  assert.equal(p1.json.already, false);
  const p2 = await call("POST", "/company/for-operator/act", op, { ref: reqE.ref, action: reqE.actions[1].id });
  assert.equal(p2.json.already, true);
  const item = companyItems.get(A.id, req.json.item.n)!;
  assert.equal(item.result, "picked: US$50");
  assert.equal(companyItems.notes(item.id).filter((n) => n.kind === "comment").length, 1);
  const after = await call("GET", "/company/for-operator", op);
  assert.ok(!after.json.items.some((e: any) => e.ref === reqE.ref), "an answered request leaves his list");

  // Raise the budget, twice: applied once.
  const b1 = await call("POST", "/company/for-operator/act", op, { ref: budE.ref, action: budE.actions[0].id });
  assert.equal(b1.json.already, false);
  assert.equal((await call("POST", "/company/for-operator/act", op, { ref: budE.ref, action: budE.actions[0].id })).json.already, true);
  assert.equal(companyAgents.get(B.id, "sales")!.budget_month_usd, 60);
  assert.equal(companyLog.list(B.id, { kind: "budget", actor: "operator" }).length, 1);
  assert.ok(typeof b1.json.counts.total === "number", "the counts come back so the row drops without a refetch");
});

test("budget buttons: ×1.5 and ×2 rounded to 10; ≥100 % adds pause + wait, ≥80 % only seen", () => {
  assert.deepEqual(budgetActions(40, true).map((a) => a.id), ["raise:60", "raise:80", "pause", "wait"]);
  assert.deepEqual(budgetActions(33, true).map((a) => a.id).slice(0, 2), ["raise:50", "raise:70"]);
  assert.deepEqual(budgetActions(5, false).map((a) => a.id), ["raise:10", "raise:10", "seen"]);
  assert.equal(budgetActions(40, true).filter((a) => a.primary).length, 1);
});

test("off-track: >20 % behind a straight line from baseline to target, for up and down objectives", () => {
  const mid = new Date("2026-12-16T12:00:00Z"); // ~half of December
  const up = { baseline: 0, target: 100, period_start: "2026-12-01", period_end: "2026-12-31" };
  assert.equal(offTrack({ ...up, current: 50 }, mid).off, false, "on pace");
  assert.equal(offTrack({ ...up, current: 41 }, mid).off, false, "within 20 % of the expected ~50");
  assert.equal(offTrack({ ...up, current: 30 }, mid).off, true);
  assert.equal(offTrack({ ...up, current: null }, mid).off, false, "no reading — nothing to judge");
  assert.equal(offTrack({ ...up, current: 0 }, new Date("2026-11-20T00:00:00Z")).off, false, "not started yet");
  const down = { baseline: 100, target: 0, period_start: "2026-12-01", period_end: "2026-12-31" };
  assert.equal(offTrack({ ...down, current: 50 }, mid).off, false);
  assert.equal(offTrack({ ...down, current: 80 }, mid).off, true, "a down objective that barely moved");
  assert.ok(Math.abs(offTrack({ ...up, current: 50 }, mid).expected - 50) < 3);
});
