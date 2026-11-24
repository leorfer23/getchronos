import { randomUUID } from "node:crypto";
import { db } from "./db.js";

/**
 * Auto-picks (migration 172; the door is src/autopick.ts) — Robert taking the recommended option on a
 * question once the operator had his window to answer it, in a workspace where he turned that on.
 *
 * One row per question that carried a marked recommendation, whatever became of it, so "how often did he
 * answer first, how often did Robert pick, how often did he change it afterwards" is a query. Every status
 * change is one guarded UPDATE (`WHERE status IN …`): a sweep racing his answer changes a row once.
 *
 *   held        it had a recommendation, but the never-list keeps it his (reason says which rule) — no countdown
 *   pending     the window is running: the card says "Robert picks <option> at <due_at>"
 *   checking    the window closed; Robert is checking for a contrary decision
 *   picked      Robert picked it (answered_by "robert")
 *   escalated   Robert found a contrary decision, was unsure, or his check failed — it stays the operator's
 *   answered    somebody answered inside the window (the operator, as a rule) — `agreed` says if it was the same
 *   cancelled   "change" on the card, "Later", the setting turned off, or the question went away
 *   failed      Robert said pick, but the answer could not be delivered — it stays the operator's
 *   overridden  picked, then the operator changed it (override_answer)
 */
export type AutopickKind = "ask" | "dialog";
export type AutopickStatus = "held" | "pending" | "checking" | "picked" | "escalated" | "answered" | "cancelled" | "failed" | "overridden";
export const AUTOPICK_STATUSES: readonly AutopickStatus[] = ["held", "pending", "checking", "picked", "escalated", "answered", "cancelled", "failed", "overridden"];
/** Still able to fire: what the card shows a countdown for, and what an answer settles. */
export const LIVE_AUTOPICK: readonly AutopickStatus[] = ["pending", "checking"];

export interface Autopick {
  id: string;
  kind: AutopickKind;
  /** The asks row (kind "ask"). */
  ask_id: string | null;
  /** The asking terminal — always set for a dialog, set for a terminal's ask. */
  session_id: string | null;
  workspace_id: string | null;
  question: string;
  /** JSON array of every option label, as the question had them. */
  options: string;
  /** The marked recommendation — the label Robert picks, exactly as written. */
  option: string;
  /** A dialog's identity (its question and labels), so a different question on the same terminal is not this one. */
  qhash: string | null;
  status: AutopickStatus;
  /** Why it was held, escalated, cancelled or failed — one line, for the operator. */
  reason: string | null;
  /** When the window closes. Null for a held row. */
  due_at: string | null;
  created_at: string;
  /** When Robert's check started. */
  started_at: string | null;
  /** When it left pending/checking. */
  decided_at: string | null;
  /** Who answered it: "robert" for a pick, else whoever answered in the window. */
  answered_by: string | null;
  /** What that answer was. */
  answer: string | null;
  /** 1 = the answer was the recommendation, 0 = something else, null = not known (a key on a dialog). */
  agreed: number | null;
  overridden_at: string | null;
  override_answer: string | null;
  /** The operator typed into that terminal soon after the pick — the override he did not do on the card. */
  followed_up_at: string | null;
  /** Robert's check turn in his run ledger (robert_runs.id). */
  run_id: string | null;
}

export interface NewAutopick {
  kind: AutopickKind;
  ask_id?: string | null;
  session_id?: string | null;
  workspace_id: string | null;
  question: string;
  options: string[];
  option: string;
  qhash?: string | null;
  status: "held" | "pending";
  reason?: string | null;
  due_at?: string | null;
}

export type AutopickPatch = Partial<Pick<Autopick, "reason" | "started_at" | "decided_at" | "answered_by" | "answer" | "agreed" | "overridden_at" | "override_answer" | "followed_up_at" | "run_id">>;

const PATCHABLE = ["reason", "started_at", "decided_at", "answered_by", "answer", "agreed", "overridden_at", "override_answer", "followed_up_at", "run_id"] as const;

export const autopicks = {
  /**
   * Write one. A second live row for the same ask (or the same terminal's dialog) is refused by the
   * partial unique indexes — the caller gets the live one back instead, so a repeated hook is one row.
   */
  create(r: NewAutopick, nowMs = Date.now()): Autopick {
    const id = randomUUID();
    try {
      db.prepare(
        `INSERT INTO autopicks (id,kind,ask_id,session_id,workspace_id,question,options,option,qhash,status,reason,due_at,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        id, r.kind, r.ask_id ?? null, r.session_id ?? null, r.workspace_id ?? null, r.question.slice(0, 2000),
        JSON.stringify(r.options.slice(0, 12)), r.option, r.qhash ?? null, r.status, r.reason ?? null, r.due_at ?? null,
        new Date(nowMs).toISOString(),
      );
    } catch (e: any) {
      const live = r.kind === "ask" && r.ask_id ? autopicks.liveForAsk(r.ask_id) : r.session_id ? autopicks.liveDialog(r.session_id) : undefined;
      if (live && /UNIQUE/i.test(String(e?.message ?? e))) return live;
      throw e;
    }
    return autopicks.get(id)!;
  },

  get(id: string): Autopick | undefined {
    return db.prepare("SELECT * FROM autopicks WHERE id = ?").get(id) as Autopick | undefined;
  },

  /** Full id or a unique prefix (≥ 6). */
  resolve(ref: string): Autopick | undefined {
    const p = String(ref ?? "").trim();
    if (!p) return undefined;
    const hit = autopicks.get(p);
    if (hit || p.length < 6) return hit;
    const rows = db.prepare("SELECT * FROM autopicks WHERE id LIKE ? ORDER BY created_at DESC LIMIT 2").all(`${p}%`) as Autopick[];
    return rows.length === 1 ? rows[0] : undefined;
  },

  liveForAsk(askId: string): Autopick | undefined {
    return db.prepare("SELECT * FROM autopicks WHERE ask_id = ? AND status IN ('pending','checking') ORDER BY created_at DESC LIMIT 1").get(askId) as Autopick | undefined;
  },

  /** The newest row for an ask, whatever its status — what its card says about it. */
  latestForAsk(askId: string): Autopick | undefined {
    return db.prepare("SELECT * FROM autopicks WHERE ask_id = ? ORDER BY created_at DESC LIMIT 1").get(askId) as Autopick | undefined;
  },

  /** The newest row for each of these asks — one read for a list of cards. */
  latestForAsks(askIds: string[]): Map<string, Autopick> {
    const out = new Map<string, Autopick>();
    if (!askIds.length) return out;
    for (let i = 0; i < askIds.length; i += 400) {
      const ids = askIds.slice(i, i + 400);
      const rows = db.prepare(`SELECT * FROM autopicks WHERE ask_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at ASC`).all(...ids) as Autopick[];
      for (const r of rows) out.set(r.ask_id!, r);
    }
    return out;
  },

  liveDialog(sessionId: string): Autopick | undefined {
    return db.prepare("SELECT * FROM autopicks WHERE session_id = ? AND kind = 'dialog' AND status IN ('pending','checking') ORDER BY created_at DESC LIMIT 1").get(sessionId) as Autopick | undefined;
  },

  /** Every row about one terminal (its asks and its dialogs), oldest first — Focus. */
  forSession(sessionId: string, limit = 40): Autopick[] {
    return (db.prepare("SELECT * FROM autopicks WHERE session_id = ? ORDER BY created_at DESC LIMIT ?").all(sessionId, limit) as Autopick[]).reverse();
  },

  /** Pending rows whose window has closed — the sweep's work list. */
  due(nowIso: string): Autopick[] {
    return db.prepare("SELECT * FROM autopicks WHERE status = 'pending' AND due_at IS NOT NULL AND due_at <= ? ORDER BY due_at ASC").all(nowIso) as Autopick[];
  },

  /** Checks that started before `beforeIso` and never ended (a restart mid-turn). */
  staleChecking(beforeIso: string): Autopick[] {
    return db.prepare("SELECT * FROM autopicks WHERE status = 'checking' AND (started_at IS NULL OR started_at <= ?)").all(beforeIso) as Autopick[];
  },

  /** Picks on this terminal since `sinceIso` that nobody followed up yet. */
  pickedOn(sessionId: string, sinceIso: string): Autopick[] {
    return db.prepare("SELECT * FROM autopicks WHERE session_id = ? AND status = 'picked' AND followed_up_at IS NULL AND decided_at >= ?").all(sessionId, sinceIso) as Autopick[];
  },

  /**
   * Move a row from one of `from` to `to`, with whatever else changes alongside, in ONE guarded
   * statement. Returns the row only when THIS call moved it.
   */
  transition(id: string, from: readonly AutopickStatus[], to: AutopickStatus, patch: AutopickPatch = {}): Autopick | undefined {
    const sets = ["status = ?"];
    const vals: unknown[] = [to];
    for (const k of PATCHABLE) {
      if (patch[k] === undefined) continue;
      sets.push(`${k} = ?`);
      vals.push(patch[k]);
    }
    const r = db
      .prepare(`UPDATE autopicks SET ${sets.join(", ")} WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`)
      .run(...vals, id, ...from);
    return r.changes ? autopicks.get(id) : undefined;
  },

  /** Set fields without moving the status (a follow-up mark, the ledger id). */
  patch(id: string, patch: AutopickPatch): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const k of PATCHABLE) {
      if (patch[k] === undefined) continue;
      sets.push(`${k} = ?`);
      vals.push(patch[k]);
    }
    if (sets.length) db.prepare(`UPDATE autopicks SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
  },

  /** Newest first. `workspace_id`: undefined = every workspace, an id = that one only. */
  list(f: { since?: string; workspace_id?: string; limit?: number } = {}): Autopick[] {
    const where: string[] = [];
    const p: Record<string, unknown> = {};
    if (f.since) { where.push("created_at >= @since"); p.since = f.since; }
    if (f.workspace_id !== undefined) { where.push("workspace_id = @ws"); p.ws = f.workspace_id; }
    const lim = f.limit === 0 ? "" : ` LIMIT ${Math.min(Math.max(Math.trunc(f.limit ?? 500), 1), 5000)}`;
    return db.prepare(`SELECT * FROM autopicks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC${lim}`).all(p) as Autopick[];
  },
};
