/**
 * The Robert panel's supervision log (src/robert-desk.ts deskLog + GET /api/robert/log): only the moves he
 * made on turns nobody typed, one line each, with his words for that turn as the "why" — read from the
 * activity trail and the outbox, never from the chat (which only holds what desk posts delivered). Looks,
 * the operator's own turns and housekeeping never become lines. Scoped: a workspace token reads its own.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomUUID } from "node:crypto";

const PORT = await new Promise<number>((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});
process.env.CHRONOS_PORT = String(PORT);

const { startServer } = await import("./api.js");
const { CONFIG } = await import("./config.js");
const { activity, robertRuns, workspaces } = await import("./store.js");
const { sayUnprompted } = await import("./robert-outbox.js");
const { writeSetting } = await import("./settings.js");
const { actionLine, whyOf, deskLog } = await import("./robert-desk.js");

const base = `http://127.0.0.1:${PORT}/api`;
let server: any;
before(() => { server = startServer(); });
after(() => { server?.close?.(); });

const A = workspaces.create({ slug: `acme-log-${Date.now()}`, name: "Acme", config_dir: "/tmp/log-acme" } as any);
const G = workspaces.create({ slug: `globex-log-${Date.now()}`, name: "Globex", config_dir: "/tmp/log-globex" } as any);

const T0 = Date.now() - 30 * 60_000;
let n = 0;
/** One agent.step as the activity listener records it: the event's own `ws` lives in `detail`. */
function step(ws: string | null, turn: string, label: string | null, st: { icon: string; text: string; sid?: string | null; kind: string }) {
  const at = new Date(T0 + ++n * 1000).toISOString();
  activity.add({ topic: "agent.step", actor: "system", workspace_id: null, entity: null, detail: JSON.stringify({ ws, turn, step: { at, sid: null, ...st }, label }) });
}

const wakeA = randomUUID(), wakeG = randomUUID(), mineA = randomUUID(), frontA = randomUUID(), fleet = randomUUID();
step(A.id, wakeA, "woken", { icon: "👀", text: "Looked at the terminal", sid: "aaaa1111", kind: "read" });
step(A.id, wakeA, "woken", { icon: "⌨️", text: "Told it: “\"ACME-TOLD rebase first\"”", sid: "aaaa1111", kind: "act" });
step(A.id, wakeA, "woken", { icon: "🧠", text: "Saved to memory (memo)", kind: "act" });
step(A.id, wakeA, "woken", { icon: "▸", text: "mc lead list 2>&1 | head; ~/.mc/bin/mc session approve bbbb2222 merge", kind: "act" });
step(A.id, mineA, null, { icon: "✕", text: "Closed the terminal", sid: "cccc3333", kind: "act" }); // the operator's typed turn
step(A.id, frontA, "front", { icon: "↻", text: "Reopened the terminal", sid: "cccc3333", kind: "act" }); // his voice
step(G.id, wakeG, "watch", { icon: "▸", text: 'mc session close dddd4444 "GLOBEX-CLOSED superseded"', kind: "act" });
step(null, fleet, "woken", { icon: "＋", text: "Opened a new terminal", kind: "act" });
// His words for those turns: held (desk posts off), the same turn id. Globex reuses Acme's turn id on purpose.
sayUnprompted({ source: "wake", body: "ACME-WHY: it was stuck on a stale branch.", ws: A.id, turn: wakeA, episode: "session:a" });
sayUnprompted({ source: "watch", body: "GLOBEX-WHY: superseded by the new run.", ws: G.id, turn: wakeG, episode: "session:g" });
sayUnprompted({ source: "watch", body: "GLOBEX-SAME-TURN: must never ride an Acme line.", ws: G.id, turn: wakeA, episode: "session:x" });
robertRuns.record({ workspace_id: A.id, started_at: new Date(T0).toISOString(), ended_at: new Date(T0 + 90_000).toISOString(), wakes: [], outcome: "quiet" });

const json = { "content-type": "application/json" };
const admin = { ...json, "x-mc-admin": CONFIG.adminToken };
const asA = { ...json, "x-mc-workspace-token": A.token };
async function call(p: string, headers: Record<string, string>) {
  const r = await fetch(base + p, { headers });
  let out: any = null;
  try { out = await r.json(); } catch {}
  return { status: r.status, json: out, raw: JSON.stringify(out) };
}

test("a step becomes a line only when it changed something a person would want to see", () => {
  assert.equal(actionLine({ kind: "read", icon: "👀", text: "Looked at the terminal", sid: "abcd1234" }), null);
  assert.equal(actionLine({ kind: "read", icon: "👀", text: "Scanned the Desk", sid: null }), null);
  assert.deepEqual(actionLine({ kind: "act", icon: "⌨️", text: "Told it: “\"rebase on main\"”", sid: "abcd1234" }), { icon: "⌨️", text: "Told it “rebase on main”", sid: "abcd1234" });
  assert.deepEqual(actionLine({ kind: "act", icon: "🎯", text: "Picked an option (down enter)", sid: "abcd1234" }), { icon: "🎯", text: "Picked an option", sid: "abcd1234" });
  assert.deepEqual(actionLine({ kind: "act", icon: "▸", text: 'mc session close 1234abcd "PR #9 merged, goal met" 2>&1 | tail', sid: null }), { icon: "✕", text: "Closed it “PR #9 merged, goal met”", sid: "1234abcd" });
  assert.deepEqual(actionLine({ kind: "act", icon: "▸", text: "mc session approve 1234abcdef merge+deploy", sid: null }), { icon: "✓", text: "Approved the merge + deploy", sid: "1234abcd" });
  assert.deepEqual(actionLine({ kind: "act", icon: "↻", text: "Reopened the terminal", sid: "abcd1234" }), { icon: "↻", text: "Reopened it", sid: "abcd1234" });
  assert.equal(actionLine({ kind: "act", icon: "🧠", text: "Saved to memory (memo)", sid: null }), null, "housekeeping is not a line");
  assert.equal(actionLine({ kind: "act", icon: "⚡", text: "POST the API", sid: null }), null, "a call that names nothing is not a line");
  assert.equal(actionLine({ kind: "act", icon: "▸", text: 'mc pad add "x"', sid: null }), null);
});

test("the why is his words in one line: the operational mark and card markers made readable", () => {
  assert.equal(whyOf("⁣CHRONOS_OP: ::ask 12345678-aaaa-bbbb-cccc-1234567890ab::\n\nshould it merge?"), "(asked you a question) should it merge?");
  assert.equal(whyOf("   "), null);
  assert.equal(whyOf("x".repeat(400))!.length, 280);
});

test("the operator sees every workspace's moves from turns nobody typed — never his own turns, never looks", () => {
  const lines = deskLog({ limit: 30 });
  const texts = lines.map((l) => l.text);
  assert.deepEqual(texts, ["Opened a terminal", "Closed it “GLOBEX-CLOSED superseded”", "Approved the merge", "Told it “ACME-TOLD rebase first”"], "newest first");
  assert.ok(!texts.some((t) => /Reopened|Saved|Looked/.test(t)));
  const told = lines.find((l) => l.text.startsWith("Told it"))!;
  assert.equal(told.workspace_id, A.id);
  assert.equal(told.sid, "aaaa1111");
  assert.equal(told.why, "ACME-WHY: it was stuck on a stale branch.", "the turn's own words, from its own workspace's outbox");
  assert.equal(lines.find((l) => l.text.startsWith("Closed"))!.why, "GLOBEX-WHY: superseded by the new run.");
});

test("GET /robert/log: a workspace token reads its own lines and words only; the operator picks a scope", async () => {
  const mine = await call("/robert/log", asA);
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.json.lines.map((l: any) => l.text), ["Approved the merge", "Told it “ACME-TOLD rebase first”"]);
  assert.doesNotMatch(mine.raw, /GLOBEX/, "nothing of another workspace — not a line, not a why");
  assert.equal(mine.json.last_check, new Date(T0 + 90_000).toISOString());
  assert.equal((await call(`/robert/log?ws=${G.slug}`, asA)).status, 403);
  assert.equal((await call("/robert/log?ws=default", asA)).status, 403);
  assert.equal((await call("/robert/log", { ...json, "x-mc-workspace-token": "nope" })).status, 401);

  assert.deepEqual((await call(`/robert/log?ws=${G.slug}`, admin)).json.lines.map((l: any) => l.text), ["Closed it “GLOBEX-CLOSED superseded”"]);
  assert.deepEqual((await call("/robert/log?ws=default", admin)).json.lines.map((l: any) => l.text), ["Opened a terminal"]);
  assert.equal((await call("/robert/log?ws=nobody-here", admin)).status, 404);
});

test("the status line knows where Robert is switched off", async () => {
  writeSetting("robert.enabled", false, G.id);
  const all = await call("/robert/log", admin);
  assert.ok(all.json.robert_off.includes(G.id));
  assert.ok(!all.json.robert_off.includes(A.id));
  assert.deepEqual((await call("/robert/log", asA)).json.robert_off, []);
});
