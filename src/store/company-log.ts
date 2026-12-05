import { db } from "./db.js";
import { now } from "./util.js";

/**
 * The company's append-only record (COMPANY.md → Data, 179): hand-offs, decisions, KPI readings,
 * request transitions, learnings, proposals, budget events. There is no update and no delete here on
 * purpose — the only way a row leaves is `prune` by age (400 days).
 *
 * Paging is by `id` (newest first, `before` = the last id seen): ids only grow, so a page never
 * shifts under a reader the way an offset does while rows land.
 */
export const LOG_KINDS = ["handoff", "decision", "kpi", "item", "learning", "proposal", "budget", "objective", "system"] as const;
export type LogKind = (typeof LOG_KINDS)[number];
export const LOG_CAPS = { summary: 600, body: 8192 } as const;
export const LOG_KEEP_DAYS = 400;

export interface CompanyLogRow {
  id: number;
  workspace_id: string;
  actor: string;
  session_id: string | null;
  kind: LogKind;
  summary: string;
  /** Parsed JSON (next[], blocked[], decisions[], learned[], refs[], kpis{} for a hand-off). */
  body: Record<string, unknown> | null;
  objective_id: number | null;
  item_id: number | null;
  proposal_id: number | null;
  cost_usd: number | null;
  at: string;
}

export interface NewCompanyLog {
  workspace_id: string;
  actor: string;
  session_id?: string | null;
  kind: LogKind;
  summary: string;
  body?: Record<string, unknown> | null;
  objective_id?: number | null;
  item_id?: number | null;
  proposal_id?: number | null;
  cost_usd?: number | null;
}

type Raw = Omit<CompanyLogRow, "body"> & { body: string | null };
const parse = (r: Raw | undefined): CompanyLogRow | undefined => {
  if (!r) return undefined;
  let body: Record<string, unknown> | null = null;
  if (r.body) {
    try { body = JSON.parse(r.body); } catch { body = null; }
  }
  return { ...r, body };
};

export const companyLog = {
  /** Append one row. Over a cap = a throw: the routes validate first, this is the second wall. */
  add(e: NewCompanyLog): CompanyLogRow {
    if (!(LOG_KINDS as readonly string[]).includes(e.kind)) throw new Error(`unknown log kind ${e.kind}`);
    const summary = String(e.summary ?? "").trim();
    if (!summary) throw new Error("a log row needs a summary");
    if (summary.length > LOG_CAPS.summary) throw new Error(`summary is over ${LOG_CAPS.summary} chars`);
    const body = e.body == null ? null : JSON.stringify(e.body);
    if (body && Buffer.byteLength(body) > LOG_CAPS.body) throw new Error(`log body is over ${LOG_CAPS.body / 1024} KB`);
    const id = db
      .prepare(
        "INSERT INTO company_log (workspace_id,actor,session_id,kind,summary,body,objective_id,item_id,proposal_id,cost_usd,at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(e.workspace_id, e.actor, e.session_id ?? null, e.kind, summary, body, e.objective_id ?? null, e.item_id ?? null, e.proposal_id ?? null, e.cost_usd ?? null, now())
      .lastInsertRowid as number;
    return companyLog.get(id)!;
  },

  get(id: number): CompanyLogRow | undefined {
    return parse(db.prepare("SELECT * FROM company_log WHERE id = ?").get(id) as Raw | undefined);
  },

  /** Newest first. Every filter rides an index that starts with workspace_id. */
  list(
    ws: string,
    f: { actor?: string; kind?: LogKind; objective_id?: number; item_id?: number; limit?: number; before?: number } = {},
  ): CompanyLogRow[] {
    const where = ["workspace_id = ?"];
    const params: unknown[] = [ws];
    if (f.actor) { where.push("actor = ?"); params.push(f.actor); }
    if (f.kind) { where.push("kind = ?"); params.push(f.kind); }
    if (f.objective_id != null) { where.push("objective_id = ?"); params.push(f.objective_id); }
    if (f.item_id != null) { where.push("item_id = ?"); params.push(f.item_id); }
    if (f.before != null) { where.push("id < ?"); params.push(f.before); }
    const limit = Math.min(200, Math.max(1, f.limit ?? 50));
    return (db.prepare(`SELECT * FROM company_log WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`).all(...params, limit) as Raw[]).map(
      (r) => parse(r)!,
    );
  },

  /** This seat's newest hand-off (the prompt block and `mc company` show it). */
  lastHandoff(ws: string, actor: string): CompanyLogRow | undefined {
    return parse(
      db.prepare("SELECT * FROM company_log WHERE workspace_id = ? AND actor = ? AND kind = 'handoff' ORDER BY id DESC LIMIT 1").get(ws, actor) as Raw | undefined,
    );
  },

  /** Did this terminal write a hand-off since `sinceIso`? (the goal-done gate, PR 2). */
  handoffSince(sessionId: string, sinceIso: string): boolean {
    return !!db.prepare("SELECT 1 FROM company_log WHERE session_id = ? AND kind = 'handoff' AND at >= ? LIMIT 1").get(sessionId, sinceIso);
  },

  /** Drop rows older than `days` (400 by default). Age is the only way a row ever leaves. */
  prune(days = LOG_KEEP_DAYS): number {
    const cut = new Date(Date.now() - days * 86_400_000).toISOString();
    return db.prepare("DELETE FROM company_log WHERE at < ?").run(cut).changes;
  },
};
