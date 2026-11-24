/**
 * Did the answer land? — every line typed into a STOPPED terminal as an answer (the Desk, a card answered
 * elsewhere, Robert, a Lead, the network resume) is checked: within CONFIRM_MS the terminal must have
 * taken it — a new turn started (its CLI's prompt hook), its question gone. If not, it is re-submitted
 * once when that is safe, and if it still did not take, the terminal's row says so.
 *
 * The operator, 2026-11-24, and the week before it: Robert reported "the terminal still shows its question
 * on screen, so I can't yet confirm it took your answer" and "your answer reached the terminal, but it
 * hasn't started on it"; a Lead wrote a worker "the answer to <ask> did not reach you". The line had been
 * typed — into a question dialog that drops typed text, or with an Enter the TUI swallowed — and nobody
 * knew until someone looked.
 *
 * Three rules keep it safe:
 *  - **Only a stopped terminal.** A line typed into a working one waits in the CLI's queue on purpose
 *    (sendInput: Claude reads it when the step ends) — that is not a lost answer.
 *  - **Enter only on an unsent line.** The one re-submit is an Enter, and only when the line it typed is
 *    still sitting in the composer with no menu on screen: an Enter on a question dialog would pick
 *    whatever option the cursor is on — an answer nobody chose. A line that vanished is never retyped
 *    (it may be queued, or half-read): the row is marked instead.
 *  - **Once.** One re-submit, then the mark; a new line typed into it starts over.
 *
 * The mark lives with the terminal's signals (term-status.ts noteUndelivered): the row's line reads "its
 * answer did not land", Robert sees it in FLEET NOW, and the next prompt hook — the CLI taking any line —
 * clears it. Short key-like answers (y, 2) are terminal-prompts.ts' to confirm, not this.
 */
import { bus, type BusEvent } from "./bus.js";
import { sessions } from "./store.js";
import { kindOfBy } from "./turn-source.js";
import { isLive, sendInput, sessionActivity, sessionMenu, sessionPrompt, sessionScreen } from "./terminal.js";
import { noteUndelivered, signalsOf, statusOf } from "./term-status.js";
import { noteUnblock, UNBLOCK_STEPS } from "./robert-unblock.js";

/** How long a CLI gets to take a line. Its prompt hook fires within a second of the Enter. */
export const CONFIRM_MS = Math.max(5_000, Number(process.env.CHRONOS_ANSWER_CONFIRM_SEC ?? 20) * 1000);
/** Shorter than this is a key-like answer to an on-screen prompt (y, n, 2): terminal-prompts.ts confirms those. */
export const MIN_CHARS = 4;
/** Whose lines are answers: the Desk (the operator's own lines and cards), a card answer typed in for him, Robert, a Lead, the resume after a sleep. */
const ANSWER_KINDS: ReadonlySet<string> = new Set(["operator", "ask", "robert", "lead", "network"]);
/** The daemon's own keystroke: its re-sent Enter is not a new answer to check. */
export const RESEND_BY = "daemon";

const id8 = (id: string) => id.slice(0, 8);
const norm = (s: string) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** What the check reads of a terminal. Tests swap it for a scripted one. */
export type LandingProbe = {
  live: (id: string) => boolean;
  /** Its card's phase now (term-status.ts). */
  phase: (id: string) => string | null;
  /** When its CLI's hooks last moved its turn (a prompt taken, a question answered), or null with no hooks. */
  turnAt: (id: string) => number | null;
  /** When it last printed. */
  lastOut: (id: string) => number | null;
  /** Its frame now, top to bottom. */
  screen: (id: string) => string[] | null;
  /** A menu or a y/n is on screen: an Enter there picks something. */
  menu: (id: string) => boolean;
};
const real: LandingProbe = {
  live: (id) => isLive(id),
  phase: (id) => statusOf(id)?.phase ?? null,
  turnAt: (id) => signalsOf(id).turn?.at ?? null,
  lastOut: (id) => sessionActivity(id).last_out,
  screen: (id) => sessionScreen(id)?.lines ?? null,
  menu: (id) => {
    if (sessionMenu(id)) return true;
    const p = sessionPrompt(id);
    return !!p && (p.kind === "select" || p.kind === "yn");
  },
};
let probe: LandingProbe = real;
export function setLandingProbe(p: Partial<LandingProbe> | null): void { probe = p ? { ...real, ...p } : real; }

/** Typing the re-sent Enter. Test seam. */
type Resend = (id: string) => string | null;
let resend: Resend = (id) => sendInput(id, { key: "enter" }, RESEND_BY);
export function setLandingResend(fn: Resend | null): void { resend = fn ?? ((id) => sendInput(id, { key: "enter" }, RESEND_BY)); }

type Pending = { at: number; by: string; text: string; resent: boolean; timer: NodeJS.Timeout | null };
const pending = new Map<string, Pending>();

export function resetAnswerLanding(): void {
  for (const p of pending.values()) if (p.timer) clearTimeout(p.timer);
  pending.clear();
}

/** Is the line it typed still sitting on the frame's last rows — an unsent composer (or a paste marker)? */
export function lineStillThere(lines: string[] | null, text: string): boolean {
  if (!lines?.length) return false;
  const tail = norm(lines.filter((l) => l.trim()).slice(-12).join(" "));
  const head = norm(text).slice(0, 20);
  return (!!head && tail.includes(head)) || /\[pasted text/.test(tail);
}

/** Did it take the line typed at `at`? A hook that moved its turn since, it working now, or (no hooks) it printing after the line and the line gone. */
export function landed(id: string, at: number): boolean {
  const turnAt = probe.turnAt(id);
  if (turnAt != null && turnAt >= at - 500) return true;
  if (probe.phase(id) === "working") return true;
  if (turnAt == null) {
    const out = probe.lastOut(id);
    return out != null && out > at + 1_500 && !lineStillThere(probe.screen(id), pending.get(id)?.text ?? "");
  }
  return false;
}

/**
 * A line was typed into a terminal. An answer into a STOPPED one is checked CONFIRM_MS later; anything
 * else is not ours. A newer line replaces an older one still being checked, and clears an old mark —
 * it is a new attempt.
 */
export function onInput(e: { session_id: string; by: string; text: string; submit?: boolean }, nowMs = Date.now()): boolean {
  if (!e.submit || e.by === RESEND_BY) return false;
  if (!ANSWER_KINDS.has(kindOfBy(e.by))) return false;
  const text = String(e.text ?? "");
  if (text.startsWith("<") || text.trim().length < MIN_CHARS) return false;
  const prev = pending.get(e.session_id);
  if (prev?.timer) clearTimeout(prev.timer);
  pending.delete(e.session_id);
  // Read right away: the event is published inside sendInput, before its Enter goes (200ms later), so
  // this is the card as it was when the line was typed.
  const phase = probe.phase(e.session_id);
  if (!phase || phase === "working" || phase === "ended") return false;
  try { noteUndelivered(e.session_id, null); } catch {}
  const p: Pending = { at: nowMs, by: e.by, text, resent: false, timer: null };
  pending.set(e.session_id, p);
  arm(e.session_id, p);
  return true;
}

function arm(id: string, p: Pending): void {
  p.timer = setTimeout(() => {
    p.timer = null;
    try { check(id); } catch (err) { console.error("[answer-landing]", err); }
  }, CONFIRM_MS);
  p.timer.unref?.();
}

/** One look at a line typed CONFIRM_MS ago: taken · re-sent once · marked. Returns which. */
export function check(id: string, nowMs = Date.now()): "landed" | "resent" | "marked" | "gone" | null {
  const p = pending.get(id);
  if (!p) return null;
  if (!probe.live(id) || sessions.get(id)?.status !== "live") { pending.delete(id); return "gone"; }
  if (landed(id, p.at)) {
    pending.delete(id);
    if (p.resent) {
      const ws = sessions.get(id)?.workspace_id ?? null;
      noteUnblock({ ws, sid: id, icon: "↩", text: UNBLOCK_STEPS.resent });
      console.log(`[answer-landing] ${id8(id)}: its answer sat unsent — re-sent Enter, taken`);
    }
    return "landed";
  }
  // Once, and only onto an unsent line with nothing on screen an Enter would pick.
  if (!p.resent && !probe.menu(id) && lineStillThere(probe.screen(id), p.text)) {
    const err = resend(id);
    if (!err) {
      p.resent = true;
      arm(id, p);
      return "resent";
    }
    console.log(`[answer-landing] ${id8(id)}: could not re-send Enter (${err})`);
  }
  pending.delete(id);
  noteUndelivered(id, { at: p.at, by: p.by, text: p.text });
  console.log(`[answer-landing] ${id8(id)}: an answer did not land (${p.by}, ${nowMs - p.at} ms) — marked on its row`);
  return "marked";
}

let started = false;
export function startAnswerLanding(): void {
  if (started) return;
  started = true;
  bus.on("event", (e: BusEvent) => {
    try {
      if (e.topic === "session.input") onInput(e);
      else if (e.topic === "session.ended") {
        const p = pending.get(e.session_id);
        if (p?.timer) clearTimeout(p.timer);
        pending.delete(e.session_id);
      }
    } catch (err) {
      console.error("[answer-landing]", err);
    }
  });
  console.log(`[answer-landing] an answer typed into a stopped terminal is checked after ${CONFIRM_MS / 1000}s: re-sent once if it sits unsent, else marked on its row`);
}
