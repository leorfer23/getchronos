/**
 * Applying an approved proposal (COMPANY.md → Proposals — the improvement loop). One function, called
 * from the one place a proposal gets approved (`settleProposal` in ops.ts — both the decide route and
 * the operator's one-tap act go through it), and safe to call again:
 *
 *   budget / objective / charter with a structured `change` → the daemon applies it at once
 *     (`applied_by: daemon`) and writes one log row; the proposal is `applied` in the same transaction.
 *   anything else → a request to the proposing seat, "apply P-<n>" (robert when the proposer cannot be
 *     a target); closing THAT request as done marks the proposal `applied` (`onApplyItemDone`).
 *
 * Idempotent: an applied proposal is `already`; an approved one whose apply request exists answers
 * that request instead of opening a second.
 */
import { bus } from "../bus.js";
import { db, companyAgents, companyItems, companyLog, companyObjectives, companyProposals, type CompanyItem, type CompanyProposal, type LogKind } from "../store.js";
import { now } from "../store/util.js";
import type { CompanyActor } from "./actor.js";
import { createItem, targetProblem } from "./items.js";

const OPERATOR_ACTOR: CompanyActor = { actor: "operator", kind: "operator", ws: null, session_id: null, lead_id: null, readOnly: false };
const ROBERT_ACTOR: CompanyActor = { actor: "robert", kind: "robert", ws: null, session_id: null, lead_id: null, readOnly: false };

export type ApplyOutcome =
  | { mode: "daemon"; already: boolean }
  | { mode: "request"; item_n: number; already: boolean }
  | { mode: "none"; reason: string };

type Obj = Record<string, unknown>;
const asObj = (c: unknown): Obj | null => (c && typeof c === "object" && !Array.isArray(c) ? (c as Obj) : null);

/** The concrete change the daemon can apply itself, or null when it is a request's job. */
export function structuredChange(ws: string, p: Pick<CompanyProposal, "kind" | "change">): { kind: "budget" | "objective" | "charter"; c: Obj } | null {
  const c = asObj(p.change);
  if (!c) return null;
  if (p.kind === "budget" && typeof c.seat === "string" && typeof c.budget_month_usd === "number" && c.budget_month_usd >= 0 && companyAgents.get(ws, c.seat)) return { kind: "budget", c };
  if (p.kind === "objective" && typeof c.slug === "string" && typeof c.target === "number" && Number.isFinite(c.target) && companyObjectives.get(ws, c.slug)) return { kind: "objective", c };
  if (p.kind === "charter" && typeof c.seat === "string" && typeof c.charter === "string" && c.charter.length <= 2000 && companyAgents.get(ws, c.seat)) return { kind: "charter", c };
  return null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Mark approved → applied. False when someone else got there first (or it is not approved). */
function markApplied(p: CompanyProposal, by: string): boolean {
  return db.prepare("UPDATE company_proposals SET status = 'applied', applied_by = ?, applied_at = ? WHERE id = ? AND status = 'approved'").run(by, now(), p.id).changes === 1;
}

function applyByDaemon(ws: string, p: CompanyProposal, s: { kind: "budget" | "objective" | "charter"; c: Obj }): ApplyOutcome {
  let summary = "";
  let logKind: LogKind = "proposal";
  let objective_id = p.objective_id;
  const done = db.transaction(() => {
    if (!markApplied(p, "daemon")) return false;
    if (s.kind === "budget") {
      const seat = companyAgents.get(ws, s.c.seat as string)!;
      companyAgents.patch(ws, seat.name, { budget_month_usd: s.c.budget_month_usd as number });
      summary = `P-${p.n} applied by the daemon: seat ${seat.name} budget US$${seat.budget_month_usd ?? "—"} → US$${s.c.budget_month_usd}/mo`;
      logKind = "budget";
    } else if (s.kind === "objective") {
      const o = companyObjectives.get(ws, s.c.slug as string)!;
      const patch: { target: number; period_end?: string } = { target: s.c.target as number };
      if (typeof s.c.period_end === "string" && DATE.test(s.c.period_end)) patch.period_end = s.c.period_end;
      companyObjectives.patch(ws, o.slug, patch);
      summary = `P-${p.n} applied by the daemon: objective ${o.slug} target ${o.target} → ${patch.target}${patch.period_end ? ` by ${patch.period_end}` : ""}`;
      logKind = "objective";
      objective_id = o.id;
    } else {
      const seat = companyAgents.get(ws, s.c.seat as string)!;
      companyAgents.patch(ws, seat.name, { charter: s.c.charter as string });
      summary = `P-${p.n} applied by the daemon: seat ${seat.name} charter rewritten (${(s.c.charter as string).length} chars)`;
    }
    const row = companyLog.add({ workspace_id: ws, actor: "daemon", kind: logKind, summary: summary.slice(0, 600), proposal_id: p.id, objective_id, body: { applied: p.n, change: s.c } });
    return row;
  })();
  if (!done) return { mode: "daemon", already: true };
  bus.publish({ topic: "company.log", workspace_id: ws, log_id: done.id, kind: done.kind, actor: "daemon" });
  bus.publish({ topic: "company.proposal", workspace_id: ws, proposal_id: p.id, proposal_n: p.n, status: "applied", kind: p.kind, actor: "daemon" });
  if (s.kind !== "objective") bus.publish({ topic: "company.agent", workspace_id: ws, name: s.c.seat as string, change: "updated", actor: "daemon" });
  return { mode: "daemon", already: false };
}

/** The apply request already opened for P-n, from its log row. */
function applyItemOf(ws: string, proposalId: number): CompanyItem | undefined {
  const r = db
    .prepare("SELECT json_extract(body, '$.apply_item') AS n FROM company_log WHERE workspace_id = ? AND proposal_id = ? AND kind = 'proposal' AND json_extract(body, '$.apply_item') IS NOT NULL ORDER BY id DESC LIMIT 1")
    .get(ws, proposalId) as { n: number } | undefined;
  return r ? companyItems.get(ws, Number(r.n)) : undefined;
}

function changeText(c: unknown): string {
  if (c == null) return "";
  return typeof c === "string" ? c : JSON.stringify(c, null, 2);
}

function applyByRequest(ws: string, p: CompanyProposal, decider: CompanyActor): ApplyOutcome {
  const existing = applyItemOf(ws, p.id);
  if (existing) return { mode: "request", item_n: existing.n, already: true };
  // The proposing seat applies it. The operator is not handed chores, and a session:* (or a seat that
  // is gone) can never be a target — robert, the escalation point, takes those.
  let to = p.by;
  if (to === "operator" || to.startsWith("session:") || targetProblem(ws, to)) to = "robert";
  let from: CompanyActor = decider;
  if (from.actor === to) from = to === "robert" ? OPERATOR_ACTOR : ROBERT_ACTOR;
  const body = [
    `${p.decided_by ?? decider.actor} approved P-${p.n} [${p.kind}]: ${p.title}`,
    p.summary,
    p.rationale ? `Why: ${p.rationale}` : "",
    p.change != null ? `Change:\n${changeText(p.change)}` : "",
    `Apply it, then close this request with what you changed (mc item <n> done "…") — that marks P-${p.n} applied.`,
  ].filter(Boolean).join("\n\n").slice(0, 4000);
  const made = createItem(from, ws, { to, title: `apply P-${p.n}: ${p.title}`.slice(0, 200), key: `apply P-${p.n}`, body });
  const item = made.ok ? made.item : made.status === 409 && made.item && made.item.dedupe_key === `apply p ${p.n}` ? made.item : null;
  if (!item) return { mode: "none", reason: made.ok ? "" : made.error };
  const row = companyLog.add({ workspace_id: ws, actor: from.actor, kind: "proposal", proposal_id: p.id, objective_id: p.objective_id, item_id: item.id, summary: `P-${p.n} goes to ${to} to apply: R-${item.n}`, body: { apply_item: item.n } });
  bus.publish({ topic: "company.log", workspace_id: ws, log_id: row.id, kind: "proposal", actor: from.actor });
  return { mode: "request", item_n: item.n, already: false };
}

/** Apply approved P-n. Safe to repeat; see the module comment. */
export function applyApproved(ws: string, n: number, decider: CompanyActor): ApplyOutcome {
  const p = companyProposals.get(ws, n);
  if (!p) return { mode: "none", reason: `no P-${n}` };
  if (p.status === "applied") return structuredChange(ws, p) ? { mode: "daemon", already: true } : { mode: "none", reason: "already applied" };
  if (p.status !== "approved") return { mode: "none", reason: `P-${n} is ${p.status}` };
  const s = structuredChange(ws, p);
  return s ? applyByDaemon(ws, p, s) : applyByRequest(ws, p, decider);
}

/**
 * An "apply P-n" request was closed as done → P-n is `applied` (by whoever closed it). Failed or
 * cancelled leaves it approved: approved-and-not-done is the truth then.
 */
export function onApplyItemDone(ws: string, itemN: number, by: string): boolean {
  const r = db
    .prepare("SELECT proposal_id FROM company_log WHERE workspace_id = ? AND kind = 'proposal' AND proposal_id IS NOT NULL AND json_extract(body, '$.apply_item') = ? ORDER BY id DESC LIMIT 1")
    .get(ws, itemN) as { proposal_id: number } | undefined;
  if (!r) return false;
  const p = db.prepare("SELECT n FROM company_proposals WHERE id = ? AND workspace_id = ?").get(r.proposal_id, ws) as { n: number } | undefined;
  const cur = p ? companyProposals.get(ws, p.n) : undefined;
  if (!cur || cur.status !== "approved") return false;
  const row = db.transaction(() => {
    if (!markApplied(cur, by)) return null;
    return companyLog.add({ workspace_id: ws, actor: by, kind: "proposal", proposal_id: cur.id, objective_id: cur.objective_id, summary: `P-${cur.n} applied by ${by} (R-${itemN} done): ${cur.title}`.slice(0, 600) });
  })();
  if (!row) return false;
  bus.publish({ topic: "company.log", workspace_id: ws, log_id: row.id, kind: "proposal", actor: by });
  bus.publish({ topic: "company.proposal", workspace_id: ws, proposal_id: cur.id, proposal_n: cur.n, status: "applied", kind: cur.kind, actor: by });
  return true;
}

let listening = false;
/** Watch request transitions for a closed apply request. Idempotent; mounted with the company routes. */
export function startCompanyApply(): void {
  if (listening) return;
  listening = true;
  bus.on("event", (e: { topic?: string; workspace_id?: string; item_n?: number; status?: string; actor?: string }) => {
    if (e.topic !== "company.item" || e.status !== "done" || !e.workspace_id || e.item_n == null) return;
    try {
      onApplyItemDone(e.workspace_id, e.item_n, e.actor ?? "daemon");
    } catch (err) {
      console.error("[company] apply-on-done:", err);
    }
  });
}
