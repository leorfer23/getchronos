/**
 * Delivery (COMPANY.md → Delivery): who hears about a request transition, and how. Plain code, no
 * model call, and never able to undo the transition that caused it — `deliverCompanyEvent` swallows
 * and logs whatever goes wrong, because the item, its note and its log row are already written.
 *
 *   target seat with a live Lead   → one `lead_events` row, kind `request`, then notifyLead
 *                                    (pulled by `mc lead wait`, or one debounced digest)
 *   requester seat with a live Lead → kind `request_update` on need/done/failed/forwarded/answered
 *   target seat, no live Lead      → nothing; the backlog digest fires when a Lead takes the seat
 *   target `robert`                → a `company:` wake on his queue (drained in his normal turn)
 *   target `operator`              → a workspace inbox row (source/kind `company`); never a phone push
 *
 * `session_id` on a company row is the receiving Lead's OWN id: a Lead never types into itself, so
 * `ackForWorker` (the Lead steering a worker) can never clear it. A `request` row is acked when the
 * target acts on the item (claim, need, done, fail, forward, a note) or the item leaves it/closes; a
 * `request_update` row when the requester acts on the item or a newer update replaces it.
 * These kinds are NOT drive kinds: an unreachable Lead keeps them unseen, they are never escalated.
 *
 * Off unless the workspace has `company.enabled` — the engine's one switch (prompt block, delivery,
 * digests).
 */
import { db, companyAgents, companyItems, companyObjectives, leadEvents, workspaces, OPEN_STATUSES, type CompanyItem, type LeadEvent } from "../store.js";
import type { Session } from "../types.js";
import { settingOn } from "../settings.js";
import { notifyLead } from "../robert-drive.js";
import { enqueueWake, COMPANY_KEY } from "../wake-queue.js";
import { addInboxItem } from "../inbox.js";
import { liveLeadOf, leadActorName, type CompanyActor } from "./actor.js";

export const COMPANY_KINDS: ReadonlySet<string> = new Set(["request", "request_update"]);
/** What a requester hears about. `answered` = the target (the operator, by a pick) answered its own item. */
const UPDATE_VERBS = new Set(["need", "done", "fail", "forward"]);
const BACKLOG_MAX = 12;

export const companyOn = (ws: string | null | undefined): boolean => !!ws && settingOn("company.enabled", ws);

const clip = (t: string | null | undefined, n: number): string => {
  const s = (t ?? "").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};
const closed = (s: string) => !(OPEN_STATUSES as readonly string[]).includes(s);

/** The payload of a `request` row (one item) — what `leadEventLines` and `digestText` render. */
export interface RequestPayload {
  item_id: number;
  item_n: number;
  from: string;
  title: string;
  body: string;
  objective: string | null;
  due: string | null;
  status: string;
  /** create | forward | reopen | answer | note — why it is (back) on your plate. */
  verb: string;
  by: string;
  note: string | null;
}
/** The payload of a backlog `request` row: every open item waiting for this seat when its Lead opened. */
export interface BacklogPayload {
  item_id: null;
  seat: string;
  backlog: { item_id: number; item_n: number; from: string; title: string; status: string; due: string | null }[];
  more: number;
}
/** The payload of a `request_update` row. */
export interface UpdatePayload {
  item_id: number;
  item_n: number;
  to: string;
  title: string;
  /** need | done | fail | forward | answer */
  verb: string;
  status: string;
  by: string;
  text: string | null;
  evidence: string[];
}

function lastNote(itemId: number): string | null {
  const r = db.prepare("SELECT text FROM company_item_notes WHERE item_id = ? ORDER BY id DESC LIMIT 1").get(itemId) as { text: string } | undefined;
  return r?.text ?? null;
}

/** Ack every unacked row of `kind` about this item (optionally only one Lead's). Also marks them seen. */
function ackItem(kind: "request" | "request_update", itemId: number, leadId?: string): number {
  const ts = new Date().toISOString();
  const lead = leadId ? " AND lead_id = ?" : "";
  return db
    .prepare(
      "UPDATE lead_events SET acked_at = COALESCE(acked_at, ?), seen_at = COALESCE(seen_at, ?) " +
        `WHERE kind = ? AND acked_at IS NULL AND json_extract(payload, '$.item_id') = ?${lead}`,
    )
    .run(ts, ts, kind, itemId, ...(leadId ? [leadId] : [])).changes;
}

/**
 * A backlog row is acked once none of the items it listed is still waiting (`submitted`) for that
 * seat — every one claimed, closed or moved on.
 */
function ackSettledBacklogs(ws: string): void {
  const rows = db
    .prepare("SELECT * FROM lead_events WHERE kind = 'request' AND acked_at IS NULL AND json_extract(payload, '$.backlog') IS NOT NULL")
    .all() as LeadEvent[];
  const ts = new Date().toISOString();
  for (const r of rows) {
    let p: BacklogPayload;
    try { p = JSON.parse(r.payload ?? "null"); } catch { continue; }
    if (!p?.backlog) continue;
    const waiting = p.backlog.some((b) => {
      const it = companyItems.byId(b.item_id);
      return !!it && it.workspace_id === ws && it.to_actor === p.seat && it.status === "submitted";
    });
    if (waiting) continue;
    // Only rows about THIS workspace: a backlog's items all live in one workspace.
    const first = companyItems.byId(p.backlog[0]?.item_id ?? -1);
    if (first && first.workspace_id !== ws) continue;
    db.prepare("UPDATE lead_events SET acked_at = COALESCE(acked_at, ?), seen_at = COALESCE(seen_at, ?) WHERE id = ?").run(ts, ts, r.id);
  }
}

/** Resolve the operator's inbox row(s) for this item: it left him, closed, or he answered it. */
function resolveOperatorRow(item: CompanyItem, why: string): void {
  db.prepare(
    "UPDATE inbox_items SET state = 'resolved', resolved_reason = ?, updated_at = ? " +
      "WHERE workspace_id = ? AND source = 'company' AND ref = ? AND state IN ('new','snoozed')",
  ).run(why.slice(0, 300), new Date().toISOString(), item.workspace_id, `R-${item.n}`);
}

function requestPayload(item: CompanyItem, verb: string, a: CompanyActor): RequestPayload {
  const o = item.objective_id ? companyObjectives.byId(item.objective_id) : undefined;
  return {
    item_id: item.id, item_n: item.n, from: item.from_actor, title: item.title, body: clip(item.body, 1200),
    objective: o?.slug ?? null, due: item.due_at, status: item.status, verb, by: a.actor,
    note: verb === "create" ? null : clip(lastNote(item.id), 600) || null,
  };
}

/** A `request` to the target: its live Lead, Robert's queue, or the operator's inbox. */
function toTarget(item: CompanyItem, verb: string, a: CompanyActor): void {
  const ws = item.workspace_id;
  const to = item.to_actor;
  const p = requestPayload(item, verb, a);
  if (to === "robert") return wakeRobert(item, p);
  if (to === "operator") return fileForOperator(item, p);
  const lead = liveLeadOf(ws, to);
  if (!lead) return; // the item waits; the backlog digest fires when a Lead takes the seat
  ackItem("request", item.id, lead.id);
  leadEvents.add({ lead_id: lead.id, session_id: lead.id, kind: "request", key: null, payload: p });
  notifyLead(lead.id);
}

function wakeRobert(item: CompanyItem, p: RequestPayload): void {
  if (!settingOn("robert.enabled", item.workspace_id)) return;
  const wsName = workspaces.get(item.workspace_id)?.name ?? "?";
  const why =
    p.verb === "create" ? "" : p.verb === "forward" ? ` (forwarded by ${p.by}${p.note ? `: ${clip(p.note, 200)}` : ""})` : ` (${p.verb} by ${p.by}${p.note ? `: ${clip(p.note, 200)}` : ""})`;
  const say =
    `COMPANY REQUEST · ${wsName} — R-${item.n} from ${item.from_actor} to you${why}: "${clip(item.title, 160)}".` +
    (p.body ? ` ${clip(p.body, 600)}` : "") +
    (p.objective ? ` Objective: ${p.objective}.` : "") +
    (p.due ? ` Due ${p.due}.` : "") +
    ` It is yours alone: claim it (\`mc item ${item.n} claim\`) and do it, forward it to the seat that should (\`mc item ${item.n} forward <seat> "why"\`),` +
    ` or close it with a result (\`mc item ${item.n} done "…"\` / \`fail "why"\`).`;
  enqueueWake({
    topic: "company.request",
    key: `${COMPANY_KEY}${item.workspace_id}:R-${item.n}:${item.hops}:${item.reopens}:${p.verb}:${item.updated_at}`,
    subject: null,
    workspace_id: item.workspace_id,
    payload: { say, kind: "company", item_id: item.id, item_n: item.n },
  });
}

function fileForOperator(item: CompanyItem, p: RequestPayload): void {
  const opts = item.options.length ? `Options: ${item.options.map((o) => (o === item.recommended ? `${o} (recommended)` : o)).join(" · ")}` : "";
  addInboxItem({
    workspace_id: item.workspace_id,
    source: "company",
    kind: "company",
    external_key: `company:R-${item.n}:${item.hops}:${item.reopens}:${p.verb}:${item.updated_at}`,
    ref: `R-${item.n}`,
    title: `R-${item.n} from ${item.from_actor}: ${item.ask || item.title}`,
    why: item.recommended ? `I'd pick: ${item.recommended}` : p.verb === "forward" && p.note ? `forwarded by ${p.by}: ${p.note}` : null,
    body: [opts, item.body].filter(Boolean).join("\n\n") || null,
    actor: item.from_actor,
  });
}

/** A `request_update` to the requester's live Lead. Robert and the operator read theirs elsewhere. */
function toRequester(item: CompanyItem, verb: string, a: CompanyActor): void {
  const from = item.from_actor;
  if (from === "robert" || from === "operator" || from.startsWith("session:")) return;
  const lead = liveLeadOf(item.workspace_id, from);
  if (!lead) return;
  const text = verb === "done" || verb === "fail" ? item.result : lastNote(item.id);
  const p: UpdatePayload = {
    item_id: item.id, item_n: item.n, to: item.to_actor, title: item.title, verb, status: item.status, by: a.actor,
    text: clip(text, 1200) || null, evidence: verb === "done" ? item.evidence : [],
  };
  ackItem("request_update", item.id, lead.id); // the newest update supersedes the older ones
  leadEvents.add({ lead_id: lead.id, session_id: lead.id, kind: "request_update", key: null, payload: p });
  notifyLead(lead.id);
}

function deliver(item: CompanyItem, verb: string, a: CompanyActor, prev?: CompanyItem): void {
  if (!companyOn(item.workspace_id)) return;
  if (verb === "create" || !prev) return toTarget(item, "create", a);

  const moved = item.to_actor !== prev.to_actor;
  // The requester's answer (or the operator's on its behalf) on an input_required item hands it back.
  const handedBack = prev.status === "input_required" && item.status === "working" && a.actor !== prev.to_actor;
  const reopened = verb === "reopen";
  const targetActed = a.actor === prev.to_actor;

  // 1. What the target was told about this item is settled once it acts, the item closes or moves on.
  if (targetActed || moved || closed(item.status) || handedBack || reopened) {
    ackItem("request", item.id);
    ackSettledBacklogs(item.workspace_id);
    if (prev.to_actor === "operator" && (targetActed || moved || closed(item.status)))
      resolveOperatorRow(item, targetActed ? "answered in Company" : moved ? `forwarded to ${item.to_actor}` : `request ${item.status}`);
  }
  // 2. The requester acting on its own item has read its updates.
  if (a.actor === item.from_actor) ackItem("request_update", item.id);

  // 3. Back (or newly) on the target's plate.
  if (moved) toTarget(item, "forward", a);
  else if (reopened) toTarget(item, "reopen", a);
  else if (handedBack) toTarget(item, verb === "note" ? "note" : "answer", a);

  // 4. The requester hears what became of its request.
  if (a.actor !== item.from_actor && (UPDATE_VERBS.has(verb) || (verb === "answer" && targetActed))) toRequester(item, verb, a);
}

/**
 * Called by the lifecycle (src/company/items.ts) after every committed transition, creation included.
 * `prev` is the item as it was before the transition. Never throws.
 */
export function deliverCompanyEvent(item: CompanyItem, verb: string, a: CompanyActor, prev?: CompanyItem): void {
  try {
    deliver(item, verb, a, prev);
  } catch (e) {
    console.error(`[company] delivery of R-${item.n} ${verb} failed:`, e);
  }
}

/**
 * A Lead just opened or revived holding a seat: ONE `request` row listing every open request waiting
 * for that seat (not one per item), then notifyLead. Only for an active seat, only with
 * `company.enabled`, and not twice while an earlier backlog row for this Lead is still unseen.
 * Returns the row, or null when there was nothing to say.
 */
export function deliverBacklog(lead: Pick<Session, "id" | "role" | "status" | "workspace_id" | "agent_name">): LeadEvent | null {
  try {
    const ws = lead.workspace_id;
    if (!ws || lead.role !== "lead" || lead.status !== "live" || !companyOn(ws)) return null;
    const seat = leadActorName(lead);
    const row = companyAgents.get(ws, seat);
    if (!row || row.status !== "active") return null;
    const open = companyItems.list(ws, { to: seat, status: OPEN_STATUSES, limit: 200 });
    if (!open.length) return null;
    const dup = db
      .prepare("SELECT 1 FROM lead_events WHERE lead_id = ? AND kind = 'request' AND seen_at IS NULL AND json_extract(payload, '$.backlog') IS NOT NULL LIMIT 1")
      .get(lead.id);
    if (dup) return null;
    const oldestFirst = [...open].reverse();
    const p: BacklogPayload = {
      item_id: null,
      seat,
      backlog: oldestFirst.slice(0, BACKLOG_MAX).map((i) => ({ item_id: i.id, item_n: i.n, from: i.from_actor, title: clip(i.title, 120), status: i.status, due: i.due_at })),
      more: Math.max(0, open.length - BACKLOG_MAX),
    };
    const { row: ev } = leadEvents.add({ lead_id: lead.id, session_id: lead.id, kind: "request", key: null, payload: p });
    notifyLead(lead.id);
    return ev;
  } catch (e) {
    console.error("[company] backlog delivery failed:", e);
    return null;
  }
}
