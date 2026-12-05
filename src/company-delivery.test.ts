/**
 * Delivery (src/company/deliver.ts, COMPANY.md → Delivery) and what a Lead is told (prompt.ts).
 * Real store, real lifecycle (createItem/moveItem), real inbox/wake/lead_events writes. No pty: a
 * Lead is a live `role: "lead"` row, and "the Lead pulled it" is the same long-poll `mc lead wait` uses.
 */
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db, companyAgents, companyItems, companyObjectives, leadEvents, sessions, workspaces, type LeadEvent } from "./store.js";
import { writeSetting } from "./settings.js";
import { createItem, moveItem } from "./company/items.js";
import { writeLog } from "./company/ops.js";
import { deliverBacklog } from "./company/deliver.js";
import { BLOCK_MAX, POINTERS, companyBlock } from "./company/prompt.js";
import { handoffGateRefusal } from "./company/gate.js";
import { digestText, noteLeadTyped, waitForLeadEvents } from "./robert-drive.js";
import { leadEventLines } from "./lead-report.js";
import { publicLeadEvent } from "./api.js";
import { setWakeAsker } from "./wake-queue.js";
import type { CompanyActor } from "./company/actor.js";

// Robert's drain is kicked on a timer after a wake is queued; it must never reach a real model here.
setWakeAsker(async () => "QUIET" as any);

beforeEach(() =>
  db.exec(
    "DELETE FROM lead_events; DELETE FROM company_item_notes; DELETE FROM company_items; DELETE FROM company_log; DELETE FROM company_kpi_readings; " +
      "DELETE FROM company_objectives; DELETE FROM company_agents; DELETE FROM inbox_items; DELETE FROM robert_wakes; DELETE FROM sessions;",
  ),
);
after(() => db.exec("DELETE FROM robert_wakes;"));

let k = 0;
const as = (actor: string, extra: Partial<CompanyActor> = {}): CompanyActor => ({ actor, kind: "lead", ws: null, session_id: null, lead_id: null, readOnly: false, ...extra });
const OP = as("operator", { kind: "operator" });
function setup(enabled = true) {
  const ws = workspaces.create({ slug: `cd${++k}-${Date.now()}`, name: "Acme", config_dir: "/tmp/cd" + k } as any);
  for (const name of ["sales", "seo", "ops"]) companyAgents.create(ws.id, { name, title: `${name} owner` });
  if (enabled) writeSetting("company.enabled", true, ws.id);
  return ws.id;
}
const lead = (ws: string, seat: string) => sessions.create({ workspace_id: ws, role: "lead", cwd: "/tmp", agent_name: seat, goal: `run ${seat}` } as any);
const ok = <T extends { ok: boolean }>(r: T) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};
const rows = (leadId: string, kind?: string): LeadEvent[] =>
  db.prepare(`SELECT * FROM lead_events WHERE lead_id = ?${kind ? " AND kind = ?" : ""} ORDER BY id`).all(...(kind ? [leadId, kind] : [leadId])) as LeadEvent[];
const payload = (e: LeadEvent) => JSON.parse(e.payload!);

test("a request to a seat with a live Lead is ONE request row, pulled by the Lead's waiter, keyed to the Lead itself", async () => {
  const ws = setup();
  const seo = lead(ws, "seo");
  const waiter = waitForLeadEvents(seo.id, 5000);
  const r = ok(createItem(as("sales"), ws, { to: "seo", title: "Fix the pricing page", body: "the CTA is broken", due: "2026-12-08" }));
  const got = await waiter.events;
  assert.equal(got.length, 1);
  assert.equal(got[0].kind, "request");
  assert.equal(got[0].session_id, seo.id, "session_id is the Lead's own id, so ackForWorker never clears it");
  assert.ok(got[0].seen_at, "pulled = seen; nothing is typed");
  const p = payload(got[0]);
  assert.deepEqual([p.item_id, p.item_n, p.from, p.title, p.body, p.due], [r.item.id, r.item.n, "sales", "Fix the pricing page", "the CTA is broken", "2026-12-08"]);
  // What `mc lead wait` prints, and the API shape it comes in.
  const lines = leadEventLines(got[0]);
  assert.match(lines[0], new RegExp(`^● R-${r.item.n} REQUEST from sales — Fix the pricing page$`));
  assert.ok(lines.some((l) => l.includes(`mc item ${r.item.n} claim`)));
  const pub = publicLeadEvent(got[0]);
  assert.equal(pub.id8, `R-${r.item.n}`);
  assert.equal(pub.goal, "Fix the pricing page");
  assert.deepEqual(pub.lines, lines);
});

test("company.enabled off: the item is written, nothing is delivered anywhere", () => {
  const ws = setup(false);
  const seo = lead(ws, "seo");
  ok(createItem(as("sales"), ws, { to: "seo", title: "x" }));
  ok(createItem(as("sales"), ws, { to: "robert", title: "y" }));
  ok(createItem(as("sales"), ws, { to: "operator", title: "z", ask: "Which?", options: ["a", "b"], recommended: "a" }));
  assert.equal(rows(seo.id).length, 0);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM robert_wakes").get() as any).c, 0);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM inbox_items").get() as any).c, 0);
});

test("no live Lead: nothing is delivered; the Lead that takes the seat gets ONE backlog digest, not one per item", () => {
  const ws = setup();
  const a = ok(createItem(as("sales"), ws, { to: "seo", title: "First thing" }));
  const b = ok(createItem(as("ops"), ws, { to: "seo", title: "Second thing" }));
  ok(createItem(as("sales"), ws, { to: "ops", title: "not for seo" }));
  assert.equal((db.prepare("SELECT COUNT(*) c FROM lead_events").get() as any).c, 0);

  const seo = lead(ws, "seo");
  const ev = deliverBacklog(seo);
  assert.ok(ev);
  assert.equal(rows(seo.id).length, 1);
  const p = payload(ev!);
  assert.deepEqual(p.backlog.map((x: any) => x.item_n), [a.item.n, b.item.n], "oldest first, only this seat's");
  assert.equal(ev!.session_id, seo.id);
  const lines = leadEventLines(ev!);
  assert.match(lines[0], /REQUESTS — 2 open for seo/);
  assert.ok(lines.some((l) => l.includes(`R-${a.item.n} from sales: First thing (submitted)`)));
  assert.equal(publicLeadEvent(ev!).id8, "backlog");
  assert.match(digestText([ev!]), /^1 company update for you: 2 open REQUESTS waiting for you /);
  assert.equal(deliverBacklog(seo), null, "not twice while the first is unseen");

  // Claiming both settles the backlog row.
  ok(moveItem(as("seo"), ws, a.item.n, "claim"));
  assert.equal(rows(seo.id)[0].acked_at, null, "one item still waits");
  ok(moveItem(as("seo"), ws, b.item.n, "claim"));
  assert.ok(rows(seo.id)[0].acked_at, "every listed item claimed → acked");
});

test("backlog: not for an unseated or paused Lead, not with nothing open, not with company off", () => {
  const ws = setup();
  assert.equal(deliverBacklog(lead(ws, "seo")), null, "nothing open");
  ok(createItem(as("sales"), ws, { to: "ops", title: "x" }));
  companyAgents.patch(ws, "ops", { status: "paused" });
  sessions.end(sessions.findByAgentName("seo")!.id);
  assert.equal(deliverBacklog(lead(ws, "ops")), null, "paused seat");
  const off = setup(false);
  ok(createItem(as("sales"), off, { to: "seo", title: "x" }));
  assert.equal(deliverBacklog(sessions.create({ workspace_id: off, role: "lead", cwd: "/tmp" } as any)), null, "unseated");
});

test("claim acks the target's request row; ackForWorker and the Lead steering a worker never clear it", () => {
  const ws = setup();
  const seo = lead(ws, "seo");
  const worker = sessions.create({ workspace_id: ws, role: "worker", cwd: "/tmp", lead_id: seo.id } as any);
  const r = ok(createItem(as("sales"), ws, { to: "seo", title: "Audit the sitemap" }));
  leadEvents.add({ lead_id: seo.id, session_id: worker.id, kind: "turn", key: "k1", payload: {} });
  assert.equal(leadEvents.ackForWorker(seo.id, worker.id), 1, "only the worker's own stop");
  noteLeadTyped(worker.id, `lead:${seo.id.slice(0, 8)}`);
  const [req] = rows(seo.id, "request");
  assert.equal(req.acked_at, null, "the request is still outstanding");
  assert.equal(leadEvents.recent(seo.id).filter((e) => e.kind === "request").length, 1);

  // A worker of the Lead acting as its seat claims it → acked.
  ok(moveItem(as("seo", { kind: "worker", session_id: worker.id }), ws, r.item.n, "claim"));
  assert.ok(rows(seo.id, "request")[0].acked_at);
  assert.equal(leadEvents.recent(seo.id).filter((e) => e.kind === "request").length, 0);
});

test("request_update reaches the requester's Lead on need / done / failed / forwarded; its own moves never echo back", () => {
  const ws = setup();
  const sales = lead(ws, "sales");
  const seo = lead(ws, "seo");
  const ops = lead(ws, "ops");
  const r = ok(createItem(as("sales"), ws, { to: "seo", title: "Write the launch post" }));
  ok(moveItem(as("seo"), ws, r.item.n, "claim"));
  assert.equal(rows(sales.id).length, 0, "a claim is not news to the requester");

  ok(moveItem(as("seo"), ws, r.item.n, "need", { text: "Which product name?" }));
  let ups = rows(sales.id, "request_update");
  assert.equal(ups.length, 1);
  assert.equal(ups[0].session_id, sales.id);
  assert.deepEqual([payload(ups[0]).verb, payload(ups[0]).text], ["need", "Which product name?"]);
  assert.ok(leadEventLines(ups[0]).some((l) => l.includes(`mc item ${r.item.n} answer`)));

  // The requester answers: its update is read, and the target hears the answer as a request again.
  ok(moveItem(as("sales"), ws, r.item.n, "answer", { text: "ShareOut Pro" }));
  assert.ok(rows(sales.id, "request_update")[0].acked_at, "the requester acting has read its update");
  const back = rows(seo.id, "request");
  assert.equal(back.length, 2);
  assert.equal(back[0].acked_at !== null, true);
  assert.deepEqual([payload(back[1]).verb, payload(back[1]).note], ["answer", "ShareOut Pro"]);
  assert.match(leadEventLines(back[1])[0], /answered by sales/);

  ok(moveItem(as("seo"), ws, r.item.n, "done", { text: "Posted draft", evidence: ["https://example.com/post"] }));
  ups = rows(sales.id, "request_update");
  assert.equal(ups.length, 2);
  assert.deepEqual([payload(ups[1]).verb, payload(ups[1]).text, payload(ups[1]).evidence], ["done", "Posted draft", ["https://example.com/post"]]);
  assert.ok(rows(seo.id, "request").every((e) => e.acked_at), "closing settles what the target was told");
  assert.match(digestText([ups[1]]), new RegExp(`^1 company update for you: R-${r.item.n} DONE — Write the launch post `));

  // Forward and fail.
  const f = ok(createItem(as("sales"), ws, { to: "seo", title: "Rotate keys" }));
  ok(moveItem(as("seo"), ws, f.item.n, "forward", { to: "ops", text: "ops owns keys" }));
  const fwd = rows(sales.id, "request_update").at(-1)!;
  assert.deepEqual([payload(fwd).verb, payload(fwd).to, payload(fwd).text], ["forward", "ops", "→ ops: ops owns keys"]);
  assert.equal(rows(ops.id, "request").length, 1, "the new target hears it");
  assert.equal(payload(rows(ops.id, "request")[0]).verb, "forward");
  ok(moveItem(as("ops"), ws, f.item.n, "fail", { text: "no access" }));
  assert.equal(payload(rows(sales.id, "request_update").at(-1)!).verb, "fail");
});

test("a request to robert is a company wake on his queue; to the operator an inbox row that resolves when he picks", () => {
  const ws = setup();
  const r = ok(createItem(as("sales"), ws, { to: "robert", title: "Who owns billing?" }));
  const wakes = db.prepare("SELECT * FROM robert_wakes WHERE key LIKE 'company:%'").all() as any[];
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].workspace_id, ws);
  assert.equal(wakes[0].topic, "company.request");
  const say = JSON.parse(wakes[0].payload).say as string;
  assert.match(say, new RegExp(`R-${r.item.n} from sales to you: "Who owns billing\\?"`));
  assert.match(say, /mc item \d+ claim/);

  const o = ok(createItem(as("sales"), ws, { to: "operator", title: "Raise ads budget", ask: "Raise ads to US$200?", options: ["Yes", "No"], recommended: "Yes" }));
  const inbox = db.prepare("SELECT * FROM inbox_items WHERE workspace_id = ?").all(ws) as any[];
  assert.equal(inbox.length, 1);
  assert.deepEqual([inbox[0].source, inbox[0].kind, inbox[0].state, inbox[0].ref, inbox[0].urgent], ["company", "company", "new", `R-${o.item.n}`, 0]);
  assert.match(inbox[0].title, /Raise ads to US\$200\?/);
  assert.match(inbox[0].why, /I'd pick: Yes/);
  ok(moveItem(OP, ws, o.item.n, "answer", { option: "Yes" }));
  assert.equal((db.prepare("SELECT state FROM inbox_items WHERE id = ?").get(inbox[0].id) as any).state, "resolved");
});

test("the operator's pick on a request a Lead sent comes back to that Lead as ANSWERED", () => {
  const ws = setup();
  const sales = lead(ws, "sales");
  const o = ok(createItem(as("sales"), ws, { to: "operator", title: "Pick a name", ask: "Name?", options: ["A", "B"], recommended: "A" }));
  ok(moveItem(OP, ws, o.item.n, "answer", { option: "B" }));
  const [up] = rows(sales.id, "request_update");
  assert.equal(payload(up).verb, "answer");
  assert.match(leadEventLines(up)[0], new RegExp(`R-${o.item.n} ANSWERED`));
});

test("digest: worker stops and company rows are counted apart — 'stopped' stays true of the workers", () => {
  const ws = setup();
  const seo = lead(ws, "seo");
  const worker = sessions.create({ workspace_id: ws, role: "worker", cwd: "/tmp", lead_id: seo.id } as any);
  const stop = leadEvents.add({ lead_id: seo.id, session_id: worker.id, kind: "turn", key: "s1", payload: { id8: worker.id.slice(0, 8), goal: "open the PR" } }).row;
  ok(createItem(as("sales"), ws, { to: "seo", title: "Fix footer" }));
  const req = rows(seo.id, "request")[0];
  const text = digestText([stop, req]);
  assert.match(text, /^1 of your workers stopped: \w{8} FINISHED — open the PR · 1 company update for you: R-\d+ REQUEST from sales — Fix footer Run `mc lead inbox`/);
});

test("companyBlock: seat, charter, objectives, requests both ways, last hand-off, pointers — in that order", () => {
  const ws = setup();
  companyAgents.patch(ws, "seo", { charter: "Grow organic clicks. Never buy links." });
  companyObjectives.create(ws, { slug: "clicks", title: "Organic clicks", metric: "GSC clicks", unit: "clicks", direction: "up", baseline: 100, target: 500, period_start: "2026-12-01", period_end: "2026-12-31", owner: "seo" } as any);
  companyObjectives.create(ws, { slug: "mrr", title: "MRR", metric: "Stripe", unit: "USD", direction: "up", baseline: 0, target: 1000, period_start: "2026-12-01", period_end: "2026-12-31", owner: "sales" } as any);
  const toMe = ok(createItem(as("sales"), ws, { to: "seo", title: "Pricing page copy", due: "2026-12-08" }));
  const sent = ok(createItem(as("seo"), ws, { to: "ops", title: "Fix robots.txt" }));
  const seoLead = lead(ws, "seo");
  ok(writeLog(as("seo", { session_id: seoLead.id }), ws, { kind: "handoff", summary: "Shipped 3 posts; sitemap next" }));

  const b = companyBlock(ws, "seo");
  const want = [
    "You hold the seat seo — seo owner. Grow organic clicks. Never buy links.",
    "- clicks: —/500 clicks (2026-12-31)",
    `- R-${toMe.item.n} from sales: Pricing page copy (submitted, due 2026-12-08)`,
    `- R-${sent.item.n} to ops: Fix robots.txt (submitted)`,
    "- mrr: —/1000 USD (2026-12-31) — sales",
    "Shipped 3 posts; sitemap next",
    POINTERS,
  ];
  let at = -1;
  for (const w of want) {
    const i = b.indexOf(w);
    assert.ok(i > at, `missing or out of order: ${w}\n---\n${b}`);
    at = i;
  }
  for (const cmd of ["mc company", "mc request", "mc item", "mc handoff", "mc kpi", "mc propose"]) assert.ok(b.includes(cmd), cmd);
  // An unnamed Lead still gets its requests and the pointers, without pretending to a seat.
  assert.match(companyBlock(ws, "lead:abcd1234"), /^## Your seat in the company\nYou act as lead:abcd1234/);
});

test("companyBlock: never over 1800 chars, the pointers always whole, lists cut with a +N more", () => {
  const ws = setup();
  companyAgents.patch(ws, "seo", { charter: "c".repeat(2000), title: "t".repeat(80) });
  for (let i = 0; i < 12; i++)
    companyObjectives.create(ws, { slug: `o${i}`, title: "x", metric: "m", unit: "u", direction: "up", baseline: 0, target: 10, period_start: "2026-12-01", period_end: "2026-12-31", owner: i < 6 ? "seo" : "sales" } as any);
  for (let i = 0; i < 25; i++) ok(createItem(as(i % 2 ? "sales" : "ops"), ws, { to: "seo", title: `${i} ${"Long request title ".repeat(8)}` }));
  for (let i = 0; i < 9; i++) ok(createItem(as("seo"), ws, { to: i % 2 ? "sales" : "ops", title: `${i} ${"Sent one ".repeat(10)}` }));
  const b = companyBlock(ws, "seo");
  assert.ok(b.length <= BLOCK_MAX, `${b.length} chars`);
  assert.ok(b.endsWith(POINTERS));
  assert.match(b, /\+\d+ more \(mc items --mine\)/);
  assert.ok(b.includes("c".repeat(299) + "…"), "charter clipped to 300");
  assert.ok(!b.includes("c".repeat(301)));
});

test("hand-off gate: a seated Lead in a company workspace needs a hand-off from THIS session in the last 3 h", () => {
  const ws = setup();
  const seo = lead(ws, "seo");
  assert.match(handoffGateRefusal(seo)!, /write `mc handoff` first/);
  // Someone else's hand-off (another session, same seat) does not count.
  ok(writeLog(as("seo", { session_id: "other-session" }), ws, { kind: "handoff", summary: "not mine" }));
  assert.ok(handoffGateRefusal(seo));
  ok(writeLog(as("seo", { session_id: seo.id }), ws, { kind: "handoff", summary: "done for today" }));
  assert.equal(handoffGateRefusal(seo), null);
  assert.ok(handoffGateRefusal(seo, Date.now() + 3 * 3_600_000 + 60_000), "older than 3 h no longer counts");
  // Not gated: an unnamed Lead, a worker, company off.
  assert.equal(handoffGateRefusal(sessions.create({ workspace_id: ws, role: "lead", cwd: "/tmp" } as any)), null);
  assert.equal(handoffGateRefusal(sessions.create({ workspace_id: ws, role: "worker", cwd: "/tmp", lead_id: seo.id } as any)), null);
  const off = setup(false);
  assert.equal(handoffGateRefusal(lead(off, "sales")), null);
});

test("a worker of a seated Lead gets the company line; a worker of an unseated Lead or with company off does not", async () => {
  const { leadWorkerBlock } = await import("./terminal.js");
  const ws = setup();
  const seo = lead(ws, "seo");
  const line = /Your Lead holds a company seat: requests to other seats and hand-offs are your Lead's to send/;
  const seated = leadWorkerBlock({ lead_id: seo.id });
  assert.match(seated, line);
  assert.match(seated, /mc item <n> note/);
  assert.ok(!seated.includes("\u0000"), "no marker left behind");
  const plain = sessions.create({ workspace_id: ws, role: "lead", cwd: "/tmp", goal: "x" } as any);
  const unseated = leadWorkerBlock({ lead_id: plain.id });
  assert.doesNotMatch(unseated, line);
  assert.match(unseated, /You never message anyone outside Chronos/, "the rest of the block is intact");
  writeSetting("company.enabled", false, ws);
  assert.doesNotMatch(leadWorkerBlock({ lead_id: seo.id }), line);
});
