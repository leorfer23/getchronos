/**
 * `mc company|request|item|handoff|kpi|propose` against a stand-in API: what each command sends,
 * with which credential, and that it prints the server's `lines` as they are — the daemon's side is
 * src/company-routes.test.ts.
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
    q.on("data", (b) => (body += b));
    q.on("end", () => {
      seen.push({ method: q.method, url: q.url, lead: q.headers["x-mc-lead"] ?? null, ws: q.headers["x-mc-workspace-token"] ?? null, session: q.headers["x-mc-session"] ?? null, body: body ? JSON.parse(body) : null });
      const [status, out] = reply(q.method, q.url);
      s.statusCode = status;
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const api = `http://127.0.0.1:${srv.address().port}/api`;
    const child = spawn(process.execPath, [mc, ...args], {
      env: { ...process.env, MC_WORKSPACE_TOKEN: "ws-token", MC_SESSION: "sess1234-0000", MC_WORKSPACE: "wsp1", MC_LEAD_TOKEN: "", ...extraEnv, MC_API: api },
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

test("mc company prints the server's lines; a Lead sends its own credential", async () => {
  const r = await withApi(() => [200, { lines: ["You: sales — Sales", "Requests to you: none open"] }], ["company"], { MC_LEAD_TOKEN: "lead-tok" });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.seen[0].url, "/api/company/wsp1/summary");
  assert.equal(r.seen[0].lead, "lead-tok");
  assert.equal(r.out, "You: sales — Sales\nRequests to you: none open\n");
});

test("mc request sends to/title/flags and the two-click options; a worker sends its session", async () => {
  const r = await withApi(() => [201, { lines: ["R-3 sales → operator: Pricing (submitted, 0m)"] }], [
    "request", "operator", "Pricing", "for", "Pro", "--ask", "Which price?", "--option", "US$40", "--option", "US$50", "--recommended", "US$50", "--due", "2026-12-08",
  ]);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.seen[0].method, "POST");
  assert.equal(r.seen[0].url, "/api/company/wsp1/items");
  assert.equal(r.seen[0].session, "sess1234-0000");
  assert.equal(r.seen[0].lead, null);
  assert.deepEqual(r.seen[0].body, { to: "operator", title: "Pricing for Pro", due: "2026-12-08", ask: "Which price?", options: ["US$40", "US$50"], recommended: "US$50" });
});

test("mc item <n> verbs: forward takes a seat + why, done takes the result and every --evidence; done without a result sends nothing", async () => {
  const fwd = await withApi(() => [200, { lines: ["R-4 …"] }], ["item", "R-4", "forward", "ops", "ops", "owns", "infra"]);
  assert.equal(fwd.seen[0].url, "/api/company/wsp1/items/4/forward");
  assert.deepEqual(fwd.seen[0].body, { to: "ops", text: "ops owns infra" });
  const done = await withApi(() => [200, { lines: ["R-4 …"] }], ["item", "4", "done", "shipped", "--evidence", "https://a.test/1", "--evidence", "https://a.test/2"]);
  assert.deepEqual(done.seen[0].body, { text: "shipped", evidence: ["https://a.test/1", "https://a.test/2"] });
  const bare = await withApi(() => [200, {}], ["item", "4", "done"]);
  assert.equal(bare.code, 1);
  assert.equal(bare.seen.length, 0);
  assert.match(bare.out, /done needs a result/);
  const refused = await withApi(() => [409, { error: "R-4 has been forwarded 3 times — it goes to robert" }], ["item", "4", "forward", "seo", "again"]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /it goes to robert/);
});

test("mc handoff folds repeatable flags into one hand-off body", async () => {
  const r = await withApi(() => [201, { lines: ["… [handoff] Sent mails", "  + 1 decision(s)"] }], [
    "handoff", "Sent", "mails", "--next", "follow up", "--blocked", "no page", "--decision", "agencies first", "--learned", "LinkedIn wins", "--kpi", "leads=7", "--kpi", "mrr=120.5", "--ref", "https://crm.test",
  ]);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.seen[0].url, "/api/company/wsp1/log");
  assert.deepEqual(r.seen[0].body, {
    kind: "handoff", summary: "Sent mails", next: ["follow up"], blocked: ["no page"], decisions: ["agencies first"], learned: ["LinkedIn wins"], refs: ["https://crm.test"], kpis: { leads: 7, mrr: 120.5 },
  });
});

test("mc kpi set and mc propose (JSON change parsed, summary required)", async () => {
  const k = await withApi(() => [201, { lines: ["mrr: 120/1000"] }], ["kpi", "set", "mrr", "120", "--source", "https://stripe.test"]);
  assert.equal(k.seen[0].url, "/api/company/wsp1/objectives/mrr/readings");
  assert.deepEqual(k.seen[0].body, { value: 120, source: "https://stripe.test" });
  const p = await withApi(() => [201, { lines: ["P-1 …"] }], ["propose", "--kind", "budget", "More", "budget", "--summary", "Raise to 80 — outreach doubled", "--change", '{"seat":"sales","budget_month_usd":80}']);
  assert.equal(p.code, 0, p.out);
  assert.deepEqual(p.seen[0].body, { kind: "budget", title: "More budget", summary: "Raise to 80 — outreach doubled", change: { seat: "sales", budget_month_usd: 80 } });
  const nosum = await withApi(() => [201, {}], ["propose", "--kind", "process", "Weekly"]);
  assert.equal(nosum.code, 1);
  assert.equal(nosum.seen.length, 0);
});
