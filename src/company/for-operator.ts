/**
 * "Para vos" — what is the operator's to do, across EVERY workspace, in one list (COMPANY.md → For the
 * operator). Pure reads over indexed queries, capped at 200 entries, and one `act` that does any entry's
 * button. The two-click rule: every entry arrives pre-chewed — a one-line title, at most two lines of
 * context, its age, and its buttons (the recommended one first and primary). No entry without a button.
 *
 * Kinds (most urgent first):
 *   budget   a seat at ≥100 % of its monthly budget (and, quieter, ≥80 %) — spend from src/company/spend.ts
 *   request  a request addressed to `operator`, open — buttons are its options
 *   stuck    a request the operator sent that waits on his answer (input_required), or one escalated past
 *            the hop cap that robert has not picked up in 24 h
 *   proposal a proposal whose approver for its kind is the operator, still `proposed`
 *   objective an active objective more than 20 % behind a straight-line pace from baseline to target
 */
import {
  companyAgents,
  companyItems,
  companyLog,
  companyObjectives,
  companyProposals,
  workspaces,
  type CompanyAgent,
  type CompanyItem,
  type CompanyObjective,
  type CompanyProposal,
} from "../store.js";
import type { Workspace } from "../types.js";
import type { CompanyActor } from "./actor.js";
import { createItem, moveItem } from "./items.js";
import { approverFor, settleProposal } from "./ops.js";
import { bus } from "../bus.js";
import { localMonthKey, spendForOperator } from "./spend.js";

export const FOR_OPERATOR_CAP = 200;
export const OFF_TRACK_SLACK = 0.2;
const STUCK_ESCALATION_MS = 24 * 3600_000;

export type EntryKind = "budget" | "request" | "stuck" | "proposal" | "objective";
export interface Action { id: string; label: string; primary: boolean }
export interface Entry {
  ref: string;
  workspace_id: string;
  workspace: string;
  kind: EntryKind;
  title: string;
  context: string[];
  age: string;
  at: string;
  actions: Action[];
  link: { item_n?: number; proposal_n?: number; seat?: string; objective?: string };
  /** Lower = more urgent. */
  rank: number;
}

export const OPERATOR: CompanyActor = { actor: "operator", kind: "operator", ws: null, session_id: null, lead_id: null, readOnly: false };

const one = (s: unknown, cap: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > cap ? t.slice(0, cap - 1) + "…" : t;
};
export function ageOf(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}

// ───────────────────────────── pure math ─────────────────────────────

/**
 * Is this objective more than `slack` (20 %) behind a straight line from baseline (at period_start) to
 * target (at period_end)? Progress is measured as a share of the progress the line expects by now, so it
 * works the same for `down` objectives (target below baseline). No reading yet, nothing expected yet, or
 * a period that has not started → not off-track (there is nothing to judge).
 */
export function offTrack(o: Pick<CompanyObjective, "baseline" | "target" | "current" | "period_start" | "period_end">, now = new Date(), slack = OFF_TRACK_SLACK): { off: boolean; expected: number; ratio: number | null } {
  const start = Date.parse(o.period_start + "T00:00:00Z");
  const end = Date.parse(o.period_end + "T23:59:59Z");
  const frac = end > start ? Math.min(1, Math.max(0, (now.getTime() - start) / (end - start))) : 1;
  const expected = o.baseline + (o.target - o.baseline) * frac;
  const want = expected - o.baseline;
  if (o.current == null || want === 0) return { off: false, expected, ratio: null };
  const ratio = (o.current - o.baseline) / want;
  return { off: ratio < 1 - slack, expected, ratio };
}

const round10 = (v: number) => Math.max(10, Math.round(v / 10) * 10);
/** The buttons a seat at ≥100 % gets: raise ×1.5 (rounded to 10), raise ×2, pause the seat, wait for next month. */
export function budgetActions(budget: number, over: boolean): Action[] {
  const a15 = round10(budget * 1.5);
  const a2 = round10(budget * 2);
  const raise: Action[] = [
    { id: `raise:${a15}`, label: `Subir a US$${a15}`, primary: true },
    { id: `raise:${a2}`, label: `Subir a US$${a2}`, primary: false },
  ];
  if (!over) return [...raise, { id: "seen", label: "Visto", primary: false }];
  return [...raise, { id: "pause", label: "Pausar el puesto", primary: false }, { id: "wait", label: "Esperar al mes que viene", primary: false }];
}

/** Spend of a seat this calendar month, US$ (src/company/spend.ts, cached ≤60 s). Tests swap it; null puts the real one back. */
type SpendSource = (wsId: string, seat: string) => number | null;
let spendOf: SpendSource = spendForOperator;
export function setSpendSource(fn: SpendSource | null): void {
  spendOf = fn ?? spendForOperator;
}
// The local calendar month, the same one seat spend and its notices use (src/company/spend.ts).
const monthKey = (d = new Date()) => localMonthKey(d);

// ───────────────────────────── entries ─────────────────────────────

function requestEntry(w: Workspace, i: CompanyItem): Entry {
  const opts = i.options.length ? i.options : [];
  const ordered = opts.length ? [i.recommended ?? opts[0], ...opts.filter((o) => o !== (i.recommended ?? opts[0]))] : [];
  const actions: Action[] = ordered.length
    ? ordered.map((label, k) => ({ id: `opt:${opts.indexOf(label)}`, label, primary: k === 0 }))
    : [{ id: "done", label: "Hecho", primary: true }, { id: "cancel", label: "Cancelar", primary: false }];
  return {
    ref: `${w.id}:request:${i.n}`, workspace_id: w.id, workspace: w.slug, kind: "request",
    title: one(i.ask || i.title, 140),
    context: [`R-${i.n} de ${i.from_actor}: ${one(i.title, 120)}`, ...(i.body ? [one(i.body, 160)] : [])].slice(0, 2),
    age: ageOf(i.created_at), at: i.created_at, actions, link: { item_n: i.n }, rank: 1,
  };
}

function stuckEntry(w: Workspace, i: CompanyItem, why: "waiting" | "escalated"): Entry {
  const actions: Action[] = why === "waiting"
    ? [{ id: "answer", label: "Responder", primary: true }, { id: "cancel", label: "Cancelar", primary: false }]
    : [{ id: "take", label: "Lo tomo yo", primary: true }, { id: "cancel", label: "Cancelar", primary: false }];
  const last = companyItems.notes(i.id).filter((n) => n.kind !== "comment" || why === "waiting").slice(-1)[0];
  return {
    ref: `${w.id}:stuck:${i.n}`, workspace_id: w.id, workspace: w.slug, kind: "stuck",
    title: why === "waiting" ? `${i.to_actor} espera tu respuesta: ${one(i.title, 100)}` : `R-${i.n} pasó el tope de reenvíos y robert no lo tomó: ${one(i.title, 80)}`,
    context: [`R-${i.n} ${i.from_actor} → ${i.to_actor} (${i.status})`, ...(last ? [one(last.text, 160)] : [])].slice(0, 2),
    age: ageOf(i.updated_at), at: i.updated_at, actions, link: { item_n: i.n }, rank: 2,
  };
}

function proposalEntry(w: Workspace, p: CompanyProposal): Entry {
  const approve: Action = { id: "approve", label: "Aprobar", primary: false };
  const reject: Action = { id: "reject", label: "Rechazar", primary: false };
  const actions = p.recommended === "reject" ? [{ ...reject, primary: true }, approve] : [{ ...approve, primary: true }, reject];
  return {
    ref: `${w.id}:proposal:${p.n}`, workspace_id: w.id, workspace: w.slug, kind: "proposal",
    title: one(p.summary || p.title, 140),
    context: [`P-${p.n} [${p.kind}] de ${p.by}: ${one(p.title, 120)}`, ...(p.rationale ? [one(p.rationale, 160)] : [])].slice(0, 2),
    age: ageOf(p.created_at), at: p.created_at, actions, link: { proposal_n: p.n }, rank: 3,
  };
}

function budgetEntry(w: Workspace, s: CompanyAgent, spend: number): Entry | null {
  const budget = s.budget_month_usd;
  if (budget == null || budget <= 0 || s.status !== "active") return null;
  const pct = spend / budget;
  if (pct < 0.8) return null;
  const over = pct >= 1;
  return {
    ref: `${w.id}:budget:${s.name}`, workspace_id: w.id, workspace: w.slug, kind: "budget",
    title: over ? `${s.name} llegó a su presupuesto del mes (US$${spend.toFixed(2)} de US$${budget})` : `${s.name} va por el ${Math.round(pct * 100)} % de su presupuesto`,
    context: [over ? "No arranca trabajo nuevo hasta que subas el tope o empiece el mes." : `US$${spend.toFixed(2)} de US$${budget} este mes.`],
    age: "", at: new Date().toISOString(), actions: budgetActions(budget, over), link: { seat: s.name }, rank: over ? 0 : 4,
  };
}

function objectiveEntry(w: Workspace, o: CompanyObjective, now: Date): Entry | null {
  const t = offTrack(o, now);
  if (!t.off) return null;
  return {
    ref: `${w.id}:objective:${o.slug}`, workspace_id: w.id, workspace: w.slug, kind: "objective",
    title: `${o.slug} va atrasado: ${o.current} de ${o.target}${o.unit ? " " + o.unit : ""} (debería ir por ${Math.round(t.expected * 100) / 100})`,
    context: [`${one(o.title, 100)} · dueño ${o.owner} · cierra ${o.period_end}`],
    age: ageOf(o.updated_at), at: o.updated_at, actions: [{ id: "ask_owner", label: `Pedir plan a ${o.owner}`, primary: true }, { id: "seen", label: "Visto", primary: false }],
    link: { objective: o.slug }, rank: 5,
  };
}

/** Did the operator already mark this entry `seen` (or `wait`) this month? Then it stays out of the list. */
function dismissed(wsId: string, ref: string): boolean {
  return companyLog.list(wsId, { actor: "operator", kind: "system", limit: 50 }).some((r) => r.body?.dismiss === ref && r.body?.month === monthKey());
}

function workspaceEntries(w: Workspace, now: Date): Entry[] {
  const out: Entry[] = [];
  for (const s of companyAgents.list(w.id, { status: "active" })) {
    const spend = s.budget_month_usd != null ? spendOf(w.id, s.name) : null;
    const e = spend != null ? budgetEntry(w, s, spend) : null;
    if (e && !dismissed(w.id, e.ref)) out.push(e);
  }
  for (const i of companyItems.list(w.id, { to: "operator", status: ["submitted", "working", "input_required"], limit: FOR_OPERATOR_CAP })) {
    // Answered with a pick and handed back as working: no longer his to do, so the row drops.
    if (i.status === "working" && /^picked: /.test(i.result ?? "")) continue;
    out.push(requestEntry(w, i));
  }
  for (const i of companyItems.list(w.id, { from: "operator", status: ["input_required"], limit: FOR_OPERATOR_CAP })) out.push(stuckEntry(w, i, "waiting"));
  const cutoff = now.getTime() - STUCK_ESCALATION_MS;
  for (const i of companyItems.list(w.id, { to: "robert", status: ["submitted"], limit: FOR_OPERATOR_CAP })) {
    if (Date.parse(i.updated_at) > cutoff) continue;
    const last = companyItems.lastForward(i.id);
    if (last && /hop cap/.test(last.text)) out.push(stuckEntry(w, i, "escalated"));
  }
  for (const p of companyProposals.list(w.id, { status: "proposed", limit: FOR_OPERATOR_CAP })) if (approverFor(p.kind, w.id) === "operator") out.push(proposalEntry(w, p));
  for (const o of companyObjectives.list(w.id, { status: "active" })) {
    const e = objectiveEntry(w, o, now);
    if (e && !dismissed(w.id, e.ref)) out.push(e);
  }
  return out;
}

export function entryLine(e: Entry): string {
  const btn = e.actions.map((a) => (a.primary ? `[${a.label}]` : a.label)).join(" · ");
  return `${e.workspace} · ${e.kind} · ${e.title}${e.age ? ` (${e.age})` : ""} — ${btn}`;
}

export function forOperator(now = new Date()): { items: Entry[]; counts: { total: number; by_workspace: Record<string, number> }; lines: string[] } {
  let all: Entry[] = [];
  for (const w of workspaces.list()) all.push(...workspaceEntries(w, now));
  all.sort((a, b) => a.rank - b.rank || b.at.localeCompare(a.at));
  const by_workspace: Record<string, number> = {};
  for (const e of all) by_workspace[e.workspace] = (by_workspace[e.workspace] ?? 0) + 1;
  const total = all.length;
  all = all.slice(0, FOR_OPERATOR_CAP);
  return { items: all, counts: { total, by_workspace }, lines: all.length ? all.map(entryLine) : ["Nada para vos ahora."] };
}

// ───────────────────────────── act ─────────────────────────────

export type ActResult = { ok: true; already: boolean; ref: string } | { ok: false; status: number; error: string };

function parseRef(ref: string): { w: Workspace; kind: EntryKind; key: string } | null {
  const m = /^([^:]+):(budget|request|stuck|proposal|objective):(.+)$/.exec(ref);
  if (!m) return null;
  const w = workspaces.get(m[1]) ?? workspaces.getBySlug(m[1]);
  return w ? { w, kind: m[2] as EntryKind, key: m[3] } : null;
}

const fromMove = (ref: string, out: { ok: boolean; status?: number; error?: string }, alreadyIf: boolean): ActResult =>
  out.ok ? { ok: true, already: false, ref } : alreadyIf ? { ok: true, already: true, ref } : { ok: false, status: out.status ?? 400, error: out.error ?? "refused" };

/** Do one entry's button, as the operator. Acting twice on a settled entry = `already: true`, never twice. */
export function act(ref: string, action: string, note?: string | null): ActResult {
  const r = parseRef(ref);
  if (!r) return { ok: false, status: 404, error: `no such entry: ${ref}` };
  const { w, kind, key } = r;
  const logSystem = (summary: string, body: Record<string, unknown>) => {
    const row = companyLog.add({ workspace_id: w.id, actor: "operator", kind: "system", summary: summary.slice(0, 600), body });
    bus.publish({ topic: "company.log", workspace_id: w.id, log_id: row.id, kind: "system", actor: "operator" });
  };

  if (kind === "request" || kind === "stuck") {
    const n = Number(key);
    const item = companyItems.get(w.id, n);
    if (!item) return { ok: false, status: 404, error: `no R-${key} in ${w.slug}` };
    const closed = !["submitted", "working", "input_required"].includes(item.status);
    if (action.startsWith("opt:")) {
      const option = item.options[Number(action.slice(4))];
      if (!option) return { ok: false, status: 400, error: `R-${n} has no option ${action}` };
      // Answered already (by any pick): a second tap is a no-op.
      if (closed || (item.status === "working" && /^picked: /.test(item.result ?? ""))) return { ok: true, already: true, ref };
      return fromMove(ref, moveItem(OPERATOR, w.id, n, "answer", { option, text: note ?? null }), false);
    }
    if (action === "done") return fromMove(ref, moveItem(OPERATOR, w.id, n, "done", { text: note || "hecho" }), closed);
    if (action === "cancel") return fromMove(ref, moveItem(OPERATOR, w.id, n, "cancel", { text: note ?? null }), closed);
    if (action === "answer") {
      if (!note?.trim()) return { ok: false, status: 400, error: "answer needs the answer (note)" };
      return fromMove(ref, moveItem(OPERATOR, w.id, n, "answer", { text: note }), item.status !== "input_required");
    }
    if (action === "take") {
      if (item.to_actor === "operator") return { ok: true, already: true, ref };
      return fromMove(ref, moveItem(OPERATOR, w.id, n, "forward", { to: "operator", text: note || "lo tomo yo" }), closed);
    }
    return { ok: false, status: 400, error: `unknown action ${action} for ${kind}` };
  }

  if (kind === "proposal") {
    if (action !== "approve" && action !== "reject") return { ok: false, status: 400, error: "a proposal takes approve|reject" };
    const p = companyProposals.get(w.id, Number(key));
    if (!p) return { ok: false, status: 404, error: `no P-${key} in ${w.slug}` };
    if (p.status !== "proposed") return { ok: true, already: true, ref };
    const out = settleProposal(OPERATOR, w.id, p.n, action === "approve" ? "approved" : "rejected", note);
    return out.ok ? { ok: true, already: !!out.already, ref } : { ok: false, status: out.status, error: out.error };
  }

  if (kind === "budget") {
    const s = companyAgents.get(w.id, key);
    if (!s) return { ok: false, status: 404, error: `no seat ${key} in ${w.slug}` };
    if (action.startsWith("raise:")) {
      const amount = Number(action.slice(6));
      if (!(amount > 0)) return { ok: false, status: 400, error: "raise needs an amount" };
      if (s.budget_month_usd != null && s.budget_month_usd >= amount) return { ok: true, already: true, ref };
      companyAgents.patch(w.id, s.name, { budget_month_usd: amount });
      const row = companyLog.add({ workspace_id: w.id, actor: "operator", kind: "budget", summary: `seat ${s.name} budget raised to US$${amount}/mo (was US$${s.budget_month_usd ?? "—"})` });
      bus.publish({ topic: "company.log", workspace_id: w.id, log_id: row.id, kind: "budget", actor: "operator" });
      bus.publish({ topic: "company.agent", workspace_id: w.id, name: s.name, change: "updated", actor: "operator" });
      return { ok: true, already: false, ref };
    }
    if (action === "pause") {
      if (s.status === "paused") return { ok: true, already: true, ref };
      companyAgents.patch(w.id, s.name, { status: "paused" });
      logSystem(`seat ${s.name} paused (over budget)`, { seat: s.name, action: "pause" });
      bus.publish({ topic: "company.agent", workspace_id: w.id, name: s.name, change: "updated", actor: "operator" });
      return { ok: true, already: false, ref };
    }
    if (action === "wait" || action === "seen") {
      if (dismissed(w.id, ref)) return { ok: true, already: true, ref };
      logSystem(`${action === "wait" ? "waiting for next month" : "seen"}: ${s.name}'s budget`, { dismiss: ref, month: monthKey(), action });
      return { ok: true, already: false, ref };
    }
    return { ok: false, status: 400, error: `unknown action ${action} for budget` };
  }

  // objective
  const o = companyObjectives.get(w.id, key);
  if (!o) return { ok: false, status: 404, error: `no objective ${key} in ${w.slug}` };
  if (action === "seen") {
    if (dismissed(w.id, ref)) return { ok: true, already: true, ref };
    logSystem(`seen: ${o.slug} is behind pace`, { dismiss: ref, month: monthKey(), action });
    return { ok: true, already: false, ref };
  }
  if (action === "ask_owner") {
    if (o.owner === "operator") return { ok: false, status: 400, error: "you own this objective" };
    const out = createItem(OPERATOR, w.id, { to: o.owner, title: `Plan para ${o.slug}: va atrasado`, key: `plan ${o.slug}`, objective: o.slug, body: note ?? `${o.slug} está atrasado respecto del ritmo esperado. ¿Qué cambiás para alcanzar ${o.target}${o.unit ? " " + o.unit : ""} al ${o.period_end}?` });
    if (out.ok) return { ok: true, already: false, ref };
    return out.status === 409 && out.item ? { ok: true, already: true, ref } : { ok: false, status: out.status, error: out.error };
  }
  return { ok: false, status: 400, error: `unknown action ${action} for objective` };
}
