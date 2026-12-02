/**
 * The drafts agents leave, kept (migration 173, src/draft-outbox.ts), and the operator's single-use
 * approvals to send one. Plain reads and writes — every rule about WHO may edit, discard or send, and
 * WHEN, lives in src/draft-outbox.ts and its routes. Three rules are in the SQL itself, so no caller can
 * get them wrong: an approval is claimed once (`used_at` set in one conditional UPDATE, before anything
 * runs, and only before it expires), a draft is taken for sending once (`open`/`failed` → `sending` in
 * one conditional UPDATE), and the send gate passes once per hook layer for an approval in flight.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { db } from "./db.js";
import { now } from "./util.js";

export const DRAFT_STATES = ["open", "sending", "sent", "failed", "discarded"] as const;
export type DraftState = (typeof DRAFT_STATES)[number];
/** What the operator still has in front of him: not sent, not thrown away. */
export const LIVE_DRAFT_STATES: DraftState[] = ["open", "sending", "failed"];
/** The states an edit, a discard or a send may start from. */
export const ACTIONABLE_DRAFT_STATES: DraftState[] = ["open", "failed"];

export interface DraftRow {
  id: string;
  workspace_id: string | null;
  session_id: string | null;
  run_id: string | null;
  kind: "slack" | "email";
  /** Slack: the destination as the agent's tool call named it (a name or an id) — for display. */
  channel: string | null;
  /** Slack: the conversation id the tool call carried (C…/G…/D…/U…/W…), when it carried one. The only thing a send goes to. */
  channel_id: string | null;
  thread_ts: string | null;
  to_addr: string | null;
  subject: string | null;
  /** The agent's words, verbatim. Never rewritten. */
  text: string;
  /** The operator's words instead, when he edited it. */
  edited_text: string | null;
  label: string | null;
  /** Where it came from, in words: the terminal's goal, or "job <name>". */
  origin: string | null;
  tool: string | null;
  state: DraftState;
  sent_ts: string | null;
  sent_permalink: string | null;
  sent_at: string | null;
  error: string | null;
  /** 1 = the gate let the send call through but no confirmation came back: it may be in Slack. */
  maybe_sent: number;
  created_at: string;
  updated_at: string;
}
export type NewDraft = Pick<DraftRow, "workspace_id" | "session_id" | "run_id" | "kind" | "channel" | "channel_id" | "thread_ts" | "to_addr" | "subject" | "text" | "label" | "origin" | "tool">;

export interface OutboxApproval {
  id: string;
  draft_id: string;
  workspace_id: string;
  /** The hash of destination + thread + words he was shown and said yes to. */
  target_hash: string;
  approved_by: string | null;
  surface: string | null;
  how: string;
  words: string | null;
  expires_at: string;
  used_at: string | null;
  /** sent | failed | refused | expired | void */
  result: string | null;
  /** Known to the daemon and to the one process it spawned for this send. */
  gate_secret: string | null;
  gate_flag_at: string | null;
  gate_profile_at: string | null;
  created_at: string;
}

/** Rows kept at most; the oldest finished ones go first (see `prune`). */
export const DRAFTS_CAP = 2000;
const clip = (s: string | null | undefined, n: number) => (s == null ? null : String(s).slice(0, n));
const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");

export const drafts = {
  create(d: NewDraft, at = now()): DraftRow {
    const id = randomUUID().replace(/-/g, "").slice(0, 20);
    db.prepare(
      `INSERT INTO drafts (id,workspace_id,session_id,run_id,kind,channel,channel_id,thread_ts,to_addr,subject,text,edited_text,label,origin,tool,state,maybe_sent,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,'open',0,?,?)`,
    ).run(
      id, d.workspace_id, d.session_id, d.run_id, d.kind, clip(d.channel, 200), clip(d.channel_id, 40), clip(d.thread_ts, 40), clip(d.to_addr, 400),
      clip(d.subject, 400), d.text.slice(0, 20000), clip(d.label, 400), clip(d.origin, 200), clip(d.tool, 200), at, at,
    );
    return drafts.get(id)!;
  },
  get(id: string): DraftRow | undefined {
    return db.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as DraftRow | undefined;
  },
  /** Newest first. `workspace_id` undefined = every workspace (the operator's view). */
  list(f: { workspace_id?: string; states?: DraftState[]; limit?: number } = {}): DraftRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (f.workspace_id !== undefined) { where.push("workspace_id = ?"); params.push(f.workspace_id); }
    if (f.states?.length) { where.push(`state IN (${marks(f.states.length)})`); params.push(...f.states); }
    params.push(Math.max(1, Math.min(f.limit ?? 200, 500)));
    return db.prepare(`SELECT * FROM drafts${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params) as DraftRow[];
  },
  /** A terminal's drafts that went out since `sinceIso`: sent from the outbox, or seen sent by his own hand (SENT_ELSEWHERE / SENT_BY_EMAIL). */
  seenSent(sinceIso: string): DraftRow[] {
    return db.prepare(
      `SELECT * FROM drafts WHERE session_id IS NOT NULL AND updated_at >= ?
         AND (state = 'sent' OR (state = 'discarded' AND (error LIKE 'sent in Slack: %' OR error LIKE 'sent by email: %')))
       ORDER BY created_at ASC`,
    ).all(sinceIso) as DraftRow[];
  },
  /** Still-actionable drafts from the same source to the same place: what a re-draft replaces. */
  actionableFrom(src: { session_id: string | null; run_id: string | null; kind: string }): DraftRow[] {
    if (!src.session_id && !src.run_id) return [];
    return db.prepare(
      `SELECT * FROM drafts WHERE kind = ? AND state IN ('open','failed') AND ${src.session_id ? "session_id = ?" : "run_id = ?"}`,
    ).all(src.kind, src.session_id ?? src.run_id) as DraftRow[];
  },
  /** The operator's words (null = back to the agent's). Only while it can still be acted on. */
  setEdited(id: string, text: string | null, at = now()): boolean {
    return db.prepare("UPDATE drafts SET edited_text = ?, updated_at = ? WHERE id = ? AND state IN ('open','failed')").run(text, at, id).changes === 1;
  },
  discard(id: string, why: string | null, at = now()): boolean {
    return db.prepare("UPDATE drafts SET state = 'discarded', error = ?, updated_at = ? WHERE id = ? AND state IN ('open','failed')").run(clip(why, 400), at, id).changes === 1;
  },
  /** Take it for ONE send: true exactly once per attempt. A second caller finds it `sending` and gets false. */
  claimForSend(id: string, at = now()): boolean {
    return db.prepare("UPDATE drafts SET state = 'sending', error = NULL, maybe_sent = 0, updated_at = ? WHERE id = ? AND state IN ('open','failed')").run(at, id).changes === 1;
  },
  markSent(id: string, ref: { ts: string | null; permalink: string | null }, at = now()): void {
    db.prepare("UPDATE drafts SET state = 'sent', sent_ts = ?, sent_permalink = ?, sent_at = ?, error = NULL, maybe_sent = 0, updated_at = ? WHERE id = ? AND state = 'sending'")
      .run(clip(ref.ts, 40), clip(ref.permalink, 600), at, at, id);
  },
  markFailed(id: string, error: string, maybeSent: boolean, at = now()): void {
    db.prepare("UPDATE drafts SET state = 'failed', error = ?, maybe_sent = ?, updated_at = ? WHERE id = ? AND state = 'sending'").run(clip(error, 2000), maybeSent ? 1 : 0, at, id);
  },
  /** Drafts a daemon that stopped left mid-send. */
  sending(): DraftRow[] {
    return db.prepare("SELECT * FROM drafts WHERE state = 'sending'").all() as DraftRow[];
  },
  /**
   * Keep at most `cap` rows. Counts first (an index walk — store/util.ts capNewest says why), then drops
   * the overflow from the old end: finished rows (sent, discarded) before anything he could still act
   * on, never one that is being sent.
   */
  prune(cap = DRAFTS_CAP): number {
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM drafts").get() as { n: number };
    if (n <= cap) return 0;
    return db.prepare(
      `DELETE FROM drafts WHERE id IN (
         SELECT id FROM drafts WHERE state != 'sending'
         ORDER BY CASE WHEN state IN ('sent','discarded') THEN 0 ELSE 1 END, created_at ASC, rowid ASC LIMIT ?)`,
    ).run(n - cap).changes;
  },

  // ───────────── approvals ─────────────

  createApproval(a: Pick<OutboxApproval, "draft_id" | "workspace_id" | "target_hash" | "approved_by" | "surface" | "how" | "words" | "expires_at">): OutboxApproval {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO outbox_approvals (id,draft_id,workspace_id,target_hash,approved_by,surface,how,words,expires_at,used_at,result,gate_secret,gate_flag_at,gate_profile_at,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,NULL,NULL,?)`,
    ).run(id, a.draft_id, a.workspace_id, a.target_hash, clip(a.approved_by, 60), clip(a.surface, 24), a.how, clip(a.words, 4000), a.expires_at, randomBytes(24).toString("hex"), now());
    return drafts.approval(id)!;
  },
  approval(id: string): OutboxApproval | undefined {
    return db.prepare("SELECT * FROM outbox_approvals WHERE id = ?").get(id) as OutboxApproval | undefined;
  },
  /** Single use: true exactly once, and only before it expires. */
  claimApproval(id: string, atIso: string): boolean {
    return db.prepare("UPDATE outbox_approvals SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?").run(atIso, id, atIso).changes === 1;
  },
  expireApproval(id: string, atIso: string): boolean {
    return db.prepare("UPDATE outbox_approvals SET used_at = ?, result = 'expired' WHERE id = ? AND used_at IS NULL").run(atIso, id).changes === 1;
  },
  finishApproval(id: string, result: string): void {
    db.prepare("UPDATE outbox_approvals SET result = ? WHERE id = ?").run(result, id);
  },
  /** Approvals nobody used (the daemon stopped between the yes and the run): used up, never run late. */
  voidUnusedApprovals(atIso: string): OutboxApproval[] {
    const rows = db.prepare("SELECT * FROM outbox_approvals WHERE used_at IS NULL").all() as OutboxApproval[];
    db.prepare("UPDATE outbox_approvals SET used_at = ?, result = 'void' WHERE used_at IS NULL").run(atIso);
    return rows;
  },
  /** Approvals claimed and never concluded: their run died with the daemon. */
  voidInFlightApprovals(): OutboxApproval[] {
    const rows = db.prepare("SELECT * FROM outbox_approvals WHERE used_at IS NOT NULL AND result IS NULL").all() as OutboxApproval[];
    db.prepare("UPDATE outbox_approvals SET result = 'void' WHERE used_at IS NOT NULL AND result IS NULL").run();
    return rows;
  },
  /**
   * The send gate's pass for one hook layer: true exactly once per layer, only for an approval that was
   * claimed and has not concluded, and only for the hash it was given for. A second send call from the
   * same process — the same words again included — finds the layer spent.
   */
  passGate(id: string, layer: "flag" | "profile", hash: string, atIso: string): boolean {
    const col = layer === "flag" ? "gate_flag_at" : "gate_profile_at";
    return db.prepare(`UPDATE outbox_approvals SET ${col} = ? WHERE id = ? AND target_hash = ? AND used_at IS NOT NULL AND result IS NULL AND ${col} IS NULL`).run(atIso, id, hash).changes === 1;
  },
};
