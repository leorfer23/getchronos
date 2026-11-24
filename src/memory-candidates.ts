/**
 * What a memory pass may turn into rules — the signals section of the dream bundle (src/dream-pass.ts).
 *
 * The measuring half (memory-signals.ts) leaves one row per thing that happened. A pass shows the dreamer
 * the ones no pass has taken in yet, grouped and bounded, each with a short id it cites when it writes a
 * rule (`plan.rules[].from`): the operator's corrections (grouped when he said the same thing again),
 * questions agents asked him, recall misses, stale/wrong votes, verifier rounds, and the retro's pending
 * proposals — which flow through here instead of waiting on a tap. Also the rules on trial now (kept as
 * they are) and the ones reverted before (never again in those words), and how many rules today still has.
 *
 * Everything here is this workspace's own, and every text a model will read goes through guard().
 */
import { memorySignals, memoryTrials, notes as noteStore, skills as skillStore } from "./store.js";
import type { MemorySignal } from "./store.js";
import { retroProposals } from "./store/retro.js";
import { clauseSimilarity } from "./retro-scan.js";
import { guard } from "./guard.js";

/**
 * New rules a workspace may put on trial in one local day. `CHRONOS_MEMORY_RULES_PER_DAY=0` is the kill
 * switch: passes still file, prune and rank memory, but no rule goes into the index.
 */
export const RULES_PER_DAY = ((v) => (v != null && v !== "" && Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : 5))(process.env.CHRONOS_MEMORY_RULES_PER_DAY);
/** Where a rule lands in the index when the dreamer names no topic — the retro's heading, kept. */
export const RULES_TOPIC = "Operator rules";
/** A signal this old that no pass took in has had its chance. */
export const SIGNAL_DAYS = 14;
/** The same correction said again (retro's SAME_ASK, clause similarity). */
const SAME = 0.6;
const CAP = { corrections: 20, asks: 15, misses: 15, votes: 15, reverted: 20 };

/** One short id the dreamer may cite: the row it names, and every way the operator said that thing. */
export interface ShownRef { kind: "signal" | "proposal"; id: string; texts: string[] }
/** What a bundle showed: short id → the row, and every row it showed — consumed or decided at apply. */
export interface ShownSignals { ids: Record<string, ShownRef>; signals: string[]; proposals: string[] }

export interface BundleSignals {
  corrections: { id: string; also: string[]; text: string; times: number; terminals: number; restates: string[] }[];
  asks: { id: string; question: string; answer: string; memory_had: string[] }[];
  misses: { id: string; query: string; opened: string | null; times: number }[];
  votes: { id: string; memo: string | null; vote: string; why: string | null }[];
  verifier: { id: string; checks: string; times: number }[];
  proposals: { id: string; rule: string; why: string | null; evidence: number }[];
  trials: { text: string; since: string; days_left: number }[];
  reverted: { text: string; why: string | null }[];
  rules_left_today: number;
}

/** The local calendar day's start, as ISO. */
export function localDayStart(now: Date): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
}

/** Rules this workspace may still put on trial today. */
export function rulesLeftToday(workspace_id: string, now = new Date()): number {
  return Math.max(0, RULES_PER_DAY - memoryTrials.startedSince(workspace_id, localDayStart(now)));
}

const shortId = (prefix: "s" | "p", id: string) => `${prefix}${id.replace(/-/g, "").slice(0, 8)}`;

function refsOf(workspace_id: string, matched: string | null): string[] {
  if (!matched) return [];
  let refs: { kind?: string; ref?: string }[] = [];
  try { refs = JSON.parse(matched); } catch { return []; }
  const out: string[] = [];
  for (const r of Array.isArray(refs) ? refs : []) {
    if (r?.kind === "note") { const n = noteStore.get(String(r.ref)); if (n && n.workspace_id === workspace_id) out.push(n.slug); }
    else if (r?.kind === "skill") { const s = skillStore.get(String(r.ref)); if (s && s.workspace_id === workspace_id) out.push(`skill ${s.slug}`); }
    else if (r?.kind === "lesson") out.push("a lesson");
  }
  return [...new Set(out)];
}

/** The signals no pass has taken in yet, by kind, from the last SIGNAL_DAYS days. */
export function freshSignals(workspace_id: string, now = new Date()): MemorySignal[] {
  return memorySignals.list(workspace_id, { since: new Date(now.getTime() - SIGNAL_DAYS * 86_400_000).toISOString(), unconsumed: true, limit: 2000 });
}

/** One workspace's bundle section, and the map apply reads back. */
export function bundleSignals(workspace_id: string, now = new Date()): { bundle: BundleSignals; shown: ShownSignals } {
  const g = (t: string | null | undefined) => (t == null ? null : guard(t, "dream-bundle signals", workspace_id));
  const shown: ShownSignals = { ids: {}, signals: [], proposals: [] };
  const show = (s: MemorySignal, texts = [s.text]) => { const id = shortId("s", s.id); shown.ids[id] = { kind: "signal", id: s.id, texts }; shown.signals.push(s.id); return id; };
  const fresh = freshSignals(workspace_id, now);
  const of = (k: MemorySignal["kind"]) => fresh.filter((s) => s.kind === k);

  // Corrections: one group per thing said, most-said first; any id of a group cites the whole group.
  const groups: { rep: MemorySignal; all: MemorySignal[] }[] = [];
  for (const c of of("correction")) {
    const grp = groups.find((x) => clauseSimilarity(x.rep.text, c.text) >= SAME);
    if (grp) { grp.all.push(c); if (c.text.length < grp.rep.text.length) grp.rep = c; } else groups.push({ rep: c, all: [c] });
  }
  groups.sort((a, b) => b.all.length - a.all.length);
  const corrections = groups.slice(0, CAP.corrections).map((grp) => {
    const texts = [...new Set(grp.all.map((x) => x.text))];
    const ids = grp.all.map((x) => show(x, texts));
    return {
      id: shortId("s", grp.rep.id), also: ids.filter((x) => x !== shortId("s", grp.rep.id)), text: g(grp.rep.text)!,
      times: grp.all.length, terminals: new Set(grp.all.map((s) => s.session_id)).size,
      restates: [...new Set(grp.all.flatMap((s) => refsOf(workspace_id, s.matched)))],
    };
  });

  const asks = of("ask").slice(-CAP.asks).map((a) => ({ id: show(a), question: g(a.text)!, answer: g(a.detail ?? "")!, memory_had: refsOf(workspace_id, a.matched) }));

  // Misses: the same query asked again is one line.
  const missGroups = new Map<string, MemorySignal[]>();
  for (const m of of("miss")) {
    const key = m.text.trim().toLowerCase();
    (missGroups.get(key) ?? missGroups.set(key, []).get(key)!).push(m);
  }
  const misses = [...missGroups.values()].sort((a, b) => b.length - a.length).slice(0, CAP.misses).map((ms) => {
    ms.forEach((m) => show(m));
    const opened = ms.find((m) => m.detail?.startsWith("opened "))?.detail?.slice("opened ".length) ?? null;
    return { id: shortId("s", ms[0].id), query: g(ms[0].text)!, opened, times: ms.length };
  });

  const votes = of("vote").filter((v) => v.detail !== "vote_up").slice(-CAP.votes).map((v) => ({
    id: show(v), memo: v.ref ? noteStore.get(v.ref)?.workspace_id === workspace_id ? noteStore.get(v.ref)!.slug : null : null,
    vote: (v.detail ?? "").replace("vote_", ""), why: v.text === (v.detail ?? "").replace("vote_", "") ? null : g(v.text),
  }));
  // An up vote needs nothing done: it is taken in with the pass, never shown.
  for (const v of of("vote")) if (v.detail === "vote_up") shown.signals.push(v.id);

  const byCheck = new Map<string, MemorySignal[]>();
  for (const v of of("verifier")) (byCheck.get(v.text) ?? byCheck.set(v.text, []).get(v.text)!).push(v);
  const verifier = [...byCheck.entries()].sort((a, b) => b[1].length - a[1].length).map(([checks, vs]) => {
    vs.forEach((v) => show(v));
    return { id: shortId("s", vs[0].id), checks, times: vs.length };
  });

  // The retro's pending rules: the strongest first, at most twice what today can still take.
  const left = rulesLeftToday(workspace_id, now);
  const proposals = retroProposals.list(workspace_id, { status: "pending", kind: "rule" })
    .sort((a, b) => b.evidence - a.evidence || a.created_at.localeCompare(b.created_at))
    .slice(0, left * 2)
    .map((p) => {
      const id = shortId("p", p.id);
      shown.ids[id] = { kind: "proposal", id: p.id, texts: [...new Set([p.match, p.text].filter((x): x is string => !!x))] };
      shown.proposals.push(p.id);
      return { id, rule: g(p.text)!, why: g(p.detail), evidence: p.evidence };
    });

  const trials = memoryTrials.list(workspace_id, { status: "trial" }).map((t) => ({
    text: g(t.text)!, since: t.started_at.slice(0, 10), days_left: Math.max(0, Math.ceil((Date.parse(t.ends_at) - now.getTime()) / 86_400_000)),
  }));
  const reverted = memoryTrials.list(workspace_id, { status: "reverted", limit: CAP.reverted }).map((t) => ({ text: g(t.text)!, why: t.reason }));

  return { bundle: { corrections, asks, misses, votes, verifier, proposals, trials, reverted, rules_left_today: left }, shown };
}

/** What a run recorded it showed. */
export function parseShown(json: string | null | undefined): ShownSignals {
  try {
    const v = json ? JSON.parse(json) : null;
    if (v && typeof v === "object" && v.ids && Array.isArray(v.signals) && Array.isArray(v.proposals)) return v as ShownSignals;
  } catch {}
  return { ids: {}, signals: [], proposals: [] };
}
