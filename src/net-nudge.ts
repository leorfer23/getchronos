/**
 * A live terminal whose turn died on the network is nudged once the network is back — the same
 * terminal, its own transcript, one line typed in, like the deploy nudge in revive.ts.
 *
 * Claude Code retries an unreachable API for a while, then ends the turn ("API Error: Can't reach the
 * API server — check your internet or DNS (ENOTFOUND)", "Your computer went to sleep mid-response") and
 * sits at its prompt. Its StopFailure hook carries that text (`mc hook` → term-status turn.error). On
 * 2026-11-11/12 such terminals sat dead for ~18 hours until someone typed "The network is back. Start
 * over from your brief".
 *
 * What it never does: re-dispatch a run or a ticket (recovery.ts — the operator approves those), open a
 * terminal, or talk over a question. A terminal that is asking, declared blocked/decide, or already
 * working again is left alone. The turn died on an API call, so no tool was cut off mid-way; the line
 * still tells the agent to check before repeating anything that writes outside this machine.
 * Only this computer's terminals: the look is this computer's network, and another host's may differ.
 * At most one nudge per dead turn, and MAX_PER_TERMINAL per terminal per daemon life, so a flapping
 * network cannot loop it.
 *
 * Two more rules from the nights of 2026-11-21/24, when one terminal was nudged at 05:04, 05:35 and 06:06
 * and died again each time, and the operator still had to type "Mac slept again. Re-read the doc…":
 *  - **Awake a while first.** A dark wake (the Mac waking for a minute to check mail, then sleeping) has
 *    the network up, and a turn started in it dies at the next sleep. A nudge waits until the Mac has
 *    been awake AWAKE_FOR_MS (brain-awake.ts) — a real wake, not a blink.
 *  - **A short context line.** The nudge names the goal and the step it was on, so a long session picks
 *    up its own thread instead of asking the operator to re-explain it.
 * Robert hears about a network death only once this is done with it (netNudgeOwns): the daemon resumes
 * first, he takes what it could not.
 */
import { db } from "./store.js";
import { LOCAL_HOST_ID } from "./store/hosts.js";
import { sendInput } from "./terminal.js";
import { statusOf, type Signals } from "./term-status.js";
import { looksOffline, networkUp } from "./net-up.js";
import { brainAwakeSince } from "./brain-awake.js";
import { noteUnblock, UNBLOCK_STEPS } from "./robert-unblock.js";

export const NETWORK_NUDGE =
  "Your last turn died because the network was down (or the Mac slept): it is back now. Pick up exactly where you " +
  "left off — re-check the state of whatever you were in the middle of, do not start over, do not ask whether to " +
  "continue. Before re-running anything that writes outside this machine (a push, a deploy, production data, a " +
  "message), check whether it already happened, and never do it twice.";

const one = (s: string | null | undefined, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

/**
 * The nudge with its context: the goal and the step it was on, when it has them. Same opening as
 * NETWORK_NUDGE (turn-source.ts tells the daemon's lines from the operator's by it), one line.
 */
export function networkNudge(ctx: { goal?: string | null; step?: string | null } = {}): string {
  const goal = one(ctx.goal, 160);
  const step = one(ctx.step, 120);
  if (!goal && !step) return NETWORK_NUDGE;
  const head = "Your last turn died because the network was down (or the Mac slept): it is back now.";
  const where = [goal ? `Your goal: ${goal}.` : "", step ? `You were on step ${step}.` : ""].filter(Boolean).join(" ");
  return `${head} ${where} ${NETWORK_NUDGE.slice(head.length).trim()}`;
}

/** The step a terminal last reported (`mc progress`), as the nudge names it: "3/8 · build the export". */
export function stepOf(sig: Pick<Signals, "progress"> | null | undefined): string | null {
  const p = sig?.progress;
  if (!p || !p.of) return null;
  return `${p.n}/${p.of}${p.label ? ` · ${p.label}` : ""}`;
}

/** A death this fresh may still be the CLI settling; nudge from here on. */
const SETTLE_MS = 30_000;
/** Older than this is not "the network just came back" any more — the operator has seen it. */
const MAX_AGE_MS = 24 * 3_600_000;
export const MAX_PER_TERMINAL = 3;
/** The Mac must have been awake this long: a dark wake is a blink, and a turn started in one dies at the next sleep. */
export const AWAKE_FOR_MS = 2 * 60_000;
const TICK_MS = 60_000;

const nudged = new Map<string, { turnAt: number; n: number }>();

type Death = { session_id: string; workspace_id: string | null; error: string; at: number; goal: string | null; step: string | null };

/** Live terminals at their prompt whose last turn ended on a network error, not yet nudged for it. */
export function networkDeaths(nowMs = Date.now()): Death[] {
  const rows = db.prepare(
    "SELECT st.session_id AS id, st.data AS data, s.workspace_id AS ws, s.goal AS goal, s.spawn_goal AS spawn_goal FROM session_status st JOIN sessions s ON s.id = st.session_id WHERE s.status = 'live' AND s.host_id = ?",
  ).all(LOCAL_HOST_ID) as { id: string; data: string; ws: string | null; goal: string | null; spawn_goal: string | null }[];
  const out: Death[] = [];
  for (const r of rows) {
    let sig: Signals;
    try { sig = JSON.parse(r.data); } catch { continue; }
    const t = sig.turn;
    if (t?.state !== "stopped" || !looksOffline(t.error)) continue;
    if (nowMs - t.at < SETTLE_MS || nowMs - t.at > MAX_AGE_MS) continue;
    if (sig.asking || sig.declared?.state === "blocked" || sig.declared?.state === "decide") continue;
    const prev = nudged.get(r.id);
    if (prev && (prev.turnAt === t.at || prev.n >= MAX_PER_TERMINAL)) continue;
    out.push({ session_id: r.id, workspace_id: r.ws ?? null, error: t.error!, at: t.at, goal: (r.goal ?? r.spawn_goal ?? "").trim() || null, step: stepOf(sig) });
  }
  return out;
}

/**
 * This network death is still the daemon's to resume (robert-drive.ts leaves it alone, as it does a
 * credit wall for terminal-failover): a terminal on THIS computer, its last turn ended on the network,
 * not yet nudged for that turn, and under the cap. Once it was nudged for this very turn and is still
 * dead, or the cap is spent, it is Robert's.
 */
export function netNudgeOwns(
  s: { id: string; host_id?: string | null },
  turn: Signals["turn"] | null | undefined,
): boolean {
  if ((s.host_id || LOCAL_HOST_ID) !== LOCAL_HOST_ID) return false;
  if (turn?.state !== "stopped" || !looksOffline(turn.error)) return false;
  const prev = nudged.get(s.id);
  return !prev || (prev.turnAt !== turn.at && prev.n < MAX_PER_TERMINAL);
}

export type NudgeDeps = {
  netUp?: () => Promise<boolean>;
  send?: typeof sendInput;
  phase?: (id: string) => string | null;
  /** When the Mac last woke (brain-awake.ts). */
  awakeSince?: (nowMs: number) => number;
};

/** One pass: when something died on the network and the network is up, type the nudge into each. */
export async function nudgeNetworkDeaths(nowMs = Date.now(), d: NudgeDeps = {}): Promise<string[]> {
  const dead = networkDeaths(nowMs);
  if (!dead.length) return [];
  if (nowMs - (d.awakeSince ?? brainAwakeSince)(nowMs) < AWAKE_FOR_MS) return [];
  if (!(await (d.netUp ?? networkUp)())) return [];
  const send = d.send ?? sendInput;
  const phase = d.phase ?? ((id: string) => statusOf(id)?.phase ?? null);
  const done: string[] = [];
  for (const x of dead) {
    const ph = phase(x.session_id);
    if (ph === "working" || ph === "blocked" || ph === "decide") continue;
    // Counted whether or not it lands: a terminal that cannot take input (another computer's) is tried once.
    nudged.set(x.session_id, { turnAt: x.at, n: (nudged.get(x.session_id)?.n ?? 0) + 1 });
    const err = send(x.session_id, { text: networkNudge({ goal: x.goal, step: x.step }) }, "net-nudge");
    if (err) { console.log(`[net] ${x.session_id.slice(0, 8)} died on the network, not nudged: ${err}`); continue; }
    console.log(`[net] network back — nudged ${x.session_id.slice(0, 8)} (its turn died: ${x.error.slice(0, 80)})`);
    // One line in Robert's supervision log: the terminal was unblocked, and nobody had to say so.
    noteUnblock({ ws: x.workspace_id, sid: x.session_id, icon: "↻", text: UNBLOCK_STEPS.resumed });
    done.push(x.session_id);
  }
  return done;
}

/** Tests: forget who was nudged. */
export function resetNetNudge(): void {
  nudged.clear();
}

let started = false;
/** A store-only look every minute; the network itself is looked at only when a terminal died on it. */
export function startNetNudge(): void {
  if (started) return;
  started = true;
  setInterval(() => void nudgeNetworkDeaths().catch((e) => console.warn("[net] nudge", e?.message ?? e)), TICK_MS).unref();
}
