/**
 * One card per login (src/login-asks.ts): every terminal waiting on the same sign-in in one workspace is one
 * card, and the operator's one answer reaches all of them — never another workspace's, never a different
 * login, never a design question that merely mentions login.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { asks, db, sessions, workspaces } from "./store.js";
import { isLoginCardHead, loginGroupKey, loginJoinsCard, loginKey, loginPeers } from "./login-asks.js";
import { answerAsk } from "./asks.js";
import { liftRobertAsks } from "./robert-asks.js";

let n = 0;
const mkWs = () => workspaces.create({ slug: `login-${n++}-${Math.random().toString(36).slice(2, 8)}`, name: `Login ${n}`, config_dir: `/tmp/login-${n}` } as any);
const mkTerm = (ws: string) => sessions.create({ workspace_id: ws, cwd: "/tmp", goal: "pull the ads report" } as any);
const ADS = "The agent Chrome needs you to sign in to Google Ads before I can pull the report — tell me when you are done.";

beforeEach(() => db.exec("DELETE FROM asks;"));

test("what counts as a sign-in request, and which login it names", () => {
  assert.equal(loginKey(ADS), "google ads");
  assert.equal(loginKey("Please log in to https://admin.shopify.com/store/x in the agent Chrome profile"), "shopify.com");
  assert.equal(loginKey("Iniciá sesión en Shopify en el Chrome del agente y avisame"), "shopify");
  assert.equal(loginKey("Logueate en Meta Business (Chrome del agente), porfa"), "meta business");
  assert.equal(loginKey("Are you logged in to the grafana.example.com dashboard yet?"), "example.com");
  assert.equal(loginKey("Can you sign in again in the agent browser? The session expired."), "");
  // About logging in, not a request to do it — must never be answered by somebody else's "logged in".
  assert.equal(loginKey("Should the login page redirect to /home or /dashboard?"), null);
  assert.equal(loginKey("Add a login button to the header?"), null);
  assert.equal(loginKey("Sign in to Google Ads?"), null, "no place named (browser, profile, account…): not grouped");
});

test("the group is one workspace's, one login's, and only what is already on his card", () => {
  const A = mkWs(), B = mkWs();
  const first = asks.create({ workspace_id: A.id, route: "operator", asked_by: "Robert", question: ADS, options: ["Done", "Later"] });
  const second = asks.create({ workspace_id: A.id, route: "operator", asked_by: "Robert", question: ADS, options: ["Done", "Later"] });
  const withRobert = asks.create({ workspace_id: A.id, route: "robert", session_id: mkTerm(A.id).id, question: ADS });
  asks.create({ workspace_id: A.id, route: "operator", question: "Please log in to Shopify in the agent Chrome." });
  asks.create({ workspace_id: B.id, route: "operator", question: ADS });
  assert.equal(loginGroupKey(first), `${A.id}:google ads`);
  assert.deepEqual(loginPeers(first).map((a) => a.id), [second.id]);
  assert.deepEqual(loginPeers(first, { anyRoute: true }).map((a) => a.id), [second.id, withRobert.id]);
  assert.equal(isLoginCardHead(first), true);
  assert.equal(isLoginCardHead(second), false);
  assert.equal(loginJoinsCard(A.id, ADS), true);
  assert.equal(loginJoinsCard(A.id, "Please sign in to Notion in the agent Chrome"), false);
  assert.equal(loginJoinsCard(null, ADS), false);
});

test("his one answer reaches every terminal waiting on that login — here, and only here", async () => {
  const A = mkWs(), B = mkWs();
  const t1 = mkTerm(A.id), t2 = mkTerm(A.id);
  const first = asks.create({ workspace_id: A.id, route: "operator", asked_by: "Robert", question: ADS, options: ["Done", "Later"] });
  const robertTwo = asks.create({ workspace_id: A.id, route: "operator", asked_by: "Robert", question: ADS, options: ["Done", "Later"] });
  const term = asks.create({ workspace_id: A.id, route: "operator", session_id: t1.id, question: ADS });
  const stillWithRobert = asks.create({ workspace_id: A.id, route: "robert", session_id: t2.id, question: ADS });
  const otherLogin = asks.create({ workspace_id: A.id, route: "operator", question: "Please log in to Shopify in the agent Chrome." });
  const otherWs = asks.create({ workspace_id: B.id, route: "operator", asked_by: "Robert", question: ADS });
  const out = await answerAsk(first.id, "ok, logged in", "operator");
  assert.ok(out.ok);
  for (const a of [robertTwo, term, stillWithRobert]) {
    const row = asks.get(a.id)!;
    assert.deepEqual([row.status, row.answer, row.answered_by], ["answered", "ok, logged in", "operator"], a.id);
  }
  assert.equal(asks.get(otherLogin.id)!.status, "open", "a different login is not answered");
  assert.equal(asks.get(otherWs.id)!.status, "open", "workspaces never mix");
});

test("only a person's answer is handed on — never Robert's", async () => {
  const A = mkWs();
  const a = asks.create({ workspace_id: A.id, route: "operator", session_id: mkTerm(A.id).id, question: ADS });
  const b = asks.create({ workspace_id: A.id, route: "operator", session_id: mkTerm(A.id).id, question: ADS });
  assert.ok((await answerAsk(a.id, "he is logged in", "robert")).ok);
  assert.equal(asks.get(b.id)!.status, "open");
});

test("Robert raising the same sign-in twice in one reply draws one card", () => {
  const A = mkWs();
  const raise = (f: { question: string; options: string[] | null; workspace_id: string | null }) =>
    asks.create({ asked_by: "Robert", route: "operator", ...f });
  const out = liftRobertAsks({
    reply: "Two terminals hit the same wall.",
    actions: [
      { op: "ask", question: ADS, options: ["Done"] } as any,
      { op: "ask", question: ADS, options: ["Done"] } as any,
      { op: "ask", question: "Which week should the report cover?", options: ["Last week", "This week"] } as any,
    ],
  }, A.id, raise);
  assert.equal(out.asks.length, 3);
  const marks = out.reply.match(/::ask [0-9a-f-]+::/g) ?? [];
  assert.equal(marks.length, 2, out.reply);
  assert.ok(out.reply.includes(`::ask ${out.asks[0].id}::`));
  assert.ok(!out.reply.includes(`::ask ${out.asks[1].id}::`));
  assert.ok(out.reply.includes(`::ask ${out.asks[2].id}::`));
});
