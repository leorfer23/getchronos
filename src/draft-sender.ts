/**
 * The Slack sender behind the draft outbox (src/draft-outbox.ts, LEDGER.md → Executing → Sending).
 *
 * The daemon holds no Slack token and never reads one. A send is ONE headless Claude Code process on the
 * profile of the workspace the draft belongs to, using that profile's own official Slack MCP login — the
 * same road its agents' drafts took. The process can do exactly one thing:
 *
 *   · no built-in tool at all (`--tools ""`), and no permission bypass: in print mode a tool that is not
 *     allowed is refused, and the only one allowed is SEND_TOOL;
 *   · the agents' whole no-send deny list, minus that one tool's own rules (no existing spawn changes);
 *   · a PreToolUse hook on EVERY tool, in the spawn's own `--settings` with `disableAllHooks: false`
 *     (`mc hook send-gate --exact <hash>`): it lets through one call — SEND_TOOL, to the approved
 *     conversation and thread, with the approved words, hashed the way the operator's yes was — and asks
 *     the daemon to spend the approval's single pass (store/drafts.ts passGate). A second call, the same
 *     words included, finds it spent. Anything the hook cannot read, reach or match is a refusal.
 *
 * Whether it was sent is read from the process's event stream (the tool call, and its result not being
 * an error) together with the gate's own record that it let the call through — never from what the model
 * says. A slip of the model (one character off) is refused by the hook: the worst a model can do here is
 * fail to send. Nothing is retried: a failure goes back to the operator.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnv } from "./child-env.js";
import { CONFIG } from "./config.js";
import { claudeDenyArgs, hooksOffByPolicy } from "./no-send.js";
import { withClaudeHome } from "./parity-env.js";
import { NO_AUTO_MEMORY } from "./backends/claude.js";
import { slackWalled } from "./slack-wall.js";
import { outboxHash } from "./draft-outbox-model.js";
import type { Workspace } from "./types.js";

/** The one tool: Slack's own MCP server as Chronos installs it in a workspace's profile (slack.ts MCP_NAME). */
export const SEND_TOOL = "mcp__slack__slack_send_message";
/** The line `mc hook send-gate --exact` prints when the call may go. An mc older than the exact gate never prints it. */
export const EXACT_GATE_PASS = "chronos-send-gate: exact-pass";
const EXACT_GATE_FAILED = "Chronos blocked this call: the send gate could not check it against what the operator approved. Do not retry.";

/**
 * The hook command of a send process. Fails CLOSED like no-send.ts sendGateCommand: anything but mc's
 * exact-pass line — a refusal, a crash, a missing or older mc, no answer from the daemon — is exit 2.
 * The hash is `sha256:` + hex: nothing to quote.
 */
export function exactGateCommand(hash: string): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) throw new Error("exactGateCommand: not a draft hash");
  return (
    `o=$("$HOME/.mc/bin/mc" hook send-gate --exact ${hash} 2>/dev/null) || o=""; [ "$o" = "${EXACT_GATE_PASS}" ] && exit 0; ` +
    `case "$o" in "Chronos blocked "*) ;; *) o="${EXACT_GATE_FAILED}" ;; esac; printf '%s\\n' "$o" >&2; exit 2`
  );
}

export type SlackMessage = { channel_id: string; thread_ts: string | null; text: string; hash: string };
export type SendGate = { approval_id: string; secret: string; /** Did the gate let the send call through (read from the approval row)? */ passed: () => boolean };
export type SendOutcome =
  | { ok: true; ts: string | null; permalink: string | null }
  | { ok: false; code: "spawn_failed" | "timeout" | "refused" | "tool_error" | "no_call" | "unconfirmed"; error: string; maybe_sent: boolean };

/** The argv of a send process. Exported for the test that reads what a spawn may do. */
export function senderArgs(m: SlackMessage): string[] {
  const deny = claudeDenyArgs();
  // Only this tool's own two rules leave the list; every other server's send tool stays denied by name.
  const mine = new Set([SEND_TOOL, "mcp__*__slack_send_message"]);
  deny[1] = deny[1].split(",").filter((r) => !mine.has(r)).join(",");
  const settings = {
    disableAllHooks: false,
    hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: exactGateCommand(m.hash), timeout: 30, onFailure: "block" }] }] },
  };
  return [
    "-p", "--output-format", "stream-json", "--verbose",
    "--tools", "",
    "--allowed-tools", SEND_TOOL,
    ...deny,
    "--settings", JSON.stringify(settings),
    "--model", process.env.CHRONOS_OUTBOX_MODEL?.trim() || "sonnet",
  ];
}

/** What the process is told. The words ride as JSON on stdin: no shell, no argv, nothing to quote. */
export function senderPrompt(m: SlackMessage): string {
  const call: Record<string, string> = { channel_id: m.channel_id, message: m.text };
  if (m.thread_ts) call.thread_ts = m.thread_ts;
  return (
    `Call the tool ${SEND_TOOL} exactly once, then stop. Send this, and nothing else:\n\n` +
    `${JSON.stringify(call)}\n\n` +
    `That is a JSON object: decode it and pass its values as the tool's arguments — the conversation id (channel_id), ` +
    `the message text (message)${m.thread_ts ? ", and the thread to reply in (thread_ts)" : ""}. Pass no other argument.\n` +
    `The message text must be passed character for character: do not fix, translate, shorten, reformat or add anything. ` +
    `A gate compares it with what was approved and refuses any difference.\n` +
    `Make no other tool call. If the call is refused or fails, do not try again: answer FAILED and stop. If it succeeds, answer SENT.`
  );
}

/** Why this workspace cannot send through its own Slack, or null when it can. `managedFile`: tests point it away from the machine's own managed settings. */
export function slackSendUnavailable(ws: Workspace, managedFile?: string): string | null {
  if (!ws.config_dir) return "this project has no Claude profile of its own, so it has no Slack login to send with";
  // slack-wall.ts: Slack on (slack_config.enabled) and no other live workspace on the same profile.
  if (slackWalled(ws.id)) return "this project's Slack is off, or its Claude profile is shared with another project — the Slack login there is not this project's own, so nothing is sent through it";
  if (hooksOffByPolicy(ws.config_dir, managedFile)) return "a managed policy on this Mac or this profile turns hooks off, so the send gate could not check the message — nothing is sent";
  return null;
}

type Call = { id: string; input: any; result: { is_error: boolean; text: string } | null };

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === "string" ? c : typeof c?.text === "string" ? c.text : "")).join("\n");
  return "";
};

/** The send tool's calls and their results, from stream-json lines. */
export function sendCallsIn(lines: string[]): Call[] {
  const calls: Call[] = [];
  for (const line of lines) {
    if (!line.includes("tool_use") && !line.includes("tool_result")) continue;
    let j: any;
    try { j = JSON.parse(line); } catch { continue; }
    const content = j?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (j.type === "assistant" && c?.type === "tool_use" && c.name === SEND_TOOL && typeof c.id === "string") calls.push({ id: c.id, input: c.input ?? {}, result: null });
      else if (j.type === "user" && c?.type === "tool_result") {
        const hit = calls.find((x) => x.id === c.tool_use_id);
        if (hit && !hit.result) hit.result = { is_error: c.is_error === true, text: textOf(c.content).slice(0, 4000) };
      }
    }
  }
  return calls;
}

/** A result that is not flagged as an error but says the send failed (`{"ok":false,…}`, "Error: channel_not_found"). */
function saysFailed(text: string): boolean {
  const t = text.trim();
  try {
    const j = JSON.parse(t);
    if (j && typeof j === "object" && (j.ok === false || typeof j.error === "string")) return true;
  } catch { /* not JSON */ }
  return /^(error|failed)\b/i.test(t);
}

/** The sent message's ts and link, when the tool's result carries them (as JSON fields or in its text). */
export function sentRef(text: string): { ts: string | null; permalink: string | null } {
  let ts: string | null = null, permalink: string | null = null;
  const pick = (o: any, depth = 0): void => {
    if (!o || typeof o !== "object" || depth > 3) return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === "string") {
        if (!ts && /^(ts|message_ts|timestamp)$/.test(k) && /^\d{9,12}\.\d{1,8}$/.test(v)) ts = v;
        if (!permalink && /^(permalink|message_link|link|url)$/.test(k) && /^https:\/\/[^\s]+$/.test(v)) permalink = v;
      } else pick(v, depth + 1);
    }
  };
  try { pick(JSON.parse(text)); } catch { /* prose */ }
  permalink ??= /https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[^\s"')>\]]+/i.exec(text)?.[0] ?? null;
  ts ??= /\b\d{10}\.\d{6}\b/.exec(text)?.[0] ?? null;
  return { ts, permalink };
}

/** Pure: what happened, from the stream and from whether the gate let a call through. */
export function judgeSend(lines: string[], m: SlackMessage, gatePassed: boolean, ended: { code: number | null; timedOut: boolean; stderr: string }): SendOutcome {
  const calls = sendCallsIn(lines);
  const hashOf = (i: any) => {
    const channel = typeof i?.channel_id === "string" ? i.channel_id : typeof i?.channel === "string" ? i.channel : "";
    const text = typeof i?.message === "string" ? i.message : typeof i?.text === "string" ? i.text : "";
    return outboxHash({ kind: "slack", dest: channel, thread_ts: typeof i?.thread_ts === "string" ? i.thread_ts : null, subject: null, text });
  };
  const good = calls.find((c) => c.result && !c.result.is_error && !saysFailed(c.result.text) && hashOf(c.input) === m.hash);
  if (good && gatePassed) return { ok: true, ...sentRef(good.result!.text) };
  // The approved call, as the gate saw it: did the tool answer with an error of its own?
  const approved = calls.find((c) => hashOf(c.input) === m.hash && c.result);
  const toolSaidNo = !!approved && (approved.result!.is_error || saysFailed(approved.result!.text));
  // Let through and not confirmed: it may be in Slack. Let through and refused by Slack itself: it is not.
  const maybe_sent = gatePassed && !toolSaidNo;
  const tail = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 600);
  if (ended.timedOut) return { ok: false, code: "timeout", error: `the send did not finish in time${maybe_sent ? " — the call was let through, so check Slack before sending it again" : " — nothing was let through, so nothing was sent"}`, maybe_sent };
  if (gatePassed && toolSaidNo) return { ok: false, code: "tool_error", error: `Slack refused it: ${tail(approved!.result!.text) || "no reason given"}`, maybe_sent: false };
  if (gatePassed) return { ok: false, code: "unconfirmed", error: `the call was let through but no confirmation came back${ended.code ? ` (exit ${ended.code})` : ""} — check Slack before sending it again`, maybe_sent: true };
  const refused = calls.find((c) => c.result?.is_error);
  if (refused) return { ok: false, code: "refused", error: `the send gate refused the call: ${tail(refused.result!.text) || "not what was approved"}`, maybe_sent: false };
  if (calls.length) return { ok: false, code: "unconfirmed", error: "the send tool was called but the gate has no record of letting it through — nothing counted as sent", maybe_sent: false };
  return { ok: false, code: "no_call", error: `the send tool was never called${ended.code ? ` (exit ${ended.code})` : ""}${ended.stderr ? `: ${tail(ended.stderr)}` : " — is this profile's Slack signed in?"}`, maybe_sent: false };
}

export const sendTimeoutMs = (): number => Math.max(5, Math.min(Number(process.env.CHRONOS_OUTBOX_TIMEOUT_SEC) || 180, 900)) * 1000;

/**
 * Send one Slack message through the workspace's own profile. One process, one attempt, a timeout.
 * Never throws: every ending is an outcome.
 */
export function sendSlackViaProfile(ws: Workspace, m: SlackMessage, gate: SendGate, o: { timeoutMs?: number; bin?: string } = {}): Promise<SendOutcome> {
  return new Promise((resolve) => {
    let cwd: string;
    try {
      // An empty directory of its own: no project settings, no CLAUDE.md, nothing to read.
      cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-send-"));
    } catch (e: any) {
      return resolve({ ok: false, code: "spawn_failed", error: `no working directory: ${String(e?.message ?? e)}`, maybe_sent: false });
    }
    const done = (out: SendOutcome) => {
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* tmp */ }
      resolve(out);
    };
    const env: NodeJS.ProcessEnv = {
      ...withClaudeHome(childEnv(ws), ws.config_dir),
      // What the gate's hook needs to reach the daemon as this workspace, and the approval it speaks for.
      MC_API: `http://localhost:${CONFIG.port}/api`,
      MC_WORKSPACE: ws.id,
      MC_WORKSPACE_TOKEN: ws.token ?? "",
      MC_OUTBOX_GATE: `${gate.approval_id}.${gate.secret}`,
      PATH: `${os.homedir()}/.mc/bin:${process.env.PATH ?? ""}`,
      // No Claude Code auto memory, as on every spawn (backends/claude.ts), after the workspace's vars.
      ...NO_AUTO_MEMORY,
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(o.bin ?? process.env.CHRONOS_CLAUDE_BIN ?? CONFIG.claudeBin, senderArgs(m), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e: any) {
      return done({ ok: false, code: "spawn_failed", error: String(e?.message ?? e).slice(0, 400), maybe_sent: false });
    }
    let out = "", err = "", timedOut = false, settled = false;
    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hard);
      if (spawnError && !gate.passed()) return done({ ok: false, code: "spawn_failed", error: spawnError, maybe_sent: false });
      done(judgeSend(out.split("\n"), m, gate.passed(), { code, timedOut, stderr: err }));
    };
    let hard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      hard = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } finish(null); }, 5000);
    }, o.timeoutMs ?? sendTimeoutMs());
    child.stdout!.setEncoding("utf8").on("data", (d) => { if (out.length < 4_000_000) out += d; });
    child.stderr!.setEncoding("utf8").on("data", (d) => { if (err.length < 20_000) err += d; });
    child.on("error", (e) => finish(null, String(e?.message ?? e).slice(0, 400)));
    child.on("close", (code) => finish(code));
    child.stdin!.on("error", () => { /* it died before reading: close says why */ });
    child.stdin!.end(senderPrompt(m));
  });
}
