/**
 * The hand-off gate over real HTTP (COMPANY.md → Hand-offs and learnings): `mc goal done` is
 * `PATCH /api/sessions/:id {goal_done: true}`. A seated Lead in a company workspace gets a 409 until
 * it has written `mc handoff` (POST /api/company/:ws/log, kind handoff) from that same session; the
 * operator's hand (admin) is never gated.
 */
import { test, before, after } from "node:test";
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
const { sessions, workspaces, companyAgents } = await import("./store.js");
const { writeSetting } = await import("./settings.js");

const base = `http://127.0.0.1:${PORT}/api`;
let server: any;
before(() => { server = startServer(); });
after(() => { server?.close?.(); fs.rmSync(tmp, { recursive: true, force: true }); });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc-company-gate-"));
const A = workspaces.create({ slug: `cg-${Date.now()}`, name: "Acme", config_dir: path.join(tmp, "cfg"), default_dir: tmp } as any);
companyAgents.create(A.id, { name: "seo" });
writeSetting("company.enabled", true, A.id);
const json = { "content-type": "application/json" };
const admin = { ...json, "x-mc-admin": CONFIG.adminToken };
const tokA = { ...json, "x-mc-workspace-token": workspaces.get(A.id)!.token };

async function call(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let out: any = null;
  try { out = await r.json(); } catch {}
  return { status: r.status, json: out };
}

test("mc goal done on a seated Lead: 409 'write mc handoff first' until that session hands off", async () => {
  const lead = sessions.create({ workspace_id: A.id, role: "lead", cwd: tmp, agent_name: "seo", goal: "grow clicks" } as any);
  const asLead = { ...tokA, "x-mc-session": lead.id, "x-mc-lead": sessions.leadToken(lead.id)! };
  const refused = await call("PATCH", `/sessions/${lead.id}`, asLead, { goal_done: true });
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.match(refused.json.error, /write `mc handoff` first/);
  assert.equal(sessions.get(lead.id)!.goal_done_at ?? null, null, "nothing was ticked");

  const h = await call("POST", `/company/${A.id}/log`, asLead, { kind: "handoff", summary: "3 posts shipped; sitemap next", next: ["sitemap"] });
  assert.equal(h.status, 201, JSON.stringify(h.json));
  const okd = await call("PATCH", `/sessions/${lead.id}`, asLead, { goal_done: true });
  assert.equal(okd.status, 200, JSON.stringify(okd.json));
});

test("the operator's hand and an unseated Lead are not gated", async () => {
  const seated = sessions.create({ workspace_id: A.id, role: "lead", cwd: tmp, agent_name: "seo2", goal: "x" } as any);
  companyAgents.create(A.id, { name: "seo2" });
  const byAdmin = await call("PATCH", `/sessions/${seated.id}`, admin, { goal_done: true });
  assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.json));
  const plain = sessions.create({ workspace_id: A.id, role: "lead", cwd: tmp, goal: "y" } as any);
  const own = await call("PATCH", `/sessions/${plain.id}`, { ...tokA, "x-mc-session": plain.id }, { goal_done: true });
  assert.equal(own.status, 200, JSON.stringify(own.json));
});
