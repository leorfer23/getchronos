/**
 * The draft outbox over HTTP (src/draft-outbox.ts, src/draft-outbox-routes.ts): every draft an agent
 * leaves is kept; the operator reads all of them, a workspace only its own; editing, discarding and
 * sending are his hand alone; a send needs the hash of the draft as it is now, runs once, inside the
 * draft's own workspace, and only with both executor switches on. The sender here is a stand-in that
 * counts — the real one (one process, the exact gate) is in src/draft-outbox-gate.test.ts.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { CONFIG } from "./config.js";
import { robertToken } from "./authz.js";
import { db, inbox, kv, sessions, workspaces } from "./store.js";
import { drafts, DRAFTS_CAP } from "./store/drafts.js";
import { executorStore } from "./store/executor.js";
import { requests } from "./store/requests.js";
import { writeSetting, _resetSettingsCache } from "./settings.js";
import * as L from "./ledger.js";
import * as O from "./draft-outbox.js";
import { outboxHash } from "./draft-outbox-model.js";
import { slackSendUnavailable, type SlackMessage } from "./draft-sender.js";
import { mountDraftOutboxRoutes } from "./draft-outbox-routes.js";

L.setLedgerPhaseProvider(() => ({ phase: "your_turn", line: "finished its turn" }));
L.setLedgerProgressProvider(() => null);

let server: any;
let base = "";
before(async () => {
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountDraftOutboxRoutes(api);
  app.use("/api", api);
  await new Promise<void>((ok) => { server = app.listen(0, "127.0.0.1", () => ok()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(() => { server?.close?.(); O.setOutboxSender(null); });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc-outbox-"));
const NO_MANAGED = path.join(tmp, "no-managed-settings.json");
const mkWs = (slug: string, o: Record<string, unknown> = {}) =>
  workspaces.create({ slug: `${slug}-${Math.random().toString(36).slice(2, 8)}`, name: slug, config_dir: path.join(tmp, `cfg-${slug}-${Math.random().toString(36).slice(2, 8)}`), slack_config: { enabled: true }, ...o } as any);
const A = mkWs("acme");
const B = mkWs("initech");
const ADMIN = { "x-mc-admin": CONFIG.adminToken };
const HAND = { ...ADMIN, "x-mc-operator": "1" };
const asA = { "x-mc-workspace-token": workspaces.get(A.id)!.token! };
const asB = { "x-mc-workspace-token": workspaces.get(B.id)!.token! };
const lead = sessions.create({ workspace_id: A.id, role: "lead", cwd: tmp } as any);

async function call(method: string, p: string, headers: Record<string, string> = {}, body?: unknown) {
  const r = await fetch(base + p, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: any = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json };
}

let sent: Array<{ ws: string; m: SlackMessage }> = [];
let outcome: any = { ok: true, ts: "1732400000.000100", permalink: "https://acme.slack.com/archives/C0ACME0001/p1732400000000100" };
let hold: Promise<void> | null = null;
const standIn = (unavailable: (ws: any) => string | null = () => null): O.OutboxSender => ({
  unavailable,
  send: async (ws, m) => { sent.push({ ws: ws.id, m }); if (hold) await hold; return outcome; },
});

const slack = (ws: any, o: Partial<O.DraftSource> = {}) =>
  O.keepDraft({ workspace_id: ws.id, session_id: null, run_id: `run-${Math.random()}`, origin: "reply to the partners", label: "Slack draft → #partners", kind: "slack", channel: "#partners", channel_id: "C0ACME0001", text: "Hi team.\nSecond line.  ", ...o })!;

beforeEach(() => {
  db.exec("DELETE FROM drafts; DELETE FROM outbox_approvals; DELETE FROM executor_log;");
  for (const k of ["executor.enabled", "executor.send_draft"]) writeSetting(k, null);
  _resetSettingsCache();
  writeSetting("executor.enabled", true);
  writeSetting("executor.send_draft", true);
  sent = [];
  hold = null;
  outcome = { ok: true, ts: "1732400000.000100", permalink: "https://acme.slack.com/archives/C0ACME0001/p1732400000000100" };
  O.setOutboxSender(standIn());
});

test("a draft is kept whole: where it goes, the words verbatim, its workspace and where it came from", async () => {
  const d = slack(A, { thread_ts: "1732300000.000200" });
  const r = await call("GET", "/outbox", ADMIN);
  assert.equal(r.status, 200);
  assert.equal(r.json.drafts.length, 1);
  const v = r.json.drafts[0];
  assert.deepEqual(v.workspace, { id: A.id, slug: A.slug, name: A.name });
  assert.equal(v.origin, "reply to the partners");
  assert.deepEqual(v.destination, { channel: "#partners", channel_id: "C0ACME0001", thread_ts: "1732300000.000200", to: null, subject: null, hint: null });
  assert.equal(v.text, "Hi team.\nSecond line.  ", "not even trimmed");
  assert.equal(v.state, "open");
  assert.equal(v.edited, false);
  assert.equal(v.hash, outboxHash({ kind: "slack", dest: "C0ACME0001", thread_ts: "1732300000.000200", text: d.text }));
  assert.equal(v.sendable, true);
  assert.deepEqual(r.json.sending, { enabled: true, why: null });
});

test("the wall: a workspace token lists only its own drafts, whatever it asks for; the operator sees all", async () => {
  const a = slack(A);
  const b = slack(B, { text: "Initech only" });
  const orphan = O.keepDraft({ workspace_id: null, run_id: "r-none", kind: "slack", channel: "#x", channel_id: "C0NONE00001", text: "nobody's" })!;
  assert.deepEqual((await call("GET", "/outbox", ADMIN)).json.drafts.map((d: any) => d.id).sort(), [a.id, b.id, orphan.id].sort());
  for (const q of ["", `?workspace=${B.id}`, `?workspace=${B.slug}`, "?state=all"]) {
    const mine = await call("GET", `/outbox${q}`, asA);
    assert.deepEqual(mine.json.drafts.map((d: any) => d.id), [a.id], `A's token ${q}`);
    assert.ok(!JSON.stringify(mine.json).includes("Initech only"));
  }
  assert.deepEqual((await call("GET", "/outbox", asB)).json.drafts.map((d: any) => d.id), [b.id]);
  // A project Robert reads its own workspace; the fleet-wide one reads all (as on the ledger); none writes.
  assert.deepEqual((await call("GET", "/outbox", { "x-mc-admin": robertToken(A.id, "rw") })).json.drafts.map((d: any) => d.id), [a.id]);
  assert.equal((await call("GET", "/outbox", { "x-mc-admin": robertToken(null, "rw") })).json.drafts.length, 3);
  assert.equal((await call("GET", `/outbox?workspace=${B.id}`, ADMIN)).json.drafts.length, 1, "the operator picks one");
  assert.equal((await call("GET", "/outbox")).status, 401, "no token, no outbox");
  assert.equal((await call("GET", "/outbox", { "x-mc-workspace-token": "nope" })).status, 401);
  assert.equal((await call("GET", "/outbox?state=bogus", ADMIN)).status, 400);
});

test("every write is the operator's hand only: no workspace, Lead, session or Robert credential edits, discards or sends", async () => {
  const d = slack(A);
  const hash = O.hashOf(d);
  const forge = { "x-mc-operator": "1" };
  const agents: Array<[string, Record<string, string>]> = [
    ["the draft's own workspace token", { ...asA, ...forge }],
    ["another workspace's token", { ...asB, ...forge }],
    ["a Lead", { "x-mc-lead": sessions.leadToken(lead.id)!, ...asA, ...forge }],
    ["project Robert rw (operator lane)", { "x-mc-admin": robertToken(A.id, "rw", "operator"), ...forge }],
    ["project Robert rw (wake lane)", { "x-mc-admin": robertToken(A.id, "rw", "wake"), ...forge }],
    ["project Robert ro", { "x-mc-admin": robertToken(A.id, "ro", "operator"), ...forge }],
    ["the fleet-wide Robert", { "x-mc-admin": robertToken(null, "rw", "operator"), ...forge }],
    ["the admin token beside a workspace token", { ...ADMIN, ...asA, ...forge }],
    ["the admin token beside a session header", { ...ADMIN, "x-mc-session": "s1", ...forge }],
    ["the admin token beside an agent header", { ...ADMIN, "x-mc-agent": "robert", ...forge }],
    ["the admin token beside a Lead header", { ...ADMIN, "x-mc-lead": sessions.leadToken(lead.id)!, ...forge }],
    ["the admin token without the operator's hand", { ...ADMIN }],
    ["no token", { ...forge }],
  ];
  for (const [who, h] of agents) {
    assert.equal((await call("PATCH", `/outbox/${d.id}`, h, { text: "changed" })).status, 403, `${who} edits`);
    assert.equal((await call("POST", `/outbox/${d.id}/discard`, h, {})).status, 403, `${who} discards`);
    assert.equal((await call("POST", `/outbox/${d.id}/send`, h, { target_hash: hash })).status, 403, `${who} sends`);
  }
  const row = drafts.get(d.id)!;
  assert.equal(row.state, "open");
  assert.equal(row.edited_text, null);
  assert.equal(sent.length, 0, "nothing was sent");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox_approvals").get().n, 0, "no approval came to exist");
  // The same routes answer his hand — so a refusal above was the guard, not a missing route.
  assert.equal((await call("PATCH", `/outbox/${d.id}`, HAND, { text: "changed" })).status, 200);
});

test("the yes: sent once, exactly the words and destination he approved, through the draft's own workspace, and logged", async () => {
  const d = slack(A, { thread_ts: "1732300000.000200" });
  const hash = O.hashOf(d);
  const r = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash, words: "send it", surface: "desk" });
  assert.equal(r.status, 200);
  assert.equal(r.json.sent, true);
  assert.equal(r.json.execution.status, "sent");
  assert.equal(r.json.draft.state, "sent");
  assert.deepEqual(r.json.draft.sent.ts, "1732400000.000100");
  assert.match(r.json.draft.sent.permalink, /^https:\/\/acme\.slack\.com\//);
  assert.deepEqual(sent, [{ ws: A.id, m: { channel_id: "C0ACME0001", thread_ts: "1732300000.000200", text: "Hi team.\nSecond line.  ", hash } }]);
  const log = executorStore.logRows({ workspace_id: A.id });
  assert.equal(log.length, 1);
  assert.equal(log[0].action, "send_draft");
  assert.equal(log[0].status, "done");
  assert.equal(log[0].approved_hash, hash);
  assert.equal(log[0].live_hash, hash);
  assert.equal(log[0].words, "send it");
  assert.equal(log[0].surface, "desk");
  assert.equal(log[0].how, "tap");
  // Single use: the same yes again finds nothing to send; the approval itself cannot be run twice.
  const again = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash });
  assert.equal(again.status, 409);
  assert.equal(again.json.code, "state");
  const a = db.prepare("SELECT * FROM outbox_approvals").all() as any[];
  assert.equal(a.length, 1);
  assert.equal(a[0].result, "sent");
  const replay = await O.executeOutboxApproval(a[0].id);
  assert.equal(replay.status, "refused");
  assert.equal(replay.code, "replay");
  assert.equal(sent.length, 1, "one send, ever");
  assert.equal((await call("GET", "/outbox", ADMIN)).json.drafts.length, 0, "a sent draft leaves the default list");
  assert.equal((await call("GET", "/outbox?state=sent", ADMIN)).json.drafts[0].id, d.id);
});

test("a yes that does not name the draft as it is now is a 409 with the current hash — and editing is what moves it", async () => {
  const d = slack(A);
  const first = O.hashOf(d);
  const stale = "sha256:" + "0".repeat(64);
  const wrong = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: stale });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.json.code, "moved");
  assert.equal(wrong.json.target_hash, first);
  assert.equal((await call("POST", `/outbox/${d.id}/send`, HAND, {})).status, 400, "a send with no hash is no yes");

  const e = await call("PATCH", `/outbox/${d.id}`, HAND, { text: "Hi team — tomorrow instead." });
  assert.equal(e.status, 200);
  assert.equal(e.json.draft.edited, true);
  assert.equal(e.json.draft.text, "Hi team — tomorrow instead.");
  assert.equal(e.json.draft.original_text, "Hi team.\nSecond line.  ", "the agent's words are kept");
  assert.notEqual(e.json.draft.hash, first);
  // The yes he gave to the old words covers nothing now.
  const old = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: first });
  assert.equal(old.status, 409);
  assert.equal(old.json.target_hash, e.json.draft.hash);
  assert.equal(sent.length, 0);
  const ok = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: e.json.draft.hash });
  assert.equal(ok.json.sent, true);
  assert.equal(sent[0].m.text, "Hi team — tomorrow instead.");
  assert.equal(sent[0].m.hash, e.json.draft.hash);
  // His words set back to the agent's are no edit; an empty edit is refused; a sent draft is not edited.
  const d2 = slack(A, { text: "two" });
  await call("PATCH", `/outbox/${d2.id}`, HAND, { text: "2" });
  const back = await call("PATCH", `/outbox/${d2.id}`, HAND, { text: "two" });
  assert.equal(back.json.draft.edited, false);
  assert.equal(back.json.draft.hash, O.hashOf(d2));
  assert.equal((await call("PATCH", `/outbox/${d2.id}`, HAND, { text: "   " })).status, 400);
  assert.equal((await call("PATCH", `/outbox/${d.id}`, HAND, { text: "late" })).status, 409);
  assert.equal((await call("PATCH", "/outbox/nope", HAND, { text: "x" })).status, 404);
});

test("an edit that lands between the yes and the send stops it: the approval is for the hash, not the row", async () => {
  const d = slack(A);
  const a = drafts.createApproval({ draft_id: d.id, workspace_id: A.id, target_hash: O.hashOf(d), approved_by: "operator", surface: "desk", how: "tap", words: null, expires_at: new Date(Date.now() + 60_000).toISOString() });
  drafts.setEdited(d.id, "other words");
  const x = await O.executeOutboxApproval(a.id);
  assert.equal(x.status, "refused");
  assert.equal(x.code, "moved");
  assert.equal(sent.length, 0);
  assert.equal(drafts.get(d.id)!.state, "open");
});

test("an approval expires, and one for another workspace's draft is refused at the wall", async () => {
  const d = slack(A);
  const late = drafts.createApproval({ draft_id: d.id, workspace_id: A.id, target_hash: O.hashOf(d), approved_by: "operator", surface: "desk", how: "tap", words: null, expires_at: new Date(Date.now() - 1000).toISOString() });
  const x = await O.executeOutboxApproval(late.id);
  assert.equal(x.code, "expired");
  assert.equal((await O.executeOutboxApproval(late.id)).code, "replay", "expired is used up too");
  const foreign = drafts.createApproval({ draft_id: d.id, workspace_id: B.id, target_hash: O.hashOf(d), approved_by: "operator", surface: "desk", how: "tap", words: null, expires_at: new Date(Date.now() + 60_000).toISOString() });
  assert.equal((await O.executeOutboxApproval(foreign.id)).code, "wall");
  assert.equal((await O.executeOutboxApproval("no-such-approval")).code, "not_found");
  assert.equal(sent.length, 0);
  assert.deepEqual(executorStore.logRows({}).map((r) => r.code).sort(), ["expired", "not_found", "replay", "wall"]);
});

test("two yeses racing send one message", async () => {
  const d = slack(A);
  const hash = O.hashOf(d);
  let release!: () => void;
  hold = new Promise<void>((ok) => { release = ok; });
  const one = call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash });
  await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(drafts.get(d.id)!.state, "sending");
  const two = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash });
  assert.equal(two.status, 409);
  assert.equal(two.json.code, "state");
  assert.equal((await call("PATCH", `/outbox/${d.id}`, HAND, { text: "mid-send" })).status, 409, "no edit while it is going out");
  assert.equal((await call("POST", `/outbox/${d.id}/discard`, HAND, {})).status, 409);
  release();
  assert.equal((await one).json.sent, true);
  assert.equal(sent.length, 1);
});

test("discard: it leaves the list, and nothing sends it afterwards", async () => {
  const d = slack(A);
  const hash = O.hashOf(d);
  const r = await call("POST", `/outbox/${d.id}/discard`, HAND, {});
  assert.equal(r.status, 200);
  assert.equal(r.json.draft.state, "discarded");
  assert.equal((await call("GET", "/outbox", ADMIN)).json.drafts.length, 0);
  const s = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash });
  assert.equal(s.status, 409);
  assert.equal(s.json.code, "state");
  assert.equal((await call("POST", `/outbox/${d.id}/discard`, HAND, {})).status, 409);
  assert.equal((await call("POST", "/outbox/nope/discard", HAND, {})).status, 404);
  assert.equal(sent.length, 0);
});

test("switches off (the default): a yes spawns nothing, writes no approval, and the draft stays open", async () => {
  const d = slack(A);
  const hash = O.hashOf(d);
  for (const off of [["executor.enabled"], ["executor.send_draft"], ["executor.enabled", "executor.send_draft"]]) {
    writeSetting("executor.enabled", true);
    writeSetting("executor.send_draft", true);
    for (const k of off) writeSetting(k, null);
    _resetSettingsCache();
    const r = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash });
    assert.equal(r.status, 409, off.join("+"));
    assert.equal(r.json.code, "off");
    assert.equal((await call("GET", "/outbox", ADMIN)).json.sending.enabled, false);
  }
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox_approvals").get().n, 0);
  assert.equal(drafts.get(d.id)!.state, "open");
  // Switched off between the yes and the run: the claimed approval is refused, nothing spawns.
  writeSetting("executor.enabled", true);
  writeSetting("executor.send_draft", true);
  const a = drafts.createApproval({ draft_id: d.id, workspace_id: A.id, target_hash: hash, approved_by: "operator", surface: "desk", how: "tap", words: null, expires_at: new Date(Date.now() + 60_000).toISOString() });
  writeSetting("executor.send_draft", false);
  assert.equal((await O.executeOutboxApproval(a.id)).code, "off");
  assert.equal(sent.length, 0);
});

test("the settings are off unless he turns them on", () => {
  for (const k of ["executor.enabled", "executor.send_draft"]) writeSetting(k, null);
  _resetSettingsCache();
  assert.deepEqual(O.sendingStatus(A.id).enabled, false);
});

test("what cannot be sent from here says why, and is never handed to the sender", async () => {
  const named = slack(A, { channel: "#partners", channel_id: null });
  const email = O.keepDraft({ workspace_id: A.id, run_id: "r-mail", kind: "email", to: "Ana@Example.test", subject: "Q3", text: "Numbers attached." })!;
  const badThread = slack(A, { thread_ts: "yesterday", channel_id: "C0ACME0002" });
  const orphan = O.keepDraft({ workspace_id: null, run_id: "r-none", kind: "slack", channel_id: "C0NONE00001", text: "nobody's" })!;
  const list = (await call("GET", "/outbox", ADMIN)).json.drafts;
  for (const d of [named, email, badThread, orphan]) {
    const v = list.find((x: any) => x.id === d.id);
    assert.equal(v.sendable, false, d.id);
    assert.ok(v.unsendable_why);
    const r = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: v.hash });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "no_sender");
  }
  assert.deepEqual(list.find((x: any) => x.id === email.id).destination, { channel: null, channel_id: null, thread_ts: null, to: "Ana@Example.test", subject: "Q3", hint: null });
  assert.equal(sent.length, 0);
  // He can still edit and discard them.
  assert.equal((await call("PATCH", `/outbox/${email.id}`, HAND, { text: "Numbers below." })).status, 200);
  // A weak spoken yes sends nothing.
  const d = slack(A, { channel_id: "C0ACME0003" });
  const weak = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: O.hashOf(d), by: "phone-voice:weak" });
  assert.equal(weak.status, 409);
  assert.equal(weak.json.code, "weak");
  assert.equal(sent.length, 0);
});

test("a workspace sends only through a Slack that is its own: off, or on a shared profile, nothing goes", async () => {
  O.setOutboxSender(standIn((ws) => slackSendUnavailable(ws, NO_MANAGED)));
  const own = slack(A);
  assert.equal((await call("POST", `/outbox/${own.id}/send`, HAND, { target_hash: O.hashOf(own) })).json.sent, true, "its own profile, Slack on");
  const off = mkWs("slackoff", { slack_config: { enabled: false } });
  const shared1 = mkWs("shared1");
  const shared2 = mkWs("shared2", { config_dir: workspaces.get(shared1.id)!.config_dir });
  for (const ws of [off, shared1, shared2]) {
    const d = slack(ws);
    const r = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: O.hashOf(d) });
    assert.equal(r.status, 409, ws.slug);
    assert.equal(r.json.code, "no_sender");
    assert.equal(r.json.draft.sendable, false);
  }
  assert.deepEqual(sent.map((s) => s.ws), [A.id]);
  // A managed policy that turns hooks off would leave the send unchecked: refused.
  const managed = path.join(tmp, "managed.json");
  fs.writeFileSync(managed, JSON.stringify({ disableAllHooks: true }));
  assert.match(slackSendUnavailable(workspaces.get(A.id)!, managed)!, /hooks off/);
  for (const ws of [off, shared1, shared2]) workspaces.update(ws.id, { archived: 1 } as any);
});

test("a failed send leaves the draft failed with the reason, re-askable by a new yes — never retried on its own", async () => {
  const d = slack(A);
  const hash = O.hashOf(d);
  outcome = { ok: false, code: "refused", error: "the send gate refused the call", maybe_sent: false };
  const r = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash });
  assert.equal(r.status, 200);
  assert.equal(r.json.sent, false);
  assert.equal(r.json.execution.status, "failed");
  assert.equal(r.json.draft.state, "failed");
  assert.equal(r.json.draft.error, "the send gate refused the call");
  assert.equal(r.json.draft.maybe_sent, false);
  assert.equal(sent.length, 1, "one attempt");
  assert.equal((await call("GET", "/outbox", ADMIN)).json.drafts[0].state, "failed", "still in front of him");
  // Let through and never confirmed: it says so, loudly.
  outcome = { ok: false, code: "timeout", error: "the send did not finish in time", maybe_sent: true };
  const t = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash });
  assert.equal(t.json.draft.maybe_sent, true);
  assert.match(t.json.execution.say.en, /check Slack/);
  // A new yes, a new approval, a new attempt.
  outcome = { ok: true, ts: null, permalink: null };
  const again = await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: hash });
  assert.equal(again.json.sent, true);
  assert.equal(again.json.draft.maybe_sent, false);
  assert.equal(sent.length, 3);
  assert.deepEqual(executorStore.logRows({ workspace_id: A.id }).map((x) => x.status), ["done", "failed", "failed"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox_approvals").get().n, 3, "one approval per yes");
});

test("the same terminal drafting again to the same place replaces its open draft under a new id; another place is another draft", () => {
  const s = sessions.create({ workspace_id: A.id, cwd: tmp, goal: "answer the partners" } as any);
  const one = O.keepDraft({ workspace_id: A.id, session_id: s.id, kind: "slack", channel: "#partners", channel_id: "C0ACME0001", text: "v1" })!;
  const two = O.keepDraft({ workspace_id: A.id, session_id: s.id, kind: "slack", channel: "#partners", channel_id: "C0ACME0001", text: "v2" })!;
  const thread = O.keepDraft({ workspace_id: A.id, session_id: s.id, kind: "slack", channel: "#partners", channel_id: "C0ACME0001", thread_ts: "1732300000.000200", text: "in the thread" })!;
  const other = O.keepDraft({ workspace_id: A.id, session_id: s.id, kind: "slack", channel: "#sales", channel_id: "C0ACME0009", text: "v1" })!;
  assert.notEqual(one.id, two.id);
  assert.equal(drafts.get(one.id)!.state, "discarded");
  assert.deepEqual(drafts.list({ workspace_id: A.id, states: ["open"] }).map((d) => d.id).sort(), [two.id, thread.id, other.id].sort());
  assert.equal(O.keepDraft({ workspace_id: A.id, session_id: s.id, kind: "slack", channel: "#partners", text: "" }), null, "no words, nothing to keep");
  assert.equal(O.keepDraft({ workspace_id: A.id, session_id: s.id, kind: "slack", channel: "#partners", text: null }), null);
});

test("a sent draft answers the ledger's send question for it", async () => {
  db.exec("DELETE FROM request_checks; DELETE FROM request_decisions; DELETE FROM request_deliverables; DELETE FROM request_terminals; DELETE FROM requests;");
  L.resetLedgerMemory();
  kv.set("ledger.since", "2000-01-01T00:00:00.000Z");
  const s = sessions.create({ workspace_id: A.id, cwd: tmp, goal: "answer the partners", goal_kind: "investigation", created_by: "operator" } as any);
  L.onLedgerEvent({ topic: "session.started", session_id: s.id });
  L.noteDraft(s.id, { label: "Slack draft → #partners", tool: { name: "mcp__slack__slack_send_message_draft" }, target: { channel: "slack", to: "#partners", hash: "sha256:" + "a".repeat(64) } });
  const rid = requests.primaryAt(s.id)!.request_id;
  assert.equal(requests.items(rid).filter((i) => i.action === "send" && i.status === "open").length, 1);
  const d = O.keepDraft({ workspace_id: A.id, session_id: s.id, kind: "slack", channel: "#partners", channel_id: "C0ACME0001", text: "Hi" })!;
  assert.equal((await call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: O.hashOf(d) })).json.sent, true);
  assert.equal(requests.deliverables(rid).find((x) => x.kind === "slack_draft")!.state, "sent");
  assert.equal(requests.items(rid).filter((i) => i.action === "send" && i.status === "open").length, 0, "he is not asked again on the phone");
});

test("a restart: an unused yes is void, and a draft caught mid-send is failed — maybe sent only if the gate had let it through", async () => {
  const d1 = slack(A);
  const d2 = slack(A, { channel_id: "C0ACME0002" });
  const d3 = slack(A, { channel_id: "C0ACME0003" });
  const mk = (d: any) => drafts.createApproval({ draft_id: d.id, workspace_id: A.id, target_hash: O.hashOf(d), approved_by: "operator", surface: "desk", how: "tap", words: null, expires_at: new Date(Date.now() + 60_000).toISOString() });
  const unused = mk(d1);
  const before = mk(d2);
  const afterGate = mk(d3);
  const at = new Date().toISOString();
  for (const [a, d] of [[before, d2], [afterGate, d3]] as const) { drafts.claimApproval(a.id, at); drafts.claimForSend(d.id); }
  assert.equal(drafts.passGate(afterGate.id, "flag", afterGate.target_hash, at), true);
  assert.deepEqual(O.startDraftOutbox(), { voided: 1, interrupted: 2 });
  assert.equal((await O.executeOutboxApproval(unused.id)).code, "replay", "never run late");
  assert.equal(drafts.get(d1.id)!.state, "open");
  assert.equal(drafts.get(d2.id)!.state, "failed");
  assert.equal(drafts.get(d2.id)!.maybe_sent, 0);
  assert.equal(drafts.get(d3.id)!.state, "failed");
  assert.equal(drafts.get(d3.id)!.maybe_sent, 1);
  assert.match(drafts.get(d3.id)!.error!, /check Slack/);
  assert.equal(sent.length, 0);
});

test("the gate's pass: once per layer, only in flight, only with the secret, the hash and the approval's own workspace", () => {
  const d = slack(A);
  const hash = O.hashOf(d);
  const a = drafts.createApproval({ draft_id: d.id, workspace_id: A.id, target_hash: hash, approved_by: "operator", surface: "desk", how: "tap", words: null, expires_at: new Date(Date.now() + 60_000).toISOString() });
  const gate = `${a.id}.${a.gate_secret}`;
  assert.equal(O.gatePass(gate, hash, "flag", A.id).pass, false, "not claimed yet: nothing is in flight");
  drafts.claimApproval(a.id, new Date().toISOString());
  assert.equal(O.gatePass(`${a.id}.${"0".repeat(48)}`, hash, "flag", A.id).pass, false, "wrong secret");
  assert.equal(O.gatePass(a.id, hash, "flag", A.id).pass, false, "no secret");
  assert.equal(O.gatePass(gate, hash, "flag", B.id).pass, false, "another workspace's token");
  assert.equal(O.gatePass(gate, hash, "flag", null).pass, false, "the operator's or no token");
  assert.equal(O.gatePass(gate, "sha256:" + "1".repeat(64), "flag", A.id).pass, false, "other words");
  assert.equal(O.gatePass(gate, hash, "bogus", A.id).pass, false);
  assert.equal(O.gatePass(gate, hash, "flag", A.id).pass, true);
  assert.equal(O.gatePass(gate, hash, "flag", A.id).pass, false, "a second call finds it spent");
  assert.equal(O.gatePass(gate, hash, "profile", A.id).pass, true, "the profile's own hook has its own single pass");
  assert.equal(O.gatePass(gate, hash, "profile", A.id).pass, false);
  drafts.finishApproval(a.id, "sent");
  const b = drafts.createApproval({ draft_id: d.id, workspace_id: A.id, target_hash: hash, approved_by: "operator", surface: "desk", how: "tap", words: null, expires_at: new Date(Date.now() + 60_000).toISOString() });
  drafts.claimApproval(b.id, new Date().toISOString());
  drafts.finishApproval(b.id, "failed");
  assert.equal(O.gatePass(`${b.id}.${b.gate_secret}`, hash, "flag", A.id).pass, false, "concluded: no longer in flight");
});

test("retention: the table is capped, finished drafts go first, one being sent never goes", () => {
  const open = slack(A, { channel_id: "C0ACME0001" });
  const done = slack(A, { channel_id: "C0ACME0002" });
  drafts.discard(done.id, null);
  const going = slack(A, { channel_id: "C0ACME0003" });
  drafts.claimForSend(going.id);
  const newer = slack(A, { channel_id: "C0ACME0004" });
  assert.equal(drafts.prune(DRAFTS_CAP), 0, "under the cap nothing goes");
  assert.equal(drafts.prune(3), 1);
  assert.equal(drafts.get(done.id), undefined, "the finished one went first, though it is not the oldest");
  assert.equal(drafts.prune(1), 2);
  assert.ok(drafts.get(going.id), "mid-send stays");
  assert.equal(drafts.get(open.id), undefined);
  assert.equal(drafts.get(newer.id), undefined);
});

test("a headless run's drafts are kept at its end: the ids its tool call carried, its job as the origin", async () => {
  const { events, jobs, runs } = await import("./store.js");
  const { keepRunDrafts } = await import("./draft-notify.js");
  const j = jobs.create({ name: "weekly update", goal: "x", workspace_id: A.id, trigger_type: "manual" } as any);
  const r = runs.create(j.id, "manual");
  events.add(r.id, "assistant", { type: "assistant", message: { content: [
    { type: "tool_use", name: "mcp__slack__slack_send_message_draft", input: { channel_id: "C0ACME0001", message: "EOW update", thread_ts: "1732300000.000200" } },
    { type: "tool_use", name: "mcp__slack__slack_send_message_draft", input: { channel_name: "#team", message: "by name only" } },
    { type: "tool_use", name: "mcp__claude_ai_Gmail__create_draft", input: { to: ["ana@example.test"], subject: "Q3", body: "Numbers." } },
    { type: "tool_use", name: "mcp__slack__slack_read_channel", input: {} },
  ] } });
  keepRunDrafts(r.id, A.id, "job weekly update");
  const rows = drafts.list({ workspace_id: A.id }).sort((a, b) => a.text.localeCompare(b.text));
  assert.deepEqual(rows.map((d) => [d.kind, d.channel, d.channel_id, d.thread_ts, d.to_addr, d.subject, d.text, d.origin, d.run_id === r.id]), [
    ["slack", "#team", null, null, null, null, "by name only", "job weekly update", true],
    ["slack", "C0ACME0001", "C0ACME0001", "1732300000.000200", null, null, "EOW update", "job weekly update", true],
    ["email", null, null, null, "ana@example.test", "Q3", "Numbers.", "job weekly update", true],
  ]);
  assert.deepEqual(rows.map((d) => O.viewOf(d).sendable), [false, true, false]);
});

test("the source holds the line: only the send route carries out a yes, and no route takes an approval id", () => {
  const src = path.dirname(new URL(import.meta.url).pathname);
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name)) files.push(p);
    }
  };
  walk(src);
  const using = (re: RegExp) => files.filter((f) => re.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(src, f)).sort();
  assert.deepEqual(using(/\bsendApproved\b/), ["draft-outbox-routes.ts", "draft-outbox.ts"]);
  assert.deepEqual(using(/\bexecuteOutboxApproval\b/), ["draft-outbox.ts"]);
  assert.deepEqual(using(/\b(createApproval|claimApproval|claimForSend)\b/).filter((f) => !f.startsWith("store/")), ["draft-outbox.ts", "executor.ts"]);
  assert.deepEqual(using(/\bsendSlackViaProfile\b/), ["draft-outbox.ts", "draft-sender.ts"]);
  const routes = fs.readFileSync(path.join(src, "draft-outbox-routes.ts"), "utf8");
  assert.doesNotMatch(routes, /approval_id|req\.(body|params|query)\.approval/);
});

test("a draft says what it answers from its own workspace's inbox — never another's", () => {
  const key = "C0HINT0001:1794200000.000100";
  inbox.add({ workspace_id: B.id, source: "slack", kind: "mention", external_key: key, title: "B's thread", actor: "Bob", thread_key: key } as any);
  const d = O.keepDraft({ workspace_id: A.id, session_id: "s-hint", kind: "slack", channel: "C0HINT0001", channel_id: "C0HINT0001", thread_ts: "1794200000.000100", text: "hello" })!;
  assert.equal(O.viewOf(d).destination.hint, null, "the same thread key in another workspace names nothing here");
  inbox.add({ workspace_id: A.id, source: "slack", kind: "mention", external_key: key, title: "Can you check the dashboard?", actor: "Ana", url: "https://acme.slack.com/archives/C0HINT0001/p1794200000000100", thread_key: key } as any);
  assert.deepEqual(O.viewOf(d).destination.hint, { title: "Can you check the dashboard?", actor: "Ana", kind: "mention", url: "https://acme.slack.com/archives/C0HINT0001/p1794200000000100" });
  // No thread: the newest row of that conversation names it.
  const top = O.keepDraft({ workspace_id: A.id, session_id: "s-hint2", kind: "slack", channel: "C0HINT0001", channel_id: "C0HINT0001", text: "hello" })!;
  assert.equal(O.viewOf(top).destination.hint?.actor, "Ana");
  assert.equal(O.viewOf(O.keepDraft({ workspace_id: A.id, session_id: "s-hint3", kind: "slack", channel: "C0NOBODY01", channel_id: "C0NOBODY01", text: "x" })!).destination.hint, null);
});

// ── a draft he already sent himself, seen by the workspace's Slack triage ──
test("sent in Slack: the draft's own workspace closes it with the evidence; nothing is sent; no other workspace or Robert can", async () => {
  const d = slack(A);
  const ev = { evidence: "you wrote to Ana at 14:02" };
  assert.equal((await call("POST", `/outbox/${d.id}/sent-elsewhere`, asB, ev)).status, 404, "another workspace sees nothing");
  assert.notEqual((await call("POST", `/outbox/${d.id}/sent-elsewhere`, { "x-mc-admin": robertToken(null, "rw", "operator"), "x-mc-operator": "1" }, ev)).status, 200, "not a Robert");
  assert.equal((await call("POST", `/outbox/${d.id}/sent-elsewhere`, asA, { evidence: "" })).status, 400);
  assert.equal(drafts.get(d.id)!.state, "open");
  const r = await call("POST", `/outbox/${d.id}/sent-elsewhere`, asA, ev);
  assert.equal(r.status, 200);
  assert.equal(r.json.draft.state, "discarded");
  assert.equal(r.json.draft.error, O.SENT_ELSEWHERE + "you wrote to Ana at 14:02");
  assert.equal(sent.length, 0);
  assert.deepEqual((await call("GET", "/outbox", ADMIN)).json.drafts, [], "gone from the live list");
  assert.equal((await call("POST", `/outbox/${d.id}/sent-elsewhere`, asA, ev)).status, 409, "once");
  const e = O.keepDraft({ workspace_id: A.id, run_id: "r-mail", kind: "email", to: "ana@acme.test", subject: "Hi", text: "Hello" } as any)!;
  assert.equal((await call("POST", `/outbox/${e.id}/sent-elsewhere`, asB, ev)).status, 404, "another workspace's email neither");
  const m = await call("POST", `/outbox/${e.id}/sent-elsewhere`, asA, ev);
  assert.equal(m.status, 200);
  assert.equal(m.json.draft.error, O.SENT_BY_EMAIL + "you wrote to Ana at 14:02");
});
