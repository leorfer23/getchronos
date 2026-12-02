/**
 * A draft that went out is told to the terminal that left it. The Slack triage sees that the operator
 * sent it himself (draft-outbox.ts settleSentElsewhere), or he pressed Send on the Desk; either way the
 * row settles, but the terminal kept asking him to send it until he came and typed "ya lo mandé"
 * (his words, 2026-12-02: he should not have to say so).
 *
 * One line per terminal, covering every draft of its that went out, once per draft (kv
 * `draft.told:<id>`). Never over an open question or a menu, never mid-turn, never just after somebody
 * typed into it: it waits for the next tick, for up to WINDOW_MS. A closed terminal is told nothing.
 *
 * The line carries the agent's own words (the draft) and nothing the triage read in Slack: its evidence
 * is other people's text, one model removed, and has no business being typed into a terminal.
 */
import { asks, kv, sessions } from "./store.js";
import { drafts, type DraftRow } from "./store/drafts.js";
import { FOLLOWUP_QUIET_MS } from "./inbox-dispatch.js";
import { statusOf } from "./term-status.js";
import { isLive, operatorSaidAt, sendInput, sessionActivity } from "./terminal.js";

export const DRAFT_SENT_BY = "draft-sent";
const WINDOW_MS = 12 * 3_600_000;
const TICK_MS = 60_000;
const KEY = (id: string) => `draft.told:${id}`;

export type TellDeps = {
  send?: (sessionId: string, text: string) => string | null;
  phase?: (sessionId: string) => string | null;
  alive?: (sessionId: string) => boolean;
  lastTyped?: (sessionId: string) => number | null;
  openAsks?: (sessionId: string) => number;
};
const real: Required<TellDeps> = {
  send: (id, text) => sendInput(id, { text }, DRAFT_SENT_BY),
  phase: (id) => statusOf(id)?.phase ?? null,
  alive: isLive,
  lastTyped: (id) => Math.max(operatorSaidAt(id) ?? 0, sessionActivity(id).last_in ?? 0) || null,
  openAsks: (id) => asks.openForSession(id).length,
};

/** What the terminal is told. One line: a pty submits on a newline. */
export function sentText(rows: Pick<DraftRow, "id" | "kind" | "text" | "channel" | "to_addr">[]): string {
  const one = (d: (typeof rows)[number]) => {
    const t = d.text.replace(/\s+/g, " ").trim();
    return `${d.kind === "email" ? "email" : "Slack"} draft to ${d.to_addr ?? d.channel ?? "?"} «${t.length > 100 ? t.slice(0, 99) + "…" : t}»`;
  };
  return (
    `✅ Chronos: he already answered there himself, so do not ask him to send — ${rows.map(one).join(" · ")}. ` +
    "Read what he posted when you can: his version is the one that counts. Only if it leaves out something your draft had and it still matters, say that in one line. " +
    "Nothing else waits on him → file `mc outcome` again with `--ask none` and `mc goal done`. " +
    "Something else does → end your turn with only that."
  );
}

/** One pass. Returns the terminals told. */
export function tellSentDrafts(nowMs = Date.now(), deps: TellDeps = {}): string[] {
  const d = { ...real, ...deps };
  const bySession = new Map<string, DraftRow[]>();
  for (const r of drafts.seenSent(new Date(nowMs - WINDOW_MS).toISOString())) {
    if (kv.get(KEY(r.id))) continue;
    bySession.set(r.session_id!, [...(bySession.get(r.session_id!) ?? []), r]);
  }
  const told: string[] = [];
  for (const [sid, all] of bySession) {
    const s = sessions.get(sid);
    if (!s || s.ended_at || !d.alive(sid)) continue;
    const rows = all.filter((r) => r.workspace_id === s.workspace_id); // the client wall, once more on read
    if (!rows.length) continue;
    // Unlike an inbox follow-up, `decide` is fine: "send the draft?" is the very thing this answers.
    const ph = d.phase(sid);
    if (ph !== "your_turn" && ph !== "review" && ph !== "decide") continue;
    if (d.openAsks(sid) > 0) continue;
    const typed = d.lastTyped(sid);
    if (typed && nowMs - typed < FOLLOWUP_QUIET_MS) continue;
    const err = d.send(sid, sentText(rows));
    if (err) { console.warn(`[draft-sent] ${sid.slice(0, 8)}: ${err} — next tick`); continue; }
    for (const r of rows) kv.set(KEY(r.id), new Date(nowMs).toISOString());
    told.push(sid);
  }
  return told;
}

export function startDraftSentTell(): void {
  setInterval(() => {
    try { tellSentDrafts(); } catch (e: any) { console.warn("[draft-sent]", e?.message ?? e); }
  }, TICK_MS).unref();
}
