/**
 * `mc hook claude` around a draft tool (scripts/mc): before it saves, the daemon's draft check decides
 * and a refusal comes back as Claude Code's PreToolUse "deny"; after it saves, the agent is told where
 * each piece is (clipboard, thread). Against a stand-in API.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "mc");

async function hook(backend: string, stdin: object, reply: unknown, env: Record<string, string> = {}) {
  const seen: Array<{ url: string; body: any }> = [];
  const srv = http.createServer((q, s) => {
    let raw = "";
    q.on("data", (c) => (raw += c));
    q.on("end", () => {
      seen.push({ url: q.url!, body: raw ? JSON.parse(raw) : null });
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  try {
    const child = spawn(process.execPath, [MC, "hook", backend], {
      env: { ...process.env, MC_WORKSPACE: "", MC_LEAD: "", MC_OPERATOR_SLACK_DM: "", MC_WORKSPACE_TOKEN: "ws-token-for-test", MC_SESSION: "sess-1", ...env, MC_API: `http://127.0.0.1:${(srv.address() as any).port}/api` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stdin.end(JSON.stringify(stdin));
    const code = await new Promise((r) => child.on("close", r));
    return { code, out, seen };
  } finally {
    srv.close();
  }
}

const pre = (tool: string, input: object) => ({ hook_event_name: "PreToolUse", session_id: "sess-1", tool_name: tool, tool_input: input });
const post = (tool: string, input: object) => ({ hook_event_name: "PostToolUse", session_id: "sess-1", tool_name: tool, tool_input: input });

test("before a Slack draft saves: the daemon's refusal is a PreToolUse deny with its reason", async () => {
  const r = await hook("claude", pre("mcp__slack__slack_send_message_draft", { channel_id: "C1", message: "long words" }), { refuse: true, problems: ["x"], reason: "Chronos draft check: not saved yet.\n- x" });
  assert.equal(r.code, 0);
  const check = r.seen.find((x) => x.url === "/api/sessions/sess-1/hook");
  assert.deepEqual(check?.body, { event: "draft_check", draft: { kind: "slack", text: "long words" } });
  const out = JSON.parse(r.out).hookSpecificOutput;
  assert.equal(out.hookEventName, "PreToolUse");
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, /^Chronos draft check/);
});

test("a draft that passes (or a daemon that does not answer) prints nothing, so it saves", async () => {
  const ok = await hook("claude", pre("mcp__claude_ai_Gmail__create_draft", { to: ["a@example.com"], subject: "s", body: "short" }), { refuse: false, problems: [] });
  assert.equal(ok.out, "");
  assert.equal(ok.seen[0].body.draft.kind, "email");
  assert.equal(ok.seen[0].body.draft.text, "short");
  const broken = await hook("claude", pre("mcp__slack__slack_send_message_draft", { channel_id: "C1", message: "x" }), { error: "boom" });
  assert.equal(broken.out, "");
});

test("a draft to his own self-DM is marked self; grok and terminals without MC_SESSION are never checked", async () => {
  const self = await hook("claude", pre("mcp__slack__slack_send_message_draft", { channel_id: "D0SELF", message: "paths /Users/x" }), { refuse: false }, { MC_OPERATOR_SLACK_DM: "D0SELF" });
  assert.equal(self.seen[0].body.draft.self, true);
  const grok = await hook("grok", pre("mcp__slack__slack_send_message_draft", { channel_id: "C1", message: "x" }), { refuse: true, reason: "no" });
  assert.equal(grok.seen.length, 0);
  assert.equal(grok.out, "");
  const outside = await hook("claude", pre("mcp__slack__slack_send_message_draft", { channel_id: "C1", message: "x" }), { refuse: true, reason: "no" }, { MC_SESSION: "" });
  assert.equal(outside.seen.length, 0);
  assert.equal(outside.out, "");
});

test("after a thread draft saves: the hook carries thread, and the agent is told about the clipboard and the thread", async () => {
  const r = await hook("claude", post("mcp__slack__slack_send_message_draft", { channel_id: "D1", thread_ts: "1.2", message: "numbers are up" }), { ok: true, clipboard: true, thread: true });
  const sent = r.seen.find((x) => x.body?.event === "draft");
  assert.equal(sent?.body.draft.thread, true);
  const ctx = JSON.parse(r.out).hookSpecificOutput;
  assert.equal(ctx.hookEventName, "PostToolUse");
  assert.match(ctx.additionalContext, /draft saved, not sent/);
  assert.match(ctx.additionalContext, /on the operator's clipboard/);
  assert.match(ctx.additionalContext, /thread reply/);
  assert.match(ctx.additionalContext, /\$MC_DOWNLOADS/);
  const plain = await hook("claude", post("mcp__slack__slack_send_message_draft", { channel_id: "D1", message: "numbers are up" }), { ok: true, clipboard: false, thread: false });
  const c2 = JSON.parse(plain.out).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(c2, /clipboard|thread reply/, "never claims a copy that did not happen");
});
