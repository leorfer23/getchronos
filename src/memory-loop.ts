/**
 * The memory loop's control: when a workspace's memory pass may run, what it may spend, and the gate
 * every pass passes before it is allowed to stand.
 *
 *   loopReady(ws)        WHEN. At most one pass a day per workspace, and only on new signal: ≥3 signals
 *                        nobody has taken in (corrections, questions to the operator, recall misses,
 *                        verifier rounds), ≥10 inbox lines, a stale/wrong vote, or a retro proposal
 *                        waiting — or anything at all a week after the last pass. Paused while the
 *                        workspace's login is broken (a pass that failed on auth, nothing working since).
 *   loopSpendToday       BUDGET. What memory maintenance (dream:/retro: runs) cost today, every workspace
 *                        together, a running pass counted at the budget it was given. Each slot pass gets a
 *                        share of what is left (at most PASS_USD_MAX), which the CLI holds it to
 *                        (`--max-budget-usd`), and none starts once less than MIN_PASS_USD is left — so the
 *                        day stays under DAILY_USD_CAP (give or take the last turn of a pass).
 *   applyWithGate(plan)  GATE. The plan applies (guard, caps, wall: dream-pass.ts), then the workspace's
 *                        eval set is scored again with the real recall(); if hit@3 fell more than 5 points
 *                        the pass is undone on the spot. Before/after are kept on the run and in
 *                        memory_eval_runs.
 *
 * Nothing here waits on the operator. He sees one line a day (memory-kpis.ts) and can undo any pass.
 */
import { db, dreamRuns, evalRuns, notes as noteStore, runs } from "./store.js";
import { retroProposals } from "./store/retro.js";
import { applyPlan, inboxLines, undoRun, LOOP_ACTOR, type ApplyResult, type DreamPlan } from "./dream-pass.js";
import { liveItems, scoreItemsAsync, MIN_GATE_ITEMS, pct } from "./memory-eval.js";
import { freshSignals, localDayStart } from "./memory-candidates.js";
import { isAuthError } from "./manager-fallback.js";
import { INBOX_SLUG } from "./memory-tree.js";
import type { Workspace } from "./types.js";

/** A pass that lowers eval hit@3 by more than this is undone. */
export const EVAL_DROP = 0.05;
/**
 * The gate scores at most this many items (the newest), before and after. Each is one recall — ~25 ms
 * p50, ~100 ms p90 on the live DB — so 100 keeps the gate to seconds, with the event loop handed back
 * after every recall.
 */
export const GATE_ITEMS = 100;
const envNum = (v: string | undefined, d: number) => { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) && n >= 0 ? n : d; };
/** Memory maintenance, every workspace together, per local day. */
export const DAILY_USD_CAP = envNum(process.env.CHRONOS_MEMORY_LOOP_USD, 3);
/** New signals that make a pass worth running. */
export const T_SIGNALS = 3;
/** …or inbox lines. */
export const T_INBOX = 10;
/** After this many days without a pass, any signal at all is enough. */
export const STALE_DAYS = 7;
/** Jobs that are memory maintenance — their cost is the loop's spend. */
export const LOOP_JOB_PREFIXES = ["dream:", "retro:"] as const;
/** The most one slot pass may spend. */
export const PASS_USD_MAX = envNum(process.env.CHRONOS_MEMORY_PASS_USD, 1.5);
/** Less than this left today: no pass starts (it could not finish). */
export const MIN_PASS_USD = 0.25;
/** A running loop job with no budget of its own (a manual pass, the retro) is counted at this much. */
const RUNNING_PASS_USD = 1;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// ───────────────────────────── spend ─────────────────────────────

/** What memory maintenance cost in [since, until) — one workspace, or (null) every workspace together. */
export function loopSpend(workspace_id: string | null, since: string, until: string): number {
  const like = LOOP_JOB_PREFIXES.map(() => "j.name LIKE ?").join(" OR ");
  const r = db.prepare(
    `SELECT COALESCE(SUM(r.cost_usd),0) s FROM runs r JOIN jobs j ON j.id = r.job_id
     WHERE ${workspace_id ? "j.workspace_id = ? AND" : ""} (${like}) AND r.started_at >= ? AND r.started_at < ?`,
  ).get(...(workspace_id ? [workspace_id] : []), ...LOOP_JOB_PREFIXES.map((p) => `${p}%`), since, until) as { s: number };
  return Math.round(r.s * 100) / 100;
}

/** Today's loop spend across every workspace; a pass still running is counted at its budget (or RUNNING_PASS_USD). */
export function loopSpendToday(now = new Date()): number {
  const since = localDayStart(now);
  const like = LOOP_JOB_PREFIXES.map(() => "j.name LIKE ?").join(" OR ");
  const reserved = (db.prepare(
    `SELECT COALESCE(SUM(COALESCE(j.max_budget_usd, ?)),0) s FROM runs r JOIN jobs j ON j.id = r.job_id
     WHERE (${like}) AND r.status IN ('queued','running') AND r.cost_usd IS NULL AND COALESCE(r.started_at, ?) >= ?`,
  ).get(RUNNING_PASS_USD, ...LOOP_JOB_PREFIXES.map((p) => `${p}%`), since, since) as { s: number }).s;
  return Math.round((loopSpend(null, since, "9999") + reserved) * 100) / 100;
}

/** The budget the next slot pass gets, or null when the day's is spent. */
export function nextPassBudget(spent: number): number | null {
  const left = DAILY_USD_CAP - spent;
  return left < MIN_PASS_USD ? null : Math.round(Math.min(left, PASS_USD_MAX) * 100) / 100;
}

// ───────────────────────────── when ─────────────────────────────

export interface LoginState { broken: boolean; since: string | null; error: string | null }

/**
 * Is this workspace's login broken? Its newest finished pass failed on authentication and nothing has
 * worked in the workspace since — no job of it succeeded, no terminal opened in it. A pass still running
 * says nothing yet. (The old schedule retried a dead login twice a day for weeks.)
 */
export function loginBroken(workspace_id: string): LoginState {
  const none: LoginState = { broken: false, since: null, error: null };
  for (const r of dreamRuns.list(workspace_id, 5)) {
    const jr = r.run_id ? runs.get(r.run_id) : undefined;
    if (jr && (jr.status === "queued" || jr.status === "running")) continue;
    if (r.status === "applied" || r.status === "undone") return none;
    const err = r.error || jr?.error || "";
    if (!isAuthError(err)) return none;
    const back = db.prepare(
      "SELECT 1 FROM runs x JOIN jobs j ON j.id = x.job_id WHERE j.workspace_id = ? AND x.status = 'success' AND x.started_at > ? LIMIT 1",
    ).get(workspace_id, r.created_at) || db.prepare("SELECT 1 FROM sessions WHERE workspace_id = ? AND created_at > ? LIMIT 1").get(workspace_id, r.created_at);
    return back ? none : { broken: true, since: r.created_at, error: clip(err.replace(/\s+/g, " "), 160) };
  }
  return none;
}

export interface Readiness {
  ready: boolean;
  /** Why it runs, or why not — said in the scheduler's log and the daily line. */
  reason: string;
  /** Order among ready workspaces: the most signal goes first while the budget lasts. */
  strength: number;
  counts: { corrections: number; asks: number; misses: number; verifier: number; votes: number; inbox: number; proposals: number };
  paused?: boolean;
}

/** May this workspace's memory pass run now? */
export function loopReady(ws: Pick<Workspace, "id">, now = new Date()): Readiness {
  const counts = { corrections: 0, asks: 0, misses: 0, verifier: 0, votes: 0, inbox: 0, proposals: 0 };
  const login = loginBroken(ws.id);
  if (login.broken) {
    return { ready: false, paused: true, strength: 0, counts, reason: `paused: the last memory pass failed to log in (${login.since?.slice(0, 10)}) — log this workspace in again; the next run that works resumes it` };
  }
  const dayStart = localDayStart(now);
  if (dreamRuns.list(ws.id, 10).some((r) => (r.status === "applied" || r.status === "undone") && (r.finished_at ?? "") >= dayStart)) {
    return { ready: false, strength: 0, counts, reason: "already ran today" };
  }
  for (const s of freshSignals(ws.id, now)) {
    if (s.kind === "correction") counts.corrections++;
    else if (s.kind === "ask") counts.asks++;
    else if (s.kind === "miss") counts.misses++;
    else if (s.kind === "verifier") counts.verifier++;
    else if (s.kind === "vote" && s.detail !== "vote_up") counts.votes++;
  }
  counts.inbox = inboxLines(noteStore.bySlug(ws.id, INBOX_SLUG)?.body).length;
  counts.proposals = retroProposals.list(ws.id, { status: "pending", kind: "rule" }).length;
  const signals = counts.corrections + counts.asks + counts.misses + counts.verifier;
  // A week since the last pass makes any signal enough. A workspace that never had one waits for the
  // threshold like any other: a dormant workspace's stray recall is not a reason to pay for a pass.
  const last = dreamRuns.lastFinished(ws.id);
  const stale = !!last && now.getTime() - Date.parse(last) >= STALE_DAYS * 86_400_000;
  const why: string[] = [];
  if (signals >= T_SIGNALS) why.push(`${signals} new signals`);
  if (counts.inbox >= T_INBOX) why.push(`${counts.inbox} inbox lines`);
  if (counts.votes) why.push(`${counts.votes} stale/wrong vote${counts.votes === 1 ? "" : "s"}`);
  if (counts.proposals) why.push(`${counts.proposals} retro proposal${counts.proposals === 1 ? "" : "s"} waiting`);
  if (!why.length && stale && signals + counts.inbox > 0) why.push(`${STALE_DAYS}+ days since the last pass`);
  const strength = signals + 3 * counts.votes + 2 * counts.proposals + counts.inbox / 10;
  if (why.length) return { ready: true, reason: why.join(", "), strength, counts };
  return {
    ready: false, strength, counts,
    reason: `quiet: ${signals} new signal${signals === 1 ? "" : "s"}, ${counts.inbox} inbox line${counts.inbox === 1 ? "" : "s"} — a pass needs ${T_SIGNALS} signals, ${T_INBOX} inbox lines, a stale/wrong vote or a waiting proposal`,
  };
}

// ───────────────────────────── the gate ─────────────────────────────

export interface PassEval { items: number; before: number | null; after: number | null; gated: boolean; undone?: boolean; undo_failed?: string }
export type GatedApply = ApplyResult & { eval: PassEval | null; undone: string | null };

/**
 * Apply a pass's plan, then hold it to the eval: the same items (up to GATE_ITEMS, newest first) scored
 * before and after with the real recall() (a piece the pass deleted is a miss after it). hit@3 down more
 * than EVAL_DROP → undone at once, the run's receipt says why. Below MIN_GATE_ITEMS items the eval is too
 * small to say anything, and the pass stands on the other gates (guard, caps, wall, the daily rule cap).
 * A dry run is never gated.
 */
export async function applyWithGate(ws: Workspace, plan: DreamPlan, o: { dry?: boolean; now?: Date } = {}): Promise<GatedApply> {
  if (o.dry) return { ...applyPlan(ws, plan, { dry: true, now: o.now }), eval: null, undone: null };
  const now = o.now ?? new Date();
  const sample = liveItems(ws.id).live.slice(0, GATE_ITEMS);
  const gated = sample.length >= MIN_GATE_ITEMS;
  const before = gated ? await scoreItemsAsync(ws.id, sample) : null;
  const out = applyPlan(ws, plan, { now });
  if (!before) {
    const ev: PassEval = { items: sample.length, before: null, after: null, gated: false };
    dreamRuns.patch(out.run, { eval: JSON.stringify(ev) });
    return { ...out, eval: ev, undone: null };
  }
  const after = await scoreItemsAsync(ws.id, sample);
  for (const [trigger, s] of [["pass-before", before], ["pass-after", after]] as const) {
    evalRuns.add({ workspace_id: ws.id, trigger, ref: out.run, items: s.items, hit1: s.hit1, hit3: s.hit3, hit8: s.hit8, mrr: s.mrr, by_source: JSON.stringify(s.by_source) });
  }
  const ev: PassEval = { items: sample.length, before: before.hit3, after: after.hit3, gated: true };
  if ((before.hit3 ?? 0) - (after.hit3 ?? 0) > EVAL_DROP + 1e-9) {
    const reason = `memory got harder to find: eval hit@3 ${pct(before.hit3)}→${pct(after.hit3)} on ${sample.length} items, more than ${Math.round(EVAL_DROP * 100)} points down`;
    try {
      undoRun(ws, out.run, now, { by: LOOP_ACTOR, reason });
      ev.undone = true;
    } catch (e: any) {
      ev.undo_failed = clip(String(e?.message ?? e), 200);
      console.warn(`[memory-loop] could not undo pass ${out.run.slice(0, 8)}: ${ev.undo_failed}`);
    }
    dreamRuns.patch(out.run, { eval: JSON.stringify(ev) });
    return { ...out, eval: ev, undone: ev.undone ? reason : null };
  }
  dreamRuns.patch(out.run, { eval: JSON.stringify(ev) });
  return { ...out, eval: ev, undone: null };
}
