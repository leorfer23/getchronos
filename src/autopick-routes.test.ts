/**
 * Auto-pick over HTTP: the setting is the operator's alone (no Robert credential turns it on), "change" and
 * the after-the-fact override are his hand only, and the ledger read is scoped like every other.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

const PORT = await new Promise<number>((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});
process.env.CHRONOS_PORT = String(PORT);

const { startServer } = await import("./api.js");
const { CONFIG } = await import("./config.js");
const { asks, autopicks, db, sessions, workspaces } = await import("./store.js");
const { robertToken } = await import("./authz.js");
const { setting, writeSetting } = await import("./settings.js");
const { scheduleAskAutopick, setAutopickDeps, sweepAutopicks } = await import("./autopick.js");

const base = `http://127.0.0.1:${PORT}/api`;
let server: any;
before(() => { server = startServer(); });
after(() => { server?.close?.(); setAutopickDeps(null); });

const A = workspaces.create({ slug: `apr-a-${Date.now()}`, name: "Acme", config_dir: "/tmp/apr-a" } as any);
const B = workspaces.create({ slug: `apr-b-${Date.now()}`, name: "Initech", config_dir: "/tmp/apr-b" } as any);
const json = { "content-type": "application/json" };
const op = { ...json, "x-mc-admin": CONFIG.adminToken };
const robertA = { ...json, "x-mc-admin": robertToken(A.id, "rw", "wake") };
const fleetRobert = { ...json, "x-mc-admin": robertToken(null, "rw", "operator") };
const put = (h: Record<string, string>, value: unknown) =>
  fetch(`${base}/settings`, { method: "PUT", headers: h, body: JSON.stringify({ key: "robert.autopick", value, workspace_id: A.id }) });
const post = async (path: string, h: Record<string, string>, body: unknown = {}) => {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: h, body: JSON.stringify(body) });
  let out: any = null;
  try { out = await r.json(); } catch {}
  return { status: r.status, json: out };
};

let typed: string[] = [];
beforeEach(() => {
  db.exec("DELETE FROM autopicks; DELETE FROM asks;");
  typed = [];
  setAutopickDeps({ check: async () => ({ reply: "PICK" }), notify: async () => {}, say: () => {}, type: async (_id, t) => { typed.push(t); return null; } });
  writeSetting("robert.autopick", "off", A.id);
});

test("Robert can never turn auto-pick on — nor clear it to inherit; he may turn it off; the operator turns it on", async () => {
  for (const h of [robertA, fleetRobert]) {
    for (const value of ["reversible", null]) {
      const r = await put(h, value);
      assert.equal(r.status, 403, `${JSON.stringify(value)}: ${r.status}`);
      assert.match((await r.json()).error, /operator-only: robert\.autopick/);
    }
  }
  assert.equal(setting("robert.autopick", A.id), "off");
  assert.equal((await put(op, "reversible")).status, 200);
  assert.equal(setting("robert.autopick", A.id), "reversible");
  assert.equal((await put(fleetRobert, "off")).status, 200, "giving it back is always allowed");
  assert.equal(setting("robert.autopick", A.id), "off");
  assert.equal(setting("robert.autopick", B.id), "off");
});

test("\"change\" and the override are the operator's hand: a Robert credential is refused; his token works", async () => {
  writeSetting("robert.autopick", "reversible", A.id);
  const t = sessions.create({ workspace_id: A.id, cwd: "/tmp", goal: "ship the export" } as any);
  const now = Date.now();
  const a = asks.create({ workspace_id: A.id, route: "operator", session_id: t.id, question: "Which export format?", options: ["CSV (recommended)", "XLSX"] });
  const b = asks.create({ workspace_id: A.id, route: "operator", session_id: t.id, question: "Which delimiter?", options: ["Comma (recommended)", "Tab"] });
  const ra = scheduleAskAutopick(a, now)!, rb = scheduleAskAutopick(b, now)!;
  for (const h of [robertA, fleetRobert]) assert.equal((await post(`/autopicks/${ra.id}/cancel`, h)).status, 403);
  const c = await post(`/autopicks/${ra.id.slice(0, 8)}/cancel`, op);
  assert.equal(c.status, 200, JSON.stringify(c.json));
  assert.equal(c.json.status, "cancelled");
  await sweepAutopicks(now + 6 * 60_000, { wait: true });
  assert.equal(autopicks.get(rb.id)!.status, "picked");
  assert.equal(asks.get(a.id)!.status, "open", "the one he called off still waits for him");
  for (const h of [robertA, fleetRobert]) assert.equal((await post(`/autopicks/${rb.id}/override`, h, { answer: "Tab" })).status, 403);
  assert.equal(typed.length, 0);
  const o = await post(`/autopicks/${rb.id}/override`, op, { answer: "Tab" });
  assert.equal(o.status, 200, JSON.stringify(o.json));
  assert.deepEqual([o.json.status, o.json.override_answer, o.json.delivered], ["overridden", "Tab", true]);
  assert.equal(typed.length, 1);
  assert.equal((await post(`/autopicks/${rb.id}/override`, op, { answer: "Semicolon" })).status, 409);
});

test("the ledger read: the operator sees every workspace, a workspace token only its own; the card rows carry it", async () => {
  writeSetting("robert.autopick", "reversible", A.id);
  writeSetting("robert.autopick", "reversible", B.id);
  const now = Date.now();
  const a = asks.create({ workspace_id: A.id, route: "operator", question: "Which export format?", options: ["CSV (recommended)", "XLSX"] });
  scheduleAskAutopick(a, now);
  scheduleAskAutopick(asks.create({ workspace_id: B.id, route: "operator", question: "Send it to the client?", options: ["Send (recommended)", "Hold"] }), now);
  const all = await (await fetch(`${base}/robert/autopicks?since=1h`, { headers: op })).json();
  assert.equal(all.rows.length, 2);
  assert.equal(all.rollup.windows, 1);
  assert.equal(all.rollup.held, 1);
  assert.equal(all.rollup.by_workspace[B.id].held_by.send, 1);
  const own = await (await fetch(`${base}/robert/autopicks?since=1h&ws=${B.slug}`, { headers: { "x-mc-workspace-token": workspaces.get(A.id)!.token! } })).json();
  assert.deepEqual(own.rows.map((r: any) => r.workspace_id), [A.id], "a workspace token never reads another workspace's");
  const list = await (await fetch(`${base}/asks?status=open`, { headers: op })).json();
  const row = list.find((x: any) => x.id === a.id);
  assert.equal(row.autopick.status, "pending");
  assert.equal(row.autopick.label, "CSV");
  const runs = await (await fetch(`${base}/robert/runs?since=1h&ws=${A.slug}`, { headers: op })).json();
  assert.equal(runs.autopicks.windows, 1);
});
