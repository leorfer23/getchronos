/**
 * What a Lead is told about the company when it opens or revives (COMPANY.md → What agents are told).
 * Appended to its system prompt by openSession (src/terminal.ts) when the workspace has
 * `company.enabled`. Pure over the store, ≤ BLOCK_MAX characters whatever the data: lists are cut
 * from the least important end first (other objectives, then sent requests, then requests to you),
 * and the pointers line is never cut.
 */
import { SEAT_NAME_RE, OPEN_STATUSES, companyAgents, companyItems, companyLog, companyObjectives, type CompanyItem, type CompanyObjective } from "../store.js";
import type { Session } from "../types.js";

export const BLOCK_MAX = 1800;
const TO_ME_MAX = 8;
const SENT_MAX = 5;
const OTHERS_MAX = 5;

const clip = (t: string | null | undefined, n: number): string => {
  const s = (t ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};

/** The actor name a Lead goes by — its seat (agent_name) when seat-shaped, else `lead:<id8>`. Mirrors actor.ts. */
export function seatOf(s: Pick<Session, "id" | "agent_name">): string {
  return s.agent_name && SEAT_NAME_RE.test(s.agent_name) ? s.agent_name : `lead:${s.id.slice(0, 8)}`;
}

/** Is `seat` an active seat of `ws` (not `lead:<id8>`, not paused or retired)? */
export const holdsSeat = (ws: string, seat: string): boolean => companyAgents.get(ws, seat)?.status === "active";

const num = (v: number | null) => (v == null ? "—" : String(Number.isInteger(v) ? v : +v.toFixed(2)));
const objLine = (o: CompanyObjective) => `${o.slug}: ${num(o.current)}/${num(o.target)}${o.unit ? " " + o.unit : ""} (${o.period_end})`;
const itemLine = (i: CompanyItem, who: string) =>
  `R-${i.n} ${who}: ${clip(i.title, 90)} (${i.status}${i.due_at ? `, due ${i.due_at.slice(0, 10)}` : ""})`;

export const POINTERS =
  "Start every wake with `mc company`. Ask another seat with `mc request <seat> \"…\"` (never by typing into its terminal); " +
  "work what is asked of you with `mc item <n> claim|need|done \"result\"`; `mc kpi set <slug> <value>` when you measure; " +
  "`mc propose` for an adjustment; end every wake with `mc handoff \"…\"`.";

/**
 * The block for `seat` in workspace `ws`. A `lead:<id8>` (no seat row) still gets its requests and
 * the pointers — it can request and be asked while live, it just has no charter, objectives or budget.
 */
export function companyBlock(ws: string, seat: string): string {
  const row = companyAgents.get(ws, seat);
  const head: string[] = ["## Your seat in the company"];
  if (row) {
    head.push(`You hold the seat ${row.name}${row.title ? ` — ${clip(row.title, 80)}` : ""}.${row.charter ? " " + clip(row.charter, 300) : ""}`);
  } else {
    head.push(`You act as ${seat} in this workspace's company (no seat: no charter, objectives or budget).`);
  }

  const active = companyObjectives.list(ws, { status: "active" });
  const mine = active.filter((o) => o.owner === seat);
  const others = active.filter((o) => o.owner !== seat);
  const toMe = companyItems.list(ws, { to: seat, status: OPEN_STATUSES, limit: 200 }).reverse();
  const sent = companyItems.list(ws, { from: seat, status: OPEN_STATUSES, limit: 200 }).reverse();
  const last = row ? companyLog.lastHandoff(ws, seat) : undefined;

  // Each list: a title line, its lines, and a "+N more" tail recomputed as lines are cut.
  type List = { title: string; lines: string[]; total: number; cap: number; more: (n: number) => string };
  const lists: List[] = [
    { title: "Objectives you own:", lines: mine.map(objLine), total: mine.length, cap: 8, more: (n) => `+${n} more (mc kpi)` },
    { title: "Open requests to you (oldest first):", lines: toMe.map((i) => itemLine(i, `from ${i.from_actor}`)), total: toMe.length, cap: TO_ME_MAX, more: (n) => `+${n} more (mc items --mine)` },
    { title: "Requests you sent, still open:", lines: sent.map((i) => itemLine(i, `to ${i.to_actor}`)), total: sent.length, cap: SENT_MAX, more: (n) => `+${n} more (mc items --sent)` },
    { title: "Other objectives:", lines: others.map((o) => `${objLine(o)} — ${o.owner}`), total: others.length, cap: OTHERS_MAX, more: (n) => `+${n} more (mc company)` },
  ];
  for (const l of lists) l.lines = l.lines.slice(0, l.cap);
  const handoff = last ? `Your seat's last hand-off (${last.at.slice(0, 10)}): ${clip(last.summary, 400)}` : "";

  const render = (): string => {
    const out = [...head];
    for (const l of lists) {
      if (!l.total) continue;
      out.push(l.title, ...l.lines.map((x) => "- " + x));
      if (l.total > l.lines.length) out.push("- " + l.more(l.total - l.lines.length));
    }
    if (handoff) out.push(handoff);
    out.push(POINTERS);
    return out.join("\n");
  };

  // Cut from the least important end until it fits: other objectives, sent, to-you, then owned.
  const order = [lists[3], lists[2], lists[1], lists[0]];
  let text = render();
  for (const l of order) {
    while (text.length > BLOCK_MAX && l.lines.length) {
      l.lines.pop();
      text = render();
    }
  }
  if (text.length > BLOCK_MAX) {
    // Only the head and the hand-off are left to give; keep the pointers whole.
    const tail = "\n" + POINTERS;
    text = text.slice(0, BLOCK_MAX - tail.length - 1).trimEnd() + "…" + tail;
  }
  return text;
}

/** For openSession: the block for this Lead, or "" (not a Lead, no workspace, company off, or a store error). */
export function companyBlockFor(row: Pick<Session, "id" | "role" | "workspace_id" | "agent_name">, enabled: boolean): string {
  if (row.role !== "lead" || !row.workspace_id || !enabled) return "";
  try {
    return companyBlock(row.workspace_id, seatOf(row));
  } catch (e) {
    console.error("[company] prompt block", e);
    return "";
  }
}
