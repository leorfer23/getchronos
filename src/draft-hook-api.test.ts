/**
 * The draft hook as mounted on the real API (api.ts): the check before a draft saves is refused once and
 * scoped to the terminal's own workspace; after it saves, the words go on the operator's clipboard only
 * while he is talking to that terminal, and the answer says so (and whether it is a thread reply).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
const PORT = await freePort();
process.env.CHRONOS_PORT = String(PORT);
process.env.CHRONOS_CLAUDE_BIN = "/usr/bin/true";

const { startServer } = await import("./api.js");
const { sessions, workspaces } = await import("./store.js");
const { setDraftClipboard, setDraftNotifier } = await import("./draft-notify.js");
const { clearDraftChecks } = await import("./draft-check.js");

const base = `http://127.0.0.1:${PORT}/api`;
let server: any;
before(() => { server = startServer(); setDraftNotifier(async () => {}, () => {}); });
after(() => { server?.close?.(); setDraftClipboard(null); setDraftNotifier(null, null); });

const mkWs = (slug: string) =>
  workspaces.create({ slug: `${slug}-${Math.random().toString(36).slice(2, 8)}`, name: slug, config_dir: `/tmp/dh-${slug}-${Math.random()}` } as any);
async function call(p: string, headers: Record<string, string>, body: unknown) {
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  let json: any = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json };
}

test("draft_check: a long draft is refused once with what to fix, the same words then pass; another workspace gets nothing", async () => {
  clearDraftChecks();
  const w = mkWs("dh-check");
  const other = mkWs("dh-other");
  const s = sessions.create({ workspace_id: w.id, cwd: "/tmp", goal: "reply in the thread", goal_kind: "investigation", created_by: "operator" } as any);
  const text = "Hey!\n--> leverage the robust new pipeline\n" + "and one more line that goes on ".repeat(12);
  const body = { event: "draft_check", draft: { kind: "slack", text } };
  const first = await call(`/sessions/${s.id}/hook`, { "x-mc-workspace-token": w.token }, body);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.refuse, true);
  assert.match(first.json.reason, /starts with an arrow/);
  const again = await call(`/sessions/${s.id}/hook`, { "x-mc-workspace-token": w.token }, body);
  assert.equal(again.json.refuse, false, "kept unchanged: it goes through");
  const fine = await call(`/sessions/${s.id}/hook`, { "x-mc-workspace-token": w.token }, { event: "draft_check", draft: { kind: "slack", text: "The report is live, October matches" } });
  assert.deepEqual(fine.json, { refuse: false, problems: [] });
  const stranger = await call(`/sessions/${s.id}/hook`, { "x-mc-workspace-token": other.token }, body);
  assert.ok([403, 404].includes(stranger.status), "another workspace's token cannot reach this terminal");
  assert.equal(sessions.get(s.id)!.status, s.status, "the card is untouched");
});

test("a saved draft goes on his clipboard only while he is talking to that terminal", async () => {
  const copied: Array<{ text: string; by: string }> = [];
  setDraftClipboard(async (text, by) => { copied.push({ text, by }); });
  const w = mkWs("dh-clip");
  const s = sessions.create({ workspace_id: w.id, cwd: "/tmp", goal: "draft the reply", goal_kind: "investigation", created_by: "operator" } as any);
  const draft = (text: string, thread = false) => ({ event: "draft", label: "Slack draft → #ops", tool: { name: "mcp__x__slack_send_message_draft" }, draft: { kind: "slack", channel: "#ops", text, ...(thread ? { thread: true } : {}) } });

  const away = await call(`/sessions/${s.id}/hook`, { "x-mc-workspace-token": w.token }, draft("numbers are up 4%"));
  assert.equal(away.status, 200, JSON.stringify(away.json));
  assert.deepEqual(away.json, { ok: true, clipboard: false, thread: false });
  assert.equal(copied.length, 0, "he never typed into it: his clipboard is left alone");

  sessions.addOperatorInputs(s.id, 1, new Date(Date.now() - 40 * 60_000).toISOString());
  assert.equal((await call(`/sessions/${s.id}/hook`, { "x-mc-workspace-token": w.token }, draft("still up 4%"))).json.clipboard, false, "40 minutes ago is not talking");

  sessions.addOperatorInputs(s.id, 1, new Date(Date.now() - 60_000).toISOString());
  const here = await call(`/sessions/${s.id}/hook`, { "x-mc-workspace-token": w.token }, draft("numbers are up 5%", true));
  assert.deepEqual(here.json, { ok: true, clipboard: true, thread: true });
  assert.deepEqual(copied, [{ text: "numbers are up 5%", by: `draft ${s.id.slice(0, 8)}` }]);

  setDraftClipboard(async () => { throw new Error("pbcopy failed"); });
  assert.equal((await call(`/sessions/${s.id}/hook`, { "x-mc-workspace-token": w.token }, draft("numbers are up 6%"))).json.clipboard, false, "a failed copy is a draft without one");
});
