/**
 * The company digest (COMPANY.md → Visibility): deterministic, no model. `GET /company/:ws/digest?days=1|7`
 * and the scheduler tick that posts it to Robert's outbox at 08:00 local (the 7-day one on Mondays).
 *
 * Order: "Para vos" first (the operator's entries for this workspace, src/company/for-operator.ts), then
 * KPI deltas, requests opened / closed / stale (working > 48 h, input_required > 24 h), hand-offs per
 * seat, learnings, proposals waiting, spend per seat vs budget. Capped in characters.
 */
import { db, companyItems, companyLog, companyObjectives, companyProposals, kv, workspaces, type CompanyItem, type CompanyObjective, type CompanyProposal } from "../store.js";
import type { Workspace } from "../types.js";
import { bus } from "../bus.js";
import { settingOn } from "../settings.js";
import { sayUnprompted } from "../robert-outbox.js";
import { ageOf, entryLine, forOperator, type Entry } from "./for-operator.js";
import { approverFor } from "./ops.js";
import { spendLine, spendReport, type SpendRow } from "./spend.js";

export const DIGEST_HOUR = 8;
export const DIGEST_MAX_CHARS = 3800;
const STALE_WORKING_MS = 48 * 3600_000;
const STALE_INPUT_MS = 24 * 3600_000;
const LIST_CAP = 8;

const pad = (n: number) => String(n).padStart(2, "0");
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localStamp = (d: Date) => `${localDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const num = (v: number | null | undefined) => (v == null ? "—" : String(Math.round(v * 100) / 100));
const one = (s: unknown, cap: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > cap ? t.slice(0, cap - 1) + "…" : t;
};

export interface KpiDelta { slug: string; owner: string; current: number | null; target: number; unit: string; was: number | null; delta: number | null }
export interface Digest {
  workspace: string;
  days: number;
  since: string;
  until: string;
  para_vos: Entry[];
  kpis: KpiDelta[];
  requests: { opened: number; closed: { done: number; failed: number; cancelled: number }; stale: CompanyItem[] };
  handoffs: { actor: string; count: number }[];
  learnings: { total: number; recent: { actor: string; summary: string }[] };
  proposals: CompanyProposal[];
  spend: SpendRow[];
  lines: string[];
  text: string;
}

function kpiDelta(o: CompanyObjective, sinceIso: string): KpiDelta {
  const base = companyObjectives.readingAtOrBefore(o.id, sinceIso);
  const was = base?.value ?? null;
  return { slug: o.slug, owner: o.owner, current: o.current, target: o.target, unit: o.unit, was, delta: o.current != null && was != null ? Math.round((o.current - was) * 100) / 100 : null };
}

export function buildDigest(w: Workspace, days: number, now = new Date(), paraVos?: Entry[]): Digest {
  const d = days === 7 ? 7 : 1;
  const since = new Date(now.getTime() - d * 86_400_000);
  const sinceIso = since.toISOString();
  const nowMs = now.getTime();

  const para = (paraVos ?? forOperator(now).items).filter((e) => e.workspace_id === w.id);
  const kpis = companyObjectives.list(w.id, { status: "active" }).map((o) => kpiDelta(o, sinceIso));
  const opened = (db.prepare("SELECT COUNT(*) AS c FROM company_items WHERE workspace_id = ? AND created_at >= ?").get(w.id, sinceIso) as { c: number }).c;
  const closed = { done: 0, failed: 0, cancelled: 0 };
  for (const r of db.prepare("SELECT status, COUNT(*) AS c FROM company_items WHERE workspace_id = ? AND closed_at >= ? GROUP BY status").all(w.id, sinceIso) as { status: string; c: number }[])
    if (r.status in closed) closed[r.status as keyof typeof closed] = r.c;
  const stale = companyItems
    .list(w.id, { status: ["working", "input_required"], limit: 200 })
    .filter((i) => nowMs - Date.parse(i.updated_at) > (i.status === "working" ? STALE_WORKING_MS : STALE_INPUT_MS))
    .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.n - b.n);
  const handoffs = db
    .prepare("SELECT actor, COUNT(*) AS count FROM company_log WHERE workspace_id = ? AND kind = 'handoff' AND at >= ? GROUP BY actor ORDER BY count DESC, actor")
    .all(w.id, sinceIso) as { actor: string; count: number }[];
  const learnTotal = (db.prepare("SELECT COUNT(*) AS c FROM company_log WHERE workspace_id = ? AND kind = 'learning' AND at >= ?").get(w.id, sinceIso) as { c: number }).c;
  const learnRecent = db
    .prepare("SELECT actor, summary FROM company_log WHERE workspace_id = ? AND kind = 'learning' AND at >= ? ORDER BY id DESC LIMIT 5")
    .all(w.id, sinceIso) as { actor: string; summary: string }[];
  const proposals = companyProposals.list(w.id, { status: "proposed", limit: 50 });
  const spend = spendReport(w.id, now);

  const L: string[] = [];
  L.push(`🏢 ${w.slug} — company ${d === 7 ? "week" : "day"} (${localStamp(since)} → ${localStamp(now)})`);
  L.push(`Para vos (${para.length}):`);
  if (para.length) for (const e of para.slice(0, LIST_CAP)) L.push(`  · ${entryLine(e).replace(`${e.workspace} · `, "")}`);
  else L.push("  · nada para vos");
  if (para.length > LIST_CAP) L.push(`  · +${para.length - LIST_CAP} more`);

  L.push("KPIs:");
  if (!kpis.length) L.push("  · no active objectives");
  for (const k of kpis) {
    const delta = k.delta == null ? (k.current == null ? "no reading yet" : "no earlier reading") : `${k.delta >= 0 ? "+" : ""}${num(k.delta)} vs ${d === 7 ? "7 days" : "1 day"} ago`;
    L.push(`  · ${k.slug}: ${num(k.current)}/${num(k.target)}${k.unit ? " " + k.unit : ""} (${delta}) · ${k.owner}`);
  }

  L.push(`Requests: ${opened} opened · ${closed.done + closed.failed + closed.cancelled} closed (${closed.done} done, ${closed.failed} failed, ${closed.cancelled} cancelled) · ${stale.length} stale`);
  for (const i of stale.slice(0, LIST_CAP)) L.push(`  · R-${i.n} ${i.from_actor} → ${i.to_actor}: ${one(i.title, 80)} (${i.status} ${ageOf(i.updated_at, nowMs)})`);
  if (stale.length > LIST_CAP) L.push(`  · +${stale.length - LIST_CAP} more stale`);

  L.push(`Hand-offs: ${handoffs.length ? handoffs.map((h) => `${h.actor} ${h.count}`).join(" · ") : "none"}`);
  L.push(`Learnings: ${learnTotal}`);
  for (const l of learnRecent) L.push(`  · ${l.actor}: ${one(l.summary, 140)}`);

  L.push(`Proposals waiting: ${proposals.length}`);
  for (const p of proposals.slice(0, LIST_CAP)) L.push(`  · P-${p.n} [${p.kind}] by ${p.by} → ${approverFor(p.kind, w.id)}: ${one(p.summary || p.title, 120)}`);

  L.push(`Spend ${spend.month} (resets ${spend.resets}): US$${num(spend.total_usd)}`);
  if (!spend.seats.length) L.push("  · no seats");
  for (const r of spend.seats) L.push(`  · ${spendLine(r)}`);

  let text = L.join("\n");
  if (text.length > DIGEST_MAX_CHARS) text = text.slice(0, DIGEST_MAX_CHARS - 1) + "…";
  return {
    workspace: w.slug, days: d, since: sinceIso, until: now.toISOString(), para_vos: para, kpis,
    requests: { opened, closed, stale }, handoffs, learnings: { total: learnTotal, recent: learnRecent }, proposals, spend: spend.seats, lines: L, text,
  };
}

export const digestKvKey = (wsId: string) => `company.digest.${wsId}`;

export type DigestTickDeps = { say?: typeof sayUnprompted; list?: () => Workspace[]; enabled?: (wsId: string) => boolean };

/**
 * Monitor tick: once per local day, from 08:00 on (caught up later in the day after sleep), for every
 * workspace with `company.enabled`: the 1-day digest, or the 7-day one on Mondays. Posted with
 * `sayUnprompted` and written as one `system` log row. The day marker is durable (kv) and set before
 * the work, so a digest that throws is not retried every tick and a restart never posts twice.
 */
export function maybeCompanyDigest(now = new Date(), deps: DigestTickDeps = {}): string[] {
  if (now.getHours() < DIGEST_HOUR) return [];
  const day = localDay(now);
  const posted: string[] = [];
  const enabled = deps.enabled ?? ((id: string) => settingOn("company.enabled", id));
  for (const w of (deps.list ?? (() => workspaces.list()))()) {
    if (!enabled(w.id)) continue;
    const last = kv.get(digestKvKey(w.id));
    if (last && last >= day) continue;
    kv.set(digestKvKey(w.id), day);
    try {
      const days = now.getDay() === 1 ? 7 : 1;
      const dg = buildDigest(w, days, now);
      (deps.say ?? sayUnprompted)({ source: "company", body: dg.text, ws: w.id, episode: `company-digest:${day}` }, now.getTime());
      const body: Record<string, unknown> = { digest: day, days, lines: dg.lines.slice(0, 80) };
      while (Buffer.byteLength(JSON.stringify(body)) > 8000 && (body.lines as string[]).length) (body.lines as string[]).pop();
      const row = companyLog.add({ workspace_id: w.id, actor: "robert", kind: "system", summary: `${days === 7 ? "weekly" : "daily"} digest ${day}: ${dg.para_vos.length} para vos · ${dg.requests.opened} requests opened · ${dg.requests.stale.length} stale · ${dg.proposals.length} proposals waiting`, body });
      bus.publish({ topic: "company.log", workspace_id: w.id, log_id: row.id, kind: "system", actor: "robert" });
      posted.push(w.id);
    } catch (e) {
      console.error(`[company] digest ${w.slug}:`, e);
    }
  }
  return posted;
}
