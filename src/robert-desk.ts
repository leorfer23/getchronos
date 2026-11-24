/**
 * Robert said or did something nobody typed to him — a wake, an ask he triaged, a watch check. With
 * `robert.desk_posts` on it goes in the chat thread (phone, voice call). Off (the default) it is held:
 * he reads terminals, not the chat, so unprompted posts piled up unread. The Desk's panel never draws
 * these posts either way — it shows the moves he made (deskLog, below), with these words as their "why".
 *
 * Callers go through his outbox (src/robert-outbox.ts), which records the line first and calls this
 * for the Desk half; what this returns is what the record says became of it.
 */
import { bus } from "./bus.js";
import { activity, chat, robertOutbox, robertRuns, workspaces } from "./store.js";
import { settingOn } from "./settings.js";
import { OP_MARK, OP_PREFIX } from "./operational-prefix.js";
import { VPN_OFF, VPN_ON, type RobertStep } from "./robert-steps.js";
import { RESUME_OPENING, UNBLOCK_STEPS } from "./robert-unblock.js";
import type { CallerScope } from "./authz.js";

/** delivered = in the chat · held = the setting is off · empty = nothing to post · failed = the insert threw. */
export type DeskOutcome = "delivered" | "held" | "empty" | "failed";

export function postRobertToDesk(p: { body: string; ws: string | null; steps?: RobertStep[]; turn?: string; engine?: string | null }): DeskOutcome {
  const body = (p.body || "").trim();
  if (!body && !p.steps?.length) return "empty";
  if (!settingOn("robert.desk_posts", p.ws)) {
    console.log(`[robert-desk] quiet (${p.ws ?? "default"}): ${body.slice(0, 120).replace(/\s+/g, " ")}`);
    return "held";
  }
  try {
    const row = chat.add("", body, "robert", p.ws, p.steps ?? null, null, null, p.engine ?? null);
    chat.prune(2000);
    bus.publish({ topic: "agent.push", you: "", reply: body, at: row.created_at, source: "robert", id: row.id, ws: p.ws, turn: p.turn, steps: p.steps ?? [], engine: p.engine ?? null });
    return "delivered";
  } catch (e) {
    console.warn("[robert-desk] post failed", e);
    return "failed";
  }
}

// ── The supervision log: what the Desk's Robert panel shows of the turns nobody typed ─────────────────
//
// Every wake used to stream its steps into the panel ("is working · on his own · 1 step", "👀 Looked at
// the terminal"), and with desk posts off the reply that would have closed each block was held, so the
// blocks stayed "working" forever and piled up. Now the panel draws, for those turns, only the moves that
// changed something — one line each, from the activity trail (agent.step is recorded there whatever the
// setting says) — plus one status line. His words for that turn (the outbox row, held or not) ride the
// line as its "why", so nothing he concluded is lost, and nothing he only looked at is drawn.

/** A turn label that is the operator talking (the voice front). Unlabelled turns are typed ones. */
const OPERATOR_LABELS = new Set(["front"]);
/** Labelled, and not the operator: a wake, an ask triage, a watch check. Only these reach the log. */
export const isUnprompted = (label: unknown): boolean => typeof label === "string" && !!label && !OPERATOR_LABELS.has(label);

const ID = "([0-9a-f]{6,36})";
const tidy = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, " ").replace(/^[\s"'“”…]+|[\s"'“”]+$/g, "").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
};

export type DeskAction = { icon: string; text: string; sid: string | null };

/**
 * A step as one log line, or null when it is not a move worth a line. Reads are never lines; neither are
 * memory notes, file edits, watches or an API call that names nothing. Recognises humanizeStep's own
 * sentences and the raw commands it leaves as they are (`mc session close <id> "why"`, approvals).
 */
export function actionLine(step: Partial<Pick<RobertStep, "icon" | "text" | "sid" | "kind">> | null | undefined): DeskAction | null {
  if (!step || step.kind !== "act") return null;
  const t = String(step.text ?? "").trim();
  const sid = step.sid ? String(step.sid).slice(0, 8) : null;
  let m: RegExpExecArray | null;
  if ((m = /^Told it: “([\s\S]*)”?$/.exec(t))) {
    // Two of his unblocks are said as a line typed into the terminal (robert-unblock.ts unblockLine):
    // they read as what they did, not as the sentence he typed.
    if (m[1].startsWith(RESUME_OPENING)) return { icon: "↻", text: UNBLOCK_STEPS.resumed, sid };
    if (/^Your browser\b.{0,30}\bwas stopped\b/.test(m[1])) return { icon: "🌐", text: "Told it to restart its browser", sid };
    return { icon: "⌨️", text: `Told it “${tidy(m[1], 90)}”`, sid };
  }
  // The daemon's own unblocks, logged as his moves (robert-unblock.ts noteUnblock), and his VPN hold.
  if (t === UNBLOCK_STEPS.resumed) return { icon: "↻", text: UNBLOCK_STEPS.resumed, sid };
  if (t.startsWith(UNBLOCK_STEPS.shipped)) return { icon: "📝", text: tidy(t, 100), sid };
  if (t === UNBLOCK_STEPS.resent) return { icon: "↩", text: UNBLOCK_STEPS.resent, sid };
  if (t === VPN_ON) return { icon: "🔐", text: VPN_ON, sid };
  if (t === VPN_OFF) return { icon: "🔓", text: VPN_OFF, sid };
  if (/^Picked an option\b/.test(t)) return { icon: "🎯", text: "Picked an option", sid };
  if (t === "Ticked its goal done") return { icon: "✅", text: "Ticked its goal done", sid };
  if (t === "Closed the terminal") return { icon: "✕", text: "Closed it", sid };
  if (t === "Reopened the terminal") return { icon: "↻", text: "Reopened it", sid };
  if ((m = /^Opened a terminal: “([\s\S]*)”?$/.exec(t))) return { icon: "＋", text: `Opened a terminal “${tidy(m[1], 90)}”`, sid };
  if (t === "Opened a new terminal") return { icon: "＋", text: "Opened a terminal", sid };
  if (t === "Answered an ask") return { icon: "💬", text: "Answered a question", sid };
  if (/^Retitled it\b/.test(t)) return { icon: "✏️", text: tidy(t, 100), sid };
  // Raw commands, matched anywhere: he chains them (`mc lead list; mc session approve <id> merge`).
  if ((m = new RegExp(`\\bmc session close\\s+${ID}(?:\\s+["']([^"']*))?`).exec(t))) {
    return { icon: "✕", text: m[2]?.trim() ? `Closed it “${tidy(m[2], 90)}”` : "Closed it", sid: m[1].slice(0, 8) };
  }
  if ((m = new RegExp(`\\bmc session approve\\s+${ID}(?:\\s+(merge\\+deploy|merge|deploy))?`).exec(t))) {
    return { icon: "✓", text: m[2] ? `Approved the ${m[2].replace("+", " + ")}` : "Approved it", sid: m[1].slice(0, 8) };
  }
  if ((m = new RegExp(`\\bmc session (?:resume|continue)\\s+${ID}`).exec(t))) return { icon: "↻", text: "Resumed it", sid: m[1].slice(0, 8) };
  if ((m = /\bgh pr merge\s+#?(\d+)/.exec(t))) return { icon: "🔀", text: `Merged PR #${m[1]}`, sid };
  if (/^POST \/sessions$/.test(t)) return { icon: "＋", text: "Opened a terminal", sid };
  if (/^POST \/sessions\/[0-9a-f-]{6,36}\/input$/.test(t)) return { icon: "⌨️", text: "Typed into it", sid };
  if (/^POST \/sessions\/[0-9a-f-]{6,36}\/kill$/.test(t)) return { icon: "✕", text: "Closed it", sid };
  return null;
}

/** His words for a turn, one line: the operational mark dropped, card markers named. */
export function whyOf(body: string | null | undefined): string | null {
  const t = String(body ?? "")
    .split(OP_PREFIX).join("")
    .split(OP_MARK).join("")
    .replace(/::ask [0-9a-f-]{8,36}::/g, "(asked you a question)")
    .replace(/::artifact [0-9a-f-]{8,36}::/g, "(published a page)")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return null;
  return t.length > 280 ? t.slice(0, 279).trimEnd() + "…" : t;
}

/** `workspace_id` (not `ws`) so the Desk's client lock (static/desk-scope.js) cuts other clients' lines on its own. */
export type DeskLogLine = DeskAction & { id: number; at: string; workspace_id: string | null; turn: string | null; why: string | null };

export const DESK_LOG_MAX = 60;

/**
 * Robert's moves on his own turns, newest first, at most `limit`. `ws` undefined = every scope (the
 * operator), null = the fleet-wide thread, an id = that workspace only — the activity row's own `ws`
 * decides, and the "why" is looked up in that same scope's outbox, so no line carries another
 * workspace's words.
 */
export function deskLog(o: { ws?: string | null; limit?: number } = {}): DeskLogLine[] {
  const limit = Math.min(Math.max(Math.trunc(o.limit ?? 30), 1), DESK_LOG_MAX);
  const out: DeskLogLine[] = [];
  // Reads are ~90% of his steps, and operator turns are in the trail too: read wider than we keep.
  for (const r of activity.robertActs({ ws: o.ws, limit: Math.min(200, limit * 4) })) {
    let d: any;
    try { d = JSON.parse(r.detail); } catch { continue; }
    if (!isUnprompted(d?.label)) continue;
    const a = actionLine(d?.step);
    if (!a) continue;
    out.push({ ...a, id: r.id, at: String(d.step?.at || r.ts), workspace_id: d.ws ?? null, turn: d.turn ?? null, why: null });
    if (out.length >= limit) break;
  }
  if (!out.length) return out;
  const oldest = Math.min(...out.map((l) => Date.parse(l.at) || Date.now()));
  const why = new Map<string, string>();
  try {
    // The turn's row is written after its steps: look a little past the newest line too (no upper bound).
    for (const row of robertOutbox.list({ workspace: o.ws, sinceMs: oldest - 60_000, limit: 500 })) {
      const key = `${row.workspace_id ?? ""}|${row.turn}`;
      if (!row.turn || why.has(key)) continue;
      const w = whyOf(row.body);
      if (w) why.set(key, w);
    }
  } catch (e: any) {
    console.warn("[robert-desk] outbox read for the log failed:", e?.message ?? e);
  }
  for (const l of out) if (l.turn) l.why = why.get(`${l.workspace_id ?? ""}|${l.turn}`) ?? null;
  return out;
}

/**
 * GET /api/robert/log — the lines plus what the status line needs: when he last finished a turn here
 * (robert_runs) and which workspaces have him switched off (so "watching N terminals" counts only the
 * ones he can be woken for). A workspace token reads its own workspace only; any other ?ws= is refused
 * without being looked up. The operator reads every scope, or one with ?ws=<id|slug|default>.
 */
export function deskLogRequest(scope: CallerScope, q: { ws?: unknown; limit?: unknown }): { status: number; body: unknown } {
  if (scope === null) return { status: 401, body: { error: "invalid workspace token" } };
  const ref = typeof q.ws === "string" ? q.ws.trim() : "";
  let ws: string | null | undefined;
  if (scope.ws !== null) {
    if (ref && ref !== scope.ws && ref !== workspaces.get(scope.ws)?.slug) {
      return { status: 403, body: { error: "a workspace token reads its own workspace's log only" } };
    }
    ws = scope.ws;
  } else if (ref === "default") {
    ws = null;
  } else if (ref) {
    const w = workspaces.get(ref) ?? workspaces.getBySlug(ref);
    if (!w) return { status: 404, body: { error: `unknown workspace ${ref}` } };
    ws = w.id;
  }
  const limit = Number(q.limit ?? 30);
  const lines = deskLog({ ws, limit: Number.isFinite(limit) ? limit : 30 });
  let lastCheck: string | null = null;
  try {
    lastCheck = robertRuns.list({ workspace_id: ws, limit: 1 })[0]?.ended_at ?? null;
  } catch {}
  const scoped = ws === undefined ? workspaces.list() : ws === null ? [] : [workspaces.get(ws)].filter((w): w is NonNullable<typeof w> => !!w);
  const robertOff = scoped.filter((w) => !settingOn("robert.enabled", w.id)).map((w) => w.id);
  return { status: 200, body: { lines, last_check: lastCheck, robert_off: robertOff } };
}
