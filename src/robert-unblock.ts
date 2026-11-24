/**
 * Robert unblocks — what is stopping a terminal, named from what the daemon already holds, and the one
 * fix his playbook gives him for it.
 *
 * The operator, 2026-11-24: he had stopped talking to Robert ("el chat es inusable") and wanted "un
 * copilot omnipresente y asistente para agentes en terminales cuando necesitan algo … su función es
 * supervisar, ayudar y optimizar … desbloquear agentes". The ten days before, he cleared the same
 * blockers by hand, terminal after terminal: "ok VPN is ON! try again", "ask robert to see if he can
 * enable you", "Mac slept again. Re-read the doc…", an agent browser refusing its debug port, a guard
 * refusing a command (92 times in 70 terminals) and the agent stalling or asking. Meanwhile Robert's
 * wake turns described those stops back to him.
 *
 * So a stop wake no longer says only "it stopped": when the daemon can name the blocker it says WHICH
 * one, with the evidence and the exact command that clears it. Pure over what the caller read (the
 * turn's error, the agent's last words, the tool failures of its last turn, the workspace's VPN) — the
 * policy (what he may do himself, what goes to the operator) lives in agents/_blocks/unblock.md.
 *
 * What is NOT here, on purpose: a turn that died on the network is resumed by the daemon itself
 * (net-nudge.ts) — Robert hears about one only once that ran out or the terminal is on another
 * computer; a credit wall is terminal-failover's; a command only the operator may run is his
 * (`mc ask-run`, run-asks.ts) and wakes nobody.
 */
import { randomUUID } from "node:crypto";
import { bus } from "./bus.js";
import { looksOffline } from "./net-up.js";

/**
 * The sentences the daemon's own unblocks are logged in. robert-desk.ts actionLine reads them back into
 * the panel's supervision log, so they live once, here.
 */
export const UNBLOCK_STEPS = {
  resumed: "Resumed it after a sleep or a network drop",
  shipped: "Wrote what shipped on its hand-off",
  /** answer-landing.ts: a line typed into it sat unsent, and one Enter got it taken. */
  resent: "Re-sent its answer",
} as const;
/** The `label` of a step the daemon took for Robert — unprompted, so the panel's log draws it. */
export const UNBLOCK_LABEL = "unblock";
/**
 * How every resume after a network death opens — the daemon's (net-nudge.ts NETWORK_NUDGE) and the one
 * Robert types from an UNBLOCK line alike, so the log and turn-source.ts recognise both by it.
 */
export const RESUME_OPENING = "Your last turn died because the network was down";

/**
 * One unblock the daemon did itself (a resume after a sleep, a merge written on a hand-off), logged as one
 * of Robert's moves: an `agent.step` the activity trail keeps, which the Desk's supervision log draws as a
 * line (robert-desk.ts deskLog) — the operator sees it was handled without anyone narrating it. The step
 * carries the terminal's own workspace, so the line lands in that workspace's log and no other.
 */
export function noteUnblock(o: { ws: string | null; sid: string; icon: string; text: string; detail?: string | null }, at = new Date()): void {
  try {
    // No quotes around the detail: the panel trims a line's trailing quote marks (robert-desk.ts tidy).
    const text = o.detail ? `${o.text}: ${o.detail.replace(/\s+/g, " ").trim().slice(0, 120)}` : o.text;
    bus.publish({
      topic: "agent.step",
      ws: o.ws,
      turn: `${UNBLOCK_LABEL}:${randomUUID()}`,
      step: { at: at.toISOString(), icon: o.icon, text, sid: o.sid.slice(0, 8), kind: "act" },
      label: UNBLOCK_LABEL,
    });
  } catch (e: any) {
    console.warn("[robert-unblock] could not log the step:", e?.message ?? e);
  }
}

export type Blocker =
  /** Its last turn died on the network or a sleep (the CLI's own StopFailure text). */
  | { kind: "network"; evidence: string }
  /** It says it needs its workspace's private network. */
  | { kind: "vpn"; evidence: string }
  /** Its own debug browser refuses connections (stopped while idle, or never started); `login` = a sign-in page is in the way. */
  | { kind: "browser"; evidence: string; port: number | null; login: boolean }
  /** A hook or guard refused a command, and the agent stopped on it. `alt` = the allowed way. */
  | { kind: "hook"; evidence: string; alt: "worktree" | "draft" | "ask-run" };

export type BlockerInput = {
  /** The error its last turn ended with (term-status Signals.turn.error), when it ended on one. */
  turnError?: string | null;
  /** What it said last: its final result and/or its last narration, one string. */
  words?: string | null;
  /** The tool calls that failed in its last turn, newest first (focus.ts "error" events). */
  errors?: string[];
};

const clip = (s: string, n = 160) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

/** A hook or guard's refusal, as Claude Code (and the guards it runs) word it in the tool result. */
const HOOK_ERR =
  /\bPreToolUse\b|\bhook (?:error|denied|blocked)\b|\bBLOCKED by\b|\bChronos blocked\b|denied this tool|blocked by (?:the |a )?(?:hook|guard)|\bsend gate\b|\bdeletion guard\b/i;
/** The agent talking about being refused — what makes the refusal the reason it stopped. */
const REFUSED_WORDS =
  /\b(?:hook|guard|blocked|refused|refuses|denied|not allowed|no permission|can'?t run|cannot run|couldn'?t run|unable to run|run (?:it|this) (?:yourself|in a terminal)|bloque\w*|no (?:me )?(?:deja|permite)|no pude)\b/i;
/** Removing a worktree: `git worktree remove`, or a recursive rm of a path that is one. */
const WORKTREE = /\bgit worktree remove\b|\brm\s+-[a-z]*r[a-z]*\s+(?:-[a-z]+\s+)*["']?[^\s;&|"']*worktree/i;
/** A message out of the house: the send gate (no-send.ts) or a send/post tool. Drafts only. */
const SEND =
  /\bsend[ _-]?gate\b|\bno-send\b|agents do not send|leave a draft|send_message|slack_send|chat\.postMessage|\b(?:gmail|email|slack)\b[^\n]{0,40}\bsend\b|\bcreate_event\b/i;

/** A browser word next to a "down" word: the agent saying its browser does not answer. */
const BROWSER = /\b(?:chrome|chromium|browser|devtools|cdp|puppeteer|playwright|navegador)\b/i;
const DOWN =
  /\bECONNREFUSED\b|connection refused|\brefus\w*|not running|is down|could not connect|can'?t connect|cannot connect|failed to connect|unreachable|no responde|est[aá] ca[ií]do|Failed to fetch browser webSocket URL/i;
const LOCAL_PORT = /(?:127\.0\.0\.1|localhost):(\d{2,5})\b/i;
const LOGIN = /\b(?:sign[- ]?in|log[- ]?in|login|SSO|okta|re-?authenticate|iniciar sesi[oó]n|loguear\w*)\b/i;

/** "the VPN is off / needed", "needs Tailscale", "sin la VPN" — not "the VPN is on". */
const VPN_WORD = String.raw`(?:vpn|tailscale|tunnelblick)`;
const VPN_NEEDED = new RegExp(
  String.raw`\b${VPN_WORD}\b[^.\n]{0,80}?\b(?:off|down|disconnected|not (?:on|up|connected|running|reachable)|needed|required|requires|unreachable|apagad\w*|desconectad\w*)\b` +
    String.raw`|\b(?:need|needs|needed|require|requires|required|without|behind|connect|turn on|enable|sin|conect\w*|prend\w*|activ\w*|necesit\w*)\b[^.\n]{0,60}?\b${VPN_WORD}\b`,
  "i",
);

/**
 * The blocker this stopped terminal is on, or null when none of the known ones fits (most stops: a
 * finished turn, a question). The turn's own error wins — it says why the turn ENDED; then what the
 * agent said last, with its failed calls as the evidence for a refusal.
 */
export function classifyBlocker(x: BlockerInput): Blocker | null {
  const err = String(x.turnError ?? "").trim();
  if (err && looksOffline(err)) return { kind: "network", evidence: clip(err) };
  const words = String(x.words ?? "");
  const errors = (x.errors ?? []).filter(Boolean);
  const all = [words, ...errors].join("\n");

  // A refusal, and the agent stopped over it (its last words say so) — not one it already worked around.
  const refusal = errors.find((e) => HOOK_ERR.test(e)) ?? (HOOK_ERR.test(words) ? words : null);
  if (refusal && REFUSED_WORDS.test(words)) {
    const alt = WORKTREE.test(refusal) ? "worktree" : SEND.test(refusal) ? "draft" : "ask-run";
    return { kind: "hook", evidence: clip(refusal), alt };
  }

  const browserLine = all.split("\n").find((l) => BROWSER.test(l) && DOWN.test(l));
  if (browserLine) {
    const port = LOCAL_PORT.exec(browserLine) ?? LOCAL_PORT.exec(all);
    return { kind: "browser", evidence: clip(browserLine), port: port ? Number(port[1]) : null, login: LOGIN.test(words) };
  }

  const vpn = VPN_NEEDED.exec(words);
  if (vpn) return { kind: "vpn", evidence: clip(words.slice(Math.max(0, vpn.index - 40), vpn.index + vpn[0].length + 40)) };
  return null;
}

/** What one UNBLOCK line needs to know about the terminal. */
export type UnblockCtx = {
  id8: string;
  /** The workspace's VPN as Chronos knows it (vpn.ts vpnLabel), or null when none is set. */
  vpn: string | null;
  /** The line that resumes it after a network death, with its goal (net-nudge.ts networkNudge). */
  resume: string;
};

/**
 * The UNBLOCK line of a stop wake: the blocker, its evidence, the fix he may do himself as the exact
 * command, and what goes to the operator instead. No double quotes inside the suggested lines, so they
 * paste into `mc session send <id> "…"` as they stand.
 */
export function unblockLine(b: Blocker, t: UnblockCtx): string {
  const send = (text: string) => `\`mc session send ${t.id8} "${text.replace(/"/g, "'")}"\``;
  const askOnce =
    `ONE question to the operator for the whole workspace, not one per terminal: GET /api/asks?status=open first — one already open about it → park this terminal on it ` +
    `(\`mc when ask <ask-id> --for ${t.id8} --note "<what it does then>"\`) instead of asking again.`;
  switch (b.kind) {
    case "network":
      return (
        `UNBLOCK · its last turn died on the network or a sleep (“${b.evidence}”) and the daemon's own resumes are done with it. ` +
        `Resume it once: ${send(t.resume)}. It dies that way again after yours → one \`needs you:\` line instead (keep the Mac awake or plugged in).`
      );
    case "vpn":
      return t.vpn
        ? `UNBLOCK · it is stopped on the VPN (“${b.evidence}”). This workspace's VPN is ${t.vpn} in Chronos: \`mc vpn up --for ${t.id8}\` ` +
            `(held for that terminal, switched off after it ends), then ${send("The VPN is on now — retry what needed it.")}. ` +
            `\`mc vpn up\` fails (a login, MFA) → ${askOnce}`
        : `UNBLOCK · it is stopped on a VPN (“${b.evidence}”), and this workspace has no VPN set in Chronos, so nobody can switch it on from here: ${askOnce}`;
    case "browser":
      return (
        `UNBLOCK · its browser does not answer (“${b.evidence}”) — its own debug browser was stopped (an idle reaper, a restart) or never started. ` +
        `${send(`Your browser${b.port ? ` on port ${b.port}` : ""} was stopped — start it again the way your browser instructions say (a launchd debug Chrome: launchctl kickstart its label), check that /json/version answers, then retry once.`)}` +
        (b.login ? ` A sign-in page is in the way → ${askOnce}` : ` It then shows a sign-in page → ${askOnce}`)
      );
    case "hook": {
      const how =
        b.alt === "worktree"
          ? send("That remove is refused on purpose — use mc worktree rm <path|branch> instead; it refuses only when work would be lost.")
          : b.alt === "draft"
            ? send("Sending is refused on purpose — leave it as a draft and say where it is; the operator sends it.")
            : send("That command is refused here on purpose — if it must run, ask the operator with mc ask-run '<the exact command>' --why '<one line>' and end your turn; if it was only cleanup, skip it and carry on.");
      return `UNBLOCK · a hook or guard refused its command (“${b.evidence}”) and it stopped there. Tell it the allowed way, never a way around: ${how}`;
    }
  }
}
