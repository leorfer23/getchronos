import { db } from "./db.js";
import { now } from "./util.js";

/**
 * Seats (COMPANY.md → Data, 176): a role in a workspace's org chart, e.g. `sales-owner`. A live Lead
 * occupies a seat when its `agent_name` equals the seat's name. `robert` and `operator` are implicit
 * seats and never rows; `lead:*` / `session:*` are actor names a seat can never take (the regex has no
 * colon, so they cannot be spelled).
 */
export const SEAT_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const RESERVED_SEATS = ["robert", "operator"] as const;
export const SEAT_STATUSES = ["active", "paused", "retired"] as const;
export type SeatStatus = (typeof SEAT_STATUSES)[number];
export const SEAT_CAPS = { title: 80, charter: 2000, mayRequest: 50 } as const;

export interface CompanyAgent {
  id: number;
  workspace_id: string;
  name: string;
  title: string;
  charter: string;
  reports_to: string;
  /** Seat names this seat may address, or `["*"]`. robert/operator are always allowed regardless. */
  may_request: string[];
  budget_month_usd: number | null;
  status: SeatStatus;
  created_at: string;
  updated_at: string;
}

export interface NewCompanyAgent {
  name: string;
  title?: string;
  charter?: string;
  reports_to?: string;
  may_request?: string[];
  budget_month_usd?: number | null;
  status?: SeatStatus;
}
export type CompanyAgentPatch = Partial<Omit<NewCompanyAgent, "name">>;

type Raw = Omit<CompanyAgent, "may_request"> & { may_request: string };
const parse = (r: Raw | undefined): CompanyAgent | undefined => {
  if (!r) return undefined;
  let may: string[] = ["*"];
  try {
    const v = JSON.parse(r.may_request);
    if (Array.isArray(v)) may = v.map(String);
  } catch {}
  return { ...r, may_request: may };
};

/** True for a name a seat row may take. */
export function seatNameOk(name: string): boolean {
  return SEAT_NAME_RE.test(name) && !(RESERVED_SEATS as readonly string[]).includes(name);
}

function check(p: CompanyAgentPatch): void {
  if (p.title != null && p.title.length > SEAT_CAPS.title) throw new Error(`title is over ${SEAT_CAPS.title} chars`);
  if (p.charter != null && p.charter.length > SEAT_CAPS.charter) throw new Error(`charter is over ${SEAT_CAPS.charter} chars`);
  if (p.reports_to != null && p.reports_to !== "robert" && p.reports_to !== "operator" && !SEAT_NAME_RE.test(p.reports_to))
    throw new Error("reports_to must be a seat name, robert or operator");
  if (p.may_request != null) {
    if (p.may_request.length > SEAT_CAPS.mayRequest) throw new Error(`may_request lists at most ${SEAT_CAPS.mayRequest} seats`);
    for (const s of p.may_request) if (s !== "*" && !SEAT_NAME_RE.test(s)) throw new Error(`may_request: "${s}" is not a seat name`);
  }
  if (p.status != null && !(SEAT_STATUSES as readonly string[]).includes(p.status)) throw new Error(`status must be one of ${SEAT_STATUSES.join("|")}`);
  if (p.budget_month_usd != null && !(Number.isFinite(p.budget_month_usd) && p.budget_month_usd >= 0)) throw new Error("budget_month_usd must be ≥ 0");
}

export const companyAgents = {
  list(ws: string, f: { status?: SeatStatus } = {}): CompanyAgent[] {
    const rows = f.status
      ? db.prepare("SELECT * FROM company_agents WHERE workspace_id = ? AND status = ? ORDER BY name").all(ws, f.status)
      : db.prepare("SELECT * FROM company_agents WHERE workspace_id = ? ORDER BY name").all(ws);
    return (rows as Raw[]).map((r) => parse(r)!);
  },

  get(ws: string, name: string): CompanyAgent | undefined {
    return parse(db.prepare("SELECT * FROM company_agents WHERE workspace_id = ? AND name = ?").get(ws, name) as Raw | undefined);
  },

  create(ws: string, a: NewCompanyAgent): CompanyAgent {
    if (!seatNameOk(a.name)) throw new Error(`"${a.name}" is not a seat name ([a-z][a-z0-9_-]{0,31}; robert/operator are reserved)`);
    check(a);
    if (companyAgents.get(ws, a.name)) throw new Error(`seat ${a.name} already exists`);
    const ts = now();
    db.prepare(
      "INSERT INTO company_agents (workspace_id,name,title,charter,reports_to,may_request,budget_month_usd,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(
      ws,
      a.name,
      a.title ?? "",
      a.charter ?? "",
      a.reports_to ?? "robert",
      JSON.stringify(a.may_request ?? ["*"]),
      a.budget_month_usd ?? null,
      a.status ?? "active",
      ts,
      ts,
    );
    return companyAgents.get(ws, a.name)!;
  },

  /** Patch what was passed; `budget_month_usd: null` clears the cap. */
  patch(ws: string, name: string, p: CompanyAgentPatch): CompanyAgent | undefined {
    const cur = companyAgents.get(ws, name);
    if (!cur) return undefined;
    check(p);
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const k of ["title", "charter", "reports_to", "budget_month_usd", "status"] as const) {
      if (p[k] === undefined) continue;
      sets.push(`${k} = ?`);
      params.push(p[k]);
    }
    if (p.may_request !== undefined) { sets.push("may_request = ?"); params.push(JSON.stringify(p.may_request)); }
    if (!sets.length) return cur;
    sets.push("updated_at = ?");
    params.push(now(), ws, name);
    db.prepare(`UPDATE company_agents SET ${sets.join(", ")} WHERE workspace_id = ? AND name = ?`).run(...params);
    return companyAgents.get(ws, name);
  },
};
