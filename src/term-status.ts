/**
 * What a Desk terminal is doing, in the seven words the operator triages by.
 *
 * Before this, a card had two honest signals — pty bytes (working) and pty silence (your turn) —
 * plus whatever the agent remembered to say with `mc state`. Silence could mean three different
 * things: the turn finished, the agent asked something, or it was waiting on subagents it had just
 * launched. All three painted the same amber dot, and the line under the title was whatever tool it
 * last called ("run sed -n '1160,1245p' …").
 *
 * Now three sources feed one resolver, strongest first:
 *   1. What the agent DECLARES (`mc state`, `mc progress`) — only it knows it is waiting on CI.
 *   2. Its CLI's lifecycle HOOKS (term-hooks.ts; claude, cursor and grok all have them) — a
 *      submitted prompt, a finished turn, a subagent starting or stopping, a question tool opening.
 *   3. The pty itself — bytes, silence, and the prompt read off the screen (desk-prompt.ts). The
 *      fallback, and the only source for a CLI whose hooks never fired.
 *
 * The phase and its one-liner are computed HERE, once, so the Desk, the phone and Robert read the
 * same answer instead of each re-deriving it from raw events.
 */
import { bus } from "./bus.js";
import { db, asks, runAsks, sessions } from "./store.js";
import { heldBy, holderAsks, isOperatorsAsk } from "./robert-asks.js";
import { clearAgentOverlay, getAgent, reportAgentState } from "./agent-lifecycle.js";
import { focusEvents, isLive, sessionActivity, sessionMenu, sessionPrompt, sessionScreen } from "./terminal.js";
import { resultLine } from "./focus.js";
import type { DeskPrompt, PromptOption } from "./desk-prompt.js";
import { brainAwakeSince } from "./brain-awake.js";
import { hostOnline } from "./hosts/index.js";
import { LOCAL_HOST_ID } from "./store/hosts.js";
import { assistantName, setting } from "./settings.js";
import { backgroundOf } from "./background.js";

export const PHASES = ["blocked", "decide", "review", "your_turn", "waiting", "working", "stalled"] as const;
export type Phase = (typeof PHASES)[number] | "ended";
/** What `mc state` may declare. `idle` clears a declaration; `done` is an alias of `review`. */
export type DeclaredState = "working" | "waiting" | "blocked" | "decide" | "review";
/** Keep `mc state` (scripts/mc) and SessionStatusSchema (validation.ts) in step with this list. */
export const WAIT_ON = ["subagents", "ci", "terminal", "command", "query", "job", "robert", "person", "deploy", "other"] as const;
export type WaitOn = (typeof WAIT_ON)[number];

export type Signals = {
  declared?: { state: Exclude<DeclaredState, "working">; label: string | null; reason?: string | null; on?: WaitOn | null; eta_at?: number | null; at: number } | null;
  /** `mc state working "label"` — colour for the working line, never a phase of its own. */
  work_label?: { text: string; at: number } | null;
  progress?: { n: number; of: number; label: string | null; at: number; eta_at?: number | null } | null;
  /** Turn boundaries from hooks. Absent = this CLI's hooks never fired; trust the pty. */
  turn?: { state: "working" | "stopped"; at: number; error?: string | null } | null;
  subagents?: Record<string, { label: string; at: number }>;
  /**
   * kind "permission": a tool-permission gate (grok's PermissionRequest — fires even when
   * always-approve auto-answers it, per tool, with no matching PostToolUse/answered event behind
   * it). Self-clears on the very next hook call, since that proves the CLI moved on. A real
   * question (AskUserQuestion/ExitPlanMode, or Claude's own permission_prompt Notification) has no
   * kind and only clears on an explicit "answered"/"prompt"/"stop"/"session_end".
   * kind "tool": claude's PermissionRequest — its menu is on screen until answered, and it closes
   * when that menu leaves the screen (menuTick), since no hook says so.
   */
  asking?: { question: string; options: string[]; at: number; kind?: "permission" | "tool"; questions?: AskQuestion[]; tool?: ToolAsk } | null;
  /**
   * A line typed in as an answer that its CLI never took, even after one re-sent Enter
   * (answer-landing.ts). The row says so until the CLI takes any line (a prompt hook) or one is typed again.
   */
  undelivered?: Undelivered | null;
};
/** Who typed the answer that did not land (their `by`), what it said (clipped), and when. */
export type Undelivered = { at: number; by: string; text: string };
/** The tool claude asks to use, as its PermissionRequest hook named it: the command, file or URL, and why. */
export type ToolAsk = { name: string; input?: string; about?: string };
/**
 * One question of a CLI's own question dialog (Claude Code's AskUserQuestion), as its PreToolUse hook
 * handed it over: the whole text, every option with its description. The screen only shows what fits
 * in the pty; Focus draws the question from this and answers it through the screen's menu.
 */
export type AskQuestion = { question: string; header?: string; multi?: boolean; options: { label: string; description?: string }[] };

export type TermStatus = {
  phase: Phase;
  /** The one line under the title. Never a raw tool call. */
  line: string;
  /** Short word for the chip: "blocked", "decide", "review", "your turn", "waiting", "working", "stalled". */
  word: string;
  needs_you: boolean;
  /** When this phase began (ms). */
  since: number;
  on: WaitOn | null;
  eta_at: number | null;
  subagents: number;
  /** The agent's own step count (`mc progress`), with the step's words and its guess of time left. */
  progress: { n: number; of: number; label?: string | null; at?: number; eta_at?: number | null } | null;
  /** True once any hook has been seen from this terminal. */
  hooked: boolean;
  /** Open questions on this terminal that are the operator's to answer — the red count on its rail row. */
  asks?: number;
  /** How many of `asks` are Robert's own questions riding this terminal (src/robert-asks.ts holdOn). */
  robert_asks?: number;
  /**
   * What its last turn's "## 80/20" block asks of the operator, while it stands (turnAskOf): the Desk's rail
   * row, header and Focus status block all say "needs you" off it, whatever the phase reads.
   */
  turn_ask?: TurnAsk;
  /**
   * Claude asking to use a tool: what it would run, and its menu as the screen shows it now — each
   * row with its offset from the cursor, which is how Focus answers it. `options` is null until the
   * menu has been read off the screen.
   */
  permission?: { tool: string; input: string | null; about: string | null; question: string | null; options: PromptOption[] | null };
  /**
   * Out of sight (src/background.ts): the daemon opened it, nobody has typed into it, and it does not
   * need the operator right now. The Desk and the phone keep it off the rail; it comes back the moment
   * it does. Absent = on the rail.
   */
  background?: true;
  /** An answer typed into it that it never took (answer-landing.ts) — the row's line says so. */
  undelivered?: Undelivered;
};

export const WORD: Record<Phase, string> = {
  blocked: "blocked", decide: "decide", review: "review", your_turn: "your turn",
  waiting: "waiting", working: "working", stalled: "stalled", ended: "ended",
};
const NEEDS_YOU = new Set<Phase>(["blocked", "decide"]);
/**
 * How long after "goal reached" the terminal may still be printing and still read as review: the
 * agent ticks the goal off and then writes its Summary, which is output, not new work.
 */
export const REACHED_GRACE_MS = 60_000;

/**
 * Does "goal reached" still describe this terminal?
 *
 * `goal_done_at` is a TICK, not a state: at that moment the agent said it had finished. Then the
 * operator says "one more thing" and it is working again — but the tick is sticky, so every surface
 * went on reading "done" (2026-09-22): the card and the board, the rail's done count and
 * therefore "close all done" (which would have killed live work), Robert's in-flight count, and the
 * watch that lifts itself once a goal is reached.
 *
 * The tick stands only while nothing has happened since — nothing typed to it after the tick, and
 * it is not still working a minute later. Either one means the goal moved, whether or not anybody
 * renamed it. It is never cleared: `goal_done_at` stays as the record that the goal WAS reached
 * (analytics counts it), and the agent is asked to name the new goal (`mc goal set`).
 */
export function goalReachedStands(goalDoneAt: number | null, lastIn: number | null, working: boolean, now: number): boolean {
  if (!goalDoneAt) return false;
  if (lastIn && lastIn > goalDoneAt) return false;                   // you asked for one more thing
  if (working && now - goalDoneAt > REACHED_GRACE_MS) return false;  // still at it, long after it said it had finished
  return true;
}

/** The same question for a surface that has only the row and its activity (no hooks to read). */
export function sessionGoalReached(
  s: { goal_done_at?: string | null },
  act: { last_in: number | null; quiet: boolean },
  now = Date.now(),
): boolean {
  return goalReachedStands(Date.parse(s.goal_done_at ?? "") || null, act.last_in, !act.quiet, now);
}
/** Hooks said "working" but the pty has been silent this long: whatever it is doing, it is not working. */
export const HOOK_WORKING_SILENCE_MS = 45_000;
/**
 * Claude's footer while a turn runs ("✻ Thinking… (34s · esc to interrupt)" — terminal-failover reads
 * the same line). Its spinner and timer repaint every second, so this hint sitting on a frame that has
 * printed nothing for minutes means the turn is not running: the CLI is frozen mid-turn.
 */
export const TURN_RUNNING_RE = /\besc to interrupt\b/i;
/** ⚙ Settings → Alerts `term.frozen_min`: awake minutes of that before the card reads stalled. */
export const frozenAfterMs = (): number => Math.max(1, Number(setting<number>("term.frozen_min")) || 3) * 60_000;
/** A subagent that never reported back stops counting after this. */
export const SUBAGENT_TTL_MS = 3 * 60 * 60 * 1000;
const REASON: Record<string, string> = {
  hitl: "needs you", approval: "approve?", question: "asked you", budget: "out of budget", gate: "gate",
  stall: "stalled", recovery: "recover?", review: "review", auth: "needs a login",
};

export type ResolveInput = {
  live: boolean;
  /** When the agent ticked the goal off (`mc goal done`), or null. A tick, not a state — see goalReachedStands. */
  goalDoneAt: number | null;
  goal: string | null;
  signals: Signals;
  quiet: boolean;
  lastOut: number | null;
  lastIn: number | null;
  prompt: DeskPrompt | null;
  /** An open `mc ask-robert` / `mc ask-lead` from this terminal. */
  ask: { question: string; options: string[]; escalated: boolean; route?: string } | null;
  /**
   * An open `mc ask-run` (src/run-asks.ts): a command only the operator can run for it. His card and
   * his alone — the terminal reads decide while it is open, whatever else it said.
   */
  runAsk?: { why: string } | null;
  /** A block the daemon itself set (stall supervisor, auth wall) — not the agent's declaration. */
  daemonBlock: { label: string | null; reason: string | null } | null;
  demandInspection: boolean;
  /**
   * Hooks say a turn is running, yet the frame still shows the turn's interrupt hint and has printed
   * nothing for this long in AWAKE time (frozenFor): the CLI is frozen mid-turn. Null = not frozen.
   */
  frozenMs?: number | null;
  narration: string | null;
  result: string | null;
  now: number;
};

const clip = (s: string | null | undefined, n = 160) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
/** Markdown the agent wrote for its transcript reads as noise in a one-line card. */
export const plain = (s: string) =>
  s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/(\*\*|__|`)/g, "").replace(/^\s*(#+|[-*>]|\d+\.)\s+/gm, "")
    .replace(/^\s*(?:✅\ufe0f?\s*)?\*{0,2}(summary|result|understanding|verdict|receipts)\*{0,2}\s*[:\-—]\s*/i, "");

/** The first 👉 Next or ❓ Decide line of a closing block, plain, and how many more there are. */
export type TurnAsk = { kind: "next" | "decide"; text: string; more: number };
const NEXT_RE = /^👉\ufe0f?\s*(?:[*_]*\s*next\s*[*_]*\s*:?\s*[*_]*)?\s*/i;
const DECIDE_RE = /^❓\ufe0f?\s*(?:[*_]*\s*decide\s*[*_]*\s*:?\s*[*_]*)?\s*/i;
/**
 * What a turn's closing "## 80/20" block asks of the operator: its ❓ Decide (his call) when it has one, else
 * its 👉 Next (what he must do) — the lines after the label until the next ✅ / ⚠️ / 🔀 line. Fed the narration's last result,
 * which take() drops the moment anyone types to the terminal, so it stands exactly until he answers. The same
 * reading as static/desk.html block8020, so the Desk's rail and its Focus board agree (2026-11-24).
 */
export function turnAskOf(result: string | null | undefined): TurnAsk | null {
  const next: string[] = [], decide: string[] = [];
  let cur: string[] | null = null;
  for (const raw of String(result ?? "").split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith("👉")) { cur = next; const r = l.replace(NEXT_RE, ""); if (r) cur.push(r); continue; }
    if (l.startsWith("❓")) { cur = decide; const r = l.replace(DECIDE_RE, ""); if (r) cur.push(r); continue; }
    if (/^(?:✅|⚠|🔀)/.test(l)) { cur = null; continue; }
    if (cur) cur.push(l.replace(/^(?:\d+[.)]|[-*•])\s+/, ""));
  }
  const list = decide.length ? decide : next;
  if (!list.length) return null;
  return { kind: decide.length ? "decide" : "next", text: clip(plain(list[0]), 160), more: list.length - 1 };
}
const firstSentence = (s: string | null) => {
  const t = clip(plain(String(s ?? "")), 400);
  const m = /^(.{12,}?[.!?])(\s|$)/.exec(t);
  return clip(m ? m[1] : t);
};
function mins(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
}

/** Live subagents: the ones hooks saw start and not stop, minus the ones that went silent for hours. */
export function liveSubagents(sig: Signals, now: number): { label: string; at: number }[] {
  return Object.values(sig.subagents ?? {}).filter((s) => now - s.at < SUBAGENT_TTL_MS);
}

/**
 * A declaration holds until the agent says something else, or until the operator answered it: a
 * submitted prompt (hooks), or — for a CLI without hooks — typing followed by the agent working again.
 */
function declarationStands(inp: ResolveInput): boolean {
  const d = inp.signals.declared;
  if (!d) return false;
  const turn = inp.signals.turn;
  if (turn && turn.state === "working" && turn.at > d.at && turn.at - d.at > 1500) return false;
  if (!turn && inp.lastIn && inp.lastIn > d.at + 1500 && !inp.quiet && (inp.lastOut ?? 0) > inp.lastIn + 2000) return false;
  return true;
}

export function resolve(inp: ResolveInput): Omit<TermStatus, "since"> {
  const sig = inp.signals;
  const subs = liveSubagents(sig, inp.now);
  const hooked = !!sig.turn;
  const base = {
    on: null as WaitOn | null, eta_at: null as number | null, subagents: subs.length,
    progress: sig.progress
      ? { n: sig.progress.n, of: sig.progress.of, label: sig.progress.label ?? null, at: sig.progress.at, eta_at: sig.progress.eta_at ?? null }
      : null,
    hooked,
  };
  const out = (phase: Phase, line: string, extra: Partial<typeof base> = {}) =>
    ({ ...base, ...extra, phase, word: WORD[phase], needs_you: NEEDS_YOU.has(phase), line: clip(line) });
  if (!inp.live) return out("ended", inp.result ? firstSentence(inp.result) : inp.narration ?? "");

  const d = declarationStands(inp) ? sig.declared! : null;
  if (d?.state === "blocked") return out("blocked", d.label || REASON[d.reason ?? ""] || "blocked");
  if (inp.daemonBlock && inp.daemonBlock.reason !== "question")
    return out("blocked", inp.daemonBlock.label || REASON[inp.daemonBlock.reason ?? ""] || "blocked");

  // Whether it is working is computed here rather than further down, because "goal reached" is only
  // still true while it is NOT: hooks own the turn boundary when they fire, pty bytes decide
  // otherwise, and hooks that say "working" over a long-dead pty are a missed Stop.
  const silentFor = inp.lastOut ? inp.now - inp.lastOut : Infinity;
  const working = hooked ? sig.turn!.state === "working" && silentFor < HOOK_WORKING_SILENCE_MS : !inp.quiet;
  const stopped = hooked ? !working : inp.quiet;

  const opts = (o: string[]) => (o.length ? ` (${o.slice(0, 4).join(" / ")})` : "");
  if (inp.runAsk) return out("decide", "run? " + inp.runAsk.why);
  if (inp.ask?.escalated) return out("decide", inp.ask.question + opts(inp.ask.options));
  if (sig.asking) return out("decide", sig.asking.question + opts(sig.asking.options));
  if (d?.state === "decide") return out("decide", d.label || "needs a decision");
  if (inp.quiet && inp.prompt && inp.prompt.kind !== "turn" && !(hooked && sig.turn!.state === "working"))
    return out("decide", inp.prompt.question || "asked you");

  if (goalReachedStands(inp.goalDoneAt, inp.lastIn, working, inp.now) || d?.state === "review")
    return out("review", d?.state === "review" && d.label ? d.label : inp.result ? firstSentence(inp.result) : "goal reached — no Summary written");

  const eta = (at: number | null | undefined) => (at && at > inp.now ? ` · ~${mins(at - inp.now)}` : "");
  // Whose turn it is, said on the card. A `route: "lead"` ask is waiting on ANOTHER TERMINAL — the
  // worker's own Lead — which is a different thing from waiting on Robert: nobody should go looking
  // for it in Robert's queue, and `isStopped` (robert-drive.ts) counts `waiting --on terminal` as
  // stopped, so the group still reads as frozen if the Lead never answers.
  if (inp.ask?.route === "lead")
    return out("waiting", "its Lead is deciding: " + inp.ask.question, { on: "terminal" });
  if (inp.ask) return out("waiting", `${assistantName()} is deciding: ` + inp.ask.question, { on: "robert" });
  // `--on robert` is his id; the card says the name the operator gave him.
  if (d?.state === "waiting") return out("waiting", (d.label || `waiting on ${d.on === "robert" ? assistantName() : d.on ?? "something"}`) + eta(d.eta_at), { on: d.on ?? null, eta_at: d.eta_at ?? null });

  if (stopped && subs.length) {
    const tally = new Map<string, number>();
    for (const s of subs) if (s.label) tally.set(s.label, (tally.get(s.label) ?? 0) + 1);
    const names = [...tally].map(([l, c]) => (c > 1 ? `${l} ×${c}` : l));
    // Its turn is over: what runs now is in the BACKGROUND (a subagent, or a shell the CLI keeps — a CI
    // watch, a long test), and the agent is free to talk. "1 subagent: Wait for Jenkins" read as busy,
    // and the operator waited instead of asking it something (2026-10-28).
    const what = names.length ? names.join(", ") : `${subs.length} task${subs.length === 1 ? "" : "s"}`;
    return out("waiting", `free to talk · in the background: ${what}`, { on: "subagents" });
  }
  if (working) {
    const p = sig.progress;
    const label = p ? `${p.n}/${p.of}${p.label ? " · " + p.label : ""}` : sig.work_label?.text || inp.narration || "working";
    return out("working", label);
  }
  if (inp.demandInspection) return out("stalled", `silent ${inp.lastOut ? mins(silentFor) : ""} with no sign of life`.replace(/\s+/g, " "));
  // After the subagents check above: a turn waiting on its own background work is not frozen.
  if (inp.frozenMs != null) return out("stalled", `no output for ${mins(inp.frozenMs)} in the middle of its turn`);
  if (sig.turn?.error) return out("your_turn", "turn failed: " + sig.turn.error);
  // Not the prompt's "question": for a finished turn that is the TUI's last line — its status bar.
  return out("your_turn", inp.narration || "finished its turn");
}

// ── state: signals (persisted), narration (memory), phase clock (memory) ───────────────────────
const cache = new Map<string, Signals>();
const narr = new Map<string, { say: string | null; result: string | null }>();
const phaseAt = new Map<string, { phase: Phase; at: number }>();
const published = new Map<string, string>();

/**
 * The same transitions, written down — session_phases (migration 119), which is what the Fleet pulse
 * card draws. `phaseAt` above is the live clock and dies with the process; before this, a restart
 * erased the fleet's recent past entirely and the only honest answer to "what was it doing an hour
 * ago" was the raw pty log.
 *
 * `wrote` is the write filter, and it is not an optimisation: statusOf runs for every row on every
 * /desk load, ended rows included, so without it each load would cost a SELECT per terminal forever.
 * The SELECT behind it is for the first call after a restart, when `wrote` is empty but the row is
 * already there.
 */
const wrote = new Map<string, Phase>();
/** A drawing of the last few hours, not an audit trail — activity.ts is the audit trail. */
export const PHASE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
let prunedAt = 0;
export function recordPhase(id: string, phase: Phase, at: number): void {
  if (wrote.get(id) === phase) return;
  wrote.set(id, phase);
  try {
    const last = db.prepare("SELECT phase FROM session_phases WHERE session_id = ? ORDER BY at DESC LIMIT 1").get(id) as { phase: string } | undefined;
    if (last?.phase === phase) return;
    db.prepare("INSERT OR IGNORE INTO session_phases (session_id, phase, at) VALUES (?, ?, ?)").run(id, phase, Math.round(at));
    prunePhases();
  } catch {}
}
/** Lazily, on write, at most hourly — a prune that ran per transition would be a DELETE per minute. */
export function prunePhases(now = Date.now()): void {
  if (now - prunedAt < 60 * 60 * 1000) return;
  prunedAt = now;
  try { db.prepare("DELETE FROM session_phases WHERE at < ?").run(now - PHASE_KEEP_MS); } catch {}
}

function load(id: string): Signals {
  const hit = cache.get(id);
  if (hit) return hit;
  let sig: Signals = {};
  try {
    const row = db.prepare("SELECT data FROM session_status WHERE session_id = ?").get(id) as { data: string } | undefined;
    if (row) sig = JSON.parse(row.data);
  } catch {}
  cache.set(id, sig);
  return sig;
}
function save(id: string, sig: Signals) {
  cache.set(id, sig);
  db.prepare(
    `INSERT INTO session_status (session_id, data, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  ).run(id, JSON.stringify(sig), new Date().toISOString());
}
export function signalsOf(id: string): Signals {
  return load(id);
}

function narrationOf(id: string): { say: string | null; result: string | null } {
  let n = narr.get(id);
  if (n) return n;
  n = { say: null, result: null };
  try {
    for (const e of focusEvents(id)) take(n, e);
  } catch {}
  narr.set(id, n);
  return n;
}
function take(n: { say: string | null; result: string | null }, e: { kind?: string; text?: string }) {
  if (!e?.text) return false;
  if (e.kind === "result") { n.result = e.text; n.say = firstSentence(resultLine(e.text)); return true; }
  if (e.kind === "say" || e.kind === "understanding") { n.say = firstSentence(e.text); return true; }
  if (e.kind === "user") { n.result = null; return true; }
  return false;
}

// ── frozen mid-turn ─────────────────────────────────────────────────────────────────────────────
/** What frozenFor reads outside the signals: the frame, the brain's awake mark, the host link. Tests swap it. */
type FrozenProbe = { screen: (id: string) => string[] | null; awakeSince: (now: number) => number; hostOnline: (hostId: string) => boolean };
const realFrozenProbe: FrozenProbe = {
  screen: (id) => sessionScreen(id)?.lines ?? null,
  awakeSince: (now) => brainAwakeSince(now),
  hostOnline: (h) => hostOnline(h),
};
let frozenProbe: FrozenProbe = realFrozenProbe;
export function setFrozenProbe(p: Partial<FrozenProbe> | null): void { frozenProbe = p ? { ...realFrozenProbe, ...p } : realFrozenProbe; }

/**
 * How long this terminal has been frozen mid-turn, or null when it is not. All four must hold:
 *   - hooks say a turn is running (a Stop never came);
 *   - no output for term.frozen_min of AWAKE time — counted from the later of its last byte and the
 *     brain's last wake (brain-awake.ts), so a Mac that slept is never a terminal that froze;
 *   - the turn's interrupt hint is still on the bottom rows of the frame (a missed Stop over an idle
 *     composer has no hint, and stays "your turn");
 *   - it is not on a computer that is offline (its pty keeps running there; host failover owns that).
 * A turn waiting on its own subagents never gets here as stalled: resolve() answers "waiting" first.
 */
export function frozenFor(
  s: { id: string; host_id?: string | null },
  sig: Signals,
  lastOut: number | null,
  now: number,
): number | null {
  if (sig.turn?.state !== "working" || !lastOut) return null;
  const n = frozenAfterMs();
  if (now - lastOut < n) return null; // cheap gate before any probe
  const silent = now - Math.max(lastOut, frozenProbe.awakeSince(now));
  if (silent < n) return null;
  if (s.host_id && s.host_id !== LOCAL_HOST_ID && !frozenProbe.hostOnline(s.host_id)) return null;
  const rows = (frozenProbe.screen(s.id) ?? []).map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim());
  if (!rows.slice(-8).some((l) => TURN_RUNNING_RE.test(l))) return null;
  return silent;
}

export function statusOf(id: string, now = Date.now()): TermStatus | null {
  const s = sessions.get(id);
  if (!s) return null;
  const act = sessionActivity(id);
  const live = s.status === "live" && isLive(id);
  if (!live) {
    // An ended card needs no narration read: that is a transcript parse per row on every /desk load.
    phaseAt.delete(id);
    // The band has to close somewhere: without this an ended terminal's last live phase would run to
    // "now" forever in anything that reads the history.
    recordPhase(id, "ended", Date.parse(s.ended_at ?? "") || now);
    return { phase: "ended", word: WORD.ended, needs_you: false, line: "", since: now, on: null, eta_at: null, subagents: 0, progress: null, hooked: false };
  }
  const agent = getAgent(id);
  const held = holderAsks(id);
  const own = asks.openForSession(id);
  const open = held[0] ?? own[0];
  // A command it asked him to run (`mc ask-run`) is one more thing that is his to answer.
  const runAsk = runAsks.openFor(id);
  const mine = held.length + own.filter((a) => isOperatorsAsk(a)).length + (runAsk ? 1 : 0);
  const n = narrationOf(id);
  const turnAsk = turnAskOf(n.result);
  const sig = load(id);
  const r = resolve({
    live,
    goalDoneAt: Date.parse(s.goal_done_at ?? "") || null,
    goal: s.goal ?? null,
    signals: sig,
    quiet: act.quiet,
    lastOut: act.last_out,
    lastIn: act.last_in,
    prompt: live ? sessionPrompt(id) : null,
    // `escalated` = it is the OPERATOR's now. A lead-routed ask is nobody's escalation yet — its
    // Lead has it, and the fallback rewrites `route` to "robert" when that runs out (lead-asks.ts).
    ask: open
      ? {
          question: open.question,
          options: parseOptions(open.options),
          escalated: (open.route !== "robert" && open.route !== "lead") || !!open.escalated_at,
          route: open.route,
        }
      : null,
    runAsk: runAsk ? { why: runAsk.why } : null,
    daemonBlock: agent?.state === "blocked" ? { label: agent.state_label, reason: agent.blocked_reason } : null,
    demandInspection: !!agent?.demand_inspection,
    frozenMs: frozenFor(s, sig, act.last_out, now),
    narration: n.say,
    result: n.result,
    now,
  });
  const prev = phaseAt.get(id);
  const since = prev && prev.phase === r.phase ? prev.at : r.phase === "your_turn" && act.last_out ? act.last_out : now;
  if (!prev || prev.phase !== r.phase) { phaseAt.set(id, { phase: r.phase, at: since }); recordPhase(id, r.phase, since); }
  const permission = permissionOf(id, sig);
  const background = backgroundOf(s, r.phase, mine, act.last_in);
  // robert_asks: how many of those are Robert's own questions riding this terminal — the Desk's rail tag
  // says they are his (static/desk.html needOf), so a question of his reads as one, not as the agent's.
  return {
    ...r, since,
    ...undeliveredOverlay(r.phase, sig.undelivered),
    ...(mine ? { asks: mine } : {}),
    ...(held.length ? { robert_asks: held.length } : {}),
    ...(turnAsk ? { turn_ask: turnAsk } : {}),
    ...(permission ? { permission } : {}),
    ...(background ? { background: true as const } : {}),
  };
}

/**
 * An answer it never took (answer-landing.ts): the row's line says so and it wants the operator, whatever
 * phase it sits in — until it works again (then it took something) or the mark is cleared. Pure.
 */
export function undeliveredOverlay(phase: Phase, u: Undelivered | null | undefined): Partial<TermStatus> {
  return u && phase !== "working" && phase !== "ended" ? { line: undeliveredLine(u), needs_you: true, undelivered: u } : {};
}

/** Whose answer it was, in the row's words. */
function whoseAnswer(by: string): string {
  const b = String(by ?? "").toLowerCase();
  if (!b || b === "operator") return "your answer";
  if (b === "ask") return "your card answer";
  if (b === "net-nudge") return "the resume after a sleep";
  if (b.startsWith("lead:")) return "its Lead's answer";
  return `${assistantName()}'s answer`;
}
/** The row's one line while an answer did not land. */
export const undeliveredLine = (u: Undelivered): string =>
  clip(`${whoseAnswer(u.by)} did not land: “${clip(u.text, 60)}” — look before typing it again`, 160);
function parseOptions(o: unknown): string[] {
  if (Array.isArray(o)) return o.map(String);
  if (typeof o === "string" && o) { try { const v = JSON.parse(o); if (Array.isArray(v)) return v.map(String); } catch { return o.split(",").map((x) => x.trim()).filter(Boolean); } }
  return [];
}

// ── claude's permission menu ────────────────────────────────────────────────────────────────────
/**
 * A `tool` ask (claude's PermissionRequest) is open exactly as long as its menu is on screen, and no
 * hook says when that ends: an approved tool runs with nothing behind it, a refused one ends the turn
 * without a Stop, and the answer may come from Focus, the terminal itself or Robert. So while one is
 * open the screen is read once a second: the menu (its rows, its cursor) rides the status for Focus's
 * buttons, and once it has left the screen the ask is over.
 */
export const MENU_TICK_MS = 1000;
/** A menu that never appears — a background subagent's request, which claude denies without one. */
export const MENU_GRACE_MS = 8000;
type MenuProbe = (id: string) => { live: boolean; menu: DeskPrompt | null };
let menuProbe: MenuProbe = (id) => ({ live: isLive(id), menu: sessionMenu(id) });
/** Tests: a scripted screen instead of a live pty. null restores the real one. */
export function setMenuProbe(p: MenuProbe | null) { menuProbe = p ?? ((id) => ({ live: isLive(id), menu: sessionMenu(id) })); }
const menus = new Map<string, { menu: DeskPrompt | null; seen: boolean; misses: number; timer: NodeJS.Timeout | null }>();

function watchMenu(id: string) {
  const timer = menus.get(id)?.timer ?? null;
  // A new request is a new menu: forget what the last one looked like.
  menus.set(id, { menu: null, seen: false, misses: 0, timer });
  if (timer) return;
  const t = setInterval(() => { try { menuTick(id); } catch {} }, MENU_TICK_MS);
  t.unref?.();
  menus.get(id)!.timer = t;
}
function unwatchMenu(id: string) {
  const w = menus.get(id);
  if (w?.timer) clearInterval(w.timer);
  menus.delete(id);
}
/** One look at the screen for an open `tool` ask. False once it is over (and the watch has stopped). */
export function menuTick(id: string, now = Date.now()): boolean {
  const sig = load(id);
  const a = sig.asking;
  const look = menuProbe(id);
  if (a?.kind !== "tool" || !look.live) { unwatchMenu(id); return false; }
  const w = menus.get(id) ?? { menu: null, seen: false, misses: 0, timer: null };
  menus.set(id, w);
  if (look.menu) {
    w.seen = true;
    w.misses = 0;
    if (JSON.stringify(look.menu) !== JSON.stringify(w.menu)) { w.menu = look.menu; refresh(id); }
    return true;
  }
  w.misses++;
  // Gone for two looks running (one can land on a half-painted frame), or it never showed up at all.
  if ((w.seen && w.misses >= 2) || (!w.seen && now - a.at > MENU_GRACE_MS)) {
    save(id, { ...sig, asking: null });
    unwatchMenu(id);
    refresh(id);
    return false;
  }
  return true;
}
export function permissionOf(id: string, sig: Signals): TermStatus["permission"] | null {
  const a = sig.asking;
  if (a?.kind !== "tool") return null;
  const m = menus.get(id)?.menu ?? null;
  return { tool: a.tool?.name ?? "a tool", input: a.tool?.input ?? null, about: a.tool?.about ?? null, question: m?.question ?? null, options: m?.options ?? null };
}

/** Recompute and publish if anything the operator would see changed. */
export function refresh(id: string): TermStatus | null {
  const st = statusOf(id);
  if (!st) return null;
  const key = JSON.stringify({ ...st, since: undefined });
  if (published.get(id) === key) return st;
  published.set(id, key);
  bus.publish({ topic: "session.status", session_id: id, status: st });
  return st;
}
const soon = new Map<string, NodeJS.Timeout>();
function refreshSoon(id: string, ms = 250) {
  if (soon.has(id)) return;
  soon.set(id, setTimeout(() => { soon.delete(id); try { refresh(id); } catch {} }, ms));
}

// ── writers ─────────────────────────────────────────────────────────────────────────────────────
export type Declare = {
  state: DeclaredState | "idle" | "done";
  label?: string | null;
  reason?: string | null;
  on?: WaitOn | null;
  eta_min?: number | null;
};
export function declare(id: string, d: Declare, now = Date.now()): TermStatus | null {
  const sig = { ...load(id) };
  const label = d.label ? clip(d.label, 200) : null;
  if (d.state === "idle") { sig.declared = null; sig.work_label = null; }
  else if (d.state === "working") { sig.declared = null; sig.work_label = label ? { text: label, at: now } : null; }
  else {
    const state = d.state === "done" ? "review" : d.state;
    sig.declared = {
      state, label, at: now,
      reason: state === "blocked" ? d.reason ?? null : null,
      on: state === "waiting" ? d.on ?? "other" : null,
      eta_at: state === "waiting" && d.eta_min ? now + d.eta_min * 60000 : null,
    };
  }
  save(id, sig);
  mirror(id, sig);
  return refresh(id);
}
/**
 * The older consumers (Robert's `mc agents`, the phone's blocked push, `mc wait`) read the
 * agent-lifecycle overlay. Keep it telling the same story: a declared wall or question is
 * "blocked"; anything else lets the derived state speak.
 */
function mirror(id: string, sig: Signals) {
  const d = sig.declared;
  try {
    if (d?.state === "blocked" || d?.state === "decide")
      reportAgentState(id, { state: "blocked", state_label: d.label, blocked_reason: d.state === "decide" ? "question" : ((d.reason as any) || "hitl"), ttl_ms: null });
    else clearAgentOverlay(id);
  } catch {}
}
/**
 * Mark (or clear, with null) an answer this terminal never took — answer-landing.ts after its one
 * re-sent Enter. Persisted with the signals so the row keeps saying it across a restart; any line the
 * CLI then takes clears it (applyHook).
 */
export function noteUndelivered(id: string, u: Undelivered | null): TermStatus | null {
  const prev = load(id);
  if (!u && !prev.undelivered) return null;
  save(id, { ...prev, undelivered: u ? { at: u.at, by: String(u.by ?? ""), text: clip(u.text, 200) } : null });
  return refresh(id);
}
export function setProgress(id: string, p: { n: number; of: number; label?: string | null; eta_min?: number | null } | null, now = Date.now()): TermStatus | null {
  const eta_at = p?.eta_min ? now + Math.round(p.eta_min * 60_000) : null;
  const sig = { ...load(id), progress: p ? { n: p.n, of: p.of, label: p.label ? clip(p.label, 120) : null, at: now, eta_at } : null };
  save(id, sig);
  return refresh(id);
}

/** One hook call from a terminal's CLI, already normalized by `mc hook`. */
export type HookEvent =
  | { event: "prompt" }
  | { event: "stop"; error?: string | null; tasks?: { key: string; label: string }[] }
  | { event: "subagent_start"; key: string; label?: string | null }
  | { event: "subagent_stop"; key?: string | null; label?: string | null }
  | { event: "ask"; question: string; options?: string[]; kind?: "permission" | "tool"; questions?: AskQuestion[]; tool?: ToolAsk }
  | { event: "answered" }
  | { event: "session_end" };

/** Claude Code's own question dialog, by the tool name its hooks give. */
const ASK_TOOL_RE = /^(AskUserQuestion|ask_user_question|ask_user)$/i;
export function applyHook(id: string, h: HookEvent, now = Date.now()): TermStatus | null {
  const sig: Signals = { ...load(id), subagents: { ...(load(id).subagents ?? {}) } };
  let cleared = false;
  // A tool-permission gate (grok's PermissionRequest) is not a real block: it fires per tool even
  // when auto-approved, with no PostToolUse/answered behind it. Any further hook call — the very
  // next thing this switch handles below — proves the CLI moved on, so drop it before reacting to
  // that call. A genuine question (no kind) is untouched and still needs an explicit clear.
  if (sig.asking?.kind === "permission") sig.asking = null;
  switch (h.event) {
    case "prompt":
      // A submitted prompt is the operator (or Robert) answering: whatever the agent declared it
      // was stuck on is over. Progress and subagents are the agent's own and survive.
      sig.turn = { state: "working", at: now };
      sig.asking = null;
      sig.undelivered = null; // it took a line: no answer is stuck on it any more
      if (sig.declared && sig.declared.state !== "review") { sig.declared = null; cleared = true; }
      break;
    case "stop":
      sig.turn = { state: "stopped", at: now, error: h.error ? clip(h.error, 120) : null };
      sig.asking = null;
      // The CLI told us exactly what is still running: that list wins over our start/stop tally.
      if (h.tasks) sig.subagents = Object.fromEntries(h.tasks.map((t) => [t.key, { label: clip(t.label, 40), at: sig.subagents?.[t.key]?.at ?? now }]));
      break;
    case "subagent_start":
      sig.subagents![h.key || `s${now}`] = { label: clip(h.label ?? "", 40), at: now };
      if (!sig.turn) sig.turn = { state: "working", at: now };
      break;
    case "subagent_stop": {
      const subs = sig.subagents!;
      const k = h.key && subs[h.key] ? h.key
        : Object.keys(subs).find((x) => h.label && subs[x].label === clip(h.label, 40))
        ?? Object.keys(subs).sort((a, b) => subs[a].at - subs[b].at)[0];
      if (k) delete subs[k];
      // A background subagent finishing wakes the main agent to read its result.
      if (sig.turn?.state === "stopped") sig.turn = { state: "working", at: now };
      break;
    }
    case "ask": {
      // Claude follows an AskUserQuestion — and a permission menu — with its generic "Claude needs your
      // permission" Notification. The question it already handed over is still the one on screen: keep
      // it, or the card says "needs your permission" and nobody can tell what to decide.
      const prev = sig.asking;
      // Claude's PermissionRequest for its own question dialog (an `mc` older than the one that drops
      // it): that is the question already handed over by PreToolUse, not a tool to allow. Kept as a
      // plain question — a "tool" ask would turn the card into a Permission card over the raw JSON.
      const dialog = h.kind === "tool" && ASK_TOOL_RE.test(h.tool?.name ?? "");
      if (dialog && prev && !prev.kind) break;
      const ask = dialog ? { event: "ask" as const, question: "It asked you a question", options: [] as string[] } : h;
      const bare = !ask.kind && !ask.options?.length && !ask.questions?.length;
      if (bare && prev && (prev.kind === "tool" || (!prev.kind && (prev.options.length || prev.questions?.length)))) break;
      sig.asking = {
        question: clip(ask.question, 300), options: (ask.options ?? []).map((o) => clip(o, 60)).slice(0, 6), at: now,
        ...(ask.kind ? { kind: ask.kind } : {}),
        ...(ask.questions?.length ? { questions: ask.questions } : {}),
        ...(ask.kind === "tool" && ask.tool ? { tool: ask.tool } : {}),
      };
      if (ask.kind === "tool") watchMenu(id);
      break;
    }
    case "answered":
      sig.asking = null;
      sig.turn = { state: "working", at: now };
      sig.undelivered = null;
      break;
    case "session_end":
      sig.turn = { state: "stopped", at: now };
      sig.subagents = {};
      sig.asking = null;
      sig.undelivered = null;
      break;
  }
  save(id, sig);
  if (cleared) mirror(id, sig);
  return refresh(id);
}

/** Forget everything but the agent's declarations when a terminal is reopened (a new process). */
export function resetForRespawn(id: string) {
  const prev = load(id);
  save(id, { declared: prev.declared ?? null, progress: prev.progress ?? null });
  unwatchMenu(id);
  // A reopened terminal is a new process: its history starts again, and the last thing written for
  // the old one was "ended", which must not swallow the first phase of the new one.
  wrote.delete(id);
  narr.delete(id);
  published.delete(id);
}

// ── wiring ──────────────────────────────────────────────────────────────────────────────────────
let started = false;
export function startTermStatus() {
  if (started) return;
  started = true;
  prunePhases();
  bus.on("event", (e: any) => {
    switch (e.topic) {
      case "session.activity":
      case "session.updated":
      case "session.ended":
      case "session.input":
        return refreshSoon(e.session_id);
      case "session.started":
        resetForRespawn(e.session_id);
        return refreshSoon(e.session_id);
      case "agent.state":
        if (e.kind === "session") refreshSoon(e.id);
        return;
      case "ask.answered": {
        const sid = e.session_id ?? heldBy(e.ask_id);
        if (sid) refreshSoon(sid);
        return;
      }
      case "run_ask.updated":
        return refreshSoon(e.session_id);
      case "focus.event": {
        const n = narr.get(e.session_id);
        if (n && take(n, e.event)) refreshSoon(e.session_id, 1000);
        else if (!n) refreshSoon(e.session_id, 1000);
        return;
      }
    }
  });
  // Time moves phases on its own: an ETA passing, a hook-working terminal gone silent, a subagent TTL.
  const t = setInterval(() => {
    for (const s of sessions.list({ limit: 200 })) if (s.status === "live") try { refresh(s.id); } catch {}
  }, 20_000);
  t.unref?.();
}
