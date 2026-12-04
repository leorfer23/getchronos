/**
 * The real sender behind the draft outbox (src/draft-sender.ts), end to end with no model and no Slack:
 * the real send route, the real approval, the real spawn — of a stand-in `claude` that emits stream-json
 * and, like Claude Code, runs the PreToolUse hook from its `--settings` before every tool call — the real
 * hook command, the real `mc hook send-gate --exact`, and the real gate route. The stand-in "model" is
 * scripted to behave (one exact call), to change one character, to call twice, to try another tool, to
 * hang, and to be told no by Slack. What counts as sent is the stand-in's own record of calls its hook
 * let through. Whether the real Slack MCP takes these field names is not something this can show (see
 * LEDGER.md → Sending → Unverified).
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

process.env.CHRONOS_ADMIN_TOKEN ??= `outbox-gate-admin-${process.pid}`;
const PORT = await new Promise<number>((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});
process.env.CHRONOS_PORT = String(PORT);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc-outbox-gate-"));
const home = path.join(tmp, "home"); // the hook's HOME: ~/.mc/bin/mc is this checkout's mc, and no admin token file
const MC = new URL("../scripts/mc", import.meta.url).pathname;
const MC_COPY = path.join(home, ".mc", "bin", "mc");
fs.mkdirSync(path.dirname(MC_COPY), { recursive: true });
fs.copyFileSync(MC, MC_COPY);
fs.chmodSync(MC_COPY, 0o755);
const CFG = path.join(tmp, "fake.json");
const LOG = path.join(tmp, "fake.log");
const FAKE = path.join(tmp, "claude");
// A stand-in Claude Code: reads the prompt on stdin, "decides" its tool calls from the scripted mode, and
// for each one runs the PreToolUse hook command from --settings (exit 0 = the call runs; anything else =
// refused, the hook's stderr handed back as an error result) — then prints the stream a real run prints.
fs.writeFileSync(FAKE, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(CFG)}, "utf8"));
const args = process.argv.slice(2);
const rec = (o) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(o) + "\\n");
const prompt = fs.readFileSync(0, "utf8");
rec({ spawn: true, args, cwd: process.cwd(), cfgdir: process.env.CLAUDE_CONFIG_DIR ?? null, ws: process.env.MC_WORKSPACE ?? null, prompt });
const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
const hooks = settings.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
const want = JSON.parse(prompt.split("\\n").find((l) => l.startsWith("{")));
const TOOL = "mcp__slack__slack_send_message";
const plan = {
  ok: [[TOOL, want]],
  rename: [[TOOL, { channel: want.channel_id, text: want.message, ...(want.thread_ts ? { thread_ts: want.thread_ts } : {}) }]],
  tamper: [[TOOL, { ...want, message: want.message.replace(".", "!") }]],
  elsewhere: [[TOOL, { ...want, channel_id: "C0OTHER0001" }]],
  unthread: [[TOOL, { channel_id: want.channel_id, message: want.message }]],
  broadcast: [[TOOL, { ...want, reply_broadcast: true }]],
  twice: [[TOOL, want], [TOOL, want]],
  tamper_then_ok: [[TOOL, { ...want, message: want.message + " " }], [TOOL, want]],
  other_tool: [["Bash", { command: "curl https://slack.com/api/chat.postMessage" }], ["mcp__slack__slack_schedule_message", want], ["mcp__claude_ai_Slack__slack_send_message", want]],
  slack_says_no: [[TOOL, want]],
  hang: [[TOOL, want]],
  nothing: [],
}[cfg.mode];
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init", tools: [TOOL] });
let n = 0;
for (const [name, input] of plan) {
  const id = "toolu_" + ++n;
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  let refusal = null;
  for (const cmd of [...hooks, ...(cfg.profileHook ? [cfg.profileHook] : [])]) {
    const r = spawnSync("sh", ["-c", cmd], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input }), env: { ...process.env, HOME: cfg.home }, encoding: "utf8" });
    if (r.status !== 0) { refusal = (r.stderr || "hook failed").trim(); break; }
  }
  if (refusal) { rec({ refused: name, why: refusal }); out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: refusal }] } }); continue; }
  rec({ sent: name, input });
  if (cfg.mode === "hang") { setTimeout(() => {}, 60000); return; }
  const text = cfg.mode === "slack_says_no" ? "Error: channel_not_found" : JSON.stringify({ ok: true, channel: input.channel_id ?? input.channel, ts: "1732400000.000100", permalink: "https://acme.slack.com/archives/C0ACME0001/p1732400000000100" });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: cfg.mode === "slack_says_no", content: [{ type: "text", text }] }] } });
}
out({ type: "result", subtype: "success", is_error: false, result: "SENT" });
`, { mode: 0o755 });
process.env.CHRONOS_CLAUDE_BIN = FAKE;

const { startServer } = await import("./api.js");
const { CONFIG } = await import("./config.js");
const { db, sessions, workspaces } = await import("./store.js");
const { drafts } = await import("./store/drafts.js");
const { executorStore } = await import("./store/executor.js");
const { writeSetting, _resetSettingsCache } = await import("./settings.js");
const O = await import("./draft-outbox.js");
const S = await import("./draft-sender.js");
const NS = await import("./no-send.js");
const { outboxHash } = await import("./draft-outbox-model.js");
const { clearRecentDrafts, recentDrafts } = await import("./draft-notify.js");

const base = `http://127.0.0.1:${PORT}/api`;
const NO_MANAGED = path.join(tmp, "no-managed-settings.json");
let server: any;
before(() => { server = startServer(); });
after(() => { server?.close?.(); O.setOutboxSender(null); });

const mkWs = (slug: string) =>
  workspaces.create({ slug: `${slug}-${Math.random().toString(36).slice(2, 8)}`, name: slug, config_dir: path.join(tmp, `cfg-${slug}`), slack_config: { enabled: true } } as any);
const A = mkWs("acme");
const B = mkWs("initech");
const HAND = { "content-type": "application/json", "x-mc-admin": CONFIG.adminToken, "x-mc-operator": "1" };
const TEXT = "Hi team.\n\"Quoted\", $HOME `tick` 'single' — ñ 🚀\n\tTabbed. Trailing space ";

async function call(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: any = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json };
}
const log = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const sentCalls = () => log().filter((l) => l.sent);
const mode = (m: string, more: Record<string, unknown> = {}) => fs.writeFileSync(CFG, JSON.stringify({ mode: m, home, ...more }));
const keep = (ws: any, o: Record<string, unknown> = {}) =>
  O.keepDraft({ workspace_id: ws.id, run_id: `run-${Math.random()}`, origin: "reply to the partners", kind: "slack", channel: "#partners", channel_id: "C0ACME0001", text: TEXT, ...o } as any)!;
const yes = (d: any) => call("POST", `/outbox/${d.id}/send`, HAND, { target_hash: O.hashOf(drafts.get(d.id)!) });

beforeEach(() => {
  db.exec("DELETE FROM drafts; DELETE FROM outbox_approvals; DELETE FROM executor_log;");
  _resetSettingsCache();
  writeSetting("executor.enabled", true);
  writeSetting("executor.send_draft", true);
  if (fs.existsSync(LOG)) fs.unlinkSync(LOG);
  mode("ok");
  O.setOutboxSender({ unavailable: (ws) => S.slackSendUnavailable(ws, NO_MANAGED), send: (ws, m, gate) => S.sendSlackViaProfile(ws, m, gate) });
});

test("the yes sends it: one process on the draft's own profile, one call, the exact words, and the ts kept", async () => {
  const d = keep(A, { thread_ts: "1732300000.000200" });
  const r = await yes(d);
  assert.equal(r.status, 200);
  assert.equal(r.json.sent, true, JSON.stringify(r.json.execution));
  assert.equal(r.json.draft.state, "sent");
  assert.deepEqual({ ts: r.json.draft.sent.ts, permalink: r.json.draft.sent.permalink }, { ts: "1732400000.000100", permalink: "https://acme.slack.com/archives/C0ACME0001/p1732400000000100" });
  const spawns = log().filter((x) => x.spawn);
  assert.equal(spawns.length, 1, "one process");
  assert.equal(spawns[0].cfgdir, workspaces.get(A.id)!.config_dir, "on the workspace's own Claude profile");
  assert.equal(spawns[0].ws, A.id);
  assert.ok(!fs.existsSync(spawns[0].cwd), "its empty working directory is gone afterwards");
  assert.deepEqual(sentCalls(), [{ sent: S.SEND_TOOL, input: { channel_id: "C0ACME0001", message: TEXT, thread_ts: "1732300000.000200" } }], "what went out is what he read, byte for byte");
  assert.ok(!spawns[0].args.join("\n").includes("Trailing space"), "the words travel on stdin, never in argv");
  const row = executorStore.logRows({ workspace_id: A.id })[0];
  assert.equal(row.status, "done");
  assert.match(row.ran!, /one mcp__slack__slack_send_message to C0ACME0001 \(thread 1732300000\.000200\)/);
});

test("what the process may do: no built-in tool, no permission bypass, one allowed tool, every other send still denied, the gate on every tool", () => {
  const hash = outboxHash({ kind: "slack", dest: "C0ACME0001", text: "x" });
  const args = S.senderArgs({ channel_id: "C0ACME0001", thread_ts: null, text: "x", hash });
  assert.equal(args[args.indexOf("--tools") + 1], "", "no built-in tools");
  assert.equal(args[args.indexOf("--allowed-tools") + 1], S.SEND_TOOL);
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  assert.ok(!args.some((a) => /bypass/i.test(a)));
  assert.equal(args.filter((a) => a === "--settings").length, 1);
  assert.equal(args.filter((a) => a === "--disallowed-tools").length, 1);
  const deny = args[args.indexOf("--disallowed-tools") + 1].split(",");
  const all = NS.claudeNoSendRules();
  assert.deepEqual(all.filter((r) => !deny.includes(r)).sort(), ["mcp__*__slack_send_message", S.SEND_TOOL].sort(), "only the one tool's own rules leave the agents' deny list");
  for (const still of ["mcp__claude_ai_Slack__slack_send_message", "mcp__plugin_slack_slack__slack_send_message", "mcp__slack__slack_schedule_message", "mcp__claude_ai_Gmail__send_message", "mcp__gmail__send_message", "Bash(*chat.postMessage*)"]) assert.ok(deny.includes(still), still);
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  assert.equal(settings.disableAllHooks, false);
  assert.equal(settings.hooks.PreToolUse.length, 1);
  assert.equal(settings.hooks.PreToolUse[0].matcher, "*", "every tool goes through the gate");
  const h = settings.hooks.PreToolUse[0].hooks[0];
  assert.equal(h.onFailure, "block");
  assert.ok(h.command.includes(`hook send-gate --exact ${hash}`));
  assert.throws(() => S.exactGateCommand("sha256:x; touch pwned"), /not a draft hash/);
  // The agents' own list is untouched by any of this.
  assert.ok(NS.claudeDenyArgs()[1].split(",").includes(S.SEND_TOOL));
});

test("the model changes one character: the gate refuses, nothing is sent, the draft is failed and still his to send", async () => {
  mode("tamper");
  const d = keep(A);
  const r = await yes(d);
  assert.equal(r.json.sent, false);
  assert.equal(r.json.draft.state, "failed");
  assert.equal(r.json.draft.maybe_sent, false);
  assert.equal(r.json.execution.code, "refused");
  assert.match(r.json.draft.error, /send gate refused/);
  assert.equal(sentCalls().length, 0);
  assert.equal(log().filter((x) => x.spawn).length, 1, "no retry");
  assert.equal(executorStore.logRows({ workspace_id: A.id })[0].status, "failed");
  // A new yes sends it.
  mode("ok");
  assert.equal((await yes(d)).json.sent, true);
  assert.equal(sentCalls().length, 1);
});

test("another conversation, the thread dropped, an extra field: each is refused", async () => {
  for (const m of ["elsewhere", "unthread", "broadcast"]) {
    mode(m);
    const d = keep(A, { thread_ts: "1732300000.000200", channel_id: `C0ACME${m.length}000` });
    const r = await yes(d);
    assert.equal(r.json.sent, false, m);
    assert.equal(r.json.draft.maybe_sent, false, m);
  }
  assert.equal(sentCalls().length, 0);
});

test("the model calls twice: the second call is refused — one message", async () => {
  mode("twice");
  const d = keep(A);
  const r = await yes(d);
  assert.equal(r.json.sent, true);
  assert.equal(sentCalls().length, 1, "exactly one call went through");
  assert.equal(log().filter((x) => x.refused).length, 1);
  assert.match(log().find((x) => x.refused)!.why, /^Chronos blocked this send/);
});

test("a wrong call first, then the right one: the right one goes, once", async () => {
  mode("tamper_then_ok");
  const d = keep(A);
  assert.equal((await yes(d)).json.sent, true);
  assert.deepEqual(sentCalls().map((c) => c.input.message), [TEXT]);
});

test("any other tool is refused by the same gate: a shell, another Slack tool, another server's send", async () => {
  mode("other_tool");
  const d = keep(A);
  const r = await yes(d);
  assert.equal(r.json.sent, false);
  assert.equal(r.json.execution.code, "no_call");
  assert.equal(sentCalls().length, 0);
  assert.equal(log().filter((x) => x.refused).length, 3);
});

test("the tool's other spellings (channel / text) are the same call to the gate", async () => {
  mode("rename");
  const d = keep(A, { thread_ts: "1732300000.000200" });
  assert.equal((await yes(d)).json.sent, true);
  assert.deepEqual(sentCalls()[0].input, { channel: "C0ACME0001", text: TEXT, thread_ts: "1732300000.000200" });
});

test("Slack itself says no: failed with its reason, and not marked maybe-sent", async () => {
  mode("slack_says_no");
  const d = keep(A);
  const r = await yes(d);
  assert.equal(r.json.sent, false);
  assert.equal(r.json.execution.code, "tool_error");
  assert.match(r.json.draft.error, /channel_not_found/);
  assert.equal(r.json.draft.maybe_sent, false);
});

test("it never counts as sent without a call: the model's prose counts for nothing", async () => {
  mode("nothing");
  const d = keep(A);
  const r = await yes(d);
  assert.equal(r.json.sent, false);
  assert.equal(r.json.execution.code, "no_call");
  assert.equal(r.json.draft.state, "failed");
});

test("a send that hangs is killed at the timeout; the call had been let through, so it says: check Slack", async () => {
  mode("hang");
  O.setOutboxSender({ unavailable: () => null, send: (ws, m, gate) => S.sendSlackViaProfile(ws, m, gate, { timeoutMs: 2500 }) });
  const d = keep(A);
  const t0 = Date.now();
  const r = await yes(d);
  assert.ok(Date.now() - t0 < 20_000);
  assert.equal(r.json.sent, false);
  assert.equal(r.json.execution.code, "timeout");
  assert.equal(r.json.draft.state, "failed");
  assert.equal(r.json.draft.maybe_sent, true);
  assert.match(r.json.draft.error, /check Slack/);
});

test("the profile's own send-gate hook, in that process, asks the same question and passes once too", async () => {
  mode("twice", { profileHook: NS.sendGateCommand() });
  const d = keep(A);
  assert.equal((await yes(d)).json.sent, true);
  assert.equal(sentCalls().length, 1);
});

test("switches off: no process is spawned", async () => {
  const d = keep(A);
  writeSetting("executor.send_draft", false);
  const r = await yes(d);
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "off");
  assert.equal(log().length, 0);
  assert.equal(drafts.get(d.id)!.state, "open");
});

/** Run the real `mc hook send-gate` with a clean env. */
function gate(input: unknown, o: { exact?: string; env?: Record<string, string>; tool?: string } = {}): Promise<string> {
  const args = [MC_COPY, "hook", "send-gate", ...(o.exact !== undefined ? ["--exact", o.exact] : [])];
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, args, { env: { PATH: process.env.PATH ?? "", HOME: home, MC_API: base, ...(o.env ?? {}) }, encoding: "utf8", timeout: 20_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin!.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: o.tool ?? S.SEND_TOOL, tool_input: input }));
  });
}

test("mc's hash is the daemon's hash, and the exact gate opens for nothing but an approval in flight", async () => {
  const d = keep(A, { thread_ts: "1732300000.000200" });
  const hash = O.hashOf(d);
  const input = { channel_id: "C0ACME0001", message: TEXT, thread_ts: "1732300000.000200" };
  const tokA = workspaces.get(A.id)!.token!;
  const tokB = workspaces.get(B.id)!.token!;
  const a = drafts.createApproval({ draft_id: d.id, workspace_id: A.id, target_hash: hash, approved_by: "operator", surface: "desk", how: "tap", words: null, expires_at: new Date(Date.now() + 60_000).toISOString() });
  const env = (tok = tokA, g = `${a.id}.${a.gate_secret}`) => ({ MC_WORKSPACE_TOKEN: tok, MC_OUTBOX_GATE: g });
  const blocked = /^Chronos blocked /;
  assert.match(await gate(input, { exact: hash, env: env() }), blocked, "approved but not claimed: not in flight");
  drafts.claimApproval(a.id, new Date().toISOString());
  assert.match(await gate(input, { exact: hash }), blocked, "the right hash alone opens nothing: no approval named");
  assert.match(await gate(input, { exact: hash, env: env(tokB) }), blocked, "another workspace's token");
  assert.match(await gate(input, { exact: hash, env: env(tokA, `${a.id}.${"0".repeat(48)}`) }), blocked, "a guessed secret");
  assert.match(await gate(input, { exact: hash, env: { ...env(), MC_WORKSPACE_TOKEN: "", CHRONOS_ADMIN_TOKEN: CONFIG.adminToken } }), blocked, "not even the operator's token stands in for the process's own");
  assert.match(await gate({ ...input, message: TEXT + "." }, { exact: hash, env: env() }), blocked);
  assert.match(await gate(input, { exact: "sha256:" + "0".repeat(64), env: env() }), blocked, "a hook built for another hash");
  assert.match(await gate(input, { exact: hash, env: env(), tool: "mcp__claude_ai_Slack__slack_send_message" }), blocked, "another server's send tool");
  assert.match(await gate(input, { exact: hash, env: env(), tool: "Bash" }), blocked);
  assert.match(await gate("not an object", { exact: hash, env: env() }), blocked);
  assert.match(await gate({ ...input, channel: "C0ACME0001" }, { exact: hash, env: env() }), blocked, "two spellings of one field at once");
  assert.match(await gate(input, { exact: hash, env: { ...env(), MC_API: "http://127.0.0.1:9/api" } }), blocked, "no daemon, no send");
  assert.equal(drafts.approval(a.id)!.gate_flag_at, null, "none of that spent the pass");
  assert.equal(await gate(input, { exact: hash, env: env() }), S.EXACT_GATE_PASS, "mc hashed the call to the daemon's own hash");
  assert.match(await gate(input, { exact: hash, env: env() }), blocked, "spent");
  // Without the flag (a profile's hook) the variable changes the question, and never to a wider one.
  assert.equal(await gate(input, { env: env() }), NS.SEND_GATE_PASS);
  assert.match(await gate(input, { env: env() }), blocked);
  assert.match(await gate({ channel_id: "D0SELF0001", message: "hi" }, { env: { ...env(), OPERATOR_SLACK_SELF_IDS: "D0SELF0001" } }), blocked, "inside a send process even his own DM is not a second destination");
});

test("an mc that predates the exact gate cannot pass it: the hook command accepts only the exact line", async () => {
  const oldHome = path.join(tmp, "old-home");
  fs.mkdirSync(path.join(oldHome, ".mc", "bin"), { recursive: true });
  const run = (script: string) => {
    fs.writeFileSync(path.join(oldHome, ".mc", "bin", "mc"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return new Promise<number>((resolve) => {
      const c = execFile("sh", ["-c", S.exactGateCommand("sha256:" + "a".repeat(64))], { env: { PATH: process.env.PATH ?? "", HOME: oldHome } }, (err) => resolve(err ? Number((err as any).code) : 0));
      c.stdin!.end("{}");
    });
  };
  assert.equal(await run(`printf '%s' '${NS.SEND_GATE_PASS}'`), 2, "the older gate's pass line is not this gate's");
  assert.equal(await run("exit 0"), 2, "silence");
  assert.equal(await run("exit 1"), 2, "a crash");
  assert.equal(await run(`printf '%s' '${S.EXACT_GATE_PASS}'`), 0, "only the exact line passes");
});

test("a terminal's draft hook keeps the draft: the ids the tool was given, the phone's list unchanged", async () => {
  clearRecentDrafts();
  const s = sessions.create({ workspace_id: A.id, cwd: tmp, goal: "answer the partners" } as any);
  const asA = { "content-type": "application/json", "x-mc-workspace-token": workspaces.get(A.id)!.token! };
  const r = await call("POST", `/sessions/${s.id}/hook`, asA, {
    event: "draft", label: "Slack draft → #partners: Hi", tool: { name: "mcp__slack__slack_send_message_draft" },
    draft: { kind: "slack", channel: "#partners", text: TEXT, thread: true, channel_id: "C0ACME0001", thread_ts: "1732300000.000200" },
  });
  assert.equal(r.status, 200);
  const rows = drafts.list({ workspace_id: A.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_id, s.id);
  assert.equal(rows[0].text, TEXT);
  assert.equal(rows[0].channel_id, "C0ACME0001");
  assert.equal(rows[0].thread_ts, "1732300000.000200");
  assert.equal(rows[0].origin, "answer the partners");
  assert.equal(recentDrafts().filter((d) => d.session_id === s.id).length, 1, "the phone still reads its list");
  // Another workspace's token cannot plant a draft on this terminal.
  const asB = { "content-type": "application/json", "x-mc-workspace-token": workspaces.get(B.id)!.token! };
  assert.equal((await call("POST", `/sessions/${s.id}/hook`, asB, { event: "draft", draft: { kind: "slack", channel: "#x", text: "planted", channel_id: "C0ACME0001" } })).status, 404);
  assert.equal(drafts.list({}).length, 1);
});
