/**
 * The company's writes that are not request transitions (COMPANY.md): KPI readings, the log
 * (hand-offs, decisions, learnings) and proposals. Pure over the store plus three existing side
 * channels a hand-off feeds — `captureLearnings` (the `mc learn` inbox the dream pass reads), the
 * worklog, and the bus. Delivery, the goal-done gate, budgets and auto-apply are later PRs.
 */
import { bus } from "../bus.js";
import { db, companyLog, companyObjectives, companyProposals, companyAgents, type CompanyLogRow, type CompanyObjective, type CompanyProposal, type KpiReading, type ProposalKind } from "../store.js";
import { captureLearnings } from "../notes.js";
import { writeEntry } from "../worklog.js";
import type { CompanyActor } from "./actor.js";
import type { Done, Fail } from "./items.js";
import { setting } from "../settings.js";
import { applyApproved, type ApplyOutcome } from "./apply.js";

const fail = (status: number, error: string): Fail => ({ ok: false, status, error });

// ───────────────────────────── KPI readings ─────────────────────────────

/** Owner seat, robert, operator. */
export function mayWriteReading(a: CompanyActor, o: CompanyObjective): boolean {
  return a.actor === "operator" || a.actor === "robert" || a.actor === o.owner;
}

function readingInTx(a: CompanyActor, o: CompanyObjective, value: number, source?: string | null, note?: string | null): { reading: KpiReading; log: CompanyLogRow } {
  const reading = companyObjectives.addReading(o, { value, source, note, by: a.actor, session_id: a.session_id });
  const log = companyLog.add({
    workspace_id: o.workspace_id, actor: a.actor, session_id: a.session_id, kind: "kpi", objective_id: o.id,
    summary: `${o.slug} = ${value}${o.unit ? " " + o.unit : ""} (target ${o.target})${source ? ` · ${source}` : ""}`.slice(0, 600),
  });
  return { reading, log };
}

export function recordReading(a: CompanyActor, o: CompanyObjective, value: number, source?: string | null, note?: string | null): Done<{ reading: KpiReading }> {
  if (!mayWriteReading(a, o)) return fail(403, `only ${o.owner} (the owner), robert or the operator writes ${o.slug}'s readings — tell them in a request`);
  const out = db.transaction(() => readingInTx(a, o, value, source, note))();
  bus.publish({ topic: "company.kpi", workspace_id: o.workspace_id, objective_id: o.id, slug: o.slug, value, actor: a.actor });
  bus.publish({ topic: "company.log", workspace_id: o.workspace_id, log_id: out.log.id, kind: "kpi", actor: a.actor });
  return { ok: true, reading: out.reading };
}

// ───────────────────────────── the log ─────────────────────────────

export interface LogInput {
  kind: "handoff" | "decision" | "learning";
  summary: string;
  next?: string[];
  blocked?: string[];
  decisions?: string[];
  learned?: string[];
  kpis?: Record<string, number>;
  refs?: string[];
  objective?: string | null;
}

/**
 * One `company_log` row, and for a hand-off its derived rows (COMPANY.md → Hand-offs and learnings):
 * each decision a `decision` row, each KPI a reading (owner/robert/operator only — checked for all of
 * them before anything is written), each learning a `learning` row and a `captureLearnings` entry, and
 * the worklog entry (`what` = summary, `next`, `pending` = blocked). The rows are one transaction;
 * the learnings inbox and the worklog are files, written after it and never able to undo it.
 */
export function writeLog(a: CompanyActor, ws: string, input: LogInput): Done<{ log: CompanyLogRow; derived: { decisions: number; kpis: number; learnings: number } }> {
  const summary = input.summary.trim();
  let objective_id: number | null = null;
  if (input.objective) {
    const o = companyObjectives.get(ws, input.objective);
    if (!o) return fail(404, `no such objective: ${input.objective}`);
    objective_id = o.id;
  }
  const isHandoff = input.kind === "handoff";
  const decisions = isHandoff ? (input.decisions ?? []).map((s) => s.trim()).filter(Boolean) : [];
  const learned = isHandoff ? (input.learned ?? []).map((s) => s.trim()).filter(Boolean) : input.kind === "learning" ? [summary] : [];
  const kpis: { o: CompanyObjective; value: number }[] = [];
  for (const [slug, value] of Object.entries(isHandoff ? input.kpis ?? {} : {})) {
    const o = companyObjectives.get(ws, slug);
    if (!o) return fail(404, `no such objective: ${slug}`);
    if (!mayWriteReading(a, o)) return fail(403, `only ${o.owner}, robert or the operator writes ${slug}'s readings — drop --kpi ${slug}=… or ask them`);
    kpis.push({ o, value });
  }
  const body = isHandoff
    ? { next: input.next ?? [], blocked: input.blocked ?? [], decisions, learned, refs: input.refs ?? [], kpis: input.kpis ?? {} }
    : input.refs?.length ? { refs: input.refs } : null;

  let rows: CompanyLogRow[] = [];
  try {
    rows = db.transaction(() => {
      const out: CompanyLogRow[] = [];
      const base = { workspace_id: ws, actor: a.actor, session_id: a.session_id };
      out.push(companyLog.add({ ...base, kind: input.kind, summary, body, objective_id }));
      for (const d of decisions) out.push(companyLog.add({ ...base, kind: "decision", summary: d.slice(0, 600), objective_id }));
      for (const k of kpis) out.push(readingInTx(a, k.o, k.value, "hand-off", null).log);
      if (isHandoff) for (const l of learned) out.push(companyLog.add({ ...base, kind: "learning", summary: l.slice(0, 600), objective_id }));
      return out;
    })();
  } catch (e) {
    return fail(400, String((e as Error).message ?? e));
  }

  const label = `${a.actor}${a.session_id ? ` (${a.session_id.slice(0, 8)})` : ""}`;
  if (learned.length) {
    try { captureLearnings(ws, learned, `company ${label}`); } catch (e) { console.error("[company] captureLearnings:", e); }
  }
  if (isHandoff) {
    try {
      writeEntry(ws, { what: summary.slice(0, 240), outcome: `hand-off by ${a.actor}`, pending: input.blocked ?? [], next: input.next ?? [] });
    } catch (e) {
      console.error("[company] worklog:", e);
    }
  }
  for (const r of rows) bus.publish({ topic: "company.log", workspace_id: ws, log_id: r.id, kind: r.kind, actor: a.actor });
  for (const k of kpis) bus.publish({ topic: "company.kpi", workspace_id: ws, objective_id: k.o.id, slug: k.o.slug, value: k.value, actor: a.actor });
  return { ok: true, log: rows[0], derived: { decisions: decisions.length, kpis: kpis.length, learnings: learned.length } };
}

// ───────────────────────────── proposals ─────────────────────────────

export const PROPOSALS_OPEN_PER_SEAT = 10;
const DEFAULT_APPROVERS: Record<ProposalKind, "operator" | "robert"> = {
  objective: "operator", budget: "operator", charter: "operator",
  handbook: "robert", process: "robert", prompt: "robert", setting: "robert",
};
/**
 * Who decides a proposal of this kind in `ws`: the workspace's `company.approvers` setting (JSON, kind →
 * operator|robert) over the COMPANY.md defaults. A bad or missing entry is the default.
 */
export function approverFor(kind: ProposalKind, ws?: string | null): "operator" | "robert" {
  if (ws !== undefined) {
    try {
      const raw = String(setting("company.approvers", ws) ?? "").trim();
      if (raw) {
        const who = (JSON.parse(raw) as Record<string, unknown>)[kind];
        if (who === "operator" || who === "robert") return who;
      }
    } catch {}
  }
  return DEFAULT_APPROVERS[kind];
}

export interface ProposalInput {
  kind: ProposalKind;
  title: string;
  summary: string;
  recommended?: "approve" | "reject";
  why?: string;
  change?: unknown;
  evidence?: string[];
  objective?: string | null;
}

/** Why the `change` of a structured kind is not concrete enough to decide with one tap, or null. */
export function changeProblem(ws: string, kind: ProposalKind, change: unknown): string | null {
  const obj = change && typeof change === "object" && !Array.isArray(change) ? (change as Record<string, unknown>) : null;
  if (kind === "budget") {
    if (!obj || typeof obj.seat !== "string" || typeof obj.budget_month_usd !== "number" || !(obj.budget_month_usd >= 0))
      return `a budget proposal carries the concrete new amount: --change '{"seat":"<name>","budget_month_usd":<number>}'`;
    if (!companyAgents.get(ws, obj.seat)) return `no such seat: ${obj.seat}`;
  }
  if (kind === "objective") {
    if (!obj || typeof obj.slug !== "string" || typeof obj.target !== "number" || !Number.isFinite(obj.target))
      return `an objective proposal carries the concrete new target: --change '{"slug":"<objective>","target":<number>}'`;
    if (!companyObjectives.get(ws, obj.slug)) return `no such objective: ${obj.slug}`;
  }
  return null;
}

export function createProposal(a: CompanyActor, ws: string, input: ProposalInput): Done<{ proposal: CompanyProposal }> {
  const why = changeProblem(ws, input.kind, input.change);
  if (why) return fail(400, why);
  if (a.actor !== "operator") {
    const open = companyProposals.countOpenBy(ws, a.actor);
    if (open >= PROPOSALS_OPEN_PER_SEAT) return fail(409, `${a.actor} has ${open} open proposals (cap ${PROPOSALS_OPEN_PER_SEAT}) — withdraw one first`);
  }
  let objective_id: number | null = null;
  if (input.objective) {
    const o = companyObjectives.get(ws, input.objective);
    if (!o) return fail(404, `no such objective: ${input.objective}`);
    objective_id = o.id;
  }
  try {
    const p = companyProposals.create(
      { workspace_id: ws, by: a.actor, session_id: a.session_id, kind: input.kind, title: input.title, summary: input.summary, recommended: input.recommended, rationale: input.why, change: input.change, evidence: input.evidence, objective_id },
      (n) => ({ actor: a.actor, session_id: a.session_id, summary: `P-${n} proposed [${input.kind}]: ${input.title}`.slice(0, 600), objective_id }),
    );
    bus.publish({ topic: "company.proposal", workspace_id: ws, proposal_id: p.id, proposal_n: p.n, status: p.status, kind: p.kind, actor: a.actor });
    return { ok: true, proposal: p };
  } catch (e) {
    return fail(400, String((e as Error).message ?? e));
  }
}

/**
 * approve|reject (the approver for its kind, or the operator) or withdraw (its author, or the operator).
 * Settling one that is already settled the same way is `already: true`, never a second row.
 */
export function settleProposal(
  a: CompanyActor,
  ws: string,
  n: number,
  to: "approved" | "rejected" | "withdrawn",
  note?: string | null,
): Done<{ proposal: CompanyProposal; already?: boolean; applied?: ApplyOutcome }> {
  const p = companyProposals.get(ws, n);
  if (!p) return fail(404, `no P-${n} in this workspace`);
  if (to === "withdrawn") {
    if (a.actor !== p.by && a.actor !== "operator") return fail(403, `only ${p.by} (who proposed it) may withdraw P-${n}`);
  } else {
    const approver = approverFor(p.kind, ws);
    if (a.actor !== "operator" && a.actor !== approver) return fail(403, `a ${p.kind} proposal is decided by the ${approver}`);
  }
  // Approving again retries the apply (it is idempotent): an approval whose apply failed is not stuck.
  if (p.status === to) {
    if (to !== "approved") return { ok: true, proposal: p, already: true };
    const r = afterApply(ws, n, a);
    return { ok: true, proposal: r.proposal, already: true, applied: r.applied };
  }
  if (to === "approved" && p.status === "applied") return { ok: true, proposal: p, already: true };
  if (p.status !== "proposed") return fail(409, `P-${n} is already ${p.status}`);
  const verb = to === "approved" ? "approved" : to === "rejected" ? "rejected" : "withdrawn";
  const out = companyProposals.settle(p, to, { by: a.actor, note }, {
    actor: a.actor, session_id: a.session_id, objective_id: p.objective_id,
    summary: `P-${n} ${verb} by ${a.actor}${note ? ` — ${note}` : ""}: ${p.title}`.slice(0, 600),
  });
  if (!out) {
    const cur = companyProposals.get(ws, n)!;
    if (cur.status === to) return { ok: true, proposal: cur, already: true };
    return fail(409, `P-${n} is already ${cur.status}`);
  }
  bus.publish({ topic: "company.proposal", workspace_id: ws, proposal_id: out.id, proposal_n: out.n, status: out.status, kind: out.kind, actor: a.actor });
  if (to === "approved") {
    const r = afterApply(ws, n, a);
    return { ok: true, proposal: r.proposal, applied: r.applied };
  }
  return { ok: true, proposal: out };
}

/** Apply an approved proposal (src/company/apply.ts) and read it back. An apply that throws never undoes the approval. */
function afterApply(ws: string, n: number, a: CompanyActor): { proposal: CompanyProposal; applied: ApplyOutcome } {
  let applied: ApplyOutcome;
  try {
    applied = applyApproved(ws, n, a);
  } catch (e) {
    console.error("[company] apply:", e);
    applied = { mode: "none", reason: String((e as Error)?.message ?? e) };
  }
  return { proposal: companyProposals.get(ws, n)!, applied };
}
