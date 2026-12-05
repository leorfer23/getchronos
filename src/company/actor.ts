/**
 * Who is calling the company API (COMPANY.md → Vocabulary, Actor). Resolved from the credential the
 * caller presented — never from the request body — with the authz helpers every other route uses:
 *
 *   admin token + `x-mc-operator: 1` (no agent header)  → operator     (every workspace)
 *   admin token otherwise, or a Robert credential       → robert       (fleet: every workspace; a project Robert: his)
 *   `x-mc-lead` (leadScope)                             → the Lead's seat (agent_name) or `lead:<id8>`
 *   workspace token + `x-mc-session` of a live Lead's
 *     worker in that workspace                          → its Lead's seat (session_id kept for the trail)
 *   workspace token + any other terminal                → `session:<id8>` (reads, logs, requests; never a target)
 *
 * `x-mc-session` is the same claim every other route reads (mc sends it from MC_SESSION). On the brain
 * it is not a secret: inside ONE workspace a terminal could name another's id. The workspace stays the
 * wall — nothing here lets a claim reach across it.
 */
import type express from "express";
import { CONFIG } from "../config.js";
import { callerScope, fleetScopeOf, leadScope, robertScopeOf, tokenOk } from "../authz.js";
import { forwardedHost } from "../hostlink/brain-link.js";
import { SEAT_NAME_RE, sessions, workspaces } from "../store.js";
import type { Session, Workspace } from "../types.js";

export type ActorKind = "operator" | "robert" | "lead" | "worker" | "session";
export interface CompanyActor {
  /** operator | robert | <seat> | lead:<id8> | session:<id8> */
  actor: string;
  kind: ActorKind;
  /** The one workspace this caller may see; null = every workspace (operator, admin Robert, fleet Robert). */
  ws: string | null;
  /** The terminal behind the call (a Lead's own id, a worker's, a plain terminal's), for traceability. */
  session_id: string | null;
  /** The Lead whose seat this caller acts as, when it is a Lead or one of its workers. */
  lead_id: string | null;
  /** Telegram's read-only Robert: GETs only. */
  readOnly: boolean;
}
export type ActorResult = { ok: true; actor: CompanyActor } | { ok: false; status: number; error: string };

const id8 = (id: string) => id.slice(0, 8);

/** The actor name a live Lead goes by: its seat (agent_name) when it has a seat-shaped one, else `lead:<id8>`. */
export function leadActorName(s: Pick<Session, "id" | "agent_name">): string {
  return s.agent_name && SEAT_NAME_RE.test(s.agent_name) ? s.agent_name : `lead:${id8(s.id)}`;
}

const isLiveLead = (s: Session | undefined, ws: string): s is Session =>
  !!s && s.role === "lead" && s.status === "live" && s.workspace_id === ws;

export function companyActor(req: express.Request): ActorResult {
  const forwarded = forwardedHost(req) !== null;
  const agentHeader = !!(req.get("x-mc-lead") || req.get("x-mc-session") || req.get("x-mc-agent") || req.get("x-mc-workspace-token"));
  const admin = req.get("x-mc-admin");

  // A Lead's own credential first: the narrowest identity the caller presented wins.
  if (req.get("x-mc-lead")) {
    const lead = leadScope(req);
    if (!lead) return { ok: false, status: 401, error: "invalid lead token" };
    const s = sessions.get(lead.leadId)!;
    return { ok: true, actor: { actor: leadActorName(s), kind: "lead", ws: lead.ws, session_id: s.id, lead_id: s.id, readOnly: false } };
  }

  if (!forwarded && tokenOk(admin, CONFIG.adminToken)) {
    if (req.get("x-mc-operator") === "1" && !agentHeader)
      return { ok: true, actor: { actor: "operator", kind: "operator", ws: null, session_id: null, lead_id: null, readOnly: false } };
    return { ok: true, actor: { actor: "robert", kind: "robert", ws: null, session_id: null, lead_id: null, readOnly: false } };
  }
  if (!forwarded) {
    const rb = robertScopeOf(admin);
    if (rb) return { ok: true, actor: { actor: "robert", kind: "robert", ws: rb.ws, session_id: null, lead_id: null, readOnly: rb.role !== "rw" } };
    const fl = fleetScopeOf(admin);
    if (fl) return { ok: true, actor: { actor: "robert", kind: "robert", ws: null, session_id: null, lead_id: null, readOnly: fl.role !== "rw" } };
  }

  const scope = callerScope(req);
  // No token, a wrong one, or the tokenless rollout's "anyone" — the company has no anonymous caller.
  if (!scope || scope.ws === null || !req.get("x-mc-workspace-token")) return { ok: false, status: 401, error: "token required — x-mc-workspace-token (agents), x-mc-lead (Leads) or x-mc-admin" };
  const ws = scope.ws;
  const sid = req.get("x-mc-session");
  if (!sid) return { ok: true, actor: { actor: "session:unknown", kind: "session", ws, session_id: null, lead_id: null, readOnly: false } };
  const s = sessions.get(sid);
  if (!s || s.workspace_id !== ws || s.status !== "live") return { ok: false, status: 403, error: "x-mc-session is not a live terminal of this workspace" };
  if (s.lead_id) {
    const lead = sessions.get(s.lead_id);
    if (isLiveLead(lead, ws))
      return { ok: true, actor: { actor: leadActorName(lead), kind: "worker", ws, session_id: s.id, lead_id: lead.id, readOnly: false } };
  }
  return { ok: true, actor: { actor: `session:${id8(s.id)}`, kind: "session", ws, session_id: s.id, lead_id: null, readOnly: false } };
}

/** Why this actor may not write at all, or null. A terminal must say which one it is (MC_SESSION). */
export function writeRefusal(a: CompanyActor): string | null {
  if (a.readOnly) return "read-only Robert: propose it, the operator confirms";
  if (a.kind === "session" && !a.session_id) return "say which terminal you are — mc sends x-mc-session from MC_SESSION";
  return null;
}

/** `:ws` (id or slug) → the workspace, when this actor may see it. Undefined = 404, whatever the reason. */
export function workspaceFor(a: CompanyActor, ref: string): Workspace | undefined {
  const w = workspaces.get(ref) ?? workspaces.getBySlug(ref);
  if (!w) return undefined;
  if (a.ws !== null && a.ws !== w.id) return undefined;
  return w;
}

/** The live Lead occupying `seat` in `ws`, if any. */
export function liveLeadOf(ws: string, seat: string): Session | undefined {
  if (seat.startsWith("lead:")) {
    const pre = seat.slice(5);
    if (!/^[0-9a-f-]{8}$/i.test(pre)) return undefined;
    return sessions
      .list({ status: "live", workspace_id: ws })
      .find((s) => s.role === "lead" && s.workspace_id === ws && s.id.startsWith(pre) && leadActorName(s) === seat);
  }
  const s = sessions.findByAgentName(seat);
  return isLiveLead(s, ws) ? s : undefined;
}
