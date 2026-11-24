/**
 * Tell each host what its own terminals are doing (protocol 1.8, wire.ts TermStatusFrame), so the host's
 * screen can say it: the menu bar item's wallpaper (desktop/hostbar.swift, HOSTS.md → Menu bar).
 *
 * The brain resolves every terminal's phase and one-liner once (term-status.ts) and publishes it on the
 * bus as `session.status`. This forwards each one to the computer the terminal runs on — and only to
 * that one: a host never hears about a terminal on another computer, which is what keeps a client's
 * work off another client's Mac. A local terminal (the brain's own) goes nowhere. On a host's hello it
 * gets the current status of every terminal it runs, so a restarted host or brain repaints at once.
 *
 * Everything external is injected, so the routing rule is tested without a link, a DB or a bus.
 */
import { TERM_STATUS_LINE_MAX, type TermStatusFrame } from "./hostlink/wire.js";
import type { TermStatus } from "./term-status.js";

export type StatusPushDeps = {
  /** The host a session runs on ("local" = the brain), or null when the session is unknown. */
  hostOf: (sessionId: string) => string | null;
  /** Live sessions on one host. */
  liveOn: (hostId: string) => string[];
  statusOf: (sessionId: string) => TermStatus | null;
  isOnline: (hostId: string) => boolean;
  send: (hostId: string, f: TermStatusFrame) => boolean;
  onStatus: (cb: (sessionId: string, status: unknown) => void) => () => void;
  onHostOnline: (cb: (hostId: string) => void) => () => void;
  localHostId: string;
};

/** The frame for one status: only the allowlisted fields, the line clipped. Pure. */
export function termStatusFrame(sessionId: string, st: Pick<TermStatus, "phase" | "word" | "line" | "needs_you" | "since">): TermStatusFrame {
  return {
    t: "term_status",
    session_id: sessionId,
    phase: st.phase,
    word: st.word,
    line: String(st.line ?? "").replace(/\s+/g, " ").trim().slice(0, TERM_STATUS_LINE_MAX),
    needs_you: !!st.needs_you,
    since: st.since,
  };
}

const isStatus = (v: unknown): v is TermStatus =>
  !!v && typeof v === "object" && typeof (v as any).phase === "string" && typeof (v as any).word === "string";

/** Subscribe. Returns an unsubscribe. */
export function startHostStatusPush(d: StatusPushDeps): () => void {
  const push = (sessionId: string, st: unknown) => {
    if (!isStatus(st)) return;
    const host = d.hostOf(sessionId);
    if (!host || host === d.localHostId || !d.isOnline(host)) return;
    d.send(host, termStatusFrame(sessionId, st));
  };
  const offs = [
    d.onStatus((id, st) => push(id, st)),
    d.onHostOnline((hostId) => {
      for (const id of d.liveOn(hostId)) {
        try { push(id, d.statusOf(id)); } catch (e: any) { console.warn(`[hosts] status push ${id.slice(0, 8)} → ${hostId}: ${e?.message ?? e}`); }
      }
    }),
  ];
  return () => { for (const off of offs) off(); };
}
