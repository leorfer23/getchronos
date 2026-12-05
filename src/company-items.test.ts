/**
 * The request lifecycle (src/company/items.ts, COMPANY.md → Request lifecycle): every guard is a
 * behaviour an agent will hit, so each gets a call that is refused AND, where it matters, the call
 * that gets through — a guard that refuses everything would pass a refusal-only test.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { CONFIG } from "./config.js";
import { db, companyAgents, companyItems, companyLog, sessions, workspaces } from "./store.js";
import { createItem, moveItem } from "./company/items.js";
import type { CompanyActor } from "./company/actor.js";

beforeEach(() =>
  db.exec("DELETE FROM company_item_notes; DELETE FROM company_items; DELETE FROM company_log; DELETE FROM company_agents; DELETE FROM sessions; DELETE FROM workspaces;"),
);

let k = 0;
const mkWs = () => workspaces.create({ slug: `ci${++k}`, name: "Acme", config_dir: "/tmp/ci" + k } as any);
const as = (actor: string, extra: Partial<CompanyActor> = {}): CompanyActor => ({ actor, kind: "lead", ws: null, session_id: null, lead_id: null, readOnly: false, ...extra });
const OP = as("operator", { kind: "operator" });
const ROBERT = as("robert", { kind: "robert" });
function setup() {
  const ws = mkWs();
  for (const name of ["sales", "seo", "ops", "legal", "design"]) companyAgents.create(ws.id, { name });
  return ws.id;
}
const ok = <T extends { ok: boolean }>(r: T) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};
const no = (r: { ok: boolean; status?: number; error?: string }, status: number, re?: RegExp) => {
  assert.equal(r.ok, false, "expected a refusal");
  assert.equal(r.status, status, r.error);
  if (re) assert.match(r.error!, re);
};

test("create: n is per workspace, a note and an item log row are written with it", () => {
  const a = setup();
  const b = setup();
  const r1 = ok(createItem(as("sales"), a, { to: "seo", title: "Fix the pricing page" }));
  const r2 = ok(createItem(as("sales"), a, { to: "ops", title: "Rotate keys" }));
  const r3 = ok(createItem(as("sales"), b, { to: "seo", title: "Fix the pricing page" }));
  assert.deepEqual([r1.item.n, r2.item.n, r3.item.n], [1, 2, 1]);
  assert.equal(r1.item.dedupe_key, "fix the pricing page");
  assert.equal(companyItems.notes(r1.item.id).length, 1);
  const log = companyLog.list(a, { kind: "item" });
  assert.equal(log.length, 2);
  assert.equal(log[1].item_id, r1.item.id);
});

test("target validity: unknown, retired, session:* and self are refused; robert/operator/live lead:<id8> are fine", () => {
  const ws = setup();
  companyAgents.patch(ws, "legal", { status: "retired" });
  no(createItem(as("sales"), ws, { to: "nobody", title: "x" }), 404, /no such seat/);
  no(createItem(as("sales"), ws, { to: "legal", title: "x" }), 404, /retired/);
  no(createItem(as("sales"), ws, { to: "session:abcd1234", title: "x" }), 400, /never be the target/);
  no(createItem(as("sales"), ws, { to: "sales", title: "x" }), 400, /yourself/);
  ok(createItem(as("sales"), ws, { to: "robert", title: "help" }));
  const lead = sessions.create({ workspace_id: ws, role: "lead", cwd: "/tmp" } as any);
  ok(createItem(as("sales"), ws, { to: `lead:${lead.id.slice(0, 8)}`, title: "unnamed lead" }));
  sessions.end(lead.id);
  no(createItem(as("sales"), ws, { to: `lead:${lead.id.slice(0, 8)}`, title: "again" }), 404, /only while that Lead is live/);
});

test("may_request: a seat only targets what its list allows; robert/operator always pass", () => {
  const ws = setup();
  companyAgents.patch(ws, "sales", { may_request: ["seo"] });
  ok(createItem(as("sales"), ws, { to: "seo", title: "a" }));
  no(createItem(as("sales"), ws, { to: "ops", title: "b" }), 403, /may_request/);
  ok(createItem(as("sales"), ws, { to: "robert", title: "c" }));
  ok(createItem(ROBERT, ws, { to: "ops", title: "d" }));
});

test("dedupe + ping-pong: one open A→B per key; B→A on the same key while A→B is open is a 409 naming it", () => {
  const ws = setup();
  const first = ok(createItem(as("sales"), ws, { to: "seo", title: "Landing copy!" }));
  no(createItem(as("sales"), ws, { to: "seo", title: "landing   copy" }), 409, /R-1 is already open/);
  no(createItem(as("seo"), ws, { to: "sales", title: "Landing copy" }), 409, /R-1 from sales/);
  // Closed, it no longer blocks asking again.
  ok(moveItem(as("seo"), ws, first.item.n, "done", { text: "shipped" }));
  ok(createItem(as("sales"), ws, { to: "seo", title: "Landing copy" }));
});

test("caps: items per seat per day and open per target, each a 409 that says the cap", () => {
  const ws = setup();
  const per = CONFIG.company.itemsPerSeatDay;
  const open = CONFIG.company.openPerTarget;
  try {
    CONFIG.company.itemsPerSeatDay = 2;
    ok(createItem(as("sales"), ws, { to: "seo", title: "one" }));
    ok(createItem(as("sales"), ws, { to: "seo", title: "two" }));
    no(createItem(as("sales"), ws, { to: "seo", title: "three" }), 409, /cap 2/);
    ok(createItem(OP, ws, { to: "seo", title: "the operator is not capped" }));
    CONFIG.company.itemsPerSeatDay = 100;
    CONFIG.company.openPerTarget = 4;
    ok(createItem(as("ops"), ws, { to: "seo", title: "four" }));
    no(createItem(as("ops"), ws, { to: "seo", title: "five" }), 409, /seo already has 4 open requests \(cap 4\)/);
  } finally {
    CONFIG.company.itemsPerSeatDay = per;
    CONFIG.company.openPerTarget = open;
  }
});

test("wrong actor per verb: target verbs refuse the requester, requester verbs refuse the target", () => {
  const ws = setup();
  const { item } = ok(createItem(as("sales"), ws, { to: "seo", title: "work" }));
  for (const v of ["claim", "working", "need", "done", "fail"] as const) no(moveItem(as("sales"), ws, item.n, v, { text: "x" }), 403, /only seo \(the target\)/);
  no(moveItem(as("ops"), ws, item.n, "forward", { to: "design", text: "x" }), 403);
  no(moveItem(as("seo"), ws, item.n, "cancel"), 403, /only sales \(the requester\)/);
  ok(moveItem(as("seo"), ws, item.n, "claim"));
  ok(moveItem(as("seo"), ws, item.n, "need", { text: "which page?" }));
  no(moveItem(as("seo"), ws, item.n, "answer", { text: "me?" }), 403, /requester/);
  ok(moveItem(as("sales"), ws, item.n, "answer", { text: "/pricing" }));
  assert.equal(companyItems.get(ws, item.n)!.status, "working");
  // Robert may cancel anything; the operator may do anything.
  ok(moveItem(ROBERT, ws, item.n, "cancel"));
  const two = ok(createItem(as("sales"), ws, { to: "seo", title: "work two" }));
  ok(moveItem(OP, ws, two.item.n, "claim"));
});

test("done requires a result; evidence is kept; a closed item refuses state verbs with 409", () => {
  const ws = setup();
  const { item } = ok(createItem(as("sales"), ws, { to: "seo", title: "audit" }));
  no(moveItem(as("seo"), ws, item.n, "done", { text: "  " }), 400, /done needs a result/);
  const done = ok(moveItem(as("seo"), ws, item.n, "done", { text: "audited", evidence: ["https://x.test/report"] }));
  assert.equal(done.item.result, "audited");
  assert.deepEqual(done.item.evidence, ["https://x.test/report"]);
  assert.ok(done.item.closed_at);
  no(moveItem(as("seo"), ws, item.n, "claim"), 409, /is done/);
  no(moveItem(as("seo"), ws, item.n, "done", { text: "x", evidence: ["file:///etc/passwd"] }), 409);
});

test("reopen: only the requester, only a done item, at most reopensMax times", () => {
  const ws = setup();
  const { item } = ok(createItem(as("sales"), ws, { to: "seo", title: "page" }));
  no(moveItem(as("sales"), ws, item.n, "reopen", { text: "not yet" }), 409, /is submitted/);
  for (let i = 0; i < CONFIG.company.reopensMax; i++) {
    ok(moveItem(as("seo"), ws, item.n, "done", { text: "done" }));
    no(moveItem(as("seo"), ws, item.n, "reopen", { text: "x" }), 403);
    const r = ok(moveItem(as("sales"), ws, item.n, "reopen", { text: "the CTA is missing" }));
    assert.equal(r.item.status, "working");
    assert.equal(r.item.closed_at, null);
  }
  ok(moveItem(as("seo"), ws, item.n, "done", { text: "done" }));
  no(moveItem(as("sales"), ws, item.n, "reopen", { text: "again" }), 409, /reopened 2 times/);
});

test("cancel: requester from any open state; a cancelled item cannot be cancelled again", () => {
  const ws = setup();
  const { item } = ok(createItem(as("sales"), ws, { to: "seo", title: "c" }));
  ok(moveItem(as("seo"), ws, item.n, "claim"));
  ok(moveItem(as("sales"), ws, item.n, "cancel"));
  no(moveItem(as("sales"), ws, item.n, "cancel"), 409, /is cancelled/);
});

test("forward: hops count; forwarding straight back is a 409; past the hop cap the item goes to robert", () => {
  const ws = setup();
  const { item } = ok(createItem(as("sales"), ws, { to: "seo", title: "who owns this" }));
  let r = ok(moveItem(as("seo"), ws, item.n, "forward", { to: "ops", text: "ops owns infra" }));
  assert.equal(r.item.hops, 1);
  assert.equal(r.item.to_actor, "ops");
  no(moveItem(as("ops"), ws, item.n, "forward", { to: "seo", text: "no, you" }), 409, /ping-pong/);
  r = ok(moveItem(as("ops"), ws, item.n, "forward", { to: "legal", text: "legal" }));
  r = ok(moveItem(as("legal"), ws, item.n, "forward", { to: "design", text: "design" }));
  assert.equal(r.item.hops, 3);
  const capped = moveItem(as("design"), ws, item.n, "forward", { to: "ops", text: "ops again" });
  no(capped, 409, /forwarded 3 times — it goes to robert/);
  const now = companyItems.get(ws, item.n)!;
  assert.equal(now.to_actor, "robert");
  assert.equal(now.hops, 3, "the automatic forward to robert does not count");
  assert.equal(companyItems.lastForward(now.id)!.by, "design");
  // Robert holds it; he cannot push it on past the cap, the operator can.
  no(moveItem(ROBERT, ws, item.n, "forward", { to: "ops", text: "x" }), 409, /robert keeps it/);
  ok(moveItem(OP, ws, item.n, "forward", { to: "ops", text: "ops, do it" }));
});

test("every transition writes one note and one item log row", () => {
  const ws = setup();
  const { item } = ok(createItem(as("sales"), ws, { to: "seo", title: "trail" }));
  ok(moveItem(as("seo"), ws, item.n, "claim"));
  ok(moveItem(as("seo"), ws, item.n, "note", { text: "half way" }));
  ok(moveItem(as("seo"), ws, item.n, "done", { text: "done" }));
  assert.equal(companyItems.notes(item.id).length, 4);
  assert.equal(companyLog.list(ws, { item_id: item.id }).length, 4);
});

test("two-click rule: a request to the operator needs ask + 2–4 options + recommended; his pick answers it once", () => {
  const ws = setup();
  no(createItem(as("sales"), ws, { to: "operator", title: "price?" }), 400, /pre-chewed/);
  no(createItem(as("sales"), ws, { to: "operator", title: "price?", ask: "Which price?", options: ["$40"], recommended: "$40" }), 400, /2–4/);
  no(createItem(as("sales"), ws, { to: "operator", title: "price?", ask: "Which price?", options: ["$40", "$50"], recommended: "$60" }), 400, /recommended/);
  const { item } = ok(createItem(as("sales"), ws, { to: "operator", title: "price?", ask: "Which price for Pro?", options: ["$40", "$50"], recommended: "$50" }));
  no(moveItem(OP, ws, item.n, "answer", { option: "$70" }), 400, /pick one of/);
  const r = ok(moveItem(OP, ws, item.n, "answer", { option: "$50", text: "for now" }));
  assert.equal(r.item.status, "done", "his pick is the answer: the request closes");
  assert.equal(r.item.result, "picked: $50 — for now");
  const again = ok(moveItem(OP, ws, item.n, "answer", { option: "$40" }));
  assert.equal((again as any).already, true);
  assert.equal(companyItems.get(ws, item.n)!.result, "picked: $50 — for now", "a second tap never re-applies");
  const closing = ok(createItem(as("sales"), ws, { to: "operator", title: "go?", ask: "Ship it?", options: ["Sí", "No"], recommended: "Sí", close_on_answer: true }));
  assert.equal(ok(moveItem(OP, ws, closing.item.n, "answer", { option: "Sí" })).item.status, "done");
});
