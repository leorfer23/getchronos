/**
 * Rules on trial — keep what works, revert what does not, on evidence and without a tap.
 *
 * A memory pass (src/dream-pass.ts) may turn the operator's corrections, his answers and the retro's
 * proposals into memory-index rules. Each goes in marked `<!--t:DATE-->` with a `memory_trials` row that
 * remembers the words it answers. For 7 days nothing but this module changes the line; then, judged on
 * what the daemon itself saw:
 *
 *   recurred   the correction it answers was said again, in a terminal opened after the rule went in
 *              (one that carried it) — the rule was violated, so it did not hold
 *   reads      recalls whose query names it, and reads of the branch it points at
 *   votes      `mc memo rate memory-index up|stale|wrong` since it went in
 *
 *   kept       recurred < 2: the marker comes off and the line ages like any other (clock from today)
 *   reverted   recurred ≥ 2: the line leaves the index for the archive, and its words are never proposed
 *              again (dream-pass.ts NEVER_AGAIN)
 *   overridden the line was removed or reworded by hand: the operator's edit stands, recorded as reverted
 *
 * Every verdict is one `activity` row (`memory.trial`) and lands in the day's line (memory-kpis.ts).
 * Judged at each dream slot, before passes start; a workspace whose pass is under way waits for the next.
 */
import { activity, dreamRuns, memoryClocks, memorySignals, memoryTrials, memoryUsage, notes as noteStore, sessions, workspaces } from "./store.js";
import type { MemoryTrial } from "./store.js";
import { appendNote, createNote, updateNote } from "./notes.js";
import { dropEmptySections, memLines, queryNames, LOOP_ACTOR, type MemLine } from "./dream-pass.js";
import { ARCHIVE_SLUG, INDEX_SLUG } from "./memory-tree.js";
import { clauseSimilarity } from "./retro-scan.js";
import { similarity } from "./text-similarity.js";
import { today } from "./memory-tiers.js";
import type { Workspace } from "./types.js";

/** The correction it answers, said again this many times after it went in: it did not hold. */
export const RECUR_REVERT = 2;
/** The same correction in other words (retro's SAME_ASK). */
const SAME = 0.6;
/** …or a correction that reads like the rule itself. */
const LIKE_RULE = 0.5;
/** A pass younger than this still open in the workspace: its bundle may hold the line — judge next slot. */
const OPEN_PASS_MS = 3 * 3_600_000;
const TRIAL_MARK_RE = /\s*<!--t:\d{4}-\d{2}-\d{2}-->\s*$/;

export interface TrialMetrics { recurred: number; reads: number; votes_up: number; votes_down: number }

const parse = (s: string | null): string[] => { try { const v = s ? JSON.parse(s) : []; return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

/** What the daemon saw of one rule since it went in. */
export function trialMetrics(t: MemoryTrial, indexId: string | null, branchId: string | null): TrialMetrics {
  const answers = parse(t.answers);
  const born = new Map<string, string | null>();
  const openedAfter = (sid: string | null) => {
    if (!sid) return false;
    if (!born.has(sid)) { const s = sessions.get(sid); born.set(sid, s && s.workspace_id === t.workspace_id ? s.created_at : null); }
    const at = born.get(sid);
    return !!at && at >= t.started_at;
  };
  const again = memorySignals.list(t.workspace_id, { kind: "correction", since: t.started_at, limit: 5000 })
    .filter((c) => openedAfter(c.session_id) && (answers.some((a) => clauseSimilarity(a, c.text) >= SAME) || similarity(t.text, c.text) >= LIKE_RULE));
  const recurred = new Set(again.map((c) => `${c.session_id}@${c.at}`)).size;
  const usage = memoryUsage.list(t.workspace_id, t.started_at);
  const reads = usage.filter((u) =>
    (u.kind === "recall_hit" && !!indexId && u.ref === indexId && !!u.query && queryNames(u.query, t.text))
    || (!!branchId && u.ref === branchId && (u.kind === "memo_get" || u.kind === "recall_hit"))).length;
  const votes_up = usage.filter((u) => u.ref === indexId && u.kind === "vote_up").length;
  const votes_down = usage.filter((u) => u.ref === indexId && (u.kind === "vote_stale" || u.kind === "vote_wrong")).length;
  return { recurred, reads, votes_up, votes_down };
}

function archive(ws: Workspace, text: string, reason: string, now: Date): void {
  const block = `## trial ${now.toISOString().slice(0, 16).replace("T", " ")}\n- ${text.replace(/\s+/g, " ")} — from memory-index · trial reverted: ${reason}`;
  const arc = noteStore.bySlug(ws.id, ARCHIVE_SLUG)
    ?? createNote({ workspace_id: ws.id, slug: ARCHIVE_SLUG, title: "Memory archive", body: "# Memory archive\n\nCold tier: everything taken out of this workspace's memory, with where it came from and why. Never injected.\n" });
  appendNote(arc.id, block);
}

export interface Judged { kept: number; reverted: number; open: number; skipped?: string }

/** Judge one workspace's rules on trial now. Pure of other workspaces: every read and write is this one's. */
export function judgeTrials(ws: Workspace, now = new Date()): Judged {
  const out: Judged = { kept: 0, reverted: 0, open: 0 };
  const open = memoryTrials.list(ws.id, { status: "trial" });
  if (!open.length) return out;
  if (dreamRuns.open(ws.id).some((r) => now.getTime() - Date.parse(r.created_at) < OPEN_PASS_MS)) return { ...out, open: open.length, skipped: "a memory pass is under way" };
  const at = now.toISOString();
  for (const t of open) {
    const index = noteStore.bySlug(ws.id, INDEX_SLUG);
    const lines = memLines(index?.body ?? "").filter((l) => l.bullet);
    const line: MemLine | undefined = lines.find((l) => l.hash === t.hash);
    const branchId = line?.pointer ? noteStore.bySlug(ws.id, line.pointer)?.id ?? null : null;
    const m = trialMetrics(t, index?.id ?? null, branchId);
    const metrics = JSON.stringify(m);
    const verdict = (status: "kept" | "reverted", reason: string) => {
      if (!memoryTrials.decide(ws.id, t.id, { status, reason, metrics, at })) return;
      activity.add({ topic: "memory.trial", actor: LOOP_ACTOR, workspace_id: ws.id, entity: t.id, detail: `${status}: "${t.text.slice(0, 120)}" — ${reason}` });
      if (status === "kept") out.kept++; else out.reverted++;
    };
    if (!index || !line) { verdict("reverted", "overridden — the line was removed or reworded by hand"); continue; }
    if (!line.trial) { verdict("kept", "kept by hand — the trial marker was taken off"); continue; }
    if (now.getTime() < Date.parse(t.ends_at)) { memoryTrials.setMetrics(ws.id, t.id, metrics); out.open++; continue; }
    const tally = `asked again ${m.recurred}×, read ${m.reads}×${m.votes_up || m.votes_down ? `, votes +${m.votes_up}/−${m.votes_down}` : ""}`;
    if (m.recurred >= RECUR_REVERT) {
      const reason = `no effect — ${tally} in terminals that carried it`;
      updateNote(index.id, { body: dropEmptySections(index.body.split("\n").filter((l) => l !== line.raw).join("\n")) });
      archive(ws, line.text, reason, now);
      verdict("reverted", reason);
    } else {
      updateNote(index.id, { body: index.body.split("\n").map((l) => (l === line.raw ? l.replace(TRIAL_MARK_RE, "") : l)).join("\n") });
      memoryClocks.set(ws.id, line.hash, today(now), t.started_at.slice(0, 10));
      verdict("kept", `held for 7 days — ${tally}`);
    }
  }
  return out;
}

/** Every workspace with a rule on trial — run at each dream slot, before passes start. */
export function judgeAllTrials(now = new Date()): Record<string, Judged> {
  const out: Record<string, Judged> = {};
  for (const id of memoryTrials.workspacesOnTrial()) {
    const ws = workspaces.get(id);
    if (!ws || ws.archived) continue;
    try { out[ws.slug] = judgeTrials(ws, now); } catch (e: any) { console.warn(`[memory-trial] ${ws.slug}: ${e?.message ?? e}`); }
  }
  return out;
}
