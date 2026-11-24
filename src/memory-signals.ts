/**
 * Capture — what memory should learn from, read by code out of what happened in one workspace. No model.
 *
 * One harvest reads a window of one workspace (the day, nightly) and leaves one `memory_signals` row per
 * thing that happened, keyed so a second read of the same window adds nothing:
 *
 *   correction  a clause the operator typed that corrects how the work is done (retro-scan.ts isCorrection),
 *               in a terminal transcript, the daemon's own typed lines taken out (turn-source.ts). `matched`
 *               names the memory lines that already said it — a restated rule.
 *   ask         a question an agent asked him — Claude Code's question dialog in the transcript, or an `mc
 *               ask` row he answered — with his answer. `matched` names the pieces that already held it.
 *   miss        a recall that found nothing, or one that missed the memo the agent opened right after.
 *   vote        `mc memo rate <slug> up|stale|wrong` (memory_usage, src/memory-usage.ts).
 *   verifier    a verifier round typed back into a terminal, with the checks that failed.
 *
 * The measuring half (memory-eval.ts, memory-kpis.ts) reads them for the eval set and the daily numbers.
 * Signals hold private words, so they stay in the DB, behind the same wall as everything else here.
 */
import { createHash } from "node:crypto";
import { db, memorySignals } from "./store.js";
import type { SignalKind } from "./store.js";
import type { Workspace } from "./types.js";
import { readTerminals, verifierWeek, type GatherDeps, type TerminalsRead } from "./retro-pass.js";
import { isCorrection } from "./retro-scan.js";
import { normTurn } from "./turn-source.js";
import { matchAnswer, matchPieces, memoryPieces, revealedPairs, type Piece, type RevealedPair } from "./memory-eval.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const iso = (ms: number) => new Date(ms).toISOString();
const oneLine = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

export interface SignalHarvest {
  sessions_read: number;
  sessions_typed: number;
  operator_turns: number;
  /** New rows, by kind (a row already there is not counted again). */
  added: Partial<Record<SignalKind, number>>;
  /** What the window held, by kind, new or not. */
  seen: Partial<Record<SignalKind, number>>;
}

/**
 * Harvest [since, until) of one workspace into signals. `pieces` (memory as it stands) and `pairs` (the
 * window's recall → open pairs) are passed in when the caller already has them.
 */
export async function harvestSignals(
  ws: Pick<Workspace, "id">,
  since: string,
  until: string,
  o: { deps?: GatherDeps; pieces?: Piece[]; pairs?: RevealedPair[]; read?: TerminalsRead } = {},
): Promise<SignalHarvest & { read: TerminalsRead }> {
  const read = o.read ?? (await readTerminals(ws, since, until, o.deps));
  const pieces = o.pieces ?? memoryPieces(ws.id);
  const pairs = o.pairs ?? revealedPairs(ws.id, since, until);
  const out: SignalHarvest = { sessions_read: read.read, sessions_typed: read.typedIn, operator_turns: read.operatorTurns, added: {}, seen: {} };
  const put = (kind: SignalKind, s: Parameters<typeof memorySignals.add>[0]) => {
    out.seen[kind] = (out.seen[kind] ?? 0) + 1;
    if (memorySignals.add(s)) out.added[kind] = (out.added[kind] ?? 0) + 1;
  };
  const refs = (r: ReturnType<typeof matchPieces>) => (r.length ? JSON.stringify(r) : null);

  // His corrections, once per clause per turn.
  for (const x of read.said) {
    if (!isCorrection(x.text)) continue;
    put("correction", {
      workspace_id: ws.id, kind: "correction", key: `c:${x.session_id}:${x.at}:${sha(normTurn(x.text))}`,
      text: x.text, detail: x.line ? oneLine(x.line) : null, session_id: x.session_id, at: iso(x.at), matched: refs(matchPieces(x.text, pieces)),
    });
  }

  // Questions agents asked him: the question dialog in a transcript, and `mc ask` rows he answered.
  for (const a of read.asks) {
    put("ask", {
      workspace_id: ws.id, kind: "ask", key: `a:${a.session_id}:${a.at}:${sha(normTurn(a.question))}`,
      text: oneLine(a.question), detail: oneLine(a.answer), session_id: a.session_id, at: iso(a.at), matched: refs(matchAnswer(a.question, a.answer, pieces)),
    });
  }
  const answered = db.prepare(
    `SELECT id, session_id, question, answer, answered_at FROM asks
     WHERE workspace_id = ? AND status = 'answered' AND answer IS NOT NULL AND answered_at >= ? AND answered_at < ?
     ORDER BY answered_at LIMIT 1000`,
  ).all(ws.id, since, until) as { id: string; session_id: string | null; question: string; answer: string; answered_at: string }[];
  for (const a of answered) {
    put("ask", {
      workspace_id: ws.id, kind: "ask", key: `q:${a.id}`, text: oneLine(a.question), detail: oneLine(a.answer),
      session_id: a.session_id, at: a.answered_at, matched: refs(matchAnswer(a.question, a.answer, pieces)),
    });
  }

  // Recall misses: a query that found nothing, and a recall that missed the memo opened right after it.
  const empty = db.prepare(
    `SELECT id, query, session_id, ts FROM memory_usage
     WHERE workspace_id = ? AND kind = 'recall' AND hits = 0 AND query IS NOT NULL AND ts >= ? AND ts < ? ORDER BY id LIMIT 2000`,
  ).all(ws.id, since, until) as { id: number; query: string; session_id: string | null; ts: string }[];
  for (const m of empty) put("miss", { workspace_id: ws.id, kind: "miss", key: `m:${m.id}`, text: m.query, session_id: m.session_id, at: m.ts });
  for (const p of pairs) {
    if (p.returned) continue;
    put("miss", {
      workspace_id: ws.id, kind: "miss", key: `r:${p.recall_id}:${p.opened.kind}:${p.opened.ref}`, text: p.query, detail: `opened ${p.slug}`,
      ref_kind: p.opened.kind, ref: p.opened.ref, session_id: p.session_id, at: p.at,
    });
  }

  // Votes.
  const votes = db.prepare(
    `SELECT id, kind, ref_kind, ref, query, session_id, ts FROM memory_usage
     WHERE workspace_id = ? AND kind IN ('vote_up','vote_stale','vote_wrong') AND ts >= ? AND ts < ? ORDER BY id LIMIT 2000`,
  ).all(ws.id, since, until) as { id: number; kind: string; ref_kind: string | null; ref: string | null; query: string | null; session_id: string | null; ts: string }[];
  for (const v of votes) {
    put("vote", {
      workspace_id: ws.id, kind: "vote", key: `v:${v.id}`, text: v.query || v.kind.replace("vote_", ""), detail: v.kind,
      ref_kind: v.ref_kind, ref: v.ref, session_id: v.session_id, at: v.ts,
    });
  }

  // Verifier rounds typed back into this workspace's terminals.
  for (const r of verifierWeek(ws.id, since, until)) {
    put("verifier", {
      workspace_id: ws.id, kind: "verifier", key: `f:${r.at}:${r.session_id ?? ""}`, text: r.names.length ? r.names.join(", ") : "verifier round",
      detail: r.reason ? oneLine(r.reason) : null, session_id: r.session_id, at: r.at,
    });
  }
  return { ...out, read };
}
