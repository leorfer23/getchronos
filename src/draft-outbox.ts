/**
 * The draft outbox (LEDGER.md → Executing → Sending). Agents never send (no-send.ts): they leave drafts.
 * Every draft an agent leaves is kept here — where it goes and its words, verbatim — so the operator
 * reads it, edits it and sends it from Chronos instead of opening Slack:
 *
 *   an agent's draft tool call ─ the terminal's PostToolUse hook, or a headless run's stream at its end
 *      └─ keepDraft(): one row (store/drafts.ts). The row is now the holder of the words: Slack's API
 *         cannot read back a draft a person left, so what the operator is shown, and approves, is the row.
 *   his hand ─ POST /api/outbox/:id/send {target_hash} (ledger-routes.ts operatorHand: the admin token
 *              itself, from this Mac, no agent header, x-mc-operator: 1)
 *      └─ sendApproved(): the yes names the hash of destination + thread + words he was shown, still
 *         current → ONE approval, single use, expiring in minutes → claimed once → the row re-read and
 *         re-hashed → the row taken for sending once → one process on the draft's own workspace's profile
 *         (draft-sender.ts), whose gate lets through that exact call and nothing else → logged in
 *         executor_log → the row says sent, or failed with the reason. Nothing is retried.
 *
 * Nothing else creates or consumes an approval: no route takes an approval id, and sendApproved has one
 * caller, the send route. Both executor switches must be on (`executor.enabled`, `executor.send_draft` —
 * off by default); off, nothing is spawned and the draft stays where it is.
 *
 * The wall: a draft belongs to one workspace. It is listed only to that workspace's token (the operator
 * sees all), and it is sent only through that workspace's own profile and Slack login — a workspace whose
 * profile is shared, or whose Slack is off, sends nothing (slack-wall.ts).
 */
import { bus } from "./bus.js";
import { howOf, surfaceOf } from "./approval-how.js";
import { settleDeliverable } from "./ledger.js";
import { FINAL_DELIVERABLE } from "./ledger-model.js";
import { outboxHash, SLACK_DEST_ID, SLACK_TS, slackDestId } from "./draft-outbox-model.js";
import { sendSlackViaProfile, slackSendUnavailable, type SendGate, type SendOutcome, type SlackMessage } from "./draft-sender.js";
import { setting, settingOn } from "./settings.js";
import { inbox, workspaces } from "./store.js";
import { drafts, type DraftRow, type OutboxApproval } from "./store/drafts.js";
import { executorStore, type ApprovalHow } from "./store/executor.js";
import { requests } from "./store/requests.js";
import type { Workspace } from "./types.js";

const iso = (ms: number) => new Date(ms).toISOString();

// ───────────────────────────── keeping ─────────────────────────────

export type DraftSource = {
  workspace_id: string | null;
  session_id?: string | null;
  run_id?: string | null;
  /** Where it came from, in words: the terminal's goal, "job <name>". */
  origin?: string | null;
  label?: string | null;
  tool?: string | null;
  kind: "slack" | "email";
  channel?: string | null;
  channel_id?: string | null;
  thread_ts?: string | null;
  to?: string | null;
  subject?: string | null;
  text: string | null;
};

const destKey = (d: { kind: string; channel_id: string | null; channel: string | null; to_addr: string | null; thread_ts: string | null }) =>
  `${d.kind === "email" ? (d.to_addr ?? "").toLowerCase() : (d.channel_id ?? d.channel ?? "").toLowerCase()}|${d.thread_ts ?? ""}`;

/**
 * Keep one draft an agent left. A draft with no words is not kept (there is nothing to send). The
 * same source drafting again to the same place replaces its earlier, still-open draft — under a NEW id
 * and so a new hash: nothing said about the old words covers these. Never throws (the draft notice and
 * the agent's hook must not die on it).
 */
export function keepDraft(src: DraftSource, nowMs = Date.now()): DraftRow | null {
  try {
    if (typeof src.text !== "string" || !src.text.length) return null;
    const str = (v: unknown, n: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : null);
    const channel_id = src.kind === "slack" ? slackDestId({ channel_id: src.channel_id, channel: src.channel }) : null;
    const next = {
      workspace_id: src.workspace_id ?? null, session_id: src.session_id ?? null, run_id: src.run_id ?? null, kind: src.kind,
      channel: src.kind === "slack" ? str(src.channel, 200) ?? channel_id : null, channel_id,
      thread_ts: src.kind === "slack" ? str(src.thread_ts, 40) : null,
      to_addr: src.kind === "email" ? str(src.to, 400) : null, subject: src.kind === "email" ? str(src.subject, 400) : null,
      text: src.text, label: str(src.label, 400), origin: str(src.origin, 200), tool: str(src.tool, 200),
    };
    const at = iso(nowMs);
    for (const old of drafts.actionableFrom({ session_id: next.session_id, run_id: next.run_id, kind: next.kind })) {
      if (destKey(old) === destKey(next)) drafts.discard(old.id, "replaced by a newer draft from the same terminal", at);
    }
    const row = drafts.create(next, at);
    drafts.prune();
    publish(row);
    return row;
  } catch (e) {
    console.warn("[outbox] draft not kept:", (e as Error)?.message ?? e);
    return null;
  }
}

// ───────────────────────────── reading ─────────────────────────────

/** The words that would go out: his edit, else the agent's. */
export const currentText = (d: DraftRow): string => d.edited_text ?? d.text;

/** What a send of this draft is bound to, now. Changes with every edit. */
export function hashOf(d: DraftRow): string {
  return outboxHash({
    kind: d.kind, dest: d.kind === "email" ? d.to_addr ?? "" : d.channel_id ?? d.channel ?? "",
    thread_ts: d.thread_ts, subject: d.subject, text: currentText(d),
  });
}

/** Why this draft cannot be sent from here whatever the switches say, or null. */
export function unsendable(d: DraftRow): string | null {
  if (d.kind !== "slack") return "email drafts are not sent from Chronos yet — send it from Gmail";
  if (!d.workspace_id) return "this draft has no project, so there is no Slack login to send it with — send it from Slack";
  if (!d.channel_id || !SLACK_DEST_ID.test(d.channel_id)) return "the agent named the conversation, not its Slack id, so Chronos cannot tell exactly where it would land — send it from Slack";
  if (d.thread_ts && !SLACK_TS.test(d.thread_ts)) return "the thread it replies in is not a Slack message ts — send it from Slack";
  if (!currentText(d).trim()) return "it has no words";
  return null;
}

/**
 * What the draft answers, in words — agents draft to a Slack id, which says nothing to a person. Read
 * from the draft's own workspace's inbox only (store/inbox.ts hintFor); null when nothing there names it.
 * A hint is for reading: the send goes to the id, and the hash covers the id.
 */
export function hintOf(d: DraftRow): { title: string; actor: string | null; kind: string; url: string | null } | null {
  if (d.kind !== "slack" || !d.workspace_id) return null;
  try {
    const row = inbox.hintFor(d.workspace_id, { session_id: d.session_id, channel_id: d.channel_id, thread_ts: d.thread_ts });
    return row ? { title: row.title, actor: row.actor, kind: row.kind, url: row.url } : null;
  } catch {
    return null;
  }
}

export type OutboxView = ReturnType<typeof viewOf>;
/** `seen`: a list passes one map so each workspace's Slack is checked once, not once per draft. */
export function viewOf(d: DraftRow, seen?: Map<string, string | null>) {
  const ws = d.workspace_id ? workspaces.get(d.workspace_id) : undefined;
  const cannot = (w: Workspace): string | null => {
    if (!seen) return sender.unavailable(w);
    if (!seen.has(w.id)) seen.set(w.id, sender.unavailable(w));
    return seen.get(w.id) ?? null;
  };
  const why = unsendable(d) ?? (ws ? cannot(ws) : "its project is gone");
  return {
    id: d.id,
    state: d.state,
    kind: d.kind,
    workspace: ws ? { id: ws.id, slug: ws.slug, name: ws.name } : null,
    session_id: d.session_id,
    run_id: d.run_id,
    /** Where it came from: the terminal's goal, or the job's name. */
    origin: d.origin,
    label: d.label,
    destination: { channel: d.channel, channel_id: d.channel_id, thread_ts: d.thread_ts, to: d.to_addr, subject: d.subject, hint: hintOf(d) },
    text: currentText(d),
    original_text: d.text,
    edited: d.edited_text != null,
    /** Send this back as `target_hash` with the yes. */
    hash: hashOf(d),
    sendable: !why,
    unsendable_why: why,
    sent: d.state === "sent" ? { ts: d.sent_ts, permalink: d.sent_permalink, at: d.sent_at } : null,
    error: d.error,
    /** A send was let through and never confirmed: look in Slack before sending it again. */
    maybe_sent: d.maybe_sent === 1,
    created_at: d.created_at,
    updated_at: d.updated_at,
  };
}

/** Are sends switched on (for a workspace)? Both executor switches, read at the moment it matters. */
export function sendingStatus(wsId?: string | null): { enabled: boolean; why: string | null } {
  if (!settingOn("executor.enabled")) return { enabled: false, why: "the executor is off (⚙ Settings → Executor → Carry out my yes)" };
  if (!settingOn("executor.send_draft", wsId ?? null)) return { enabled: false, why: "sending drafts is off (⚙ Settings → Executor → …send a draft)" };
  return { enabled: true, why: null };
}

function publish(d: DraftRow): void {
  bus.publish({ topic: "outbox.updated", draft_id: d.id, workspace_id: d.workspace_id, state: d.state });
}

// ───────────────────────────── the operator's edits (the routes checked his hand) ─────────────────────────────

export type Refusal = { ok: false; status: number; code: string; error: string; draft?: OutboxView; target_hash?: string };

export function editDraft(id: string, text: string): { ok: true; draft: OutboxView } | Refusal {
  const d = drafts.get(id);
  if (!d) return { ok: false, status: 404, code: "not_found", error: "not found" };
  if (!text.trim()) return { ok: false, status: 400, code: "empty", error: "a draft needs words — discard it instead" };
  // His words equal to the agent's are no edit: the draft is the agent's again.
  if (!drafts.setEdited(id, text === d.text ? null : text)) return { ok: false, status: 409, code: "state", error: `it is ${d.state} — nothing to edit`, draft: viewOf(d) };
  const next = drafts.get(id)!;
  publish(next);
  return { ok: true, draft: viewOf(next) };
}

export function discardDraft(id: string): { ok: true; draft: OutboxView } | Refusal {
  const d = drafts.get(id);
  if (!d) return { ok: false, status: 404, code: "not_found", error: "not found" };
  if (!drafts.discard(id, null)) return { ok: false, status: 409, code: "state", error: `it is ${d.state} — nothing to discard`, draft: viewOf(d) };
  const next = drafts.get(id)!;
  publish(next);
  return { ok: true, draft: viewOf(next) };
}

/** The reason a draft closes with when the operator already sent it himself, in Slack. */
export const SENT_ELSEWHERE = "sent in Slack: ";

/**
 * The Slack triage saw his own message in the draft's conversation after the draft was written: the
 * draft is done, so it leaves the list. It only closes a waiting Slack draft of the caller's own
 * workspace (`wsId` null = the operator) — nothing is sent, and the words stay in the row.
 */
export function settleSentElsewhere(id: string, wsId: string | null, evidence: string): { ok: true; draft: OutboxView } | Refusal {
  const d = drafts.get(id);
  if (!d || (wsId !== null && d.workspace_id !== wsId)) return { ok: false, status: 404, code: "not_found", error: "not found" };
  if (d.kind !== "slack") return { ok: false, status: 409, code: "state", error: "only a Slack draft can be seen sent in Slack", draft: viewOf(d) };
  if (!drafts.discard(id, SENT_ELSEWHERE + evidence.replace(/\s+/g, " ").trim())) return { ok: false, status: 409, code: "state", error: `it is ${d.state} — nothing to close`, draft: viewOf(d) };
  const next = drafts.get(id)!;
  publish(next);
  return { ok: true, draft: viewOf(next) };
}

// ───────────────────────────── the sender seam ─────────────────────────────

export interface OutboxSender {
  /** Why it cannot send for this workspace, or null when it can. */
  unavailable(ws: Workspace): string | null;
  send(ws: Workspace, m: SlackMessage, gate: SendGate): Promise<SendOutcome>;
}
const realSender: OutboxSender = { unavailable: slackSendUnavailable, send: (ws, m, gate) => sendSlackViaProfile(ws, m, gate) };
let sender: OutboxSender = realSender;
/** Tests: a stand-in sender. null restores the real one (one process on the workspace's profile). */
export function setOutboxSender(s: OutboxSender | null): void {
  sender = s ?? realSender;
}

// ───────────────────────────── the yes, carried out ─────────────────────────────

export type SendMeta = { words?: string | null; by?: string | null; surface?: string | null; how?: ApprovalHow | null };
export type SendExecution = {
  approval_id: string | null;
  status: "sent" | "failed" | "refused";
  code: string;
  error: string | null;
  maybe_sent: boolean;
  say: { es: string; en: string };
};
export type SendResponse = { ok: true; sent: boolean; draft: OutboxView; execution: SendExecution } | Refusal;

const SAY: Record<string, { es: string; en: string }> = {
  sent: { es: "Enviado.", en: "Sent." },
  maybe: { es: "No pude confirmar el envío: fijate en Slack antes de mandarlo de nuevo.", en: "I couldn't confirm the send: check Slack before sending it again." },
  failed: { es: "No pude enviarlo.", en: "I couldn't send it." },
};
const execution = (a: OutboxApproval | null, status: SendExecution["status"], code: string, error: string | null, maybe = false): SendExecution => ({
  approval_id: a?.id ?? null, status, code, error, maybe_sent: maybe, say: status === "sent" ? SAY.sent : maybe ? SAY.maybe : SAY.failed,
});

function log(d: DraftRow | undefined, a: OutboxApproval | null, meta: { approved_by: string | null; surface: string | null; how: string | null; words: string | null }, e: { status: string; code: string; error?: string | null; live?: string | null; ran?: string | null; approved?: string | null }): void {
  executorStore.log({
    approval_id: a?.id ?? null, request_id: null, decision_id: null, workspace_id: d?.workspace_id ?? a?.workspace_id ?? null, action: "send_draft",
    approved_by: meta.approved_by, surface: meta.surface, how: meta.how, words: meta.words,
    target_ref: d ? `outbox:${d.id} ${d.kind}:${d.kind === "email" ? d.to_addr ?? "" : d.channel_id ?? d.channel ?? ""}${d.thread_ts ? ` thread ${d.thread_ts}` : ""}` : a ? `outbox:${a.draft_id}` : null,
    approved_hash: e.approved ?? a?.target_hash ?? null, live_hash: e.live ?? null, ran: e.ran ?? null, status: e.status, code: e.code, error: e.error ?? null, override: null,
  });
}

/**
 * The send route's one call: his yes for this draft at this hash. Checks it names what the draft is NOW,
 * that sending is on and possible, writes the one approval and carries it out at once.
 */
export async function sendApproved(id: string, targetHash: string, meta: SendMeta, nowMs = Date.now()): Promise<SendResponse> {
  const d = drafts.get(id);
  if (!d) return { ok: false, status: 404, code: "not_found", error: "not found" };
  const by = meta.by ?? "operator";
  const who = { approved_by: by, surface: meta.surface ?? surfaceOf(by), how: null as string | null, words: meta.words?.trim() || null };
  if (d.state !== "open" && d.state !== "failed") return { ok: false, status: 409, code: "state", error: `it is ${d.state} — nothing to send`, draft: viewOf(d) };
  const current = hashOf(d);
  if (targetHash !== current) return { ok: false, status: 409, code: "moved", error: "the draft is not the one you approved: its words or where it goes changed — read it again", target_hash: current, draft: viewOf(d) };
  const on = sendingStatus(d.workspace_id);
  if (!on.enabled) return { ok: false, status: 409, code: "off", error: on.why!, draft: viewOf(d) };
  const ws = d.workspace_id ? workspaces.get(d.workspace_id) : undefined;
  const cannot = unsendable(d) ?? (!ws || ws.archived ? "its project is gone or archived" : sender.unavailable(ws));
  if (cannot || !ws) {
    log(d, null, who, { status: "refused", code: "no_sender", error: cannot, approved: targetHash, live: current });
    return { ok: false, status: 409, code: "no_sender", error: cannot ?? "its project is gone", draft: viewOf(d) };
  }
  const how = meta.how ?? howOf(by);
  // A weak spoken yes on something that cannot be taken back is no yes (executor.ts howOf).
  if (!how) {
    log(d, null, who, { status: "refused", code: "weak", error: "a weak spoken yes sends nothing — it has to be confirmed", approved: targetHash, live: current });
    return { ok: false, status: 409, code: "weak", error: "a weak spoken yes sends nothing — confirm it", draft: viewOf(d) };
  }
  const ttl = Math.max(1, Number(setting<number>("executor.ttl_minutes")) || 5) * 60_000;
  const a = drafts.createApproval({ draft_id: d.id, workspace_id: ws.id, target_hash: current, approved_by: by, surface: who.surface, how, words: who.words, expires_at: iso(nowMs + ttl) });
  const x = await executeOutboxApproval(a.id, nowMs);
  const after = drafts.get(d.id) ?? d;
  return { ok: true, sent: x.status === "sent", draft: viewOf(after), execution: x };
}

/**
 * Carry out one approval. Claimed once (a replay or a race is refused), only before it expires, only
 * while both switches are on, only for the draft and the workspace the yes was given for, and only if
 * the row still hashes to what he approved. Every ending is logged; nothing is retried.
 */
export async function executeOutboxApproval(approvalId: string, nowMs = Date.now()): Promise<SendExecution> {
  const a = drafts.approval(approvalId);
  if (!a) {
    log(undefined, null, { approved_by: null, surface: null, how: null, words: null }, { status: "refused", code: "not_found", error: "no such approval" });
    return execution(null, "refused", "not_found", "no such approval");
  }
  const who = { approved_by: a.approved_by, surface: a.surface, how: a.how, words: a.words };
  const at = iso(nowMs);
  const d = drafts.get(a.draft_id);
  const refuse = (code: string, error: string, live?: string | null): SendExecution => {
    drafts.finishApproval(a.id, "refused");
    log(d, a, who, { status: "refused", code, error, live });
    return execution(a, "refused", code, error);
  };
  if (!drafts.claimApproval(a.id, at)) {
    const replay = !!a.used_at;
    if (!replay) drafts.expireApproval(a.id, at);
    log(d, a, who, { status: "refused", code: replay ? "replay" : "expired", error: replay ? `already used at ${a.used_at}` : `expired at ${a.expires_at}` });
    return execution(a, "refused", replay ? "replay" : "expired", replay ? "that approval was already used" : "the approval expired — say it again");
  }
  if (!d) return refuse("gone", "the draft is gone");
  const on = sendingStatus(d.workspace_id);
  if (!on.enabled) return refuse("off", on.why!);
  // The wall: the draft is still in the workspace the yes was given for, and that workspace is real.
  if (!d.workspace_id || d.workspace_id !== a.workspace_id) return refuse("wall", "the draft is not in the workspace the yes was given in");
  const ws = workspaces.get(d.workspace_id);
  if (!ws || ws.archived) return refuse("no_workspace", "its project is gone or archived");
  const live = hashOf(d);
  if (live !== a.target_hash) return refuse("moved", "the draft's words or destination are not the ones you approved", live);
  const cannot = unsendable(d) ?? sender.unavailable(ws);
  if (cannot) return refuse("no_sender", cannot, live);
  // Taken for this one send: a second yes racing this one finds it `sending`.
  if (!drafts.claimForSend(d.id, at)) return refuse("state", `the draft is ${drafts.get(d.id)?.state ?? "gone"} — nothing to send`, live);
  publish(drafts.get(d.id)!);
  const m: SlackMessage = { channel_id: d.channel_id!, thread_ts: d.thread_ts, text: currentText(d), hash: live };
  const ran = `claude -p on ${ws.slug}'s profile: one mcp__slack__slack_send_message to ${m.channel_id}${m.thread_ts ? ` (thread ${m.thread_ts})` : ""}, gated on ${live.slice(0, 19)}`;
  let out: SendOutcome;
  try {
    out = await sender.send(ws, m, { approval_id: a.id, secret: a.gate_secret ?? "", passed: () => !!drafts.approval(a.id)?.gate_flag_at });
  } catch (e: any) {
    // The sender never throws; if a stand-in does, whether the gate passed says if anything could have gone out.
    out = { ok: false, code: "spawn_failed", error: String(e?.message ?? e).slice(0, 600), maybe_sent: !!drafts.approval(a.id)?.gate_flag_at };
  }
  const end = iso(Date.now() > nowMs ? Date.now() : nowMs);
  if (out.ok) {
    drafts.markSent(d.id, { ts: out.ts, permalink: out.permalink }, end);
    drafts.finishApproval(a.id, "sent");
    log(d, a, who, { status: "done", code: "sent", live, ran });
    settleLedger(d);
    publish(drafts.get(d.id)!);
    return execution(a, "sent", "sent", null);
  }
  drafts.markFailed(d.id, out.error, out.maybe_sent, end);
  drafts.finishApproval(a.id, "failed");
  log(d, a, who, { status: "failed", code: out.code, error: out.error + (out.maybe_sent ? " [may have been sent]" : ""), live, ran });
  publish(drafts.get(d.id)!);
  return execution(a, "failed", out.code, out.error, out.maybe_sent);
}

/** The request ledger's `send` question for this draft (ledger.ts noteDraft) is answered: it went out. Best effort. */
function settleLedger(d: DraftRow): void {
  try {
    if (!d.session_id || !d.channel) return;
    const owner = requests.primaryAt(d.session_id, d.created_at);
    if (!owner) return;
    const ref = `slack:${d.channel.trim().toLowerCase()}`;
    const hit = requests.deliverables(owner.request_id).find((x) => x.kind === "slack_draft" && x.session_id === d.session_id && x.ref === ref && !FINAL_DELIVERABLE.has(x.state));
    if (hit) settleDeliverable(hit.id, "sent");
  } catch (e) {
    console.warn("[outbox] ledger not settled:", (e as Error)?.message ?? e);
  }
}

// ───────────────────────────── the gate's question (mc hook send-gate --exact) ─────────────────────────────

/**
 * May the send call a hook is looking at go? Only for an approval in flight, named with its secret, from
 * its own workspace, for the hash it was given for — and once per hook layer.
 */
export function gatePass(gate: unknown, hash: unknown, layer: unknown, callerWs: string | null, nowMs = Date.now()): { pass: boolean; reason?: string } {
  const [id, secret] = typeof gate === "string" ? gate.split(".") : [];
  if (!id || !secret || typeof hash !== "string" || (layer !== "flag" && layer !== "profile")) return { pass: false, reason: "malformed" };
  const a = drafts.approval(id);
  if (!a || !a.gate_secret || a.gate_secret.length !== secret.length || !timingSafe(a.gate_secret, secret)) return { pass: false, reason: "no such approval" };
  if (!callerWs || callerWs !== a.workspace_id) return { pass: false, reason: "not this workspace's approval" };
  if (a.target_hash !== hash) return { pass: false, reason: "not what was approved" };
  if (!drafts.passGate(a.id, layer, hash, iso(nowMs))) return { pass: false, reason: "already used, or not in flight" };
  return { pass: true };
}
function timingSafe(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ───────────────────────────── boot ─────────────────────────────

/**
 * At boot: an approval nobody used died with the process that was about to run it — void, never run late.
 * A draft left `sending` lost its process mid-send: failed, and whether it went out is not known unless
 * the gate never let the call through.
 */
export function startDraftOutbox(nowMs = Date.now()): { voided: number; interrupted: number } {
  const at = iso(nowMs);
  const none = { approved_by: null, surface: null, how: null, words: null };
  const voided = drafts.voidUnusedApprovals(at);
  for (const a of voided) log(drafts.get(a.draft_id), a, { approved_by: a.approved_by, surface: a.surface, how: a.how, words: a.words }, { status: "void", code: "restart", error: "the daemon restarted before it ran — say it again" });
  const inflight = drafts.voidInFlightApprovals();
  const passed = new Set(inflight.filter((a) => a.gate_flag_at).map((a) => a.draft_id));
  const stuck = drafts.sending();
  for (const d of stuck) {
    const maybe = passed.has(d.id);
    const why = maybe ? "the daemon restarted during the send, after the call was let through — check Slack before sending it again" : "the daemon restarted during the send, before anything was let through — nothing was sent";
    drafts.markFailed(d.id, why, maybe, at);
    log(d, inflight.find((a) => a.draft_id === d.id) ?? null, none, { status: "void", code: "restart", error: why });
  }
  return { voided: voided.length, interrupted: stuck.length };
}
