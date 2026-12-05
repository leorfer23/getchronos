import { db } from "./db.js";
import { now } from "./util.js";
import { companyLog, type NewCompanyLog } from "./company-log.js";

/**
 * Proposals (COMPANY.md → Data, 180), shown as `P-<n>`: a suggested adjustment someone with authority
 * approves or rejects. `n` is per workspace, max+1 inside the insert's transaction. Applying an
 * approved one is PR 3 — this store only records the decision.
 */
export const PROPOSAL_KINDS = ["objective", "budget", "charter", "handbook", "process", "prompt", "setting"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];
export const PROPOSAL_STATUSES = ["proposed", "approved", "rejected", "applied", "withdrawn"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export const PROPOSAL_CAPS = { title: 200, summary: 140, rationale: 2000, change: 4096, note: 500, evidence: 5, url: 500 } as const;

export interface CompanyProposal {
  id: number;
  workspace_id: string;
  n: number;
  by: string;
  session_id: string | null;
  kind: ProposalKind;
  title: string;
  /** One line: what changes and why (the two-click rule — the operator decides from this line). */
  summary: string;
  recommended: "approve" | "reject";
  rationale: string;
  /** Parsed JSON when it was JSON, else the text as given. */
  change: unknown;
  evidence: string[];
  objective_id: number | null;
  status: ProposalStatus;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  applied_by: string | null;
  applied_at: string | null;
  created_at: string;
}

export interface NewCompanyProposal {
  workspace_id: string;
  by: string;
  session_id?: string | null;
  kind: ProposalKind;
  title: string;
  summary: string;
  recommended?: "approve" | "reject";
  rationale?: string;
  change?: unknown;
  evidence?: string[];
  objective_id?: number | null;
}

type Raw = Omit<CompanyProposal, "change" | "evidence"> & { change: string | null; evidence: string };
const parse = (r: Raw | undefined): CompanyProposal | undefined => {
  if (!r) return undefined;
  let change: unknown = null;
  if (r.change != null) {
    try { change = JSON.parse(r.change); } catch { change = r.change; }
  }
  let evidence: string[] = [];
  try {
    const v = JSON.parse(r.evidence);
    if (Array.isArray(v)) evidence = v.map(String);
  } catch {}
  return { ...r, change, evidence };
};

type LogSpec = Omit<NewCompanyLog, "workspace_id" | "proposal_id" | "kind">;

export const companyProposals = {
  get(ws: string, n: number): CompanyProposal | undefined {
    return parse(db.prepare("SELECT * FROM company_proposals WHERE workspace_id = ? AND n = ?").get(ws, n) as Raw | undefined);
  },

  list(ws: string, f: { status?: ProposalStatus; by?: string; limit?: number; before?: number } = {}): CompanyProposal[] {
    const where = ["workspace_id = ?"];
    const params: unknown[] = [ws];
    if (f.status) { where.push("status = ?"); params.push(f.status); }
    if (f.by) { where.push("by = ?"); params.push(f.by); }
    if (f.before != null) { where.push("n < ?"); params.push(f.before); }
    const limit = Math.min(200, Math.max(1, f.limit ?? 50));
    return (db.prepare(`SELECT * FROM company_proposals WHERE ${where.join(" AND ")} ORDER BY n DESC LIMIT ?`).all(...params, limit) as Raw[]).map((r) => parse(r)!);
  },

  countOpenBy(ws: string, by: string): number {
    return (db.prepare("SELECT COUNT(*) AS c FROM company_proposals WHERE workspace_id = ? AND by = ? AND status = 'proposed'").get(ws, by) as { c: number }).c;
  },

  /** Insert the proposal and its log row in one transaction. */
  create(p: NewCompanyProposal, log: (n: number) => LogSpec): CompanyProposal {
    if (!(PROPOSAL_KINDS as readonly string[]).includes(p.kind)) throw new Error(`kind must be one of ${PROPOSAL_KINDS.join("|")}`);
    const title = String(p.title ?? "").trim();
    if (!title || title.length > PROPOSAL_CAPS.title) throw new Error(`title must be 1–${PROPOSAL_CAPS.title} chars`);
    const summary = String(p.summary ?? "").trim();
    if (!summary || summary.length > PROPOSAL_CAPS.summary || /[\r\n]/.test(summary)) throw new Error(`summary is one line of 1–${PROPOSAL_CAPS.summary} chars`);
    const recommended = p.recommended ?? "approve";
    if (recommended !== "approve" && recommended !== "reject") throw new Error("recommended is approve|reject");
    const rationale = String(p.rationale ?? "");
    if (rationale.length > PROPOSAL_CAPS.rationale) throw new Error(`rationale is over ${PROPOSAL_CAPS.rationale} chars`);
    const change = p.change == null ? null : typeof p.change === "string" ? p.change : JSON.stringify(p.change);
    if (change && Buffer.byteLength(change) > PROPOSAL_CAPS.change) throw new Error(`change is over ${PROPOSAL_CAPS.change / 1024} KB`);
    const evidence = p.evidence ?? [];
    if (evidence.length > PROPOSAL_CAPS.evidence) throw new Error(`at most ${PROPOSAL_CAPS.evidence} evidence URLs`);
    for (const u of evidence) if (!/^https?:\/\/\S+$/i.test(u) || u.length > PROPOSAL_CAPS.url) throw new Error(`evidence must be http(s) URLs: ${u.slice(0, 80)}`);
    return db.transaction(() => {
      const max = (db.prepare("SELECT MAX(n) AS m FROM company_proposals WHERE workspace_id = ?").get(p.workspace_id) as { m: number | null }).m ?? 0;
      const id = db
        .prepare(
          "INSERT INTO company_proposals (workspace_id,n,by,session_id,kind,title,summary,recommended,rationale,change,evidence,objective_id,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'proposed',?)",
        )
        .run(p.workspace_id, max + 1, p.by, p.session_id ?? null, p.kind, title, summary, recommended, rationale, change, JSON.stringify(evidence), p.objective_id ?? null, now())
        .lastInsertRowid as number;
      companyLog.add({ ...log(max + 1), workspace_id: p.workspace_id, proposal_id: id, kind: "proposal" });
      return companyProposals.get(p.workspace_id, max + 1)!;
    })();
  },

  /**
   * Move a `proposed` one to approved|rejected|withdrawn with its log row. Null when it is no longer
   * `proposed` (someone decided first).
   */
  settle(
    cur: CompanyProposal,
    to: "approved" | "rejected" | "withdrawn",
    who: { by: string; note?: string | null },
    log: LogSpec,
  ): CompanyProposal | null {
    const note = who.note ? String(who.note).slice(0, PROPOSAL_CAPS.note) : null;
    return db.transaction(() => {
      const changed = db
        .prepare("UPDATE company_proposals SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ? AND status = 'proposed'")
        .run(to, who.by, now(), note, cur.id).changes;
      if (!changed) return null;
      companyLog.add({ ...log, workspace_id: cur.workspace_id, proposal_id: cur.id, kind: "proposal" });
      return companyProposals.get(cur.workspace_id, cur.n)!;
    })();
  },
};
