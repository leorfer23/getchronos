/**
 * The memory eval (src/memory-eval.ts) and agents' votes (src/memory-usage.ts recordVote / rateRoute):
 * what memory holds as lines, when a correction or an answer says what a line says, recall → open pairs,
 * the eval set harvested from them, the real recall() scoring it — and the wall: no item, pair or vote of
 * one workspace ever names another's memory.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CONFIG } from "./config.js";
import { db, evalItems, evalRuns, lessons, memorySignals, memoryUsage, notes, sessions, skills, workspaces, searchIndex } from "./store.js";
import type { EvalItem } from "./store.js";
import { createNote } from "./notes.js";
import {
  coverageOf, evalWorthy, harvestEval, liveItems, matchAnswer, matchPieces, memoryPieces, OPEN_WINDOW_MS, revealedPairs,
  scoreEval, scoreItems, scoreItemsAsync,
} from "./memory-eval.js";
import { rateRoute, recordVote } from "./memory-usage.js";
import { dreamContext } from "./dream-pass.js";
import { INDEX_SLUG } from "./memory-tree.js";
import type { Skill, Workspace } from "./types.js";

beforeEach(() => db.exec("DELETE FROM memory_usage; DELETE FROM memory_eval_items; DELETE FROM memory_eval_runs; DELETE FROM memory_signals;"));

const mkWs = (name: string): Workspace =>
  workspaces.create({ slug: `${name}-${randomUUID().slice(0, 6)}`, name, config_dir: `/tmp/mem-eval-test/${name}-${randomUUID()}` } as any);
const memo = (ws: Workspace, slug: string, body: string, context = false) =>
  createNote({ workspace_id: ws.id, slug, title: slug, body, context });
const T0 = Date.parse("2026-11-20T13:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const SINCE = at(-60);
const UNTIL = at(24 * 60);

function seedSkill(ws: Workspace, name: string, description: string): Skill {
  const ts = new Date().toISOString();
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomUUID().slice(0, 4)}`;
  const s = skills.insert({
    id: randomUUID(), workspace_id: ws.id, slug, name, description, category: null, tags: null,
    status: "active", version: 1, usage_count: 0, last_used_at: null, file_path: `/tmp/${slug}/SKILL.md`,
    source: "operator", created_at: ts, updated_at: ts,
  } as Skill);
  searchIndex.add({ kind: "skill", ref_id: s.id, workspace: ws.id, title: s.name, body: s.description });
  return s;
}

const mkSession = (ws: Workspace, goal: string | null = null) =>
  sessions.create({ workspace_id: ws.id, cwd: "/tmp", goal, created_by: "operator", backend: "claude-code" } as any);

/** A recall in one terminal and the rows it leaves: the query, then one row per hit (as recordRecall writes them). */
function recallRow(ws: Workspace, sid: string, query: string, minute: number, hits: { kind: string; ref: string }[]) {
  memoryUsage.add({ workspace_id: ws.id, kind: "recall", query, hits: hits.length, session_id: sid, source: "api", ts: at(minute) });
  for (const h of hits) memoryUsage.add({ workspace_id: ws.id, kind: "recall_hit", ref_kind: h.kind as any, ref: h.ref, query, session_id: sid, source: "api", ts: at(minute) });
}
const openRow = (ws: Workspace, sid: string, kind: "memo_get" | "skill_view", ref: string, minute: number) =>
  memoryUsage.add({ workspace_id: ws.id, kind, ref_kind: kind === "memo_get" ? "note" : "skill", ref, session_id: sid, source: "api", ts: at(minute) });

// ───────────────────────────── what memory holds ─────────────────────────────

test("memoryPieces: index lines point at their branch then the index; branches, memos, skills and lessons; no hot, worklog or archive", () => {
  const ws = mkWs("pieces");
  const branch = memo(ws, "memory-exports", "# Memory: exports\n\n- Nightly export writes CSV files to the shared drive\n");
  const index = memo(ws, INDEX_SLUG, "# Memory index\n\n## Exports\n- Exports are CSV only → memory-exports\n", true);
  memo(ws, "memory-hot", "# Memory hot\n\n- export rewrite in flight this week\n", true);
  memo(ws, "worklog", "# Worklog\n\n- shipped the export fix\n");
  memo(ws, "memory-archive", "# Memory archive\n\n- old export rule — from memory-index · rewritten away\n");
  memo(ws, "runbook", "# Runbook\n\n- Restart the queue worker before reindexing\n");
  const sk = seedSkill(ws, "Release zip", "build and upload the release zip to the shared folder");
  const lesson = lessons.create({ workspace_id: ws.id, rule: "Run the parity check before every template migration", topic: "build", source: "operator", state: "active" } as any);
  const pieces = memoryPieces(ws.id);
  const idx = pieces.find((p) => p.text === "Exports are CSV only")!;
  assert.deepEqual(idx.refs, [{ kind: "note", ref: branch.id }, { kind: "note", ref: index.id }]);
  assert.ok(pieces.some((p) => p.where === "memory-exports" && p.text.startsWith("Nightly export")));
  assert.ok(pieces.some((p) => p.where === "runbook"));
  assert.ok(pieces.some((p) => p.refs[0].kind === "skill" && p.refs[0].ref === sk.id));
  assert.ok(pieces.some((p) => p.refs[0].kind === "lesson" && p.refs[0].ref === lesson.id));
  for (const gone of ["memory-hot", "worklog", "memory-archive"]) assert.ok(!pieces.some((p) => p.where === gone), gone);
  assert.equal(evalWorthy({ slug: "memory-robert", scope: "workspace", title: "Memory — robert" }), false, "a persona's memory is never an expected answer");
});

test("matchPieces: a correction restating a rule matches it; one shared word or an unrelated rule does not", () => {
  const ws = mkWs("match");
  memo(ws, INDEX_SLUG, "# Memory index\n\n## Slack\n- Only draft Slack messages, never send them\n## Git\n- Squash-merge every pull request\n", true);
  const pieces = memoryPieces(ws.id);
  assert.equal(matchPieces("no, don't send it — only draft slack messages", pieces).length, 1);
  assert.deepEqual(matchPieces("send the report", pieces), [], "one shared word is chance, not a restatement");
  assert.deepEqual(matchPieces("rebase before merging the branch", pieces), []);
});

test("matchAnswer: memory held the answer when the answer says the line, or the line is the question plus the answer", () => {
  const ws = mkWs("answer");
  memo(ws, "memory-exports", "# Memory: exports\n\n- Nightly export job writes CSV files to the shared drive\n");
  const pieces = memoryPieces(ws.id);
  assert.equal(matchAnswer("Which format should the nightly export job write?", "CSV, to the shared drive", pieces).length, 1);
  assert.equal(matchAnswer("Where do the export files go?", "nightly export job writes csv files to the shared drive", pieces).length, 1);
  assert.deepEqual(matchAnswer("Which format should the nightly export job write?", "yes", pieces), [],
    "an answer that adds nothing the line says did not come from memory");
  assert.deepEqual(matchAnswer("Ship it today?", "after lunch", pieces), []);
});

// ───────────────────────────── recall → open ─────────────────────────────

test("revealedPairs: the memo opened ≤15 min after a recall, by the same terminal, paired with the latest recall; returned or not", () => {
  const ws = mkWs("pairs");
  const a = memo(ws, "memory-deploy", "# Memory: deploy\n\n- Deploy with the release script\n");
  const b = memo(ws, "runbook", "# Runbook\n\n- Restart the worker\n");
  const idx = memo(ws, INDEX_SLUG, "# Memory index\n\n## Deploy\n- Deploy with the release script → memory-deploy\n", true);
  const s1 = mkSession(ws).id, s2 = mkSession(ws).id;
  recallRow(ws, s1, "deploy", 0, [{ kind: "note", ref: a.id }]);
  openRow(ws, s1, "memo_get", a.id, 2);                     // returned → opened
  recallRow(ws, s1, "restart worker", 5, [{ kind: "note", ref: a.id }]);
  openRow(ws, s1, "memo_get", b.id, 9);                     // not returned → rediscovered
  openRow(ws, s1, "memo_get", b.id, 10);                    // the same open again: one pair
  openRow(ws, s1, "memo_get", idx.id, 11);                  // the index is always loaded: not a search result
  recallRow(ws, s2, "deploy", 20, []);
  openRow(ws, s2, "memo_get", a.id, 20 + 16);               // past the window: not paired
  openRow(ws, s1, "memo_get", a.id, 21);                    // s1's last recall was 16 min ago: not paired
  const pairs = revealedPairs(ws.id, SINCE, UNTIL);
  assert.deepEqual(pairs.map((p) => [p.query, p.slug, p.returned]), [["deploy", "memory-deploy", true], ["restart worker", "runbook", false]]);
  assert.deepEqual(coverageOf(pairs), { opened: 2, returned: 1, coverage: 0.5 });
  assert.ok(OPEN_WINDOW_MS === 15 * 60_000);
});

// ───────────────────────────── the eval set ─────────────────────────────

test("harvestEval: recall → open pairs become items; asks and corrections only when memory held the answer; idempotent; capped", () => {
  const ws = mkWs("harvest");
  const branch = memo(ws, "memory-exports", "# Memory: exports\n\n- Nightly export job writes CSV files to the shared drive\n");
  memo(ws, INDEX_SLUG, "# Memory index\n\n## Slack\n- Only draft Slack messages, never send them\n", true);
  const sid = mkSession(ws, "draft the weekly customer update for slack").id;
  recallRow(ws, sid, "export format", 0, []);
  openRow(ws, sid, "memo_get", branch.id, 3);
  const pieces = memoryPieces(ws.id);
  const ask = (text: string, detail: string, minute: number, matched: unknown) =>
    memorySignals.add({ workspace_id: ws.id, kind: "ask", key: `a:${minute}`, text, detail, session_id: sid, at: at(minute), matched: matched ? JSON.stringify(matched) : null });
  ask("Which format should the nightly export job write?", "CSV, to the shared drive", 30, matchAnswer("Which format should the nightly export job write?", "CSV, to the shared drive", pieces));
  ask("Ship it today?", "after lunch", 31, null);
  memorySignals.add({ workspace_id: ws.id, kind: "correction", key: "c:1", text: "no, only draft slack messages", session_id: sid, at: at(40), matched: JSON.stringify(matchPieces("no, only draft slack messages", pieces)) });

  const h = harvestEval(ws.id, SINCE, UNTIL);
  assert.deepEqual(h.by_source, { rediscovered: 1, ask: 1, correction: 1 });
  const items = evalItems.list(ws.id);
  assert.equal(items.length, 3);
  const corr = items.find((i) => i.source === "correction")!;
  assert.equal(corr.query, "draft the weekly customer update for slack", "a correction's query is what the terminal set out to do");
  assert.equal(h.coverage, 0);
  const again = harvestEval(ws.id, SINCE, UNTIL);
  assert.equal(again.added, 0, "a second harvest of the same day adds nothing");
  assert.equal(again.seen, 3);
  for (let i = 0; i < 5; i++) evalItems.upsert(ws.id, { source: "opened", query: `q${i}`, expect: [{ kind: "note", ref: branch.id }], key: `k${i}` });
  assert.equal(evalItems.cap(ws.id, 4), 4);
  assert.equal(evalItems.count(ws.id), 4);
});

// ───────────────────────────── scoring ─────────────────────────────

test("scoreItems: the real recall() — hit@1/3/8 and MRR overall and per source; a gone piece is a miss and nightly drops it", async () => {
  const ws = mkWs("score");
  const a = memo(ws, "memory-kafka", "# Memory: kafka\n\n- When kafka consumer lag spikes restart the partition rebalancer\n");
  const b = memo(ws, "memory-flyway", "# Memory: flyway\n\n- Flyway migrations are numbered and never edited after merge\n");
  const c = memo(ws, "memory-gone", "# Memory: gone\n\n- Zanzibar quux procedure\n");
  const item = (source: EvalItem["source"], query: string, ref: string): EvalItem =>
    ({ id: randomUUID(), workspace_id: ws.id, source, query, expect: [{ kind: "note", ref }], key: query, seen: 1, session_id: null, first_seen: at(0), last_seen: at(0) });
  const items = [item("opened", "kafka consumer lag", a.id), item("ask", "flyway migrations numbered", b.id), item("rediscovered", "unrelated words entirely", a.id)];
  const s = scoreItems(ws.id, items);
  assert.equal(s.items, 3);
  assert.equal(s.hit1, 0.667);
  assert.equal(s.hit8, 0.667);
  assert.equal(s.by_source.opened!.hit1, 1);
  assert.equal(s.by_source.rediscovered!.hit8, 0);
  assert.equal(memoryUsage.list(ws.id).length, 0, "scoring is not use: recall() records nothing");
  assert.deepEqual(await scoreItemsAsync(ws.id, items), s, "the yielding scorer gives the same numbers");

  for (const it of items) evalItems.upsert(ws.id, { source: it.source, query: it.query, expect: it.expect, key: it.key });
  evalItems.upsert(ws.id, { source: "opened", query: "zanzibar quux", expect: [{ kind: "note", ref: c.id }], key: "gone" });
  notes.remove(c.id);
  searchIndex.removeRef(c.id);
  assert.equal(liveItems(ws.id).dead.length, 1);
  const nightly = await scoreEval(ws.id, "nightly");
  assert.equal(nightly.items, 3, "an item whose piece is gone measures nothing now");
  assert.equal(evalItems.count(ws.id), 3, "and leaves the set");
  assert.equal(evalRuns.latest(ws.id)!.trigger, "nightly");
});

// ───────────────────────────── votes ─────────────────────────────

const fakeReq = (id: string, headers: Record<string, string> = {}, body: Record<string, unknown> = {}): any =>
  ({ params: { id }, query: {}, body, get: (h: string) => headers[h.toLowerCase()] });
function fakeRes(): any {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  return r;
}

test("recordVote: up / stale / wrong with a reason; once per terminal per memo per vote a day", () => {
  const ws = mkWs("votes");
  const n = memo(ws, "memory-deploy", "# Memory: deploy\n\n- Deploy with the release script\n");
  const sid = mkSession(ws).id;
  const now = Date.parse("2026-11-20T10:00:00.000Z");
  assert.equal(recordVote(ws.id, { ref_kind: "note", ref: n.id, vote: "stale", why: "the script   moved" }, { source: "api", session_id: sid }, now), "recorded");
  assert.equal(recordVote(ws.id, { ref_kind: "note", ref: n.id, vote: "stale" }, { source: "api", session_id: sid }, now + 3600_000), "duplicate");
  assert.equal(recordVote(ws.id, { ref_kind: "note", ref: n.id, vote: "up" }, { source: "api", session_id: sid }, now), "recorded", "another vote is another verdict");
  assert.equal(recordVote(ws.id, { ref_kind: "note", ref: n.id, vote: "stale" }, { source: "api", session_id: sid }, now + 25 * 3600_000), "recorded", "a day later counts again");
  const rows = memoryUsage.list(ws.id);
  assert.deepEqual(rows.map((r) => r.kind), ["vote_stale", "vote_up", "vote_stale"]);
  assert.equal(rows[0].query, "the script moved");
});

test("POST /notes/:id/rate: own token votes; another workspace's token gets 404; global notes and junk votes are refused", () => {
  const a = mkWs("rate-a"), b = mkWs("rate-b");
  const na = memo(a, "memory-alpha", "# Memory: alpha\n\n- ALPHA-MARK-7781 lives here\n");
  const tokA = workspaces.get(a.id)!.token!, tokB = workspaces.get(b.id)!.token!;
  const own = fakeRes();
  rateRoute(fakeReq(na.id, { "x-mc-workspace-token": tokA }, { vote: "wrong", why: "says the old host" }), own);
  assert.equal(own.statusCode, 200);
  assert.deepEqual(own.body, { ok: true, slug: "memory-alpha", vote: "wrong", recorded: true });
  const cross = fakeRes();
  rateRoute(fakeReq(na.id, { "x-mc-workspace-token": tokB }, { vote: "up" }), cross);
  assert.equal(cross.statusCode, 404, "another workspace's memo is 'not found'");
  assert.equal(memoryUsage.list(b.id).length, 0);
  const junk = fakeRes();
  rateRoute(fakeReq(na.id, { "x-mc-workspace-token": tokA }, { vote: "meh" }), junk);
  assert.equal(junk.statusCode, 400);
  const g = createNote({ workspace_id: a.id, title: "Operator profile", body: "prefers short answers", scope: "global" } as any);
  (CONFIG as any).adminToken = "test-admin-token";
  const glob = fakeRes();
  rateRoute(fakeReq(g.id, { "x-mc-admin": "test-admin-token" }, { vote: "up" }), glob);
  assert.equal(glob.statusCode, 400);
});

test("a stale or wrong vote is evidence against a memo: it never counts as a use in the dream bundle", () => {
  const ws = mkWs("vote-dream");
  const n = memo(ws, "memory-deploy", "# Memory: deploy\n\n- Deploy with the release script\n");
  memo(ws, INDEX_SLUG, "# Memory index\n\n## Deploy\n- Deploy with the release script → memory-deploy\n", true);
  const sid = mkSession(ws).id;
  recordVote(ws.id, { ref_kind: "note", ref: n.id, vote: "stale" }, { source: "api", session_id: sid });
  recordVote(ws.id, { ref_kind: "note", ref: n.id, vote: "wrong" }, { source: "api", session_id: sid });
  const before = dreamContext(ws).branches.find((x) => x.slug === "memory-deploy")!;
  assert.equal(before.uses_30d, 0);
  db.exec("UPDATE dream_runs SET status='abandoned'");
  recordVote(ws.id, { ref_kind: "note", ref: n.id, vote: "up" }, { source: "api", session_id: sid });
  assert.equal(dreamContext(ws).branches.find((x) => x.slug === "memory-deploy")!.uses_30d, 1, "an up vote is a use");
});

// ───────────────────────────── the wall ─────────────────────────────

test("the wall: pairs, pieces, items and scores of one workspace never name another's memory", () => {
  const a = mkWs("wall-a"), b = mkWs("wall-b");
  const na = memo(a, "memory-shared-topic", "# Memory: deploy\n\n- QUOKKA-ALPHA deploy with the blue script\n");
  const nb = memo(b, "memory-shared-topic", "# Memory: deploy\n\n- ZEPHYR-BRAVO deploy with the green script\n");
  const sa = mkSession(a).id, sb = mkSession(b).id;
  recallRow(a, sa, "deploy script", 0, []);
  openRow(a, sa, "memo_get", nb.id, 2); // a forged row naming B's memo in A's usage: never paired
  openRow(a, sa, "memo_get", na.id, 3);
  recallRow(b, sb, "deploy script", 0, []);
  openRow(b, sb, "memo_get", nb.id, 2);
  const pa = revealedPairs(a.id, SINCE, UNTIL);
  assert.deepEqual(pa.map((p) => p.opened.ref), [na.id], "B's memo is not A's to pair");
  assert.ok(!JSON.stringify(memoryPieces(a.id)).includes("ZEPHYR-BRAVO"));
  assert.ok(!JSON.stringify(memoryPieces(b.id)).includes("QUOKKA-ALPHA"));
  harvestEval(a.id, SINCE, UNTIL);
  harvestEval(b.id, SINCE, UNTIL);
  assert.ok(evalItems.list(a.id).every((i) => i.expect.every((e) => e.ref !== nb.id)));
  assert.ok(evalItems.list(b.id).every((i) => i.expect.every((e) => e.ref !== na.id)));
  // A's item scored against B's memory finds nothing: recall is walled, so is the scorer.
  const s = scoreItems(b.id, evalItems.list(a.id));
  assert.equal(s.hit8, 0);
});
