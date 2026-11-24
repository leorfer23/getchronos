import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { now } from "./util.js";

/**
 * The rows of the memory loop's measuring half (migration 174, src/memory-signals.ts, src/memory-eval.ts,
 * src/memory-kpis.ts). Every read and write takes a workspace id: the wall holds in the query.
 *
 *   memory_signals     what memory should learn from, one row per thing said or done:
 *                        correction  a clause the operator typed that corrects how the work is done
 *                        ask         a question an agent asked him, with his answer
 *                        miss        a recall that found nothing, or missed the memo the agent then opened
 *                        vote        `mc memo rate <slug> up|stale|wrong`
 *                        verifier    a verifier round typed back into a terminal
 *   memory_eval_items  the eval set: a query and the memory pieces that answer it
 *   memory_eval_runs   one scoring of that set with the real recall()
 *   memory_kpis        one row per workspace per local day, and its one line
 */
export const SIGNAL_KINDS = ["correction", "ask", "miss", "vote", "verifier"] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

export interface MemorySignal {
  id: string;
  workspace_id: string;
  kind: SignalKind;
  /** Identity within the workspace: the same event harvested twice is one row. */
  key: string;
  /** The words: the clause, the question, the query, the vote's reason. */
  text: string;
  /** Context: the whole turn, the answer, the vote kind, the verifier's reason. */
  detail: string | null;
  ref_kind: string | null;
  ref: string | null;
  session_id: string | null;
  /** JSON EvalRef[]: the memory pieces that already say this (a restated rule, an answer memory held). */
  matched: string | null;
  at: string;
  created_at: string;
  consumed_at: string | null;
}

export type NewSignal = Pick<MemorySignal, "workspace_id" | "kind" | "key" | "text" | "at"> &
  Partial<Pick<MemorySignal, "detail" | "ref_kind" | "ref" | "session_id" | "matched">>;

const TEXT_CAP = 400;
const clip = (s: string | null | undefined, n = TEXT_CAP) => (s == null ? null : s.length > n ? s.slice(0, n - 1) + "…" : s);

export const memorySignals = {
  /** Insert unless (workspace, key) exists. Null = it existed. */
  add(s: NewSignal): MemorySignal | null {
    const id = randomUUID();
    const r = db.prepare(
      `INSERT OR IGNORE INTO memory_signals (id,workspace_id,kind,key,text,detail,ref_kind,ref,session_id,matched,at,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, s.workspace_id, s.kind, s.key.slice(0, 200), clip(s.text)!, clip(s.detail ?? null), s.ref_kind ?? null, s.ref ?? null,
      s.session_id ?? null, s.matched ?? null, s.at, now());
    return r.changes ? (db.prepare("SELECT * FROM memory_signals WHERE id=?").get(id) as MemorySignal) : null;
  },
  /** ONE workspace, oldest first. `since`/`until` bound `at`; `unconsumed` = not yet taken in by a pass. */
  list(workspace_id: string, f: { kind?: SignalKind; since?: string; until?: string; unconsumed?: boolean; limit?: number } = {}): MemorySignal[] {
    if (!workspace_id) return [];
    const where = ["workspace_id = ?"];
    const args: unknown[] = [workspace_id];
    if (f.kind) { where.push("kind = ?"); args.push(f.kind); }
    if (f.since) { where.push("at >= ?"); args.push(f.since); }
    if (f.until) { where.push("at < ?"); args.push(f.until); }
    if (f.unconsumed) where.push("consumed_at IS NULL");
    return db.prepare(`SELECT * FROM memory_signals WHERE ${where.join(" AND ")} ORDER BY at ASC, rowid ASC LIMIT ?`)
      .all(...args, Math.max(1, Math.min(5000, f.limit ?? 2000))) as MemorySignal[];
  },
  setMatched(workspace_id: string, id: string, matched: string | null): void {
    db.prepare("UPDATE memory_signals SET matched=? WHERE id=? AND workspace_id=?").run(matched, id, workspace_id);
  },
  /** Mark these signals taken in by a pass. Only this workspace's rows move. */
  consume(workspace_id: string, ids: string[], at = now()): number {
    let n = 0;
    const st = db.prepare("UPDATE memory_signals SET consumed_at=? WHERE id=? AND workspace_id=? AND consumed_at IS NULL");
    db.transaction(() => { for (const id of ids) n += st.run(at, id, workspace_id).changes; })();
    return n;
  },
  /** Undo of a pass: its signals count as new again. */
  unconsume(workspace_id: string, ids: string[]): number {
    let n = 0;
    const st = db.prepare("UPDATE memory_signals SET consumed_at=NULL WHERE id=? AND workspace_id=?");
    db.transaction(() => { for (const id of ids) n += st.run(id, workspace_id).changes; })();
    return n;
  },
  /** Retention: drop rows older than `before` (ISO). */
  pruneBefore(before: string): number {
    return db.prepare("DELETE FROM memory_signals WHERE at < ?").run(before).changes;
  },
};

// ───────────────────────────── the eval set ─────────────────────────────

export type EvalSource = "opened" | "rediscovered" | "ask" | "correction";
export interface EvalRef { kind: "note" | "skill" | "lesson" | "session"; ref: string }

export interface EvalItemRow {
  id: string;
  workspace_id: string;
  source: EvalSource;
  query: string;
  /** JSON EvalRef[] — any of them in the top k is a hit. */
  expect: string;
  key: string;
  seen: number;
  session_id: string | null;
  first_seen: string;
  last_seen: string;
}
export type EvalItem = Omit<EvalItemRow, "expect"> & { expect: EvalRef[] };

export const EVAL_CAP = 500;
export const QUERY_CAP = 200;

const toItem = (r: EvalItemRow): EvalItem => {
  let expect: EvalRef[] = [];
  try { expect = JSON.parse(r.expect) as EvalRef[]; } catch {}
  return { ...r, expect };
};

export const evalItems = {
  /** Add an item, or bump the one with the same key (same query, same answer). */
  upsert(workspace_id: string, i: { source: EvalSource; query: string; expect: EvalRef[]; key: string; session_id?: string | null; at?: string }): "added" | "seen" {
    const at = i.at ?? now();
    const r = db.prepare(
      `INSERT INTO memory_eval_items (id,workspace_id,source,query,expect,key,seen,session_id,first_seen,last_seen)
       VALUES (?,?,?,?,?,?,1,?,?,?)
       ON CONFLICT(workspace_id,key) DO UPDATE SET seen = seen + 1, last_seen = MAX(last_seen, excluded.last_seen)`,
    ).run(randomUUID(), workspace_id, i.source, i.query.slice(0, QUERY_CAP), JSON.stringify(i.expect), i.key, i.session_id ?? null, at, at);
    return r.changes && (db.prepare("SELECT seen FROM memory_eval_items WHERE workspace_id=? AND key=?").get(workspace_id, i.key) as { seen: number }).seen > 1 ? "seen" : "added";
  },
  /** ONE workspace, newest first. */
  list(workspace_id: string, limit = EVAL_CAP): EvalItem[] {
    if (!workspace_id) return [];
    return (db.prepare("SELECT * FROM memory_eval_items WHERE workspace_id=? ORDER BY last_seen DESC, rowid DESC LIMIT ?")
      .all(workspace_id, limit) as EvalItemRow[]).map(toItem);
  },
  count(workspace_id: string): number {
    return (db.prepare("SELECT COUNT(*) n FROM memory_eval_items WHERE workspace_id=?").get(workspace_id) as { n: number }).n;
  },
  remove(workspace_id: string, ids: string[]): number {
    let n = 0;
    const st = db.prepare("DELETE FROM memory_eval_items WHERE id=? AND workspace_id=?");
    db.transaction(() => { for (const id of ids) n += st.run(id, workspace_id).changes; })();
    return n;
  },
  /** Keep the newest `max` items of one workspace (oldest last_seen out). */
  cap(workspace_id: string, max = EVAL_CAP): number {
    return db.prepare(
      `DELETE FROM memory_eval_items WHERE workspace_id=? AND id IN (
         SELECT id FROM memory_eval_items WHERE workspace_id=? ORDER BY last_seen DESC, rowid DESC LIMIT -1 OFFSET ?)`,
    ).run(workspace_id, workspace_id, max).changes;
  },
};

export type EvalTrigger = "nightly" | "manual" | "pass-before" | "pass-after";
export interface SourceScore { items: number; hit1: number; hit3: number; hit8: number }
export interface EvalRunRow {
  id: string;
  workspace_id: string;
  trigger: EvalTrigger;
  ref: string | null;
  items: number;
  hit1: number | null;
  hit3: number | null;
  hit8: number | null;
  mrr: number | null;
  /** JSON Record<EvalSource, SourceScore>. */
  by_source: string | null;
  created_at: string;
}

export const evalRuns = {
  add(r: Omit<EvalRunRow, "id" | "created_at"> & { created_at?: string }): EvalRunRow {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO memory_eval_runs (id,workspace_id,trigger,ref,items,hit1,hit3,hit8,mrr,by_source,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, r.workspace_id, r.trigger, r.ref ?? null, r.items, r.hit1, r.hit3, r.hit8, r.mrr, r.by_source ?? null, r.created_at ?? now());
    return db.prepare("SELECT * FROM memory_eval_runs WHERE id=?").get(id) as EvalRunRow;
  },
  /** The newest scoring of ONE workspace, optionally of one trigger. */
  latest(workspace_id: string, trigger?: EvalTrigger): EvalRunRow | undefined {
    return db.prepare(`SELECT * FROM memory_eval_runs WHERE workspace_id=? ${trigger ? "AND trigger=?" : ""} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(...(trigger ? [workspace_id, trigger] : [workspace_id])) as EvalRunRow | undefined;
  },
  list(workspace_id: string, limit = 20): EvalRunRow[] {
    return db.prepare("SELECT * FROM memory_eval_runs WHERE workspace_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(workspace_id, limit) as EvalRunRow[];
  },
  pruneBefore(before: string): number {
    return db.prepare("DELETE FROM memory_eval_runs WHERE created_at < ?").run(before).changes;
  },
};

// ───────────────────────────── the daily ledger ─────────────────────────────

export interface KpiRow {
  workspace_id: string;
  /** Local YYYY-MM-DD the numbers are for. */
  day: string;
  /** Terminals whose transcript was read that day — the denominator of the per-100 rates. */
  sessions: number;
  /** Eval hit@3, 0..1; null with no eval items. */
  find_rate: number | null;
  eval_items: number;
  /** Of the memos opened ≤15 min after a recall, the share that recall had returned; null with none opened. */
  coverage: number | null;
  opened: number;
  corrections: number;
  /** Corrections that restate a rule memory already holds, or repeat one said before. */
  repeats: number;
  repeats_per_100: number | null;
  /** ≈ tokens of memory every spawn here carries (chars / 3.75), composed at measure time. */
  tokens_per_spawn: number | null;
  rules_added: number;
  /** Median hours from a correction to a rule that answers it; null when none got one. */
  correction_to_rule_h: number | null;
  /** Corrections (last 14 days, grouped) with no rule answering them yet. */
  rules_waiting: number;
  maintenance_usd: number;
  line: string;
  /** JSON extras (per-source eval, eval harvest counts, signal counts). */
  detail: string | null;
  created_at: string;
}

export const memoryKpis = {
  put(r: Omit<KpiRow, "created_at">): KpiRow {
    db.prepare(
      `INSERT INTO memory_kpis (workspace_id,day,sessions,find_rate,eval_items,coverage,opened,corrections,repeats,repeats_per_100,
         tokens_per_spawn,rules_added,correction_to_rule_h,rules_waiting,maintenance_usd,line,detail,created_at)
       VALUES (@workspace_id,@day,@sessions,@find_rate,@eval_items,@coverage,@opened,@corrections,@repeats,@repeats_per_100,
         @tokens_per_spawn,@rules_added,@correction_to_rule_h,@rules_waiting,@maintenance_usd,@line,@detail,@created_at)
       ON CONFLICT(workspace_id,day) DO UPDATE SET sessions=excluded.sessions, find_rate=excluded.find_rate, eval_items=excluded.eval_items,
         coverage=excluded.coverage, opened=excluded.opened, corrections=excluded.corrections, repeats=excluded.repeats,
         repeats_per_100=excluded.repeats_per_100, tokens_per_spawn=excluded.tokens_per_spawn, rules_added=excluded.rules_added,
         correction_to_rule_h=excluded.correction_to_rule_h, rules_waiting=excluded.rules_waiting, maintenance_usd=excluded.maintenance_usd,
         line=excluded.line, detail=excluded.detail, created_at=excluded.created_at`,
    ).run({ ...r, created_at: now() });
    return this.get(r.workspace_id, r.day)!;
  },
  get(workspace_id: string, day: string): KpiRow | undefined {
    return db.prepare("SELECT * FROM memory_kpis WHERE workspace_id=? AND day=?").get(workspace_id, day) as KpiRow | undefined;
  },
  /** ONE workspace, newest day first. */
  list(workspace_id: string, limit = 14): KpiRow[] {
    return db.prepare("SELECT * FROM memory_kpis WHERE workspace_id=? ORDER BY day DESC LIMIT ?").all(workspace_id, limit) as KpiRow[];
  },
  /** The newest row of ONE workspace for a day at or before `day`. */
  atOrBefore(workspace_id: string, day: string): KpiRow | undefined {
    return db.prepare("SELECT * FROM memory_kpis WHERE workspace_id=? AND day<=? ORDER BY day DESC LIMIT 1").get(workspace_id, day) as KpiRow | undefined;
  },
  oldest(workspace_id: string): KpiRow | undefined {
    return db.prepare("SELECT * FROM memory_kpis WHERE workspace_id=? ORDER BY day ASC LIMIT 1").get(workspace_id) as KpiRow | undefined;
  },
  pruneBefore(day: string): number {
    return db.prepare("DELETE FROM memory_kpis WHERE day < ?").run(day).changes;
  },
};

// ───────────────────────────── rules on trial ─────────────────────────────

export type TrialStatus = "trial" | "kept" | "reverted";

export interface MemoryTrial {
  id: string;
  workspace_id: string;
  /** memory-tiers entryHash of the rule's prose — how the line is found in the index. */
  hash: string;
  text: string;
  topic: string;
  /** JSON string[]: the operator's words it answers — the same thing said again means it did not hold. */
  answers: string | null;
  /** JSON string[]: the signal and proposal ids it came from. */
  sources: string | null;
  run_id: string | null;
  status: TrialStatus;
  reason: string | null;
  /** JSON {recurred, reads, votes_up, votes_down}. */
  metrics: string | null;
  started_at: string;
  ends_at: string;
  decided_at: string | null;
}

export const memoryTrials = {
  add(t: Pick<MemoryTrial, "workspace_id" | "hash" | "text" | "topic" | "started_at" | "ends_at"> & Partial<Pick<MemoryTrial, "answers" | "sources" | "run_id">>): MemoryTrial {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO memory_trials (id,workspace_id,hash,text,topic,answers,sources,run_id,status,started_at,ends_at) VALUES (?,?,?,?,?,?,?,?, 'trial', ?,?)`,
    ).run(id, t.workspace_id, t.hash, t.text, t.topic, t.answers ?? null, t.sources ?? null, t.run_id ?? null, t.started_at, t.ends_at);
    return this.get(id)!;
  },
  get(id: string): MemoryTrial | undefined {
    return db.prepare("SELECT * FROM memory_trials WHERE id=?").get(id) as MemoryTrial | undefined;
  },
  /** ONE workspace, newest first; optionally one status. */
  list(workspace_id: string, f: { status?: TrialStatus; limit?: number } = {}): MemoryTrial[] {
    if (!workspace_id) return [];
    return db.prepare(`SELECT * FROM memory_trials WHERE workspace_id=? ${f.status ? "AND status=?" : ""} ORDER BY started_at DESC, rowid DESC LIMIT ?`)
      .all(...(f.status ? [workspace_id, f.status] : [workspace_id]), Math.max(1, Math.min(1000, f.limit ?? 200))) as MemoryTrial[];
  },
  /** Workspaces with a rule on trial — what the judge walks. */
  workspacesOnTrial(): string[] {
    return (db.prepare("SELECT DISTINCT workspace_id FROM memory_trials WHERE status='trial'").all() as { workspace_id: string }[]).map((r) => r.workspace_id);
  },
  /** Rules put on trial in ONE workspace since `since` (ISO) — the daily cap counts these. */
  startedSince(workspace_id: string, since: string): number {
    return (db.prepare("SELECT COUNT(*) n FROM memory_trials WHERE workspace_id=? AND started_at >= ?").get(workspace_id, since) as { n: number }).n;
  },
  /** Verdicts in ONE workspace in [since, until). */
  decidedIn(workspace_id: string, since: string, until: string): MemoryTrial[] {
    return db.prepare("SELECT * FROM memory_trials WHERE workspace_id=? AND decided_at >= ? AND decided_at < ? ORDER BY decided_at").all(workspace_id, since, until) as MemoryTrial[];
  },
  decide(workspace_id: string, id: string, d: { status: "kept" | "reverted"; reason: string; metrics?: string | null; at: string }): boolean {
    return db.prepare("UPDATE memory_trials SET status=?, reason=?, metrics=COALESCE(?, metrics), decided_at=? WHERE id=? AND workspace_id=? AND status='trial'")
      .run(d.status, d.reason.slice(0, 300), d.metrics ?? null, d.at, id, workspace_id).changes > 0;
  },
  setMetrics(workspace_id: string, id: string, metrics: string): void {
    db.prepare("UPDATE memory_trials SET metrics=? WHERE id=? AND workspace_id=?").run(metrics, id, workspace_id);
  },
  /** Undo of the pass that started them: they never happened. */
  remove(workspace_id: string, ids: string[]): number {
    let n = 0;
    const st = db.prepare("DELETE FROM memory_trials WHERE id=? AND workspace_id=?");
    db.transaction(() => { for (const id of ids) n += st.run(id, workspace_id).changes; })();
    return n;
  },
};
