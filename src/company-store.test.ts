/**
 * The company store modules (COMPANY.md → Data): per-workspace sequences, caps enforced in the store
 * too (the routes validate first; this is the second wall), the open-dedupe index, readings moving
 * `current`, and the log's age-only pruning.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db, companyAgents, companyItems, companyLog, companyObjectives, companyProposals, workspaces } from "./store.js";

beforeEach(() =>
  db.exec("DELETE FROM company_item_notes; DELETE FROM company_items; DELETE FROM company_log; DELETE FROM company_kpi_readings; DELETE FROM company_objectives; DELETE FROM company_proposals; DELETE FROM company_agents; DELETE FROM workspaces;"),
);
let k = 0;
const mkWs = () => workspaces.create({ slug: `cs${++k}`, name: "Acme", config_dir: "/tmp/cs" + k } as any).id;
const trail = { note: { by: "a", kind: "status" as const, text: "t" }, log: { actor: "a", summary: "s" } };

test("seats: name rules, reserved names, caps, may_request round-trips as an array", () => {
  const ws = mkWs();
  assert.throws(() => companyAgents.create(ws, { name: "robert" }), /reserved/);
  assert.throws(() => companyAgents.create(ws, { name: "Sales" }), /not a seat name/);
  assert.throws(() => companyAgents.create(ws, { name: "lead:abc" }), /not a seat name/);
  assert.throws(() => companyAgents.create(ws, { name: "x", charter: "c".repeat(2001) }), /charter/);
  const s = companyAgents.create(ws, { name: "sales-owner", title: "Sales", may_request: ["seo"], budget_month_usd: 40 });
  assert.deepEqual(s.may_request, ["seo"]);
  assert.equal(s.reports_to, "robert");
  assert.throws(() => companyAgents.create(ws, { name: "sales-owner" }), /already exists/);
  assert.equal(companyAgents.patch(ws, "sales-owner", { budget_month_usd: null })!.budget_month_usd, null);
  const other = mkWs();
  assert.equal(companyAgents.get(other, "sales-owner"), undefined, "seats never cross workspaces");
});

test("items: n per workspace inside the insert, caps throw, the open-dedupe index is a hard wall", () => {
  const a = mkWs();
  const b = mkWs();
  const mk = (ws: string, title: string, from = "x", to = "y") => companyItems.create({ workspace_id: ws, title, from_actor: from, to_actor: to }, () => trail).item;
  assert.deepEqual([mk(a, "one").n, mk(a, "two").n, mk(b, "one").n], [1, 2, 1]);
  assert.throws(() => mk(a, "t".repeat(201)), /title/);
  assert.throws(() => companyItems.create({ workspace_id: a, title: "b", body: "x".repeat(4001), from_actor: "x", to_actor: "y" }, () => trail), /body/);
  assert.throws(() => mk(a, "One!"), /UNIQUE/, "same from/to/key while open");
  const one = companyItems.get(a, 1)!;
  companyItems.apply(one, { status: "done", result: "r", closed_at: new Date().toISOString() }, trail);
  assert.equal(mk(a, "one").n, 3, "closed items free the key (and a refused insert used no number)");
  assert.throws(() => companyItems.apply(companyItems.get(a, 2)!, { evidence: ["ftp://x"] }, trail), /http/);
});

test("items: apply refuses to write when the item moved meanwhile (stale status)", () => {
  const ws = mkWs();
  const item = companyItems.create({ workspace_id: ws, title: "race", from_actor: "x", to_actor: "y" }, () => trail).item;
  assert.ok(companyItems.apply(item, { status: "working" }, trail));
  assert.equal(companyItems.apply(item, { status: "done" }, trail), null, "the copy still says submitted");
  assert.equal(companyItems.notes(item.id).length, 2, "nothing written for the refused one");
});

test("objectives: a reading moves current in the same transaction; readings are newest first", () => {
  const ws = mkWs();
  const o = companyObjectives.create(ws, { slug: "mrr", title: "MRR", target: 1000, period_start: "2026-12-01", period_end: "2026-12-31", owner: "sales" });
  assert.equal(o.current, null);
  companyObjectives.addReading(o, { value: 100, by: "sales" });
  companyObjectives.addReading(o, { value: 150, by: "sales", source: "https://stripe.test" });
  assert.equal(companyObjectives.get(ws, "mrr")!.current, 150);
  assert.deepEqual(companyObjectives.readings(o.id).map((r) => r.value), [150, 100]);
  assert.throws(() => companyObjectives.addReading(o, { value: 1, by: "s", note: "n".repeat(301) }), /note/);
  assert.throws(() => companyObjectives.create(ws, { slug: "Bad Slug", title: "t", target: 1, period_start: "2026-12-01", period_end: "2026-12-31", owner: "s" }), /slug/);
});

test("log: caps in the store, newest-first paging by id, pruned only by age", () => {
  const ws = mkWs();
  assert.throws(() => companyLog.add({ workspace_id: ws, actor: "a", kind: "handoff", summary: "s".repeat(601) }), /summary/);
  assert.throws(() => companyLog.add({ workspace_id: ws, actor: "a", kind: "handoff", summary: "s", body: { x: "y".repeat(9000) } }), /KB/);
  assert.throws(() => companyLog.add({ workspace_id: ws, actor: "a", kind: "gossip" as any, summary: "s" }), /kind/);
  for (let i = 0; i < 5; i++) companyLog.add({ workspace_id: ws, actor: i % 2 ? "a" : "b", kind: "decision", summary: `d${i}` });
  const page1 = companyLog.list(ws, { limit: 2 });
  assert.deepEqual(page1.map((r) => r.summary), ["d4", "d3"]);
  assert.deepEqual(companyLog.list(ws, { limit: 2, before: page1[1].id }).map((r) => r.summary), ["d2", "d1"]);
  assert.equal(companyLog.list(ws, { actor: "a" }).length, 2);
  db.prepare("UPDATE company_log SET at = ? WHERE summary = 'd0'").run(new Date(Date.now() - 401 * 86_400_000).toISOString());
  assert.equal(companyLog.prune(), 1);
  assert.equal(companyLog.list(ws).length, 4);
});

test("proposals: n per workspace, summary is one line, settle only from proposed", () => {
  const ws = mkWs();
  const log = (n: number) => ({ actor: "sales", summary: `P-${n}` });
  assert.throws(() => companyProposals.create({ workspace_id: ws, by: "sales", kind: "process", title: "t", summary: "" }, log), /summary/);
  assert.throws(() => companyProposals.create({ workspace_id: ws, by: "sales", kind: "process", title: "t", summary: "a\nb" }, log), /summary/);
  const p = companyProposals.create({ workspace_id: ws, by: "sales", kind: "process", title: "Weekly sync", summary: "Add a weekly sync — fewer stale requests", change: "text" }, log);
  assert.equal(p.n, 1);
  assert.equal(p.recommended, "approve");
  assert.equal(p.change, "text");
  assert.ok(companyProposals.settle(p, "approved", { by: "robert" }, { actor: "robert", summary: "ok" }));
  assert.equal(companyProposals.settle(p, "rejected", { by: "robert" }, { actor: "robert", summary: "no" }), null);
  assert.equal(companyLog.list(ws, { kind: "proposal" }).length, 2);
});
