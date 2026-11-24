/**
 * The memory eval — can an agent here search memory and find what it needed?
 *
 * Memory is only worth its tokens if agents find the right rule or fact when they look. Nothing measured
 * that: the audit found recall returned 14% of the memos agents opened right after recalling. This module
 * keeps a per-workspace eval set harvested from real use, by code, and scores the real `recall()` on it.
 *
 *   harvestEval(ws, since, until)   EVAL SET. Three sources, no hand-labelling:
 *                                     opened / rediscovered  a recall, then a memo or skill opened ≤15 min
 *                                                            later in the same terminal: {query → that piece}.
 *                                                            Rediscovered = the recall had not returned it.
 *                                     ask                    a question an agent asked the operator whose
 *                                                            answer memory already held: {question → piece}.
 *                                     correction             a correction of his that restates a rule memory
 *                                                            holds: {the terminal's goal → that rule}.
 *   scoreItems / scoreEval          SCORE. The real recall() in-process, no model: hit@1/3/8 and MRR, overall
 *                                   and per source. Nightly, on demand, and around every memory pass. On the
 *                                   live DB one recall costs ~25 ms (p50), ~100 ms (p90), so a whole set is
 *                                   scored with scoreItemsAsync, which hands the event loop back after every
 *                                   recall: scoring never freezes the daemon.
 *   revealedPairs                   COVERAGE. Of the memos opened ≤15 min after a recall, the share it returned.
 *
 * Private by construction: items live in the DB (memory_eval_items), per workspace, never in the repo.
 * Every query here filters on one workspace id, and a ref is resolved only inside that workspace.
 */
import { createHash } from "node:crypto";
import {
  db, evalItems, evalRuns, lessons as lessonStore, memoryClocks, memorySignals, notes as noteStore, sessions as sessionStore,
  skills as skillStore, EVAL_CAP,
} from "./store.js";
import type { EvalItem, EvalRef, EvalRunRow, EvalSource, EvalTrigger, SourceScore } from "./store.js";
import { recall } from "./recall.js";
import { memLines, isBranch } from "./dream-pass.js";
import { ARCHIVE_SLUG, HOT_SLUG, INBOX_SLUG, INDEX_SLUG } from "./memory-tree.js";
import { WORKLOG_SLUG } from "./worklog.js";
import { isPersonaMemorySlug } from "./agent-memory.js";
import { tokens } from "./text-similarity.js";
import { normTurn } from "./turn-source.js";
import type { Note } from "./types.js";

/** A memo or skill opened this soon after a recall, in the same terminal, is what that recall was for. */
export const OPEN_WINDOW_MS = 15 * 60_000;
/** Jaccard (text-similarity tokens) at which a correction or an answer says what a memory line says. */
export const MATCH_SIM = 0.5;
/** …and never on fewer shared words than this: two short lines can overlap on one word by chance. */
export const MATCH_MIN_SHARED = 2;
/**
 * A question + answer covers a memory line when this share of the line's words are in it, on at least
 * ASK_MIN_SHARED words, ASK_MIN_FRESH of them from the answer (not the question). Tuned for precision on
 * a copy of real data: a long question and a long answer overlap a short line by chance at looser values,
 * and an item expecting the wrong piece would make the eval (and the gate on it) lie.
 */
export const ASK_CONTAIN = 0.7;
export const ASK_MIN_SHARED = 4;
export const ASK_MIN_FRESH = 2;
/** Up to this many pieces answer one item. */
const MAX_EXPECT = 3;
/** A gate below this many items says nothing: too few to tell a drop from noise. */
export const MIN_GATE_ITEMS = 10;

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const round3 = (n: number) => Math.round(n * 1000) / 1000;

// ───────────────────────────── what memory holds, as lines ─────────────────────────────

/** Memos that are not knowledge an agent should be pointed at: always-loaded, cold, or someone else's. */
const NOT_EVAL = new Set([INDEX_SLUG, HOT_SLUG, ARCHIVE_SLUG, INBOX_SLUG, WORKLOG_SLUG, "robert-brief"]);

/** A memo an eval item may expect: workspace knowledge an agent opens on demand. */
export function evalWorthy(n: Pick<Note, "slug" | "scope" | "title">): boolean {
  return n.scope !== "global" && !NOT_EVAL.has(n.slug) && !n.slug.startsWith("memory-archive") && !isPersonaMemorySlug(n.slug) && !/^Memory\s+—/.test(n.title);
}

export interface Piece {
  /** The pieces recall can return for this line, best first (an index line's branch, then the index). */
  refs: EvalRef[];
  text: string;
  /** Slug, skill slug or `lesson`, for a person reading a match. */
  where: string;
  /** When this line or row first stood in memory (ISO), when known: a memo line's clock, a skill's or lesson's creation. */
  since: string | null;
}

/**
 * Every line of this workspace's standing knowledge: index lines (pointing at their branch), branch
 * lines, other memos' lines, active skills (name + description) and active lessons. Hot is left out —
 * it is rebuilt every pass and says what is live, not what holds.
 */
export function memoryPieces(workspace_id: string): Piece[] {
  const out: Piece[] = [];
  const all = noteStore.list(workspace_id).filter((n) => n.workspace_id === workspace_id && n.scope !== "global");
  const bySlug = new Map(all.map((n) => [n.slug, n]));
  const clocks = memoryClocks.map(workspace_id);
  const firstSeen = (hash: string) => { const c = clocks.get(hash); return c ? `${c.first_seen}T00:00:00.000Z` : null; };
  const index = bySlug.get(INDEX_SLUG);
  if (index) {
    for (const l of memLines(index.body)) {
      if (!l.bullet || !l.text) continue;
      const branch = l.pointer ? bySlug.get(l.pointer) : undefined;
      out.push({ refs: [...(branch ? [{ kind: "note" as const, ref: branch.id }] : []), { kind: "note", ref: index.id }], text: l.text, where: INDEX_SLUG, since: firstSeen(l.hash) });
    }
  }
  for (const n of all) {
    if (n.slug === INDEX_SLUG || !(isBranch(n) || evalWorthy(n))) continue;
    for (const l of memLines(n.body)) if (l.text && tokens(l.text).size >= 2) out.push({ refs: [{ kind: "note", ref: n.id }], text: l.text, where: n.slug, since: firstSeen(l.hash) });
  }
  for (const s of skillStore.active(workspace_id)) {
    if (s.workspace_id !== workspace_id) continue;
    out.push({ refs: [{ kind: "skill", ref: s.id }], text: `${s.name} — ${s.description ?? ""}`, where: s.slug, since: s.created_at });
  }
  for (const l of lessonStore.list({ workspace_id, state: "active" })) {
    if (l.workspace_id !== workspace_id) continue;
    out.push({ refs: [{ kind: "lesson", ref: l.id }], text: l.rule, where: "lesson", since: l.created_at });
  }
  return out;
}

/** The one piece that best says what `text` says, or null — for "when did a rule for this appear". */
export function bestPiece(text: string, pieces: Piece[], min = MATCH_SIM): Piece | null {
  const t = tokens(text);
  let best: Piece | null = null;
  let score = 0;
  for (const p of pieces) {
    const pt = tokens(p.text);
    if (shared(t, pt) < MATCH_MIN_SHARED) continue;
    const s = jaccard(t, pt);
    if (s >= min && s > score) { best = p; score = s; }
  }
  return best;
}

const shared = (a: Set<string>, b: Set<string>) => { let n = 0; for (const t of a) if (b.has(t)) n++; return n; };
const jaccard = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return 0;
  const s = shared(a, b);
  return s / (a.size + b.size - s);
};

function uniqueRefs(scored: { piece: Piece; score: number }[]): EvalRef[] {
  const out: EvalRef[] = [];
  const seen = new Set<string>();
  for (const { piece } of scored.sort((a, b) => b.score - a.score)) {
    for (const r of piece.refs) {
      const k = `${r.kind}:${r.ref}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(r);
    }
    if (out.length >= MAX_EXPECT) break;
  }
  return out.slice(0, MAX_EXPECT);
}

/** The pieces that say what `text` says (a correction restating a rule), best first. */
export function matchPieces(text: string, pieces: Piece[], min = MATCH_SIM): EvalRef[] {
  const t = tokens(text);
  if (t.size < MATCH_MIN_SHARED) return [];
  const scored: { piece: Piece; score: number }[] = [];
  for (const p of pieces) {
    const pt = tokens(p.text);
    if (shared(t, pt) < MATCH_MIN_SHARED) continue;
    const score = jaccard(t, pt);
    if (score >= min) scored.push({ piece: p, score });
  }
  return uniqueRefs(scored);
}

/**
 * The pieces that already held the answer to a question an agent asked the operator. Either the answer
 * itself says what a line says, or most of a line's words are in the question and answer together and
 * the answer brings at least two of them (a line that only echoes the question did not answer it).
 */
export function matchAnswer(question: string, answer: string, pieces: Piece[]): EvalRef[] {
  const q = tokens(question);
  const a = tokens(answer);
  const qa = new Set([...q, ...a]);
  const fresh = new Set([...a].filter((x) => !q.has(x)));
  const scored: { piece: Piece; score: number }[] = [];
  for (const p of pieces) {
    const pt = tokens(p.text);
    if (!pt.size) continue;
    if (a.size >= MATCH_MIN_SHARED && shared(a, pt) >= MATCH_MIN_SHARED && jaccard(a, pt) >= MATCH_SIM) { scored.push({ piece: p, score: 1 + jaccard(a, pt) }); continue; }
    const s = shared(pt, qa);
    if (s >= ASK_MIN_SHARED && s / pt.size >= ASK_CONTAIN && shared(pt, fresh) >= ASK_MIN_FRESH) scored.push({ piece: p, score: s / pt.size });
  }
  return uniqueRefs(scored);
}

// ───────────────────────────── revealed preference: recall, then open ─────────────────────────────

export interface RevealedPair {
  recall_id: number;
  session_id: string;
  query: string;
  at: string;
  opened: EvalRef;
  /** The slug opened, for the signal a miss leaves. */
  slug: string;
  /** Did that recall return it? */
  returned: boolean;
}

/**
 * Each memo or skill an agent opened ≤15 min after a recall in the same terminal, paired with that
 * recall (the latest one before the open). Recalls in [since, until); opens may run 15 min past until.
 * Always-loaded and cold memos are left out: opening them is not what a search is for.
 */
export function revealedPairs(workspace_id: string, since: string, until: string): RevealedPair[] {
  if (!workspace_id) return [];
  const until2 = new Date(Date.parse(until) + OPEN_WINDOW_MS).toISOString();
  const rows = db.prepare(
    `SELECT id, kind, ref_kind, ref, query, session_id, ts FROM memory_usage
     WHERE workspace_id=? AND ts >= ? AND ts < ? AND session_id IS NOT NULL
       AND kind IN ('recall','recall_hit','memo_get','skill_view')
     ORDER BY session_id, id`,
  ).all(workspace_id, since, until2) as { id: number; kind: string; ref_kind: string | null; ref: string | null; query: string | null; session_id: string; ts: string }[];
  const out: RevealedPair[] = [];
  let last: { id: number; session_id: string; query: string; ts: string; hits: Set<string>; opened: Set<string> } | null = null;
  for (const r of rows) {
    if (!last || last.session_id !== r.session_id) last = null;
    if (r.kind === "recall") {
      last = r.query && r.ts < until ? { id: r.id, session_id: r.session_id, query: r.query, ts: r.ts, hits: new Set(), opened: new Set() } : null;
      continue;
    }
    if (!last) continue;
    if (r.kind === "recall_hit") {
      if (r.query === last.query && r.ref) last.hits.add(`${r.ref_kind}:${r.ref}`);
      continue;
    }
    if (!r.ref || Date.parse(r.ts) - Date.parse(last.ts) > OPEN_WINDOW_MS) continue;
    const kind = r.kind === "skill_view" ? "skill" : "note";
    const key = `${kind}:${r.ref}`;
    if (last.opened.has(key)) continue;
    last.opened.add(key);
    let slug: string | null = null;
    if (kind === "note") {
      const n = noteStore.get(r.ref);
      if (n && n.workspace_id === workspace_id && (evalWorthy(n) || isBranch(n))) slug = n.slug;
    } else {
      const s = skillStore.get(r.ref);
      if (s && s.workspace_id === workspace_id) slug = s.slug;
    }
    if (!slug) continue;
    out.push({ recall_id: last.id, session_id: last.session_id, query: last.query, at: last.ts, opened: { kind, ref: r.ref }, slug, returned: last.hits.has(key) });
  }
  return out;
}

/** Of the memos opened right after a recall, how many it had returned. */
export function coverageOf(pairs: RevealedPair[]): { opened: number; returned: number; coverage: number | null } {
  const returned = pairs.filter((p) => p.returned).length;
  return { opened: pairs.length, returned, coverage: pairs.length ? round3(returned / pairs.length) : null };
}

// ───────────────────────────── the eval set ─────────────────────────────

const itemKey = (query: string, expect: EvalRef[]) =>
  sha(`${normTurn(query)}|${expect.map((e) => `${e.kind}:${e.ref}`).sort().join(",")}`);

/** What a terminal set out to do, as the query an agent would have recalled at its start. */
function goalOf(session_id: string | null, workspace_id: string): string | null {
  if (!session_id) return null;
  const s = sessionStore.get(session_id);
  if (!s || s.workspace_id !== workspace_id) return null;
  const g = (s.goal || s.spawn_goal || s.title || "").replace(/\s+/g, " ").trim();
  return tokens(g).size >= 2 ? g : null;
}

export interface EvalHarvest { added: number; seen: number; by_source: Partial<Record<EvalSource, number>>; opened: number; returned: number; coverage: number | null; capped: number }

/**
 * Add what [since, until) taught to this workspace's eval set. Ask and correction items come from
 * signals harvested first (memory-signals.ts), whose `matched` already names the pieces. Idempotent: an
 * item seen again is bumped, not duplicated. The set is capped at EVAL_CAP, oldest out.
 */
export function harvestEval(workspace_id: string, since: string, until: string, pairs = revealedPairs(workspace_id, since, until)): EvalHarvest {
  const out: EvalHarvest = { added: 0, seen: 0, by_source: {}, ...coverageOf(pairs), capped: 0 };
  const put = (source: EvalSource, query: string, expect: EvalRef[], session_id: string | null, at: string) => {
    if (!query.trim() || !expect.length) return;
    const r = evalItems.upsert(workspace_id, { source, query, expect, key: itemKey(query, expect), session_id, at });
    if (r === "added") { out.added++; out.by_source[source] = (out.by_source[source] ?? 0) + 1; } else out.seen++;
  };
  for (const p of pairs) put(p.returned ? "opened" : "rediscovered", p.query, [p.opened], p.session_id, p.at);
  for (const s of memorySignals.list(workspace_id, { kind: "ask", since, until })) {
    const m = parseRefs(s.matched);
    if (m.length) put("ask", s.text, m, s.session_id, s.at);
  }
  for (const s of memorySignals.list(workspace_id, { kind: "correction", since, until })) {
    const m = parseRefs(s.matched);
    const goal = m.length ? goalOf(s.session_id, workspace_id) : null;
    if (goal) put("correction", goal, m, s.session_id, s.at);
  }
  out.capped = evalItems.cap(workspace_id, EVAL_CAP);
  return out;
}

export function parseRefs(json: string | null | undefined): EvalRef[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((r) => r && typeof r.ref === "string" && ["note", "skill", "lesson", "session"].includes(r.kind)) : [];
  } catch { return []; }
}

// ───────────────────────────── scoring ─────────────────────────────

/** Does this piece still exist, in this workspace? */
export function refAlive(workspace_id: string, r: EvalRef): boolean {
  const own = (x: { workspace_id: string | null } | undefined) => !!x && x.workspace_id === workspace_id;
  switch (r.kind) {
    case "note": return own(noteStore.get(r.ref));
    case "skill": { const s = skillStore.get(r.ref); return own(s) && s!.status === "active"; }
    case "lesson": { const l = lessonStore.get(r.ref); return own(l) && l!.state === "active"; }
    case "session": return own(sessionStore.get(r.ref));
    default: return false;
  }
}

export interface EvalScore {
  items: number;
  hit1: number | null;
  hit3: number | null;
  hit8: number | null;
  mrr: number | null;
  by_source: Partial<Record<EvalSource, SourceScore>>;
}

/**
 * Where the real recall() puts the first piece this item expects: 1..8, or 0 when it is not among the
 * hits. Pure read — recall() records nothing (the route does), so scoring never counts as use.
 */
export function rankOf(workspace_id: string, it: EvalItem): number {
  const want = new Set(it.expect.map((e) => `${e.kind}:${e.ref}`));
  return recall(workspace_id, it.query, 8).findIndex((h) => !!h.source_ref && want.has(`${h.kind}:${h.source_ref}`)) + 1;
}

/** An item is a hit at k when its rank is 1..k. */
function tally(items: EvalItem[], ranks: number[]): EvalScore {
  let h1 = 0, h3 = 0, h8 = 0, rr = 0;
  const by: Partial<Record<EvalSource, SourceScore>> = {};
  items.forEach((it, i) => {
    const rank = ranks[i];
    const s = (by[it.source] ??= { items: 0, hit1: 0, hit3: 0, hit8: 0 });
    s.items++;
    if (rank === 1) { h1++; s.hit1++; }
    if (rank >= 1 && rank <= 3) { h3++; s.hit3++; }
    if (rank >= 1) { h8++; s.hit8++; rr += 1 / rank; }
  });
  const n = items.length;
  const frac = (x: number) => (n ? round3(x / n) : null);
  for (const s of Object.values(by)) if (s) { s.hit1 = round3(s.hit1 / s.items); s.hit3 = round3(s.hit3 / s.items); s.hit8 = round3(s.hit8 / s.items); }
  return { items: n, hit1: frac(h1), hit3: frac(h3), hit8: frac(h8), mrr: frac(rr), by_source: by };
}

/** Score a small set in one go (a test, the synthetic fixture). A workspace's whole set goes through scoreItemsAsync. */
export function scoreItems(workspace_id: string, items: EvalItem[]): EvalScore {
  return tally(items, items.map((it) => rankOf(workspace_id, it)));
}

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Score a set, handing the event loop back after every recall: the daemon keeps serving while it runs. */
export async function scoreItemsAsync(workspace_id: string, items: EvalItem[]): Promise<EvalScore> {
  const ranks: number[] = [];
  for (const it of items) {
    ranks.push(rankOf(workspace_id, it));
    await breathe();
  }
  return tally(items, ranks);
}

/** The items whose answer still exists — an item about a memo that is gone measures nothing now. */
export function liveItems(workspace_id: string, items = evalItems.list(workspace_id)): { live: EvalItem[]; dead: EvalItem[] } {
  const live: EvalItem[] = [];
  const dead: EvalItem[] = [];
  for (const it of items) (it.expect.some((e) => refAlive(workspace_id, e)) ? live : dead).push(it);
  return { live, dead };
}

/** Score this workspace's eval set now and keep the result. Items whose answer is gone are dropped from the set. */
export async function scoreEval(workspace_id: string, trigger: EvalTrigger, ref: string | null = null): Promise<EvalScore & { run: EvalRunRow }> {
  const { live, dead } = liveItems(workspace_id);
  if (dead.length && (trigger === "nightly" || trigger === "manual")) evalItems.remove(workspace_id, dead.map((d) => d.id));
  const s = await scoreItemsAsync(workspace_id, live);
  const run = evalRuns.add({ workspace_id, trigger, ref, items: s.items, hit1: s.hit1, hit3: s.hit3, hit8: s.hit8, mrr: s.mrr, by_source: JSON.stringify(s.by_source) });
  return { ...s, run };
}

export const pct = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(x * 100)}%`);
