/**
 * The memory loop's measuring half end to end (src/memory-signals.ts, src/memory-kpis.ts): a day of one
 * workspace — the operator's corrections in transcripts (the daemon's own lines taken out), questions
 * agents asked him, recall misses, votes, verifier rounds — harvested into signals and eval items, scored,
 * and turned into the daily row and its one line. The nightly tick, the routes, and the wall: two
 * workspaces with their own marker words never see each other's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CONFIG } from "./config.js";
import { activity, asks, db, dreamRuns, evalItems, jobs, kv, memoryKpis, memorySignals, memoryUsage, runs, sessions, workspaces } from "./store.js";
import { requests } from "./store/requests.js";
import { createNote } from "./notes.js";
import { markInput } from "./turn-source.js";
import { harvestSignals } from "./memory-signals.js";
import {
  addDays, correctionToRule, dayWindow, evalRoute, kpiLine, kpisRoute, localDay, loopSpend, MEASURE_KV, MEASURED_KV, maybeMeasureMemory,
  measureDay, measureRoute, repeatedCorrections, tokensPerSpawn,
} from "./memory-kpis.js";
import { memoryPieces } from "./memory-eval.js";
import { INDEX_SLUG } from "./memory-tree.js";
import type { GatherDeps } from "./retro-pass.js";
import type { Workspace } from "./types.js";

const DAY = "2026-11-20";
const { since: DAY_START } = dayWindow(DAY);
/** A local time on DAY, as ISO. */
const t = (h: number, m = 0) => new Date(2026, 10, 20, h, m).toISOString();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-kpis-"));
const files = new Map<string, string>();
const deps: GatherDeps = { locate: (s) => files.get(s.id) ?? null };

const mkWs = (name: string): Workspace =>
  workspaces.create({ slug: `${name}-${randomUUID().slice(0, 6)}`, name, config_dir: `/tmp/memory-kpis-test/${name}-${randomUUID()}` } as any);
const memo = (ws: Workspace, slug: string, body: string, context = false) => createNote({ workspace_id: ws.id, slug, title: slug, body, context });

function mkSession(ws: Workspace, o: { at: string; end?: string | null; goal?: string; firstPrompt?: string }) {
  const s = sessions.create({ workspace_id: ws.id, cwd: "/tmp", goal: o.goal ?? null, created_by: "operator", backend: "claude-code" } as any);
  db.prepare("UPDATE sessions SET created_at=?, ended_at=?, status=? WHERE id=?").run(o.at, o.end ?? null, o.end ? "ended" : "live", s.id);
  if (o.firstPrompt) sessions.setMeta(s.id, { first_prompt: o.firstPrompt });
  return sessions.get(s.id)!;
}

const typed = (text: string, at: string) => ({ type: "user", entrypoint: "cli", timestamp: at, origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: text } });
const dialog = (id: string, question: string, answer: string, at: string) => [
  { type: "assistant", entrypoint: "cli", timestamp: at, message: { content: [{ type: "tool_use", id, name: "AskUserQuestion", input: { questions: [{ question, header: "q", multiSelect: false, options: [] }] } }] } },
  { type: "user", entrypoint: "cli", timestamp: at, toolUseResult: { questions: [], answers: { [question]: answer } }, message: { content: [{ type: "tool_result", tool_use_id: id, content: "answered" }] } },
];
function transcript(sessionId: string, lines: unknown[]) {
  const f = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  files.set(sessionId, f);
}

function verifierRound(ws: Workspace, at: string, names: string[], sessionId: string | null) {
  const r = requests.create({ workspace_id: ws.id, words: "do the thing", via: "typed" });
  db.prepare(`INSERT INTO request_verifications (id,request_id,workspace_id,trigger,target_key,status,ready,reason,told,round,session_id,started_at,finished_at)
    VALUES (?,?,?,'outcome','k','done',0,'not ready',1,1,?,?,?)`).run(randomUUID(), r.id, ws.id, sessionId, at, at);
  for (const n of names) db.prepare("INSERT INTO request_checks (id,request_id,name,status,note,ran_by,ran_at,created_at) VALUES (?,?,?,'fail','x','verifier',?,?)").run(randomUUID(), r.id, n, at, at);
}

function loopRun(ws: Workspace, name: string, startedAt: string, cost: number) {
  const job = jobs.create({ name, goal: "x", workspace_id: ws.id, trigger_type: "manual" } as any);
  const run = runs.create(job.id, "manual");
  db.prepare("UPDATE runs SET started_at=?, cost_usd=?, status='success' WHERE id=?").run(startedAt, cost, run.id);
}

/**
 * One day in one workspace, its marker word in every piece of its text: memory that holds two rules, two
 * terminals where the operator corrects (once restating a held rule, once twice across terminals), the
 * daemon typing a line that reads like a correction, a question dialog, an `mc ask`, recalls (one empty,
 * one that missed what was opened next), a vote, a verifier round, and a dream pass that cost money.
 */
function seedDay(ws: Workspace, mark: string) {
  const branch = memo(ws, "memory-slack", `# Memory: slack\n\n- ${mark} weekly update goes to the customer channel as a draft\n`);
  memo(ws, INDEX_SLUG, `# Memory index\n\n## Slack\n- Only draft slack messages, never send them ${mark} → memory-slack\n## Exports\n- Nightly ${mark} export job writes csv files to the shared drive\n`, true);
  const s1 = mkSession(ws, { at: t(9), end: t(12), goal: `draft the ${mark} customer update`, firstPrompt: `draft the ${mark} customer update` });
  const s2 = mkSession(ws, { at: t(13), goal: `fix the ${mark} export` });
  markInput({ session_id: s1.id, workspace_id: ws.id, kind: "robert", by: "robert", text: "never deploy on fridays, robert here", at: t(10, 30) });
  transcript(s1.id, [
    typed(`draft the ${mark} customer update`, t(9, 1)),
    typed(`no, don't send it — only draft slack messages ${mark}`, t(9, 30)),
    typed("never deploy on fridays, robert here", t(10, 30)),
    typed(`always put the ${mark} csv in downloads`, t(11)),
    ...dialog("d1", `Which format should the nightly ${mark} export job write?`, "CSV files, to the shared drive", t(11, 30)),
  ]);
  transcript(s2.id, [
    typed(`fix the ${mark} export`, t(13, 1)),
    typed(`always put the ${mark} csv in downloads`, t(14)),
  ]);
  asks.create({ session_id: s2.id, workspace_id: ws.id, question: `Rotate the ${mark} key now?`, asked_by: "agent" });
  db.prepare("UPDATE asks SET status='answered', answer=?, answered_by='operator', answered_at=? WHERE workspace_id=?").run("yes, tonight", t(15), ws.id);
  memoryUsage.add({ workspace_id: ws.id, kind: "recall", query: `${mark} invoice ledger`, hits: 0, session_id: s2.id, source: "api", ts: t(13, 5) });
  memoryUsage.add({ workspace_id: ws.id, kind: "recall", query: `${mark} weekly update`, hits: 0, session_id: s1.id, source: "api", ts: t(9, 2) });
  memoryUsage.add({ workspace_id: ws.id, kind: "memo_get", ref_kind: "note", ref: branch.id, session_id: s1.id, source: "api", ts: t(9, 5) });
  memoryUsage.add({ workspace_id: ws.id, kind: "vote_stale", ref_kind: "note", ref: branch.id, query: `${mark} channel was renamed`, session_id: s1.id, source: "api", ts: t(9, 6) });
  verifierRound(ws, t(16), ["tests"], s2.id);
  loopRun(ws, `dream:${ws.slug}`, t(13), 1.25);
  loopRun(ws, `retro:${ws.slug}`, t(8), 0.15);
  loopRun(ws, `ticket:${ws.slug}`, t(8), 9.99); // not memory maintenance
  return { s1, s2, branch };
}

test("harvestSignals: his corrections (never the daemon's lines), questions with answers, misses, votes and verifier rounds — once", async () => {
  const ws = mkWs("signals");
  const { s1, branch } = seedDay(ws, "LYNX");
  const { since, until } = dayWindow(DAY);
  const h = await harvestSignals(ws, since, until, { deps });
  assert.equal(h.sessions_read, 2);
  const corr = memorySignals.list(ws.id, { kind: "correction" });
  assert.deepEqual(corr.map((c) => c.text).sort(), ["always put the LYNX csv in downloads", "always put the LYNX csv in downloads", "don't send it — only draft slack messages LYNX"]);
  assert.ok(!corr.some((c) => /fridays/.test(c.text)), "a line the daemon typed is not his correction");
  const restated = corr.find((c) => /only draft/.test(c.text))!;
  assert.ok(restated.matched && JSON.parse(restated.matched).length, "it restates a rule memory already holds");
  const askRows = memorySignals.list(ws.id, { kind: "ask" });
  assert.equal(askRows.length, 2);
  const dlg = askRows.find((a) => /format/.test(a.text))!;
  assert.equal(dlg.detail, "CSV files, to the shared drive");
  assert.ok(dlg.matched, "memory held that answer");
  assert.equal(dlg.session_id, s1.id);
  const misses = memorySignals.list(ws.id, { kind: "miss" });
  assert.deepEqual(misses.map((m) => [m.text, m.ref]).sort(), [["LYNX invoice ledger", null], ["LYNX weekly update", null], ["LYNX weekly update", branch.id]].sort());
  assert.equal(memorySignals.list(ws.id, { kind: "vote" })[0].text, "LYNX channel was renamed");
  assert.equal(memorySignals.list(ws.id, { kind: "verifier" })[0].text, "tests");
  const again = await harvestSignals(ws, since, until, { deps });
  assert.deepEqual(again.added, {}, "a second read of the same day records nothing twice");
});

test("repeatedCorrections: a restated rule, or the same correction in another terminal or an earlier day; not twice in one chat", () => {
  const sig = (text: string, session: string, matched: string | null = null) =>
    ({ id: randomUUID(), workspace_id: "w", kind: "correction", key: randomUUID(), text, detail: null, ref_kind: null, ref: null, session_id: session, matched, at: t(10), created_at: t(10), consumed_at: null } as any);
  const today = [
    sig("only draft slack messages", "s1", JSON.stringify([{ kind: "note", ref: "n1" }])),
    sig("always put the csv in downloads", "s1"),
    sig("always put the csv in downloads please", "s1"),
    sig("always put the csv in downloads", "s2"),
    sig("stop pinging me every five minutes", "s3"),
  ];
  const earlier = [sig("stop pinging me every five minutes", "s0")];
  assert.deepEqual(repeatedCorrections(today, earlier).map((c) => `${c.session_id}:${c.text}`), [
    "s1:only draft slack messages", "s2:always put the csv in downloads", "s3:stop pinging me every five minutes",
  ]);
});

test("correctionToRule: a rule that appeared after the correction gives its hours; none is waiting; one already there is not a duration", () => {
  const ws = mkWs("ctr");
  memo(ws, "memory-files", "# Memory: files\n\n- Put every csv export in the downloads folder\n");
  const until = dayWindow(DAY).until;
  memorySignals.add({ workspace_id: ws.id, kind: "correction", key: "c1", text: "put every csv export in the downloads folder", at: t(9) });
  memorySignals.add({ workspace_id: ws.id, kind: "correction", key: "c2", text: "stop pinging me every five minutes", at: t(10) });
  const pieces = memoryPieces(ws.id);
  pieces.find((p) => p.where === "memory-files")!.since = t(15);
  assert.deepEqual(correctionToRule(ws.id, until, pieces), { hours: 6, waiting: 1, ruled: 1 });
  pieces.find((p) => p.where === "memory-files")!.since = t(8);
  assert.deepEqual(correctionToRule(ws.id, until, pieces), { hours: null, waiting: 1, ruled: 0 });
});

test("kpiLine: arrows from the earlier row, — for a day with no number, the waiting count until the loop names its own", () => {
  const row = { day: "2026-11-20", find_rate: 0.61, repeats_per_100: 2.1, rules_added: 3, rules_waiting: 2, tokens_per_spawn: 2600, maintenance_usd: 1.4 };
  const then = { ...row, day: "2026-11-13", find_rate: 0.45, repeats_per_100: 4.6 };
  assert.equal(kpiLine(row, then), "find 45→61% · repeats 4.6→2.1/100 · rules +3 (2 waiting) · 2.6k tok/spawn · $1.40");
  assert.equal(kpiLine({ ...row, find_rate: null, repeats_per_100: null, rules_waiting: 0 }, null), "find — · repeats — · rules +3 · 2.6k tok/spawn · $1.40");
  assert.equal(kpiLine(row, { ...then, day: row.day }), "find 61% · repeats 2.1/100 · rules +3 (2 waiting) · 2.6k tok/spawn · $1.40", "a row is not its own trend");
  assert.equal(kpiLine(row, then, { rules: "(2 kept, 1 reverted)" }), "find 45→61% · repeats 4.6→2.1/100 · rules +3 (2 kept, 1 reverted) · 2.6k tok/spawn · $1.40");
});

test("measureDay: one row and one line per workspace day — find rate, coverage, repeats per 100, tokens, $ — and an activity line", async () => {
  const ws = mkWs("measure");
  seedDay(ws, "OTTER");
  // A week earlier, a worse day on record: the line's arrows start there.
  memoryKpis.put({ workspace_id: ws.id, day: addDays(DAY, -7), sessions: 4, find_rate: 0.25, eval_items: 4, coverage: 0, opened: 1, corrections: 3, repeats: 3,
    repeats_per_100: 75, tokens_per_spawn: 3000, rules_added: 0, correction_to_rule_h: null, rules_waiting: 2, maintenance_usd: 2, line: "x", detail: null });
  const m = await measureDay(ws, DAY, { deps });
  const r = m.row!;
  assert.equal(r.sessions, 2);
  assert.equal(r.corrections, 3);
  // The restated rule ("only draft slack messages"), and the downloads ask said again in a second terminal.
  // Its first saying repeats nothing and restates no rule memory holds, so it is not one.
  assert.equal(r.repeats, 2);
  assert.equal(r.repeats_per_100, 100);
  assert.equal(r.rules_waiting, 1, "the downloads ask has no rule yet");
  assert.equal(r.opened, 1);
  assert.equal(r.coverage, 0, "the memo opened after the recall was not among its hits");
  assert.ok(r.eval_items >= 2, `eval items: ${r.eval_items}`);
  assert.ok(r.find_rate != null);
  assert.equal(r.maintenance_usd, 1.4, "dream + retro, never the ticket build");
  assert.equal(r.tokens_per_spawn, tokensPerSpawn(ws.id));
  assert.ok(r.tokens_per_spawn! > 100);
  assert.match(r.line, /^find 25→\d+% · repeats 75\.0→100\.0\/100 · rules \+0 \(1 waiting\) · \d+\.\dk tok\/spawn · /);
  assert.match(r.line, /\$1\.40$/);
  const act = activity.list({ topic: "memory.kpi", limit: 10 }).find((a: any) => a.workspace_id === ws.id) as any;
  assert.equal(act.detail, r.line);
  assert.equal(act.entity, DAY);
  // Measured again: the same row, updated — and nothing harvested twice.
  const again = await measureDay(ws, DAY, { deps });
  assert.equal(memoryKpis.list(ws.id).length, 2);
  assert.deepEqual(again.harvest.signals, {});
  assert.equal(again.harvest.eval.added, 0);
});

test("measureDay: a dormant workspace's empty day leaves no row unless forced", async () => {
  const ws = mkWs("dormant");
  assert.equal((await measureDay(ws, DAY, { deps })).row, null);
  assert.equal(memoryKpis.list(ws.id).length, 0);
  const forced = await measureDay(ws, DAY, { deps, force: true });
  assert.equal(forced.row!.line, "find — · repeats — · rules +0 · " + `${(forced.row!.tokens_per_spawn! / 1000).toFixed(1)}k tok/spawn · $0.00`);
});

test("loopSpend: memory maintenance jobs of this workspace on this day only", () => {
  const a = mkWs("spend-a"), b = mkWs("spend-b");
  loopRun(a, `dream:${a.slug}`, t(13), 0.5);
  loopRun(a, `dream:${a.slug}`, new Date(2026, 10, 21, 1).toISOString(), 7);
  loopRun(b, `dream:${b.slug}`, t(13), 3);
  const { since, until } = dayWindow(DAY);
  assert.equal(loopSpend(a.id, since, until), 0.5);
  assert.equal(loopSpend(b.id, since, until), 3);
});

test("maybeMeasureMemory: once a night after the measure hour, the finished days since the last one (a week at most)", async () => {
  const ws = mkWs("nightly");
  seedDay(ws, "HERON");
  kv.del(MEASURE_KV);
  kv.set(MEASURED_KV, addDays(DAY, -3));
  // 04:00 on the 21st: the latest slot is the 20th's 05:00 — it measures the days up to the 19th.
  const early = await maybeMeasureMemory(new Date(2026, 10, 21, 4, 0), { deps });
  assert.ok(Array.isArray(early));
  assert.equal(kv.get(MEASURED_KV), addDays(DAY, -1));
  assert.equal(memoryKpis.get(ws.id, DAY), undefined, "the 20th is measured once it is over, at the 21st's slot");
  const lines = await maybeMeasureMemory(new Date(2026, 10, 21, 9, 30), { deps });
  assert.ok(lines && lines.some((l) => l.includes(ws.slug) && l.includes(DAY)), JSON.stringify(lines));
  assert.equal(kv.get(MEASURED_KV), DAY);
  assert.ok(memoryKpis.get(ws.id, DAY));
  assert.equal(await maybeMeasureMemory(new Date(2026, 10, 21, 11), { deps }), null, "the same night does not run twice");
});

// ───────────────────────────── routes ─────────────────────────────

const fakeReq = (id: string, headers: Record<string, string> = {}, body: Record<string, unknown> = {}, query: Record<string, string> = {}): any =>
  ({ params: { id }, query, body, get: (h: string) => headers[h.toLowerCase()] });
function fakeRes(): any {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  return r;
}

test("routes: a workspace reads its own ledger; another's token gets 404; scoring and measuring now are the operator's", async () => {
  const a = mkWs("route-a"), b = mkWs("route-b");
  memoryKpis.put({ workspace_id: a.id, day: DAY, sessions: 1, find_rate: 0.5, eval_items: 2, coverage: null, opened: 0, corrections: 0, repeats: 0,
    repeats_per_100: 0, tokens_per_spawn: 1000, rules_added: 0, correction_to_rule_h: null, rules_waiting: 0, maintenance_usd: 0, line: "find 50% · A-LINE", detail: "{}" });
  const tokA = workspaces.get(a.id)!.token!, tokB = workspaces.get(b.id)!.token!;
  const own = fakeRes();
  kpisRoute(fakeReq(a.id, { "x-mc-workspace-token": tokA }), own);
  assert.equal(own.statusCode, 200);
  assert.equal(own.body.line, "find 50% · A-LINE");
  const cross = fakeRes();
  kpisRoute(fakeReq(a.id, { "x-mc-workspace-token": tokB }), cross);
  assert.equal(cross.statusCode, 404);
  const ev = fakeRes();
  await evalRoute(fakeReq(a.id, { "x-mc-workspace-token": tokA }), ev);
  assert.equal(ev.statusCode, 403, "a workspace token does not run the scorer");
  const ms = fakeRes();
  await measureRoute(fakeReq(a.id, { "x-mc-workspace-token": tokA }), ms);
  assert.equal(ms.statusCode, 403, "a workspace token does not read every transcript");
  (CONFIG as any).adminToken = "test-admin-token";
  const adm = fakeRes();
  await evalRoute(fakeReq(a.id, { "x-mc-admin": "test-admin-token" }), adm);
  assert.equal(adm.statusCode, 200);
  assert.equal(adm.body.items, 0);
  const mAdm = fakeRes();
  await measureRoute(fakeReq(b.id, { "x-mc-admin": "test-admin-token" }, { day: DAY }), mAdm);
  assert.equal(mAdm.statusCode, 200);
  assert.equal(mAdm.body.day, DAY);
});

// ───────────────────────────── the wall ─────────────────────────────

test("the wall: a day measured in two workspaces — signals, eval items, rows and lines never carry the other's words", async () => {
  const a = mkWs("wall-a"), b = mkWs("wall-b");
  seedDay(a, "QUOKKAALPHA");
  seedDay(b, "ZEPHYRBRAVO");
  const ma = await measureDay(a, DAY, { deps });
  const mb = await measureDay(b, DAY, { deps });
  const dump = (wsId: string) => JSON.stringify({
    sig: memorySignals.list(wsId), items: evalItems.list(wsId), kpis: memoryKpis.list(wsId),
    act: activity.list({ topic: "memory.kpi", limit: 50 }).filter((x: any) => x.workspace_id === wsId),
  });
  assert.ok(dump(a.id).includes("QUOKKAALPHA") && !dump(a.id).includes("ZEPHYRBRAVO"));
  assert.ok(dump(b.id).includes("ZEPHYRBRAVO") && !dump(b.id).includes("QUOKKAALPHA"));
  assert.ok(ma.row && mb.row);
  // Every expected piece of A's eval set is A's.
  for (const it of evalItems.list(a.id)) for (const e of it.expect) {
    const row = db.prepare("SELECT workspace_id FROM notes WHERE id=? UNION SELECT workspace_id FROM skills WHERE id=? UNION SELECT workspace_id FROM lessons WHERE id=?").get(e.ref, e.ref, e.ref) as { workspace_id: string };
    assert.equal(row.workspace_id, a.id);
  }
  assert.equal(dreamRuns.list(a.id).length, 0, "measuring never starts a memory pass");
  assert.ok(localDay(new Date(DAY_START)) === DAY);
});
