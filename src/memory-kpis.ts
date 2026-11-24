/**
 * The daily memory ledger — the numbers that say whether memory is useful to agents while they work, per
 * workspace per day, and the one line the Desk shows for them:
 *
 *   find 45→61% · repeats 4.6→2.1/100 · rules +3 · 2.6k tok/spawn · $1.40
 *
 *   find       eval hit@3 (memory-eval.ts): can an agent searching here find the piece it needed
 *   repeats    the operator's corrections that restate a rule memory already holds, or repeat one he
 *              made in the last 14 days, per 100 terminals read that day
 *   rules      rules that landed that day, with the rules on trial the loop kept or reverted that day
 *              (memory-trial.ts) — or, before there are any, how many recent corrections still have no rule
 *   tok/spawn  ≈ tokens of memory every agent here carries (agentContext, chars / 3.75)
 *   $          what the memory passes (dream:/retro: jobs) cost that day
 *
 * The left of an arrow is the same number 7 days earlier (or the first day on record). Code only, no model:
 * a nightly harvest (signals, eval set), a scoring of the eval set, SQL. One `activity` row per workspace per
 * day carries the line, like a dream pass's receipt; the Desk draws it in the Memory dialog's log.
 */
import type express from "express";
import { CONFIG } from "./config.js";
import { checkScope, tokenOk } from "./authz.js";
import { activity, dreamRuns, evalRuns, kv, memoryKpis, memorySignals, memoryTrials, workspaces } from "./store.js";
import type { KpiRow, MemorySignal } from "./store.js";
import { agentContext } from "./skills.js";
import { harvestSignals } from "./memory-signals.js";
import { bestPiece, harvestEval, memoryPieces, revealedPairs, scoreEval, type EvalScore } from "./memory-eval.js";
import { clauseSimilarity } from "./retro-scan.js";
import { parseRefs } from "./memory-eval.js";
import type { GatherDeps } from "./retro-pass.js";
import { dueSlot, markSlot } from "./dream.js";
import { loginBroken, loopSpend } from "./memory-loop.js";
export { loopSpend, LOOP_JOB_PREFIXES } from "./memory-loop.js";
import type { Workspace } from "./types.js";

/** The audit's conversion (≈3.75 chars per token); the line says "≈" by writing k with one decimal. */
export const CHARS_PER_TOKEN = 3.75;
/** A correction said again within this many days is a repeat. */
export const REPEAT_DAYS = 14;
/** The same correction in other words (retro's SAME_ASK, clause similarity). */
export const SAME_CORRECTION = 0.6;
/** The arrow's left side: this many days back. */
export const TREND_DAYS = 7;
export const MEASURE_KV = "memory.measure.slot";
export const MEASURED_KV = "memory.measure.day";
/** How many missed days a late wake catches up. */
const CATCH_UP_DAYS = 7;

const envInt = (v: string | undefined, d: number, lo: number, hi: number) => {
  const n = Number(v);
  return v != null && v !== "" && Number.isInteger(n) && n >= lo && n <= hi ? n : d;
};
/** Local hour of the nightly measure (default 05:00, after the 22:00 dream slot; caught up after sleep). */
export const MEASURE_HOUR = envInt(process.env.CHRONOS_MEMORY_MEASURE_HOUR, 5, 0, 23);

const pad = (n: number) => String(n).padStart(2, "0");
const round1 = (n: number) => Math.round(n * 10) / 10;
const iso = (ms: number) => new Date(ms).toISOString();

/** A Date's local calendar day, YYYY-MM-DD. */
export function localDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** A local day's [00:00, next 00:00) as ISO — local calendar fields, so a DST day is 23 or 25 hours. */
export function dayWindow(day: string): { since: string; until: string } {
  const [y, m, d] = day.split("-").map(Number);
  return { since: new Date(y, m - 1, d).toISOString(), until: new Date(y, m - 1, d + 1).toISOString() };
}
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return localDay(new Date(y, m - 1, d + n));
}

// ───────────────────────────── the numbers ─────────────────────────────

/** ≈ tokens of memory a spawn here carries: the standing block every agent gets (agentContext). */
export function tokensPerSpawn(workspace_id: string): number {
  return Math.round(agentContext(workspace_id).length / CHARS_PER_TOKEN);
}

/** Index rules the memory passes added in [since, until). */
export function rulesAdded(workspace_id: string, since: string, until: string): number {
  let n = 0;
  for (const r of dreamRuns.list(workspace_id, 50)) {
    if (r.status !== "applied" || !r.finished_at || r.finished_at < since || r.finished_at >= until || !r.stats) continue;
    try { n += Number(JSON.parse(r.stats).rules_added) || 0; } catch {}
  }
  return n;
}

/**
 * Corrections that restate a rule memory holds (`matched`), or repeat one said before — in an earlier
 * day of the last 14, or earlier the same day in another terminal. A correction said twice in one turn
 * is one; a long chat repeating itself in one terminal is a conversation, not a repeat.
 */
export function repeatedCorrections(today: MemorySignal[], earlier: MemorySignal[]): MemorySignal[] {
  const out: MemorySignal[] = [];
  today.forEach((c, i) => {
    if (parseRefs(c.matched).length) { out.push(c); return; }
    const again = earlier.some((e) => clauseSimilarity(e.text, c.text) >= SAME_CORRECTION)
      || today.slice(0, i).some((e) => e.session_id !== c.session_id && clauseSimilarity(e.text, c.text) >= SAME_CORRECTION);
    if (again) out.push(c);
  });
  return out;
}

/**
 * From a correction to a rule that answers it. Corrections of the last 14 days are grouped (the same
 * thing said again is one); a group whose best rule appeared after its first correction gives one
 * duration. A group with no rule is waiting. A rule that was already there is a restatement, not a
 * duration (it counts in repeats). Median hours, or null when no group got a rule.
 */
export function correctionToRule(workspace_id: string, until: string, pieces = memoryPieces(workspace_id)): { hours: number | null; waiting: number; ruled: number } {
  const list = memorySignals.list(workspace_id, { kind: "correction", since: iso(Date.parse(until) - REPEAT_DAYS * 86_400_000), until });
  const groups: { text: string; first: string }[] = [];
  for (const c of list) {
    if (groups.some((g) => clauseSimilarity(g.text, c.text) >= SAME_CORRECTION)) continue;
    groups.push({ text: c.text, first: c.at });
  }
  const hours: number[] = [];
  let waiting = 0;
  for (const g of groups) {
    const p = bestPiece(g.text, pieces);
    if (!p) { waiting++; continue; }
    if (!p.since || p.since <= g.first) continue;
    hours.push(Math.max(0, (Date.parse(p.since) - Date.parse(g.first)) / 3_600_000));
  }
  hours.sort((a, b) => a - b);
  const median = hours.length ? (hours.length % 2 ? hours[(hours.length - 1) / 2] : (hours[hours.length / 2 - 1] + hours[hours.length / 2]) / 2) : null;
  return { hours: median == null ? null : round1(median), waiting, ruled: hours.length };
}

// ───────────────────────────── the line ─────────────────────────────

const pctNum = (x: number) => String(Math.round(x * 100));
const num1 = (x: number) => (Math.round(x * 10) / 10).toFixed(1);
/** "45→61%" when there is an earlier value, "61%" when there is not, "—" when today has none. */
function trend(then: number | null | undefined, now: number | null | undefined, fmt: (x: number) => string, unit: string): string {
  if (now == null) return "—";
  return then != null ? `${fmt(then)}→${fmt(now)}${unit}` : `${fmt(now)}${unit}`;
}

type LineRow = Pick<KpiRow, "day" | "find_rate" | "repeats_per_100" | "rules_added" | "rules_waiting" | "tokens_per_spawn" | "maintenance_usd">;

/** The one line. `then` is the row TREND_DAYS earlier (or the first on record); `extra` lets the loop add its own parts. */
export function kpiLine(row: LineRow, then: LineRow | null | undefined, extra: { rules?: string; tail?: string[] } = {}): string {
  const t = then && then.day < row.day ? then : null;
  const parts = [
    `find ${trend(t?.find_rate, row.find_rate, pctNum, "%")}`,
    `repeats ${trend(t?.repeats_per_100, row.repeats_per_100, num1, "/100")}`,
    `rules +${row.rules_added}${extra.rules ? ` ${extra.rules}` : row.rules_waiting ? ` (${row.rules_waiting} waiting)` : ""}`,
    row.tokens_per_spawn == null ? null : `${(row.tokens_per_spawn / 1000).toFixed(1)}k tok/spawn`,
    `$${row.maintenance_usd.toFixed(2)}`,
    ...(extra.tail ?? []),
  ].filter(Boolean);
  return parts.join(" · ");
}

/** The row the arrow starts from: TREND_DAYS before `day`, else the first day on record. */
export function trendBase(workspace_id: string, day: string): KpiRow | undefined {
  const back = memoryKpis.atOrBefore(workspace_id, addDays(day, -TREND_DAYS));
  if (back) return back;
  const first = memoryKpis.oldest(workspace_id);
  return first && first.day < day ? first : undefined;
}

// ───────────────────────────── one day ─────────────────────────────

export interface MeasureOpts {
  deps?: GatherDeps;
  /** Write the row even for a day with nothing in it (on demand). */
  force?: boolean;
}

export interface Measured { row: KpiRow | null; score: EvalScore | null; harvest: { signals: Record<string, number>; eval: { added: number; seen: number } } }

/**
 * Measure one workspace's local day: harvest its signals and eval items, score the eval set, compute the
 * numbers, keep the row and its line. A day nothing happened in (no terminal read, no recall-then-open,
 * no correction, no memory pass, no rule) leaves no row and scores nothing unless forced — a dormant
 * workspace does not fill the ledger with copies of yesterday.
 */
export async function measureDay(ws: Workspace, day: string, o: MeasureOpts = {}): Promise<Measured> {
  const { since, until } = dayWindow(day);
  const pieces = memoryPieces(ws.id);
  const pairs = revealedPairs(ws.id, since, until);
  const sig = await harvestSignals(ws, since, until, { deps: o.deps, pieces, pairs });
  const ev = harvestEval(ws.id, since, until, pairs);

  const today = memorySignals.list(ws.id, { kind: "correction", since, until });
  const sessions = sig.sessions_read;
  const spend = loopSpend(ws.id, since, until);
  const rules = rulesAdded(ws.id, since, until);
  const harvest = { signals: sig.added as Record<string, number>, eval: { added: ev.added, seen: ev.seen } };
  const decided = memoryTrials.decidedIn(ws.id, since, until);
  const quiet = !sessions && !pairs.length && !today.length && !spend && !rules && !decided.length;
  if (quiet && !o.force) return { row: null, score: null, harvest };

  const score = await scoreEval(ws.id, "nightly");
  const earlier = memorySignals.list(ws.id, { kind: "correction", since: iso(Date.parse(since) - REPEAT_DAYS * 86_400_000), until: since });
  const repeats = repeatedCorrections(today, earlier).length;
  const ctr = correctionToRule(ws.id, until, pieces);

  const base = {
    workspace_id: ws.id,
    day,
    sessions,
    find_rate: score.hit3,
    eval_items: score.items,
    coverage: ev.coverage,
    opened: ev.opened,
    corrections: today.length,
    repeats,
    repeats_per_100: sessions ? round1((repeats / sessions) * 100) : null,
    tokens_per_spawn: tokensPerSpawn(ws.id),
    rules_added: rules,
    correction_to_rule_h: ctr.hours,
    rules_waiting: ctr.waiting,
    maintenance_usd: spend,
  };
  const kept = decided.filter((t) => t.status === "kept").length;
  const reverted = decided.length - kept;
  const onTrial = memoryTrials.list(ws.id, { status: "trial" }).length;
  const login = loginBroken(ws.id);
  const line = kpiLine(base, trendBase(ws.id, day), {
    rules: decided.length ? `(${kept} kept, ${reverted} reverted)` : onTrial ? `(${onTrial} on trial)` : undefined,
    tail: login.broken ? ["paused: login broken"] : [],
  });
  const detail = {
    hit1: score.hit1, hit8: score.hit8, mrr: score.mrr, by_source: score.by_source,
    returned: ev.returned, signals: sig.seen, signals_added: sig.added, eval_added: ev.added,
    sessions_typed: sig.sessions_typed, operator_turns: sig.operator_turns, rules_ruled: ctr.ruled,
    trials: { kept, reverted, on_trial: onTrial }, paused: login.broken,
  };
  const row = memoryKpis.put({ ...base, line, detail: JSON.stringify(detail) });
  activity.add({ topic: "memory.kpi", actor: "memory", workspace_id: ws.id, entity: day, detail: line });
  return { row, score, harvest };
}

// ───────────────────────────── nightly ─────────────────────────────

let measuring = false;

/**
 * Monitor tick: once a night (MEASURE_HOUR, caught up after sleep), measure every workspace's finished
 * days since the last measured one (at most a week back). Transcript reads are async, so the caller does
 * not wait on it; one run at a time.
 */
export async function maybeMeasureMemory(now = new Date(), o: MeasureOpts = {}): Promise<string[] | null> {
  if (measuring) return null;
  const slot = dueSlot(MEASURE_KV, now, [MEASURE_HOUR]);
  if (!slot) return null;
  markSlot(MEASURE_KV, slot);
  measuring = true;
  try {
    const yesterday = addDays(slot.slice(0, 10), -1);
    const last = kv.get(MEASURED_KV);
    let day = last && last < yesterday ? addDays(last, 1) : yesterday;
    if (day < addDays(yesterday, -(CATCH_UP_DAYS - 1))) day = addDays(yesterday, -(CATCH_UP_DAYS - 1));
    const lines: string[] = [];
    for (; day <= yesterday; day = addDays(day, 1)) {
      for (const ws of workspaces.list()) {
        try {
          const m = await measureDay(ws, day, o);
          if (m.row) lines.push(`${ws.slug} ${day}: ${m.row.line}`);
        } catch (e: any) {
          console.warn(`[memory-kpis] ${ws.slug} ${day}: ${e?.message ?? e}`);
        }
      }
      kv.set(MEASURED_KV, day);
    }
    if (lines.length) console.log(`[memory-kpis] measured ${lines.length} workspace-day(s) through ${yesterday}`);
    return lines;
  } finally {
    measuring = false;
  }
}

/** Retention for the loop's tables: signals 60 days, eval runs 90, the ledger 400. */
export function pruneMemoryLoop(nowMs = Date.now()): void {
  memorySignals.pruneBefore(iso(nowMs - 60 * 86_400_000));
  evalRuns.pruneBefore(iso(nowMs - 90 * 86_400_000));
  memoryKpis.pruneBefore(localDay(new Date(nowMs - 400 * 86_400_000)));
}

// ───────────────────────────── reading it ─────────────────────────────

export function kpisView(workspace_id: string, days = 14) {
  const rows = memoryKpis.list(workspace_id, Math.max(1, Math.min(90, days))).map((r) => {
    let detail: unknown = null;
    try { detail = r.detail ? JSON.parse(r.detail) : null; } catch {}
    return { ...r, detail };
  });
  const ev = evalRuns.latest(workspace_id);
  return {
    workspace_id,
    line: rows[0]?.line ?? null,
    day: rows[0]?.day ?? null,
    rows,
    eval: ev ? { ...ev, by_source: ev.by_source ? JSON.parse(ev.by_source) : null } : null,
  };
}

const isAdmin = (req: express.Request) => tokenOk(req.get("x-mc-admin"), CONFIG.adminToken);

function walled(req: express.Request, res: express.Response): Workspace | null {
  if (!checkScope(req, res, req.params.id)) return null;
  const ws = workspaces.get(req.params.id);
  if (!ws) { res.status(404).json({ error: "workspace not found" }); return null; }
  return ws;
}

/** GET /workspaces/:id/memory/kpis[?days=14] — that workspace's token or the operator. */
export function kpisRoute(req: express.Request, res: express.Response): void {
  const ws = walled(req, res);
  if (!ws) return;
  res.json(kpisView(ws.id, Number(req.query?.days) || 14));
}

/** POST /workspaces/:id/memory/eval — score the eval set now (the operator: it runs every item through recall). */
export async function evalRoute(req: express.Request, res: express.Response): Promise<void> {
  const ws = walled(req, res);
  if (!ws) return;
  if (!isAdmin(req)) { res.status(403).json({ error: "scoring the memory eval is the operator's (x-mc-admin)" }); return; }
  try {
    const s = await scoreEval(ws.id, "manual");
    res.json({ ...s, run: { ...s.run, by_source: s.by_source } });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
}

/** POST /workspaces/:id/memory/measure {day?} — harvest and measure a day now (default today so far). */
export async function measureRoute(req: express.Request, res: express.Response): Promise<void> {
  const ws = walled(req, res);
  if (!ws) return;
  if (!isAdmin(req)) { res.status(403).json({ error: "measuring memory reads every terminal's transcript — the operator's (x-mc-admin)" }); return; }
  const day = typeof req.body?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.body.day) ? req.body.day : localDay(new Date());
  try {
    const m = await measureDay(ws, day, { force: true });
    res.json({ day, row: m.row, eval: m.score, harvest: m.harvest });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
}

/** GET /workspaces/:id/memory/trials — the rules the loop is trying here, and what became of the last ones. */
export function trialsRoute(req: express.Request, res: express.Response): void {
  const ws = walled(req, res);
  if (!ws) return;
  const parse = (x: string | null) => { try { return x ? JSON.parse(x) : null; } catch { return null; } };
  res.json({
    trials: memoryTrials.list(ws.id, { limit: Math.max(1, Math.min(200, Number(req.query?.limit) || 30)) }).map((t) => ({
      id: t.id, text: t.text, topic: t.topic, status: t.status, reason: t.reason, metrics: parse(t.metrics),
      started_at: t.started_at, ends_at: t.ends_at, decided_at: t.decided_at,
    })),
  });
}
