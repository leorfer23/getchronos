/**
 * `mc memo rate` and `mc memory kpis|eval` against a stand-in API: a vote goes to its own memo with the
 * terminal's session and the workspace token, a junk vote never reaches the daemon, the ledger prints one
 * line per day, and scoring now carries the operator's token.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "mc");

async function withApi(reply, args, extraEnv = {}) {
  const seen = [];
  const srv = http.createServer((q, s) => {
    let body = "";
    q.on("data", (c) => (body += c));
    q.on("end", () => {
      seen.push({ line: `${q.method} ${q.url}`, token: q.headers["x-mc-workspace-token"] ?? null, admin: q.headers["x-mc-admin"] ?? null, body });
      const [status, json] = reply(q.method, q.url, body);
      s.statusCode = status;
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const api = `http://127.0.0.1:${srv.address().port}/api`;
    const child = spawn(process.execPath, [mc, ...args], {
      env: { ...process.env, MC_SESSION: "sess-1", MC_LEAD: "", MC_WORKSPACE: "ws-1", MC_WORKSPACE_TOKEN: "tok-1", CHRONOS_ADMIN_TOKEN: "", CHRONOS_ADMIN: "", CHRONOS_READ_TOKEN: "", ...extraEnv, MC_API: api },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    const code = await new Promise((r) => child.on("close", r));
    return { code, out, seen };
  } finally {
    srv.close();
  }
}

const memos = [{ id: "note-1111", slug: "memory-deploy", title: "Memory: deploy", scope: "workspace" }];

test("mc memo rate posts the vote to that memo with the terminal's session and the workspace token", async () => {
  const r = await withApi((m, url) => {
    if (m === "GET" && url.startsWith("/api/notes?")) return [200, memos];
    if (m === "POST" && url === "/api/notes/note-1111/rate") return [200, { ok: true, slug: "memory-deploy", vote: "stale", recorded: true }];
    return [404, { error: "nope" }];
  }, ["memo", "rate", "memory-deploy", "stale", "--why", "the script moved"]);
  assert.equal(r.code, 0, r.out);
  const post = r.seen.find((x) => x.line === "POST /api/notes/note-1111/rate");
  assert.ok(post, JSON.stringify(r.seen));
  assert.equal(post.token, "tok-1");
  assert.deepEqual(JSON.parse(post.body), { vote: "stale", why: "the script moved", session: "sess-1" });
  assert.match(r.out, /rated memory-deploy: stale — the script moved/);
  const dup = await withApi((m, url) => (m === "GET" ? [200, memos] : [200, { ok: true, slug: "memory-deploy", vote: "up", recorded: false }]), ["memo", "rate", "memory-deploy", "up"]);
  assert.match(dup.out, /already rated memory-deploy up today/);
});

test("mc memo rate refuses a vote that is not up, stale or wrong before asking the daemon to record anything", async () => {
  const r = await withApi((m) => (m === "GET" ? [200, memos] : [200, {}]), ["memo", "rate", "memory-deploy", "meh"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /up \(it helped\) \| stale \(out of date\) \| wrong/);
  assert.ok(!r.seen.some((x) => x.line.startsWith("POST")), "nothing recorded");
});

test("mc memory kpis prints one line per day and the latest eval; eval --run scores with the operator's token", async () => {
  const view = {
    line: "find 45→61% · repeats 4.6→2.1/100 · rules +3 · 2.6k tok/spawn · $1.40", day: "2026-11-20",
    rows: [{ day: "2026-11-20", line: "find 45→61% · repeats 4.6→2.1/100 · rules +3 · 2.6k tok/spawn · $1.40" }, { day: "2026-11-19", line: "find 45% · repeats 4.6/100 · rules +0 · 2.7k tok/spawn · $2.10" }],
    eval: { items: 120, hit1: 0.3, hit3: 0.61, hit8: 0.8, trigger: "nightly", created_at: "2026-11-21T08:00:00.000Z" },
  };
  const k = await withApi(() => [200, view], ["memory", "kpis"]);
  assert.equal(k.code, 0, k.out);
  assert.equal(k.seen[0].line, "GET /api/workspaces/ws-1/memory/kpis?days=14");
  assert.match(k.out, /2026-11-20  find 45→61% · repeats 4\.6→2\.1\/100/);
  assert.match(k.out, /2026-11-19  find 45%/);
  assert.match(k.out, /eval: 120 item\(s\) · hit@1 30% · hit@3 61% · hit@8 80%/);
  const run = await withApi(() => [200, { items: 3, hit1: 0.333, hit3: 0.667, hit8: 1, mrr: 0.61, by_source: { opened: { items: 2, hit3: 1 } } }], ["memory", "eval", "--run"], { CHRONOS_ADMIN_TOKEN: "adm-1" });
  assert.equal(run.code, 0, run.out);
  assert.equal(run.seen[0].line, "POST /api/workspaces/ws-1/memory/eval");
  assert.equal(run.seen[0].admin, "adm-1");
  assert.match(run.out, /3 item\(s\) · hit@1 33% · hit@3 67% · hit@8 100% · MRR 0\.61\nby source: opened 2 \(hit@3 100%\)/);
});

test("mc memory trials lists the rules on trial and the verdicts; mc dream apply says when the eval gate undid a pass", async () => {
  const t = await withApi(() => [200, { trials: [
    { text: "Save every export to ~/Downloads", status: "trial", started_at: "2026-11-24T13:00:00Z", ends_at: "2026-12-01T13:00:00Z", metrics: { recurred: 0, reads: 2 } },
    { text: "Keep Slack drafts to three lines", status: "reverted", started_at: "2026-11-10T13:00:00Z", ends_at: "2026-11-17T13:00:00Z", reason: "no effect — asked again 3×" },
  ] }], ["memory", "trials"]);
  assert.equal(t.code, 0, t.out);
  assert.equal(t.seen[0].line, "GET /api/workspaces/ws-1/memory/trials?limit=30");
  assert.match(t.out, /… trial    2026-11-24  Save every export to ~\/Downloads\n    until 2026-12-01 · asked again 0× · read 2×/);
  assert.match(t.out, /✕ reverted 2026-11-10  Keep Slack drafts to three lines\n    no effect — asked again 3×/);
  const fs = await import("node:fs");
  const os = await import("node:os");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mc-dream-")), "plan.json");
  fs.writeFileSync(file, JSON.stringify({ run: "run-1", hot: "" }));
  const undone = await withApi(() => [200, { run: "run-1", receipt: "ws: +1 rule (1 on trial), hot rebuilt (2 threads)", stats: {}, dry: false, archived: [], writes: [],
    eval: { items: 40, before: 0.6, after: 0.4, gated: true, undone: true }, undone: "memory got harder to find: eval hit@3 60%→40% on 40 items, more than 5 points down" }], ["dream", "apply", "--file", file]);
  assert.equal(undone.code, 0, undone.out);
  assert.match(undone.out, /^UNDONE by the eval gate — memory got harder to find/);
  assert.doesNotMatch(undone.out, /undo: mc dream undo/, "nothing left to undo");
  const stands = await withApi(() => [200, { run: "run-2", receipt: "ws: hot rebuilt (2 threads)", stats: {}, dry: false, archived: [], writes: [],
    eval: { items: 40, before: 0.6, after: 0.62, gated: true }, undone: null }], ["dream", "apply", "--file", file]);
  assert.match(stands.out, /eval hit@3 60% → 62% on 40 items — the pass stands\nundo: mc dream undo run-2/);
});
