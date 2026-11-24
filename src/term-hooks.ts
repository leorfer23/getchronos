/**
 * Lifecycle hooks for every CLI a Desk terminal runs — claude, cursor, grok — all pointing at one
 * command, `mc hook <cli>`, which turns the hook's JSON into a card event (term-status.ts).
 *
 * Why hooks, and not only `mc state`: an agent that launched three background subagents and ended
 * its turn is silent, exactly like one that finished. Only the CLI knows the difference, and all
 * three tell their hooks: a prompt was submitted, a turn stopped, a subagent started or stopped, a
 * question tool opened.
 *
 * Installed into the CLI's USER config (claude: each profile's settings.json; cursor: hooks.json;
 * grok: config.toml), merged beside whatever is already there, never replacing it. Every `mc hook`
 * command is gated on MC_SESSION, which only a Chronos terminal has — the operator's own sessions in
 * the same profile run a shell test and nothing else for card events.
 *
 * RTK (shell-output compression): a second PreToolUse matcher on Bash for Claude/Grok, pointing at
 * ~/.mc/bin/rtk-rewrite.sh. NOT gated on MC_SESSION: the operator's own sessions in these profiles
 * (where most Chronos coding happens) compress shell output too. Off switches: CHRONOS_RTK=0 for the
 * daemon (the entry is not installed, and a reinstall removes it) or in a shell (the hook skips).
 * Soft no-op when rtk or jq is missing. Outside a Desk terminal the rewrite never auto-approves the
 * command — the session's own permission rules still decide (scripts/rtk-rewrite.sh). Separate from
 * `mc hook` so card logic stays fast and never has to parse rewrite JSON.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG } from "./config.js";

const MC = `"$HOME/.mc/bin/mc"`;
const RTK = `"$HOME/.mc/bin/rtk-rewrite.sh"`;

const claudeCmd = `[ -z "$MC_SESSION" ] || ${MC} hook claude 2>/dev/null || true`;
/**
 * After any tool call: hand the agent its board when it has gone stale (session-outcome.ts boardNudge).
 * It fires on every tool call, so the shell answers first — a stamp file younger than 5 minutes and it
 * exits without starting node. The daemon still decides whether anything is said (and rate-limits too).
 */
export const nudgeCmd =
  `[ -z "$MC_SESSION" ] || { f="\${TMPDIR:-/tmp}/mc-board-$MC_SESSION"; [ -n "$(find "$f" -mmin -5 2>/dev/null)" ] || { touch "$f" 2>/dev/null; ${MC} hook claude nudge; }; } 2>/dev/null || true`;
const grokCmd = `[ -z "$MC_SESSION" ] || ${MC} hook grok 2>/dev/null || true`;
/** Cursor wants a JSON verdict on some hooks even when we have nothing to say. */
const cursorCmd = (fallback: string) => `if [ -n "$MC_SESSION" ]; then ${MC} hook cursor 2>/dev/null || echo '${fallback}'; else echo '${fallback}'; fi`;

/** Bash PreToolUse → RTK rewrite, in every session of the profile. CHRONOS_RTK=0 in the env skips it. */
export const rtkCmd = `[ "$CHRONOS_RTK" = "0" ] || ${RTK} 2>/dev/null || true`;

const ASK_TOOLS = "AskUserQuestion|ExitPlanMode|ask_user_question|ask_user";
/** A Slack/Gmail draft: checked before it saves (draft-check.ts), announced after (draft-notify.ts). Kept in sync with DRAFT_TOOL_MATCHER. */
const DRAFT_TOOLS = "mcp__.*__(slack_send_message_draft|create_draft|update_draft)";
const BASH_TOOLS = "Bash|bash|Shell|shell";

/** Claude and grok share the event names and the { matcher, hooks: [{ type, command }] } shape. */
export function claudeStyleHooks(cmd: string, opts: { notification: boolean; permission?: boolean; rtk?: boolean; nudge?: string; draftCheck?: boolean }): Record<string, any[]> {
  const h = (matcher?: string, command = cmd, timeout = 5) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: "command", command, timeout }],
  });
  // Before a draft saves: the draft check (draft-check.ts), claude only — one matcher with the question
  // tools, one `mc hook`. Grok's hook answers are not Claude Code's, so it never gets the entry.
  const preTool: any[] = [h(opts.draftCheck ? `${ASK_TOOLS}|${DRAFT_TOOLS}` : ASK_TOOLS)];
  if (opts.rtk !== false && CONFIG.rtkEnabled) preTool.push(h(BASH_TOOLS, rtkCmd, 10));
  return {
    UserPromptSubmit: [h()],
    Stop: [h()],
    StopFailure: [h()],
    SubagentStart: [h()],
    SubagentStop: [h()],
    SessionEnd: [h()],
    PreToolUse: preTool,
    PostToolUse: opts.nudge ? [h(ASK_TOOLS), h(DRAFT_TOOLS), h(undefined, opts.nudge)] : [h(ASK_TOOLS), h(DRAFT_TOOLS)],
    ...(opts.notification ? { Notification: [h("permission_prompt|elicitation_dialog|elicitation_url_dialog")] } : {}),
    // The moment claude opens a "Do you want to proceed?" menu, with the tool and what it would run.
    // Its permission_prompt Notification only comes ~6s later and names nothing.
    ...(opts.permission ? { PermissionRequest: [h()] } : {}),
  };
}

export function cursorHooks(): Record<string, any[]> {
  const e = (fallback: string) => ({ command: cursorCmd(fallback), timeout: 5 });
  return {
    beforeSubmitPrompt: [e('{"continue":true}')],
    stop: [e("{}")],
    subagentStart: [e('{"permission":"allow"}')],
    subagentStop: [e("{}")],
    sessionEnd: [e("{}")],
    // No agent sends (src/no-send.ts): a shell spelling of a send is refused. Not gated on MC_SESSION —
    // every cursor run, a fallback engine or a job included. Cursor's own permissions.deny matches only a
    // command's first word, so `gh pr comment` (gh stays allowed) needs this hook. Fails OPEN to allow:
    // cursor blocks on empty or invalid output, and an mc older than this hook prints nothing.
    beforeShellExecution: [{ command: `out=$(${MC} hook no-send 2>/dev/null); [ -n "$out" ] && printf '%s' "$out" || printf '{"permission":"allow"}'`, timeout: 5 }],
  };
}

/** Ours = mc hook OR Chronos-managed rtk-rewrite, so a reinstall replaces them instead of stacking. */
const commandsOf = (entry: any): string[] =>
  [entry?.command, ...(Array.isArray(entry?.hooks) ? entry.hooks.map((h: any) => h?.command) : [])].filter((c) => typeof c === "string");
const isOurs = (entry: any) =>
  commandsOf(entry).some(
    (c) => /\.mc\/bin\/mc"? hook (claude|cursor|grok|no-send)\b/.test(c) || /\.mc\/bin\/rtk-rewrite\.sh\b/.test(c),
  );

/** Merge our hook entries into a hooks map: drop our old copies, keep everyone else's, append ours. */
export function mergeHooks(existing: Record<string, any> | undefined, ours: Record<string, any[]>): Record<string, any> {
  // Key order is preserved (an event we own keeps its slot), so reinstalling is byte-identical.
  const out: Record<string, any> = {};
  for (const [ev, list] of Object.entries(existing ?? {}))
    out[ev] = Array.isArray(list) ? list.filter((x) => !isOurs(x)) : list;
  for (const [ev, list] of Object.entries(ours)) out[ev] = [...(Array.isArray(out[ev]) ? out[ev] : []), ...list];
  for (const ev of Object.keys(out)) if (Array.isArray(out[ev]) && !out[ev].length) delete out[ev];
  return out;
}

function writeIfChanged(file: string, next: string): "written" | "noop" {
  const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (prev === next) return "noop";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.chronos-${process.pid}.tmp`;
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, file);
  return "written";
}

/** A JSON config we can't parse is someone's half-edit: leave it alone rather than "fix" it. */
function readJson(file: string): Record<string, any> | null | "unreadable" {
  if (!fs.existsSync(file)) return null;
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : "unreadable";
  } catch {
    return "unreadable";
  }
}

export function installClaudeHooks(configDir: string): "written" | "noop" | "skipped" {
  if (!configDir || !fs.existsSync(configDir)) return "skipped";
  const file = path.join(configDir, "settings.json");
  const cur = readJson(file);
  if (cur === "unreadable") return "skipped";
  const next: Record<string, any> = { ...(cur ?? {}), hooks: mergeHooks(cur?.hooks, claudeStyleHooks(claudeCmd, { notification: true, permission: true, nudge: nudgeCmd, draftCheck: true })) };
  // The statusLine is the only place claude hands out its usage-limit percentages (usage-meter.ts).
  // One statusLine per profile: an operator's own is never replaced — that profile just goes unmeasured
  // from interactive sessions (headless runs and executives still report it over stream-json).
  if (!next.statusLine || isOurStatusline(next.statusLine)) next.statusLine = { type: "command", command: statuslineCmd, padding: 0 };
  return writeIfChanged(file, JSON.stringify(next, null, 2) + "\n");
}

/** Not gated on MC_SESSION: usage is per account, so the operator's own sessions count too. */
const statuslineCmd = `${MC} statusline claude 2>/dev/null || true`;
const isOurStatusline = (v: any) => typeof v?.command === "string" && /\.mc\/bin\/mc"? statusline\b/.test(v.command);

export function installCursorHooks(dir: string): "written" | "noop" | "skipped" {
  if (!dir || !fs.existsSync(dir)) return "skipped";
  const file = path.join(dir, "hooks.json");
  const cur = readJson(file);
  if (cur === "unreadable") return "skipped";
  const next = { version: 1, ...(cur ?? {}), hooks: mergeHooks(cur?.hooks, cursorHooks()) };
  return writeIfChanged(file, JSON.stringify(next, null, 2) + "\n");
}

const GROK_BEGIN = "# BEGIN chronos terminal hooks (managed by Chronos: mc hook grok — do not edit)";
const GROK_END = "# END chronos terminal hooks";
const tomlStr = (s: string) => JSON.stringify(s); // a JSON string is a valid TOML basic string

export function grokHooksToml(): string {
  const lines = [GROK_BEGIN];
  for (const [ev, list] of Object.entries(claudeStyleHooks(grokCmd, { notification: false }))) {
    for (const entry of list) {
      lines.push(`[[hooks.${ev}]]`);
      if (entry.matcher) lines.push(`matcher = ${tomlStr(entry.matcher)}`);
      for (const h of entry.hooks) {
        lines.push(`  [[hooks.${ev}.hooks]]`, `  type = "command"`, `  command = ${tomlStr(h.command)}`, `  timeout = ${h.timeout}`);
      }
    }
  }
  lines.push(GROK_END);
  return lines.join("\n");
}

/**
 * grok reads hooks from `[[hooks.<Event>]]` tables in $GROK_HOME/config.toml, merged additively
 * with its other layers. We own one marked block at the end of the file. A config that already
 * declares hooks some other way (an inline `hooks = …`) is left alone — appending tables to it
 * could make the file invalid, and a broken config is worse than a card without hooks.
 */
export function installGrokHooks(home = process.env.GROK_HOME || path.join(os.homedir(), ".grok")): "written" | "noop" | "skipped" {
  if (!fs.existsSync(home)) return "skipped";
  const file = path.join(home, "config.toml");
  const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const re = new RegExp(`\\n?${GROK_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${GROK_END}\\n?`);
  const bare = prev.replace(re, "\n").replace(/\n{3,}$/, "\n\n");
  if (/^\s*hooks\s*=|^\s*\[hooks\]|^\s*hooks\.[A-Za-z]+\s*=/m.test(bare)) return "skipped";
  const next = `${bare.trimEnd()}${bare.trim() ? "\n\n" : ""}${grokHooksToml()}\n`;
  return writeIfChanged(file, next);
}
