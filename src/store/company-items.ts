import { db } from "./db.js";
import { now } from "./util.js";
import { companyLog, type NewCompanyLog, type CompanyLogRow } from "./company-log.js";

/**
 * Requests between seats (COMPANY.md → Data, 178), shown as `R-<n>`. `n` is per workspace, computed
 * inside the insert's transaction (max+1), with UNIQUE(workspace_id, n) as the second wall.
 *
 * The store moves rows; WHO may move them and WHEN is src/company/items.ts. Every write here takes the
 * note and the log row that go with it and writes all of them in one transaction, so a transition is
 * never on the item without its trail (or the other way round).
 */
export const ITEM_STATUSES = ["submitted", "working", "input_required", "done", "failed", "cancelled"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const OPEN_STATUSES: readonly ItemStatus[] = ["submitted", "working", "input_required"];
export const NOTE_KINDS = ["comment", "status", "forward", "reopen"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const ITEM_CAPS = { title: 200, body: 4000, result: 4000, dedupe: 120, note: 2000, evidence: 5, url: 500, ask: 140, option: 40, optionsMin: 2, optionsMax: 4 } as const;

export interface CompanyItem {
  id: number;
  workspace_id: string;
  n: number;
  title: string;
  body: string;
  from_actor: string;
  to_actor: string;
  objective_id: number | null;
  status: ItemStatus;
  claimed_session: string | null;
  hops: number;
  reopens: number;
  dedupe_key: string;
  due_at: string | null;
  result: string | null;
  evidence: string[];
  created_by_session: string | null;
  /** The two-click rule (requests to the operator): one-line question, 2–4 option labels, the pick we recommend. */
  ask: string | null;
  options: string[];
  recommended: string | null;
  /** Picking an option closes the item (done) instead of handing it back to the requester as working. */
  close_on_answer: boolean;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface ItemNote {
  id: number;
  workspace_id: string;
  item_id: number;
  by: string;
  session_id: string | null;
  kind: NoteKind;
  text: string;
  at: string;
}

export interface NewCompanyItem {
  workspace_id: string;
  title: string;
  body?: string;
  from_actor: string;
  to_actor: string;
  objective_id?: number | null;
  dedupe_key?: string | null;
  due_at?: string | null;
  created_by_session?: string | null;
  ask?: string | null;
  options?: string[] | null;
  recommended?: string | null;
  close_on_answer?: boolean;
}

export interface ItemPatch {
  status?: ItemStatus;
  to_actor?: string;
  claimed_session?: string | null;
  hops?: number;
  reopens?: number;
  result?: string | null;
  evidence?: string[];
  closed_at?: string | null;
}

/** The trail a write leaves: one note and one log row (item_id is filled in by the store). */
export interface Trail {
  note: { by: string; session_id?: string | null; kind: NoteKind; text: string };
  log: Omit<NewCompanyLog, "workspace_id" | "item_id" | "kind">;
}

/** "Fix the  Pricing page!" → "fix the pricing page" — the default dedupe key. */
export function normalizeKey(s: string): string {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, ITEM_CAPS.dedupe);
}

const isUrl = (u: string) => /^https?:\/\/\S+$/i.test(u) && u.length <= ITEM_CAPS.url;

type Raw = Omit<CompanyItem, "evidence" | "options" | "close_on_answer"> & { evidence: string; options: string | null; close_on_answer: number };
const arr = (s: string | null): string[] => {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};
const parse = (r: Raw | undefined): CompanyItem | undefined => {
  if (!r) return undefined;
  return { ...r, evidence: arr(r.evidence), options: arr(r.options), close_on_answer: !!r.close_on_answer };
};

/** Why these two-click fields are not usable, or null. All-or-nothing: options and recommended come together. */
export function choiceProblem(c: { ask?: string | null; options?: string[] | null; recommended?: string | null }): string | null {
  const opts = c.options ?? [];
  if (c.ask != null && c.ask.length > ITEM_CAPS.ask) return `ask is over ${ITEM_CAPS.ask} chars`;
  if (c.ask != null && /[\r\n]/.test(c.ask)) return "ask is one line";
  if (!opts.length && c.recommended == null) return null;
  if (opts.length < ITEM_CAPS.optionsMin || opts.length > ITEM_CAPS.optionsMax) return `options are ${ITEM_CAPS.optionsMin}–${ITEM_CAPS.optionsMax} short labels`;
  for (const o of opts) if (!o.trim() || o.length > ITEM_CAPS.option) return `each option is 1–${ITEM_CAPS.option} chars`;
  if (new Set(opts.map((o) => o.trim().toLowerCase())).size !== opts.length) return "options must differ";
  if (c.recommended == null || !opts.includes(c.recommended)) return "recommended must be one of the options";
  return null;
}

function checkPatch(p: ItemPatch): void {
  if (p.status && !(ITEM_STATUSES as readonly string[]).includes(p.status)) throw new Error(`unknown status ${p.status}`);
  if (p.result != null && p.result.length > ITEM_CAPS.result) throw new Error(`result is over ${ITEM_CAPS.result} chars`);
  if (p.evidence) {
    if (p.evidence.length > ITEM_CAPS.evidence) throw new Error(`at most ${ITEM_CAPS.evidence} evidence URLs`);
    for (const u of p.evidence) if (!isUrl(u)) throw new Error(`evidence must be http(s) URLs: ${u.slice(0, 80)}`);
  }
}

function writeTrail(item: CompanyItem, t: Trail): { note: ItemNote; log: CompanyLogRow } {
  const text = String(t.note.text ?? "").slice(0, ITEM_CAPS.note);
  const nid = db
    .prepare("INSERT INTO company_item_notes (workspace_id,item_id,by,session_id,kind,text,at) VALUES (?,?,?,?,?,?,?)")
    .run(item.workspace_id, item.id, t.note.by, t.note.session_id ?? null, t.note.kind, text, now()).lastInsertRowid as number;
  const log = companyLog.add({ ...t.log, workspace_id: item.workspace_id, item_id: item.id, kind: "item" });
  return { note: db.prepare("SELECT * FROM company_item_notes WHERE id = ?").get(nid) as ItemNote, log };
}

export const companyItems = {
  get(ws: string, n: number): CompanyItem | undefined {
    return parse(db.prepare("SELECT * FROM company_items WHERE workspace_id = ? AND n = ?").get(ws, n) as Raw | undefined);
  },

  byId(id: number): CompanyItem | undefined {
    return parse(db.prepare("SELECT * FROM company_items WHERE id = ?").get(id) as Raw | undefined);
  },

  /**
   * Newest first, paged by `n` (`before` = the last n seen). `involving` = to OR from that actor
   * (`mc items` default: what is mine either way).
   */
  list(
    ws: string,
    f: { to?: string; from?: string; involving?: string; status?: readonly ItemStatus[]; limit?: number; before?: number } = {},
  ): CompanyItem[] {
    const where = ["workspace_id = ?"];
    const params: unknown[] = [ws];
    if (f.to) { where.push("to_actor = ?"); params.push(f.to); }
    if (f.from) { where.push("from_actor = ?"); params.push(f.from); }
    if (f.involving) { where.push("(to_actor = ? OR from_actor = ?)"); params.push(f.involving, f.involving); }
    if (f.status?.length) { where.push(`status IN (${f.status.map(() => "?").join(",")})`); params.push(...f.status); }
    if (f.before != null) { where.push("n < ?"); params.push(f.before); }
    const limit = Math.min(200, Math.max(1, f.limit ?? 50));
    return (db.prepare(`SELECT * FROM company_items WHERE ${where.join(" AND ")} ORDER BY n DESC LIMIT ?`).all(...params, limit) as Raw[]).map((r) => parse(r)!);
  },

  /** How many items `from` created since `sinceIso` (the per-seat daily cap). */
  countCreatedSince(ws: string, from: string, sinceIso: string): number {
    return (db.prepare("SELECT COUNT(*) AS c FROM company_items WHERE workspace_id = ? AND from_actor = ? AND created_at >= ?").get(ws, from, sinceIso) as { c: number }).c;
  },

  /** Open items addressed to `to` (the per-target cap). */
  countOpenTo(ws: string, to: string): number {
    return (
      db.prepare("SELECT COUNT(*) AS c FROM company_items WHERE workspace_id = ? AND to_actor = ? AND status IN ('submitted','working','input_required')").get(ws, to) as {
        c: number;
      }
    ).c;
  },

  /** The open item from→to with this key, if any (dedupe and the ping-pong guard). */
  findOpen(ws: string, from: string, to: string, key: string): CompanyItem | undefined {
    return parse(
      db
        .prepare("SELECT * FROM company_items WHERE workspace_id = ? AND from_actor = ? AND to_actor = ? AND dedupe_key = ? AND status IN ('submitted','working','input_required') LIMIT 1")
        .get(ws, from, to, key) as Raw | undefined,
    );
  },

  notes(itemId: number, limit = 200): ItemNote[] {
    return db.prepare("SELECT * FROM company_item_notes WHERE item_id = ? ORDER BY id LIMIT ?").all(itemId, limit) as ItemNote[];
  },

  /** The newest forward note — who handed it to the current target (the forward-back guard). */
  lastForward(itemId: number): ItemNote | undefined {
    return db.prepare("SELECT * FROM company_item_notes WHERE item_id = ? AND kind = 'forward' ORDER BY id DESC LIMIT 1").get(itemId) as ItemNote | undefined;
  },

  /** Insert the item, its first note and its log row in one transaction. */
  create(i: NewCompanyItem, trail: (item: CompanyItem) => Trail): { item: CompanyItem; note: ItemNote; log: CompanyLogRow } {
    const title = String(i.title ?? "").trim();
    if (!title || title.length > ITEM_CAPS.title) throw new Error(`title must be 1–${ITEM_CAPS.title} chars`);
    const body = String(i.body ?? "");
    if (body.length > ITEM_CAPS.body) throw new Error(`body is over ${ITEM_CAPS.body} chars`);
    const key = normalizeKey(i.dedupe_key || title);
    if (!key) throw new Error("the dedupe key is empty — give the request a title with letters or digits");
    const why = choiceProblem(i);
    if (why) throw new Error(why);
    return db.transaction(() => {
      const max = (db.prepare("SELECT MAX(n) AS m FROM company_items WHERE workspace_id = ?").get(i.workspace_id) as { m: number | null }).m ?? 0;
      const ts = now();
      const id = db
        .prepare(
          "INSERT INTO company_items (workspace_id,n,title,body,from_actor,to_actor,objective_id,status,dedupe_key,due_at,created_by_session,ask,options,recommended,close_on_answer,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'submitted',?,?,?,?,?,?,?,?,?)",
        )
        .run(
          i.workspace_id, max + 1, title, body, i.from_actor, i.to_actor, i.objective_id ?? null, key, i.due_at ?? null, i.created_by_session ?? null,
          i.ask ?? null, i.options?.length ? JSON.stringify(i.options) : null, i.options?.length ? i.recommended ?? null : null, i.close_on_answer ? 1 : 0,
          ts, ts,
        )
        .lastInsertRowid as number;
      const item = companyItems.byId(id)!;
      const t = writeTrail(item, trail(item));
      return { item, ...t };
    })();
  },

  /**
   * Apply a patch (or none — a comment) with its trail, in one transaction. `expect` is the status the
   * caller decided on: if another write moved the item meanwhile, nothing is written and null comes back.
   */
  apply(item: CompanyItem, p: ItemPatch, trail: Trail): { item: CompanyItem; note: ItemNote; log: CompanyLogRow } | null {
    checkPatch(p);
    return db.transaction(() => {
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const k of ["status", "to_actor", "claimed_session", "hops", "reopens", "result", "closed_at"] as const) {
        if (p[k] === undefined) continue;
        sets.push(`${k} = ?`);
        params.push(p[k]);
      }
      if (p.evidence !== undefined) { sets.push("evidence = ?"); params.push(JSON.stringify(p.evidence)); }
      sets.push("updated_at = ?");
      params.push(now(), item.id, item.status, item.to_actor);
      const changed = db.prepare(`UPDATE company_items SET ${sets.join(", ")} WHERE id = ? AND status = ? AND to_actor = ?`).run(...params).changes;
      if (!changed) return null;
      const fresh = companyItems.byId(item.id)!;
      const t = writeTrail(fresh, trail);
      return { item: fresh, ...t };
    })();
  },
};
