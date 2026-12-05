import { db } from "./db.js";
import { now } from "./util.js";

/**
 * Objectives and their KPI readings (COMPANY.md → Data, 177). A reading is a fact someone wrote with a
 * source; writing one moves the objective's `current` in the same transaction, so the two never
 * disagree.
 */
export const OBJECTIVE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const OBJECTIVE_STATUSES = ["active", "met", "missed", "dropped"] as const;
export type ObjectiveStatus = (typeof OBJECTIVE_STATUSES)[number];
export const OBJECTIVE_CAPS = { title: 120, metric: 120, unit: 16, source: 500, note: 300 } as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface CompanyObjective {
  id: number;
  workspace_id: string;
  slug: string;
  title: string;
  metric: string;
  unit: string;
  direction: "up" | "down";
  baseline: number;
  target: number;
  current: number | null;
  period_start: string;
  period_end: string;
  owner: string;
  status: ObjectiveStatus;
  created_at: string;
  updated_at: string;
}

export interface NewCompanyObjective {
  slug: string;
  title: string;
  metric?: string;
  unit?: string;
  direction?: "up" | "down";
  baseline?: number;
  target: number;
  period_start: string;
  period_end: string;
  owner: string;
  status?: ObjectiveStatus;
}
export type CompanyObjectivePatch = Partial<Omit<NewCompanyObjective, "slug">> & { current?: number | null };

export interface KpiReading {
  id: number;
  workspace_id: string;
  objective_id: number;
  value: number;
  source: string | null;
  note: string | null;
  by: string;
  session_id: string | null;
  at: string;
}

function check(p: Partial<NewCompanyObjective>): void {
  if (p.title != null && (!p.title.trim() || p.title.length > OBJECTIVE_CAPS.title)) throw new Error(`title must be 1–${OBJECTIVE_CAPS.title} chars`);
  if (p.metric != null && p.metric.length > OBJECTIVE_CAPS.metric) throw new Error(`metric is over ${OBJECTIVE_CAPS.metric} chars`);
  if (p.unit != null && p.unit.length > OBJECTIVE_CAPS.unit) throw new Error(`unit is over ${OBJECTIVE_CAPS.unit} chars`);
  if (p.direction != null && p.direction !== "up" && p.direction !== "down") throw new Error("direction is up|down");
  if (p.status != null && !(OBJECTIVE_STATUSES as readonly string[]).includes(p.status)) throw new Error(`status must be one of ${OBJECTIVE_STATUSES.join("|")}`);
  if (p.period_start != null && !DATE_RE.test(p.period_start)) throw new Error("period_start is YYYY-MM-DD");
  if (p.period_end != null && !DATE_RE.test(p.period_end)) throw new Error("period_end is YYYY-MM-DD");
  for (const k of ["baseline", "target"] as const) if (p[k] != null && !Number.isFinite(p[k])) throw new Error(`${k} must be a number`);
}

export const companyObjectives = {
  list(ws: string, f: { status?: ObjectiveStatus; owner?: string } = {}): CompanyObjective[] {
    const where = ["workspace_id = ?"];
    const params: unknown[] = [ws];
    if (f.status) { where.push("status = ?"); params.push(f.status); }
    if (f.owner) { where.push("owner = ?"); params.push(f.owner); }
    return db.prepare(`SELECT * FROM company_objectives WHERE ${where.join(" AND ")} ORDER BY period_end, slug`).all(...params) as CompanyObjective[];
  },

  get(ws: string, slug: string): CompanyObjective | undefined {
    return db.prepare("SELECT * FROM company_objectives WHERE workspace_id = ? AND slug = ?").get(ws, slug) as CompanyObjective | undefined;
  },

  byId(id: number): CompanyObjective | undefined {
    return db.prepare("SELECT * FROM company_objectives WHERE id = ?").get(id) as CompanyObjective | undefined;
  },

  create(ws: string, o: NewCompanyObjective): CompanyObjective {
    if (!OBJECTIVE_SLUG_RE.test(o.slug)) throw new Error(`"${o.slug}" is not a slug ([a-z0-9][a-z0-9_-]{0,47})`);
    check(o);
    if (companyObjectives.get(ws, o.slug)) throw new Error(`objective ${o.slug} already exists`);
    const ts = now();
    db.prepare(
      "INSERT INTO company_objectives (workspace_id,slug,title,metric,unit,direction,baseline,target,period_start,period_end,owner,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(ws, o.slug, o.title.trim(), o.metric ?? "", o.unit ?? "", o.direction ?? "up", o.baseline ?? 0, o.target, o.period_start, o.period_end, o.owner, o.status ?? "active", ts, ts);
    return companyObjectives.get(ws, o.slug)!;
  },

  patch(ws: string, slug: string, p: CompanyObjectivePatch): CompanyObjective | undefined {
    const cur = companyObjectives.get(ws, slug);
    if (!cur) return undefined;
    check(p);
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const k of ["title", "metric", "unit", "direction", "baseline", "target", "current", "period_start", "period_end", "owner", "status"] as const) {
      if (p[k] === undefined) continue;
      sets.push(`${k} = ?`);
      params.push(p[k]);
    }
    if (!sets.length) return cur;
    sets.push("updated_at = ?");
    params.push(now(), ws, slug);
    db.prepare(`UPDATE company_objectives SET ${sets.join(", ")} WHERE workspace_id = ? AND slug = ?`).run(...params);
    return companyObjectives.get(ws, slug);
  },

  /** Write a reading and move `current`, in one transaction. */
  addReading(o: CompanyObjective, r: { value: number; source?: string | null; note?: string | null; by: string; session_id?: string | null }): KpiReading {
    if (!Number.isFinite(r.value)) throw new Error("value must be a number");
    if (r.source && r.source.length > OBJECTIVE_CAPS.source) throw new Error(`source is over ${OBJECTIVE_CAPS.source} chars`);
    if (r.note && r.note.length > OBJECTIVE_CAPS.note) throw new Error(`note is over ${OBJECTIVE_CAPS.note} chars`);
    return db.transaction((): KpiReading => {
      const ts = now();
      const id = db
        .prepare("INSERT INTO company_kpi_readings (workspace_id,objective_id,value,source,note,by,session_id,at) VALUES (?,?,?,?,?,?,?,?)")
        .run(o.workspace_id, o.id, r.value, r.source ?? null, r.note ?? null, r.by, r.session_id ?? null, ts).lastInsertRowid as number;
      db.prepare("UPDATE company_objectives SET current = ?, updated_at = ? WHERE id = ?").run(r.value, ts, o.id);
      return db.prepare("SELECT * FROM company_kpi_readings WHERE id = ?").get(id) as KpiReading;
    })();
  },

  /** Newest first. */
  readings(objectiveId: number, limit = 5): KpiReading[] {
    return db
      .prepare("SELECT * FROM company_kpi_readings WHERE objective_id = ? ORDER BY at DESC, id DESC LIMIT ?")
      .all(objectiveId, Math.min(200, Math.max(1, limit))) as KpiReading[];
  },

  /** The last reading at or before `iso` — the "vs. 7 days ago" baseline of `mc kpi`. */
  readingAtOrBefore(objectiveId: number, iso: string): KpiReading | undefined {
    return db
      .prepare("SELECT * FROM company_kpi_readings WHERE objective_id = ? AND at <= ? ORDER BY at DESC, id DESC LIMIT 1")
      .get(objectiveId, iso) as KpiReading | undefined;
  },
};
