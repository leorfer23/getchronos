/**
 * The one renderer for the company engine's text (COMPANY.md → mc): every route that answers `mc`
 * carries `lines` built here, so the CLI prints and never formats. Plain text, no colour codes.
 */
import type { CompanyAgent, CompanyItem, CompanyLogRow, CompanyObjective, CompanyProposal, ItemNote, KpiReading } from "../store.js";

const one = (s: unknown, cap = 120) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > cap ? t.slice(0, cap - 1) + "…" : t;
};
const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "");
const ago = (iso: string, now = Date.now()) => {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
};
const num = (v: number | null | undefined) => (v == null ? "—" : Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, ""));

export function itemLine(i: CompanyItem): string {
  const due = i.due_at ? `, due ${day(i.due_at)}` : "";
  return `R-${i.n} ${i.from_actor} → ${i.to_actor}: ${one(i.title, 90)} (${i.status}${due}, ${ago(i.updated_at)})`;
}

export function itemDetailLines(i: CompanyItem, notes: ItemNote[], objective?: CompanyObjective | null): string[] {
  const out = [itemLine(i)];
  if (objective) out.push(`  objective: ${objective.slug}`);
  if (i.hops || i.reopens) out.push(`  hops ${i.hops} · reopens ${i.reopens}`);
  if (i.ask) out.push(`  ask: ${one(i.ask, 140)}`);
  if (i.options.length) out.push(`  options: ${i.options.map((o) => (o === i.recommended ? `[${o}]` : o)).join(" · ")}  ([…] = recommended)`);
  if (i.body) for (const l of i.body.split("\n").slice(0, 20)) out.push(`  ${l}`);
  if (i.result) out.push(`  result: ${one(i.result, 400)}`);
  for (const u of i.evidence) out.push(`  evidence: ${u}`);
  if (notes.length) out.push("  —");
  for (const n of notes.slice(-15)) out.push(`  ${n.at.slice(5, 16).replace("T", " ")} ${n.by} [${n.kind}] ${one(n.text, 200)}`);
  return out;
}

export function seatLine(a: CompanyAgent, live: boolean): string {
  const budget = a.budget_month_usd == null ? "" : ` · US$${num(a.budget_month_usd)}/mo`;
  const status = a.status === "active" ? (live ? "live" : "idle") : a.status;
  return `${a.name}${a.title ? ` — ${one(a.title, 80)}` : ""} (${status}, reports to ${a.reports_to}${budget})`;
}

export function objectiveLine(o: CompanyObjective): string {
  return `${o.slug}: ${num(o.current)}/${num(o.target)}${o.unit ? " " + o.unit : ""} (${o.direction}, owner ${o.owner}, ends ${o.period_end}${o.status !== "active" ? `, ${o.status}` : ""}) — ${one(o.title, 80)}`;
}

export function kpiLines(o: CompanyObjective, readings: KpiReading[], weekAgo?: KpiReading): string[] {
  const out = [objectiveLine(o)];
  if (weekAgo && o.current != null) {
    const d = o.current - weekAgo.value;
    out.push(`  vs 7 days ago: ${d >= 0 ? "+" : ""}${num(d)}`);
  }
  for (const r of readings) out.push(`  ${r.at.slice(0, 16).replace("T", " ")} ${num(r.value)} by ${r.by}${r.source ? ` · ${one(r.source, 100)}` : ""}${r.note ? ` · ${one(r.note, 100)}` : ""}`);
  return out;
}

export function logLine(r: CompanyLogRow): string {
  const cost = r.cost_usd != null ? ` · US$${num(r.cost_usd)}` : "";
  return `${r.at.slice(0, 16).replace("T", " ")} ${r.actor} [${r.kind}] ${one(r.summary, 200)}${cost}`;
}

export function proposalLine(p: CompanyProposal): string {
  return `P-${p.n} [${p.kind}] ${p.by}: ${one(p.title, 90)} (${p.status}${p.status === "proposed" ? `, recommend ${p.recommended}` : ""}, ${ago(p.created_at)})${p.summary ? ` — ${one(p.summary, 140)}` : ""}`;
}

export interface SummaryView {
  me: string;
  seat: CompanyAgent | null;
  seats: { seat: CompanyAgent; live: boolean }[];
  objectives: CompanyObjective[];
  toMe: CompanyItem[];
  fromMe: CompanyItem[];
  open: number;
  lastHandoff: CompanyLogRow | null;
  proposals: CompanyProposal[];
  recent: CompanyLogRow[];
}

/** `mc company`: your seat first, then the company. */
export function summaryLines(v: SummaryView): string[] {
  const out: string[] = [];
  out.push(v.seat ? `You: ${v.me} — ${one(v.seat.title || "(no title)", 80)}` : `You: ${v.me}`);
  const mine = v.objectives.filter((o) => o.owner === v.me);
  if (mine.length) {
    out.push("Your objectives:");
    for (const o of mine) out.push("  " + objectiveLine(o));
  }
  out.push(v.toMe.length ? `Requests to you (${v.toMe.length}):` : "Requests to you: none open");
  for (const i of v.toMe.slice(0, 8)) out.push("  " + itemLine(i));
  if (v.toMe.length > 8) out.push(`  +${v.toMe.length - 8} more — mc items`);
  if (v.fromMe.length) {
    out.push(`Requests you sent, still open (${v.fromMe.length}):`);
    for (const i of v.fromMe.slice(0, 5)) out.push("  " + itemLine(i));
  }
  if (v.lastHandoff) out.push(`Your last hand-off (${v.lastHandoff.at.slice(0, 16).replace("T", " ")}): ${one(v.lastHandoff.summary, 400)}`);
  out.push("");
  out.push(`Seats (${v.seats.length}):`);
  for (const s of v.seats) out.push("  " + seatLine(s.seat, s.live));
  const others = v.objectives.filter((o) => o.owner !== v.me && o.status === "active");
  if (others.length) {
    out.push("Objectives:");
    for (const o of others.slice(0, 5)) out.push("  " + objectiveLine(o));
  }
  out.push(`Open requests in the company: ${v.open}`);
  if (v.proposals.length) {
    out.push(`Proposals waiting (${v.proposals.length}):`);
    for (const p of v.proposals.slice(0, 5)) out.push("  " + proposalLine(p));
  }
  if (v.recent.length) {
    out.push("Recent:");
    for (const r of v.recent) out.push("  " + logLine(r));
  }
  return out;
}
