/**
 * Robert's wake queue — every wake is a durable row before it is a turn.
 *
 * Before this, robert-wake.ts held its debounce in a Map and fired `askManagerWeb` fire-and-forget:
 * a daemon restart, or a turn that threw, lost the wake with nothing left on disk to say it ever
 * happened. The shape is borrowed from the open-source firstmate project (docs/architecture.md
 * "Event-driven supervision", docs/turnend-guard.md): write the actionable wake to a durable queue
 * FIRST, drain everything unacked in generation order into ONE presentation, ack only after the
 * handling side effect landed, and keep a beacon the supervision predicate can read to prove the
 * drain loop is alive. None of its bash is copied — this is the same contract on our runtime.
 *
 * Four properties are the point:
 *  - **Written, then handled.** enqueue() returns after the row is committed, never before.
 *  - **Queued-key dedup.** An unacked row with the same key absorbs a repeat (hits+1), so a chatty
 *    event source costs one turn, not twenty.
 *  - **Drain-before-act.** One turn presents every unacked wake for that workspace together.
 *  - **Ack-through on success only.** A throw leaves the rows queued with `last_error` and one more
 *    attempt; past the cap a row is PARKED and surfaced, never silently dropped.
 */
import { assistantName, settingOn } from "./settings.js";
import { CONFIG } from "./config.js";
import { bus, type BusEvent } from "./bus.js";
import { kv, robertRuns, robertWakes, tickets, type NewRobertRun, type RobertWake } from "./store.js";
import type { TurnUsage } from "./usage-meter.js";
import { sayUnprompted, withoutInaction, withReported } from "./robert-outbox.js";
import type { RobertStep } from "./robert-steps.js";
import { postToBoard, BOARD_WAKE_MAX_DEPTH } from "./board.js";
import { notify } from "./telegram/api.js";
import { askManagerWeb } from "./telegram/agent.js";
import { OP_PREFIX } from "./operational-prefix.js";
import { robertModelFor, wakePromptFor, wakesRobert, type RobertWakeEvent } from "./robert-wake.js";
import { networkUp } from "./net-up.js";
import { isUnreachableError } from "./manager-fallback.js";

/** One Robert turn per subject per window — unchanged from the Map it replaces, table-backed now. */
export const WAKE_DEBOUNCE_MS = 15 * 60_000;
/**
 * Key prefix of a waiting-terminal prompt (src/terminal-prompts.ts). Exempt from the per-subject
 * window below: a SECOND question on the same terminal is new news, and the terminal is blocked on
 * it. Swallowing it for 15 minutes is the exact failure this feature exists to remove — the key
 * already carries the prompt's hash, so a repeat of the SAME question is still absorbed by dedupe.
 */
export const TERMINAL_PROMPT_KEY = "terminal-prompt:";
/** Key prefix of a stopped-terminal wake (src/robert-drive.ts). Same exemption, same reason: one wake per stop is in the key. */
export const TERMINAL_DRIVE_KEY = "term-drive:";
/** Key prefix of a presence sweep (src/robert-sweep.ts): one per workspace while its terminals work. */
export const SWEEP_KEY = "robert-sweep:";
/** Key prefix of a follow-up Robert set on himself (src/robert-followups.ts): `followup:<continuation id>`. */
export const FOLLOWUP_KEY = "followup:";
/** Key prefix of a company request addressed to him (src/company/deliver.ts): `company:<ws>:R-<n>:…`, one per transition. */
export const COMPANY_KEY = "company:";
/** What he answers when he took no action and nothing needs the operator. Acked, never posted. */
export const QUIET_REPLY = "QUIET";
/** Wakes that carry their own rules, QUIET included: a presence sweep, and a follow-up he set himself. */
const ownRules = (key: string): boolean => key.startsWith(SWEEP_KEY) || key.startsWith(FOLLOWUP_KEY);
/**
 * A turn that came back QUIET: nothing to show anyone. Any wake may end that way — a stop he looked at
 * and had nothing to do about, with nothing for the operator, is not news. The operator, 2026-11-24:
 * every stop used to force a post, and the posts were narrations of what Robert had not done ("I left
 * it open and typed nothing"), until the thread was unreadable. Pure.
 */
export const quietSweep = (rows: Pick<RobertWake, "key">[], text: string): boolean =>
  rows.length > 0 && text.replace(/[`*.\s]/g, "").toUpperCase() === QUIET_REPLY;

/**
 * Is the network up? His turns need the model's API: a turn taken while it is down fails ("provider
 * unreachable" — 73 of 107 failed wake turns, 2026-11-19→24), counts an attempt against the wake, and
 * parks it after five. While it is down the wakes wait, unclaimed and uncounted.
 *
 * The drain reads what the network was last SEEN to be (`netUp`), never an await of its own: a pause
 * before the claim would let a second drain, or a test's own step, slip in between. The tick looks
 * again every 30s before it drains (refreshWakeNet), and a turn that fails as unreachable marks it down
 * at once, so the other workspaces in the same pass wait instead of failing one after another.
 */
type NetCheck = () => Promise<boolean>;
let netCheck: NetCheck = () => networkUp();
let netUp = true;
export function setWakeNetCheck(fn: NetCheck | null): void { netCheck = fn ?? (() => networkUp()); }
/** Look at the network again — the tick does, before it drains. Returns what it saw. */
export async function refreshWakeNet(): Promise<boolean> {
  netUp = await netCheck().catch(() => true);
  return netUp;
}

/**
 * A queued wake that is no longer true (robert-drive.ts driveRowStale: the terminal ended or moved on
 * while the wake waited). Registered by robert-drive at start — this module cannot import it back.
 */
type StaleCheck = (row: RobertWake) => boolean;
let staleCheck: StaleCheck = () => false;
export function setWakeStaleCheck(fn: StaleCheck | null): void { staleCheck = fn ?? (() => false); }
/**
 * The last sweep of a workspace that found nothing to do: the fleet's shape it saw (robert-sweep.ts
 * workingSig) and when. A sweep over a fleet that has not moved since then would find nothing again,
 * so the next pass skips the model (robert-sweep.ts sweepOnce). A sweep that acted clears it.
 */
const SWEEP_QUIET_KEY = "robert.sweepQuiet:";
export function lastQuietSweep(scope: string): { sig: string; at: number } | null {
  try {
    const v = JSON.parse(kv.get(SWEEP_QUIET_KEY + scope) ?? "null");
    return v && typeof v.sig === "string" && Number.isFinite(v.at) ? v : null;
  } catch {
    return null;
  }
}
function noteSweepOutcome(scope: string, rows: Pick<RobertWake, "key" | "payload">[], quiet: boolean, nowMs: number): void {
  if (!rows.some((r) => r.key.startsWith(SWEEP_KEY))) return;
  if (!quiet) { kv.del(SWEEP_QUIET_KEY + scope); return; }
  // The newest sweep row's view of the fleet (a queued sweep absorbs later ones, so take the last).
  let sig: string | null = null;
  for (const r of rows) {
    if (!r.key.startsWith(SWEEP_KEY) || !r.payload) continue;
    try { sig = (JSON.parse(r.payload) as { sig?: string }).sig ?? sig; } catch {}
  }
  if (sig) kv.set(SWEEP_QUIET_KEY + scope, JSON.stringify({ sig, at: nowMs }));
}

/** How often the drain loop looks for queued wakes. Also sets the beacon cadence. */
export const WAKE_DRAIN_MS = 30_000;
/** Failed turns before a row is parked for a human instead of retried forever. */
export const WAKE_ATTEMPT_CAP = Math.max(1, Number(process.env.CHRONOS_ROBERT_WAKE_ATTEMPTS ?? 5));
export const WAKE_BEACON_KEY = "robert.wake.beat";

/**
 * Beacon grace, firstmate's formula: max(300s, poll + 60s). A flat 300s stops bounding staleness
 * once the poll approaches it — a perfectly healthy loop mid-wait would read stale at the edge of
 * every cycle.
 */
export function wakeBeaconGraceMs(): number {
  return Math.max(300_000, WAKE_DRAIN_MS + 60_000);
}

type WakeAsker = (prompt: string, wsId: string | null, model: string) => Promise<string | { reply: string; steps?: RobertStep[]; turn?: string; engine?: string; usage?: TurnUsage | null }>;
// `wakes`: what the turn answered — the outbox records them and takes its episode from them.
type WakePoster = (p: { body: string; ticket_id: string | null; workspace_id: string | null; steps?: RobertStep[]; turn?: string; engine?: string; wakes?: Pick<RobertWake, "key" | "topic" | "subject">[] }) => void;
type WakeNotifier = (text: string) => Promise<unknown>;

// The wake lane: its own warm process and --resume session per workspace (telegram/agent.ts), so a
// wake never holds up the operator's turn and its prompt never lands in his conversation.
export const WAKE_LANE = "wake" as const;
let asker: WakeAsker = async (prompt, wsId, model) => {
  const out = await askManagerWeb(prompt, undefined, wsId, { model, label: "woken", lane: WAKE_LANE });
  return { reply: out.reply, steps: out.steps, turn: out.turn, engine: out.engine, usage: out.usage };
};
let poster: WakePoster = (p) => {
  // His outbox writes the line down first (src/robert-outbox.ts), then posts it where it always went:
  // the board — depth pinned to the cap, an automatic triage post must never chain-wake anyone — and,
  // because the Desk never renders the board, the one thread the operator reads, or a woken Robert
  // looks exactly like a sleeping one.
  sayUnprompted({
    source: "wake",
    body: p.body,
    ws: p.workspace_id,
    steps: p.steps,
    turn: p.turn,
    engine: p.engine,
    wakes: p.wakes,
    board: () => void postToBoard({ author: "robert", body: p.body, ticket_id: p.ticket_id, workspace_id: p.workspace_id, depth: BOARD_WAKE_MAX_DEPTH }),
  });
};
let notifier: WakeNotifier = (text) => notify(text);

export function setWakeAsker(fn: WakeAsker): void { asker = fn; }
export function setWakePoster(fn: WakePoster): void { poster = fn; }
export function setWakeNotifier(fn: WakeNotifier): void { notifier = fn; }

export const scopeOf = (wsId: string | null | undefined): string => wsId ?? "default";
const wsOfScope = (scope: string): string | null => (scope === "default" ? null : scope);

export function touchWakeBeacon(nowMs = Date.now()): void {
  kv.set(WAKE_BEACON_KEY, String(nowMs));
}

export function wakeBeaconAgeMs(nowMs = Date.now()): number | null {
  const raw = Number(kv.get(WAKE_BEACON_KEY) ?? NaN);
  return Number.isFinite(raw) ? nowMs - raw : null;
}

export function wakeBeaconFresh(nowMs = Date.now()): boolean {
  const age = wakeBeaconAgeMs(nowMs);
  return age !== null && age <= wakeBeaconGraceMs();
}

/** Pure: has this subject's window closed? Source of truth is the row it last handled. */
export function wakeDue(lastHandledAt: string | null | undefined, nowMs: number): boolean {
  if (!lastHandledAt) return true;
  const t = Date.parse(lastHandledAt);
  return Number.isNaN(t) || nowMs - t >= WAKE_DEBOUNCE_MS;
}

/** The dedupe key for a bus wake. `ask:` / `review:` / `ticket-blocked:` + the thing's own id. */
export function wakeKeyFor(e: RobertWakeEvent): string {
  if (e.topic === "ask.created") return `ask:${e.ask_id}`;
  if (e.topic === "review.created") return `review:${e.review_id}`;
  return `ticket-blocked:${e.ticket_id}`;
}

export interface EnqueueWake {
  topic: string;
  key: string;
  /** What it is about — the debounce window is per subject. A ticket id for every bus wake today. */
  subject?: string | null;
  workspace_id?: string | null;
  payload?: unknown;
}

/**
 * Queue a wake and let the drain pick it up. Returns the row id (or the absorbing row's) so a caller
 * can say what it queued; the drain is kicked on the next tick, never inline, so a slow turn can
 * never hold up the publisher that caused it.
 */
export function enqueueWake(w: EnqueueWake): string {
  const { row, deduped } = robertWakes.enqueue(w);
  if (!deduped) kickDrain(scopeOf(w.workspace_id ?? null));
  return row.id;
}

export function enqueueBusWake(e: RobertWakeEvent): string | null {
  const ticketId = e.ticket_id;
  if (!ticketId) return null;
  const wsId = tickets.get(ticketId)?.workspace_id ?? null;
  if (!settingOn("robert.enabled", wsId) || !settingOn("robert.ticket_wakes", wsId)) return null;
  return enqueueWake({ topic: e.topic, key: wakeKeyFor(e), subject: ticketId, workspace_id: wsId, payload: e });
}

function kickDrain(scope: string): void {
  setTimeout(() => void drainScope(scope).catch((err) => console.error("[wake-queue]", err)), 0).unref?.();
}

/** Rows this drain may present: not parked, and past their subject's debounce window. */
export function dueRows(rows: RobertWake[], nowMs = Date.now()): RobertWake[] {
  const handled = new Map<string, string | null>();
  return rows.filter((r) => {
    if (r.attempts >= WAKE_ATTEMPT_CAP) return false;
    if (!r.subject || r.key.startsWith(TERMINAL_PROMPT_KEY) || r.key.startsWith(TERMINAL_DRIVE_KEY)) return true;
    if (!handled.has(r.subject)) handled.set(r.subject, robertWakes.lastHandledAt(r.subject));
    return wakeDue(handled.get(r.subject), nowMs);
  });
}

function eventOf(row: RobertWake): RobertWakeEvent | null {
  if (!row.payload) return null;
  try {
    const e = JSON.parse(row.payload) as BusEvent;
    return wakesRobert(e) ? e : null;
  } catch {
    return null;
  }
}

/** One wake in Robert's words. A payload we can't read still says something rather than vanishing. */
export function wakeSection(row: RobertWake): string {
  const e = eventOf(row);
  const repeat = row.hits > 1 ? `\n(this happened ${row.hits} times since it queued)` : "";
  if (e) return wakePromptFor(e) + repeat;
  let say: string | null = null;
  try {
    say = row.payload ? ((JSON.parse(row.payload) as { say?: string }).say ?? null) : null;
  } catch {}
  // A sweep or a follow-up carries its own rules, QUIET included; a generic tail would contradict them.
  if (say && ownRules(row.key)) return `${OP_PREFIX}${say}${repeat}`;
  return (
    `${OP_PREFIX}${say ?? `something happened that needs a call: ${row.topic} (${row.key})`} the operator did NOT ask you ` +
    `anything; you are being woken because this may need a call. ${UNPROMPTED_TAIL}${repeat}`
  );
}

/**
 * How a wake's reply is shaped (agents/_blocks/terminal-drive.md, WHAT YOU SAY UNPROMPTED): a log of
 * what he did, one line each, plus what only the operator can do — never what he did not do.
 */
export const UNPROMPTED_TAIL =
  `Reply with one line per action you took (\`unblocked <id8>: …\` · \`answered <id8>: …\` · \`closed <id8>: …\`) and one ` +
  `\`needs you: <id8> — <the call>; I'd <recommendation>\` line per thing only the operator can do — nothing about what you ` +
  `did not do. Took no action and nothing is his → reply exactly ${QUIET_REPLY}.`;

/**
 * The whole queue as one prompt. A single wake is presented exactly as it was before the queue
 * existed — the batch framing only appears when there is more than one thing to say.
 */
export function batchPrompt(rows: RobertWake[]): string {
  const parts = rows.map(wakeSection);
  if (parts.length === 1) return parts[0];
  return (
    `${OP_PREFIX}${parts.length} things queued up while you were busy (or while the daemon was down). Handle them ALL in ` +
    `this ONE reply, in the order below: one line per action you took, one \`needs you:\` line per thing only the operator ` +
    `can do — and exactly ${QUIET_REPLY} when none of them needed either. The rules inside each wake still apply.\n\n` +
    parts.map((p, i) => `── wake ${i + 1} of ${parts.length} ──\n${p}`).join("\n\n")
  );
}

/**
 * One robert_runs row for a turn that ended (src/store/robert-runs.ts). The ledger is a witness, not
 * part of the turn: a failed write is logged and swallowed, never thrown into the drain.
 */
function ledger(rows: RobertWake[], wsId: string | null, startedMs: number, r: Omit<NewRobertRun, "workspace_id" | "started_at" | "ended_at" | "wakes">): void {
  try {
    robertRuns.record({
      ...r,
      workspace_id: wsId,
      started_at: new Date(startedMs).toISOString(),
      ended_at: new Date().toISOString(),
      wakes: rows.map((w) => ({ key: w.key, topic: w.topic })),
    });
  } catch (e: any) {
    console.warn("[wake-queue] run ledger write failed:", e?.message ?? e);
  }
}

const draining = new Set<string>();
const parkedAnnounced = new Set<string>();
/** Scopes whose "network down, wakes wait" line is already in the log for this outage. */
const offlineSaid = new Set<string>();

export type DrainOutcome = "busy" | "idle" | "drained" | "failed" | "offline";

/**
 * Drain one workspace's queue in ONE turn. The mutex is per scope, so two ticks (or a tick racing
 * the startup replay) can never double-handle the same rows.
 */
export async function drainScope(scope: string, nowMs = Date.now()): Promise<DrainOutcome> {
  if (draining.has(scope)) return "busy";
  draining.add(scope);
  try {
    const queued = robertWakes.unackedForScope(scope);
    await surfaceParked(queued);
    const due = dueRows(queued, nowMs);
    if (!due.length) return "idle";
    // A stop that moved on while its wake waited (ended, took an answer, typed into) is not news any
    // more: off the queue without a turn (`ack`, not `ackIds` — nothing was handled).
    const stale = new Set(due.filter((r) => { try { return staleCheck(r); } catch { return false; } }).map((r) => r.id));
    if (stale.size) {
      for (const id of stale) robertWakes.ack(id);
      console.log(`[wake-queue] ${scope}: ${stale.size} stop wake(s) moved on before their turn — dropped, no turn`);
    }
    const rows = due.filter((r) => !stale.has(r.id));
    if (!rows.length) return "idle";
    // No network, no turn: it would fail on the model's API, count an attempt and, after five, park the
    // wake. They wait here unclaimed; the first drain after the network is back presents them.
    if (!netUp) {
      if (!offlineSaid.has(scope)) console.log(`[wake-queue] ${scope}: network down — ${rows.length} wake(s) wait for it`);
      offlineSaid.add(scope);
      return "offline";
    }
    offlineSaid.delete(scope);
    const wsId = wsOfScope(scope);
    const ids = rows.map((r) => r.id);
    const startedMs = Date.now();
    robertWakes.claim(ids);
    // Robert switched off for this workspace (⚙ Settings): what queued is dropped, not saved up for
    // one giant turn the moment he is switched back on.
    if (!settingOn("robert.enabled", wsId)) {
      robertWakes.ackIds(ids, WAKE_ATTEMPT_CAP);
      console.log(`[wake-queue] ${scope}: Robert is off here — dropped ${ids.length} wake(s)`);
      ledger(rows, wsId, startedMs, { outcome: "dropped" });
      return "idle";
    }
    // A stateless turn's only memory of what it already said: this workspace's outbox, read back first.
    const prompt = withReported(batchPrompt(rows), wsId, nowMs);
    // What the turn was asked on and answered, kept outside the try: a turn that answered and then
    // failed to post still spent what it spent.
    let model: string | null = null;
    let said: Said | null = null;
    try {
      model = robertModelFor(prompt);
      const out = await asker(prompt, wsId, model);
      const { reply, steps, turn, engine, usage } = typeof out === "string" ? { reply: out, steps: undefined, turn: undefined, engine: undefined, usage: undefined } : out;
      const text = (reply || "").trim();
      said = { engine, usage, steps: steps?.length ?? 0, chars: text.length };
      // What he did not do is never shown (robert-outbox.ts withoutInaction); words that were nothing
      // else, from a turn that moved nothing, are as good as QUIET.
      const shown = withoutInaction(text);
      if (shown !== text) console.log(`[wake-queue] ${scope}: dropped narration of what he did not do (${text.length - shown.length} chars)`);
      // A turn that produced no words still happened; acking it is what keeps an empty reply from
      // re-presenting the same wakes every 30 seconds forever.
      const quiet = quietSweep(rows, text) || (!!text && !shown && !steps?.some((s) => s.kind === "act"));
      noteSweepOutcome(scope, rows, quiet, nowMs);
      if (quiet) console.log(`[robert-sweep] ${scope}: quiet`);
      else if (shown || steps?.length) poster({ body: shown, ticket_id: rows.length === 1 ? rows[0].subject : null, workspace_id: wsId, steps, turn, engine, wakes: rows });
      robertWakes.ackIds(ids, WAKE_ATTEMPT_CAP);
      ledger(rows, wsId, startedMs, { ...spent(model, said), outcome: quiet ? "quiet" : shown || steps?.length ? "posted" : "empty" });
      return "drained";
    } catch (e: any) {
      ledger(rows, wsId, startedMs, { ...spent(model, said), outcome: "failed", error: String(e?.message ?? e) });
      robertWakes.fail(ids, String(e?.message ?? e));
      // The API did not answer at all: the network is down until the next tick sees it back.
      if (isUnreachableError(e)) netUp = false;
      console.warn(`[wake-queue] ${scope} turn failed, ${ids.length} wake(s) stay queued:`, e?.message ?? e);
      await surfaceParked(robertWakes.unackedForScope(scope));
      return "failed";
    }
  } finally {
    draining.delete(scope);
  }
}

type Said = { engine?: string; usage?: TurnUsage | null; steps: number; chars: number };
/** The ledger columns a turn's answer fills — nulls when it never answered or its engine reported nothing. */
function spent(model: string | null, said: Said | null) {
  const u = said?.usage;
  return {
    model,
    engine: said?.engine ?? null,
    steps: said?.steps ?? 0,
    reply_chars: said?.chars ?? 0,
    tokens_in: u?.tokens_in ?? null,
    tokens_out: u?.tokens_out ?? null,
    tokens_cache_read: u?.tokens_cache_read ?? null,
    tokens_cache_write: u?.tokens_cache_write ?? null,
    cost_usd: u?.cost_usd ?? null,
  };
}

/** Past the attempt cap a wake stops being retried — so it has to become someone's problem out loud. */
async function surfaceParked(rows: RobertWake[]): Promise<void> {
  for (const r of rows) {
    if (r.attempts < WAKE_ATTEMPT_CAP || parkedAnnounced.has(r.id)) continue;
    parkedAnnounced.add(r.id);
    console.error(
      `[wake-queue] PARKED wake ${r.id.slice(0, 8)} (${r.key}) after ${r.attempts} attempts: ${r.last_error ?? "?"}`,
    );
    await notifier(
      `🅿️ <b>${assistantName()} wake parked</b> <code>${r.id.slice(0, 8)}</code> ${r.key} — ${r.attempts} failed turns, ` +
        `last: ${String(r.last_error ?? "?").slice(0, 120)}. <code>mc robert wakes</code>`,
    ).catch(() => {});
  }
}

/** Every scope with something queued, one turn each. Startup replay and the tick share this. */
export async function drainAll(nowMs = Date.now()): Promise<void> {
  for (const scope of robertWakes.unackedScopes()) {
    try {
      await drainScope(scope, nowMs);
    } catch (e: any) {
      console.error("[wake-queue] drain", scope, e?.message ?? e);
    }
  }
}

/** True once the bus listener is registered — half of what the supervision predicate calls "armed". */
export function wakeBusArmed(): boolean {
  return busArmed;
}
let busArmed = false;

/** Test seam: drop the in-process state so a "restart" can be simulated against the same DB. */
export function resetWakeQueueState(): void {
  draining.clear();
  parkedAnnounced.clear();
  offlineSaid.clear();
  netUp = true;
  busArmed = false;
}

export function startWakeQueue(): void {
  bus.on("event", (e: BusEvent) => {
    if (wakesRobert(e)) {
      try {
        enqueueBusWake(e);
      } catch (err) {
        console.error("[wake-queue] enqueue failed", err);
      }
    }
  });
  busArmed = true;
  touchWakeBeacon();
  const tick = async () => {
    touchWakeBeacon();
    await refreshWakeNet();
    await drainAll();
  };
  setInterval(() => void tick().catch((e) => console.error("[wake-queue]", e)), WAKE_DRAIN_MS).unref?.();
  // Replay first: a restart mid-turn left rows claimed and unacked, and they are the wakes most
  // likely to matter. Then say whether anything is still watching the fleet at all.
  setTimeout(() => {
    void (async () => {
      await tick();
      const { checkSupervision } = await import("./supervision-guard.js");
      await checkSupervision();
    })().catch((e) => console.error("[wake-queue] replay", e));
  }, 3_000).unref?.();
  console.log(`[wake-queue] durable wakes drained every ${WAKE_DRAIN_MS / 1000}s (cap ${WAKE_ATTEMPT_CAP} attempts)`);
}
