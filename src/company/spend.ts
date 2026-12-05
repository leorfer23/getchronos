/**
 * Seat budgets (COMPANY.md → Budgets): what a seat spent this calendar month, the one refusal every
 * gate uses, and the 80 % / 100 % notices.
 *
 * Spend of seat S in month M = Σ cost of every session of the workspace created in M whose `seat` is
 * S (a Lead that held it — `seat` survives the end, agent_name does not; migration 181) OR whose
 * `lead_id` is such a session (its workers, live AND closed). Live rows read the transcript
 * (`sessionCostView` → `snapshotUsage`), ended rows the frozen cost columns.
 *
 * "Month" is the calendar month in the daemon's LOCAL time zone (process TZ — the operator's Mac,
 * America/Argentina/Buenos_Aires today): a session opened at 23:30 on the 31st local counts for that
 * month even though its UTC timestamp is already the 1st. The marker keys use the same local month.
 *
 * Spend is cached for ≤60 s per seat: `POST /sessions/:id/input` asks on every keystroke batch, and a
 * transcript read per call is not what a gate should cost.
 */
import { bus } from "../bus.js";
import { db, companyAgents, companyLog, workspaces, type CompanyAgent } from "../store.js";
import { sessionCostView } from "../session-usage.js";
import { sayUnprompted } from "../robert-outbox.js";

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM` of the local calendar month `d` falls in. */
export function localMonthKey(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/** First instant of this local month and of the next one (the next is the "wait for" date). */
export function monthBounds(now = new Date()): { start: Date; end: Date; key: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return { start, end, key: localMonthKey(now) };
}

export interface SeatSpend {
  seat: string;
  spend_usd: number;
  /** Sessions counted (the Leads that held the seat and all their workers). */
  sessions: number;
  live: number;
  /** Some of it is our arithmetic, not the CLI's own total. */
  estimated: boolean;
}

type CostRow = { id: string; status: string; turns: number | null; cost_usd: number | null; cost_estimated: number | null; tokens_in: number | null; tokens_out: number | null };

/** Uncached: one indexed query, then the cost of each row. */
export function computeSeatSpend(ws: string, seat: string, now = new Date()): SeatSpend {
  const { start, end } = monthBounds(now);
  const rows = db
    .prepare(
      `SELECT id, status, turns, cost_usd, cost_estimated, tokens_in, tokens_out FROM sessions
       WHERE workspace_id = ? AND created_at >= ? AND created_at < ?
         AND (seat = ? OR lead_id IN (SELECT id FROM sessions WHERE workspace_id = ? AND seat = ?))`,
    )
    .all(ws, start.toISOString(), end.toISOString(), seat, ws, seat) as CostRow[];
  let spend = 0;
  let live = 0;
  let estimated = false;
  for (const r of rows) {
    if (r.status === "live") live++;
    const c = sessionCostView(r);
    if (typeof c.cost_usd === "number") spend += c.cost_usd;
    if (c.cost_estimated && c.cost_usd) estimated = true;
  }
  return { seat, spend_usd: Math.round(spend * 10_000) / 10_000, sessions: rows.length, live, estimated };
}

export const SPEND_CACHE_MS = 60_000;
const cache = new Map<string, { at: number; v: SeatSpend }>();
export function clearSpendCache(): void {
  cache.clear();
}

/** Cached ≤60 s (per workspace, seat and local month). */
export function seatSpend(ws: string, seat: string, now = new Date()): SeatSpend {
  const k = `${ws}\0${seat}\0${localMonthKey(now)}`;
  const hit = cache.get(k);
  if (hit && now.getTime() - hit.at < SPEND_CACHE_MS && now.getTime() >= hit.at) return hit.v;
  const v = computeSeatSpend(ws, seat, now);
  cache.set(k, { at: now.getTime(), v });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  return v;
}

const money = (v: number) => (Math.round(v * 100) / 100).toFixed(2).replace(/\.00$/, "");
const dateOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export type BudgetLevel = "ok" | "warn" | "over";
export function levelOf(spend: number, budget: number | null): BudgetLevel {
  if (budget == null) return "ok";
  if (budget <= 0) return "over";
  const pct = spend / budget;
  return pct >= 1 ? "over" : pct >= 0.8 ? "warn" : "ok";
}

export function overBudgetMessage(seat: string, spend: number, budget: number, now = new Date()): string {
  return `seat ${seat} is over its monthly budget (US$${money(spend)} of US$${money(budget)}) — raise it on the Desk or wait for ${dateOf(monthBounds(now).end)}`;
}

/**
 * The one refusal all three gates use (POST /sessions with that agent_name, a Lead of that seat
 * opening workers, typing into that Lead from anyone but the operator). Null = go ahead. A name that
 * is not an active seat of `ws`, or a seat with no budget, is never refused. Over = spend ≥ budget.
 * Fires the notices on the way (once per seat per month).
 */
export function seatBudgetRefusal(ws: string | null | undefined, agentName: string | null | undefined, now = new Date()): string | null {
  if (!ws || !agentName) return null;
  const seat = companyAgents.get(ws, agentName);
  if (!seat || seat.status !== "active" || seat.budget_month_usd == null) return null;
  const s = seatSpend(ws, seat.name, now);
  const level = levelOf(s.spend_usd, seat.budget_month_usd);
  if (level !== "ok") noteBudget(ws, seat, s.spend_usd, level, now);
  return level === "over" ? overBudgetMessage(seat.name, s.spend_usd, seat.budget_month_usd, now) : null;
}

/** Spend of a seat for "Para vos" (for-operator setSpendSource): null when the seat has no budget. */
export function spendForOperator(ws: string, seatName: string): number | null {
  const seat = companyAgents.get(ws, seatName);
  if (!seat || seat.budget_month_usd == null) return null;
  return seatSpend(ws, seatName).spend_usd;
}

/** Claim a durable marker: true the first time only (kv INSERT OR IGNORE — survives restarts). */
export function claimMarker(key: string, value = new Date().toISOString()): boolean {
  return db.prepare("INSERT OR IGNORE INTO kv (key,value) VALUES (?,?)").run(key, value).changes === 1;
}
export const budgetMarker = (ws: string, seat: string, month: string, level: "80" | "100") => `company.budget.${ws}.${seat}.${month}.${level}`;

/**
 * At 80 % and again at 100 %: one `budget` log row and one Robert outbox line per seat per month each.
 * Reaching 100 % first (a jump past 80 %) writes only the 100 % one — and claims the 80 % marker so
 * it is not written after a raise brings the seat back under.
 */
export function noteBudget(ws: string, seat: CompanyAgent, spend: number, level: BudgetLevel, now = new Date()): boolean {
  if (level === "ok" || seat.budget_month_usd == null) return false;
  const month = localMonthKey(now);
  const over = level === "over";
  const won = claimMarker(budgetMarker(ws, seat.name, month, over ? "100" : "80"));
  if (over) claimMarker(budgetMarker(ws, seat.name, month, "80"));
  if (!won) return false;
  const budget = seat.budget_month_usd;
  const pct = budget > 0 ? Math.round((spend / budget) * 100) : 100;
  const summary = over
    ? overBudgetMessage(seat.name, spend, budget, now)
    : `seat ${seat.name} is at ${pct} % of its monthly budget (US$${money(spend)} of US$${money(budget)})`;
  try {
    const row = companyLog.add({ workspace_id: ws, actor: "robert", kind: "budget", summary: summary.slice(0, 600), body: { seat: seat.name, month, level: over ? 100 : 80, spend_usd: spend, budget_month_usd: budget }, cost_usd: spend });
    bus.publish({ topic: "company.log", workspace_id: ws, log_id: row.id, kind: "budget", actor: "robert" });
    bus.publish({ topic: "company.budget", workspace_id: ws, seat: seat.name, level: over ? 100 : 80, spend_usd: spend, budget_month_usd: budget });
  } catch (e) {
    console.error("[company] budget log:", e);
  }
  const ws8 = workspaces.get(ws)?.slug ?? ws;
  const line = over
    ? `🏢 ${ws8}: ${seat.name} llegó a su presupuesto del mes (US$${money(spend)} de US$${money(budget)}) — no arranca trabajo nuevo hasta que lo subas o empiece el mes. Para vos → subir, pausar o esperar.`
    : `🏢 ${ws8}: ${seat.name} va por el ${pct} % de su presupuesto del mes (US$${money(spend)} de US$${money(budget)}).`;
  try {
    sayUnprompted({ source: "company", body: line, ws, episode: `company-budget:${seat.name}:${month}:${over ? 100 : 80}` }, now.getTime());
  } catch (e) {
    console.error("[company] budget outbox:", e);
  }
  return true;
}

export interface SpendRow extends SeatSpend {
  budget_month_usd: number | null;
  /** spend / budget, null with no budget. */
  pct: number | null;
  level: BudgetLevel;
  status: CompanyAgent["status"];
}

/** Every non-retired seat of the workspace with its month's spend (`GET /company/:ws/spend`, the digest). */
export function spendReport(ws: string, now = new Date()): { month: string; resets: string; seats: SpendRow[]; total_usd: number } {
  const seats = companyAgents.list(ws).filter((s) => s.status !== "retired");
  const rows: SpendRow[] = seats.map((s) => {
    const sp = seatSpend(ws, s.name, now);
    const b = s.budget_month_usd;
    return { ...sp, budget_month_usd: b, pct: b != null && b > 0 ? Math.round((sp.spend_usd / b) * 1000) / 1000 : null, level: levelOf(sp.spend_usd, b), status: s.status };
  });
  const total = rows.reduce((a, r) => a + r.spend_usd, 0);
  return { month: localMonthKey(now), resets: dateOf(monthBounds(now).end), seats: rows, total_usd: Math.round(total * 10_000) / 10_000 };
}

export function spendLine(r: SpendRow): string {
  const cap = r.budget_month_usd != null ? ` of US$${money(r.budget_month_usd)} (${Math.round((r.pct ?? 1) * 100)} %)` : " (no budget)";
  const flag = r.level === "over" ? " — OVER" : r.level === "warn" ? " — ≥80 %" : "";
  return `${r.seat}: US$${money(r.spend_usd)}${cap}${flag} · ${r.sessions} terminal(s)${r.live ? `, ${r.live} live` : ""}${r.estimated ? " · est." : ""}`;
}

/**
 * Monitor tick: notices even when no gate is asked (a seat whose Lead just works, nobody typing).
 * Cheap: seats with a budget only, spend cached.
 */
export function budgetNoticesTick(now = new Date()): number {
  let n = 0;
  for (const w of workspaces.list()) {
    for (const s of companyAgents.list(w.id, { status: "active" })) {
      if (s.budget_month_usd == null) continue;
      const sp = seatSpend(w.id, s.name, now);
      if (noteBudget(w.id, s, sp.spend_usd, levelOf(sp.spend_usd, s.budget_month_usd), now)) n++;
    }
  }
  return n;
}
