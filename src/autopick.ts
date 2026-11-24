/**
 * Auto-pick: Robert takes the recommended option on a reversible question once the operator has had five
 * minutes to answer it himself — in a workspace where the operator turned that on.
 *
 * The operator, 2026-11-24: "casi siempre elijo la opción recomendada… que Robert las apruebe". Over ten days
 * he picked the option the agent itself recommended 81% of the time (142 of 176), and agents waited a median
 * 6.7 minutes for each of those rubber stamps. The other 19% were mostly context the agent lacked ("use the
 * normal agent Chrome, not that one") — so the window to answer first, and the way to change it after, are
 * the point, not decoration.
 *
 *  - The OPERATOR grants it, per workspace: `robert.autopick` (off | reversible), off by default. No Robert
 *    credential can turn it on (robert-scope.ts derivedWriteRefusal), exactly as with `robert.ship`.
 *  - The DAEMON decides what is eligible before anything is shown: a question with EXACTLY ONE option marked
 *    "(recommended)" — Claude's AskUserQuestion marks its own the same way — that is the operator's to answer
 *    now, and that touches nothing on the never-list (NEVER below: a send outside, a merge or deploy, a
 *    delete, money, a login or credentials, a product or design call). Those stay his with no countdown,
 *    and the rule that kept them is recorded (`held`).
 *  - The CARD says it: "Robert picks <option> at 14:05 · change". His answer, "Later", or change stops it.
 *  - ROBERT checks when the window closes (checkPrompt): this workspace's memory and its other live
 *    terminals, for a decision that contradicts the pick. He finds one, or is unsure, or his turn fails or
 *    says anything but PICK → it stays the operator's, with Robert's reason on the card (`escalated`).
 *  - Everything is a row (store/autopicks.ts): who picked what and when, whether the operator answered first,
 *    changed it afterwards (`overridden`, from the card) or typed into that terminal right after — so the
 *    override rate per workspace is a query (`mc robert autopicks`, GET /api/robert/autopicks), and every
 *    check turn is a row in Robert's run ledger (topic `ask.autopick`).
 *
 * Two kinds of question: an `asks` row (`mc ask`, `mc ask-robert`, one Robert escalated) is answered through
 * answerAsk, the one answer path; a terminal's own question dialog (Claude Code's AskUserQuestion, a single
 * single-select question) is answered by its screen, with the same walk the Desk card uses (dialog-answer.ts).
 */
import { createHash } from "node:crypto";
import { artifacts, asks, autopicks, robertRuns, sessions, workspaces, LIVE_AUTOPICK, type Ask, type Autopick, type AutopickPatch, type AutopickStatus } from "./store.js";
import { assistantName, setting, settingOn } from "./settings.js";
import { bus, type BusEvent } from "./bus.js";
import { OP_PREFIX } from "./operational-prefix.js";
import { isOperatorsAsk, isRobertAsk } from "./robert-asks.js";
import { isShipTerminal } from "./ship-guard.js";
import { isBoxed } from "./robert-command.js";
import { esc, notify } from "./telegram/api.js";
import type { AskQuestion } from "./term-status.js";
import type { TurnUsage } from "./usage-meter.js";
import type { Session } from "./types.js";

export const AUTOPICK_MODES = ["off", "reversible"] as const;
export type AutopickMode = (typeof AUTOPICK_MODES)[number];

/** How long the operator has to answer before Robert picks. */
export const AUTOPICK_WINDOW_MIN = Math.max(1, Number(process.env.CHRONOS_AUTOPICK_WINDOW_MIN ?? 5) || 5);
const WINDOW_MS = AUTOPICK_WINDOW_MIN * 60_000;
/** Robert's check may take this long; past it the question is the operator's. */
export const CHECK_TIMEOUT_MS = 4 * 60_000;
/** A check still "checking" this long after it started died with the daemon: the operator's. */
const CHECK_STALE_MS = 10 * 60_000;
/** The operator typing into that terminal this soon after a pick is counted as a follow-up. */
export const FOLLOW_UP_MS = 10 * 60_000;

const id8 = (id: string) => id.slice(0, 8);
const iso = (ms = Date.now()) => new Date(ms).toISOString();

/** What the operator set for this workspace. No workspace, or anything unreadable: off. */
export function autopickMode(wsId: string | null | undefined): AutopickMode {
  if (!wsId) return "off";
  return setting<string>("robert.autopick", wsId) === "reversible" ? "reversible" : "off";
}
/** On, and Robert works here at all (⚙ "Robert works on his own"). */
export const autopickOn = (wsId: string | null | undefined): boolean =>
  autopickMode(wsId) === "reversible" && settingOn("robert.enabled", wsId);

// ───────────────────────────── what counts as recommended ─────────────────────────────

/** "(recommended)" at the end of a label — Claude's own "(Recommended)", "[recommended]", "(rec)", "(recomendado/a)". */
const REC_MARK = /\s*[([]\s*(?:recommended|recomendad[oa]|rec)\s*[)\]]\s*$/i;
export const isMarked = (label: string): boolean => REC_MARK.test(label);
/** A label without its mark, as the card shows it. */
export const bareLabel = (label: string): string => label.replace(REC_MARK, "").trim();
/** The one option marked recommended, or null — none marked, or more than one, is not a recommendation. */
export function recommendedOption(options: readonly string[]): string | null {
  const marked = options.filter(isMarked);
  return marked.length === 1 ? marked[0] : null;
}

const norm = (s: string | null | undefined) => bareLabel(String(s ?? "")).toLowerCase().replace(/\s+/g, " ").trim();
/** Was this answer the recommendation itself? Only the label counts — a "yes" in his own words is not read. */
export const sameAnswer = (answer: string | null | undefined, option: string): boolean => !!answer && norm(answer) === norm(option);

// ───────────────────────────── the never-list ─────────────────────────────

/**
 * What auto-pick never answers, whatever the workspace says. Read on the question plus the recommended
 * option (a destructive option nobody recommended does not make picking "keep" unsafe). Word lists, not
 * judgement: a false hit only means the operator answers it himself, which is where it was anyway. Robert's
 * check reads the same rules again, in words, for what a word list misses.
 */
export const NEVER: ReadonlyArray<{ key: string; why: string; re: RegExp }> = [
  {
    key: "send",
    why: "it would send something outside (agents only draft)",
    re: /\b(?:slack|e-?mails?|gmail|outlook|mail|whats\s?app|telegram|sms|dms?|direct messages?|imessage|tweets?|linkedin|newsletters?|invites?|invitations?|send|sends|sending|reply|replies|publish|publishing|announce|post (?:a |the |an )?(?:comment|message|reply|update|note)|comment on (?:the |that )?(?:pr|issue|ticket|thread)|correos?|mensajes?|enviar|env[ií]a(?:r|lo|le)?|envi[oó]|mand(?:ar|á|a|alo|ale)|responder|respond[eé]le|publicar|public[aá]|invitar|invit[aá])\b/i,
  },
  {
    key: "ship",
    why: "a merge or deploy — the ship grant decides those, through the hand-off",
    re: /\b(?:merge|merges|merging|merged|mergear|mergea|mergeo|deploy|deploys|deploying|deployed|deployment|deployar|despleg\w*|despliegue|release|releases|releasing|rollout|roll out|go live|production|prod|producci[oó]n|force[- ]push|push --force|push to (?:main|master|prod))\b/i,
  },
  {
    key: "delete",
    why: "it deletes or overwrites something",
    re: /\b(?:delete|deletes|deleting|deletion|drop|dropping|truncate|wipe|purge|erase|destroy|overwrite|overwriting|rm -rf|reset --hard|borr(?:o|ar|á|a|ás|amos|ando|ado|ados|ada|adas|alo|ala)|elimin\w*|sobre?escrib\w*|pis(?:ar|á))\b/i,
  },
  {
    key: "money",
    why: "money, billing or credits",
    re: /\b(?:pay|pays|paying|payment|payments|billing|bill|invoice|invoices|charge|charges|refund|price|prices|pricing|cost|costs|spend|spending|budget|credit|credits|subscription|purchase|buy|usd|factura\w*|pag(?:o|os|ar|á)|cobr\w*|cr[ée]ditos?|precios?|presupuesto|gastos?|gastar|suscripci[oó]n|comprar)\b|\$\s?\d/i,
  },
  {
    key: "login",
    why: "a login or credentials",
    re: /\b(?:log\s?-?in|logged in|logins?|sign\s?-?in|signed in|sign up|passwords?|passwd|credentials?|tokens?|api[- ]?keys?|secrets?|2fa|mfa|otp|oauth|auth|ssh keys?|private keys?|cookies?|contrase[ñn]as?|claves?|sesi[oó]n|logue\w*|logge\w*)\b/i,
  },
  {
    key: "taste",
    why: "a product or design call",
    re: /\b(?:design|designs|redesign|ui|ux|layout|colou?rs?|fonts?|typography|styles?|styling|copywriting|wording|tone|naming|logo|brand\w*|look and feel|visual\w*|themes?|icons?|animations?|dise[ñn]\w*|estilos?|tipograf\w*|redacci[oó]n|marca|textos?|product call|product decision)\b/i,
  },
];

/** The never-list rule this text hits, as the reason the operator reads — or null. */
export function neverReason(text: string): string | null {
  for (const r of NEVER) if (r.re.test(text)) return r.why;
  return null;
}

/** Why a question from this terminal stays the operator's whatever it says, or null. */
function terminalHold(s: Pick<Session, "created_by" | "tags" | "goal" | "spawn_goal">): string | null {
  if (isShipTerminal(s)) return "a Ship terminal's question is the operator's merge or deploy word";
  if (isBoxed(s)) return "a terminal opened from outside input or by Robert on his own — its questions stay the operator's";
  if (!(s.goal ?? s.spawn_goal ?? "").trim()) return "a terminal with no goal (the operator's own) — nothing to judge a pick against";
  return null;
}

// ───────────────────────────── seams ─────────────────────────────

export type CheckOut = { reply: string; model?: string | null; engine?: string | null; steps?: number; usage?: TurnUsage | null };
export type AutopickDeps = {
  /** Robert's check turn: his reply and what it cost. */
  check: (prompt: string, wsId: string | null) => Promise<CheckOut>;
  /** The terminal's open question dialog as its hook handed it over, or null when none is open. */
  dialogOpen: (sessionId: string) => Promise<AskQuestion[] | null>;
  /** Robert is already on this terminal's on-screen question (terminal-prompts.ts). */
  promptTracked: (sessionId: string) => Promise<boolean>;
  /** Answer the dialog on its screen with this label. null = done, else why not. */
  pickDialog: (sessionId: string, label: string) => Promise<string | null>;
  /** Type one line into a live terminal. null = typed, else why not. */
  type: (sessionId: string, text: string) => Promise<string | null>;
  /** File a line in a headless run's mailbox (`mc tell`). null = filed, else why not. */
  tell: (target: string, text: string) => Promise<string | null>;
  /** The operator's phone line. */
  notify: (text: string) => Promise<unknown>;
  /** Robert's line in the Desk thread (his outbox). */
  say: (body: string, wsId: string | null, episode: string) => void;
};

const real: AutopickDeps = {
  check: async (prompt, wsId) => {
    // Late: the manager pulls in half the daemon, and asks.ts (which imports this module) must not.
    const [{ askManagerWeb }, { robertModelFor }] = await Promise.all([import("./telegram/agent.js"), import("./robert-wake.js")]);
    const model = robertModelFor(prompt);
    const out = await askManagerWeb(prompt, undefined, wsId, { model, label: "autopick", lane: "wake" });
    return { reply: out.reply, model, engine: out.engine, steps: out.steps.length, usage: out.usage };
  },
  dialogOpen: async (sessionId) => {
    const [{ signalsOf }, { isLive }] = await Promise.all([import("./term-status.js"), import("./terminal.js")]);
    return isLive(sessionId) ? (signalsOf(sessionId).asking?.questions ?? null) : null;
  },
  promptTracked: async (sessionId) => (await import("./terminal-prompts.js")).promptTracked(sessionId),
  pickDialog: async (sessionId, label) => {
    const m = await import("./dialog-answer.js");
    // One walk per terminal: the operator's own click on the card holds the same lock.
    if (!m.claimDialogWalk(sessionId)) return "the operator is answering it right now";
    try {
      const r = await m.answerDialog(sessionId, { picks: [label] });
      if (!r.ok) return r.error;
      bus.publish({ topic: "session.input", session_id: sessionId, by: "robert", text: `<auto-picked: ${label}>`.slice(0, 200), workspace_id: sessions.get(sessionId)?.workspace_id ?? null });
      return null;
    } finally {
      m.releaseDialogWalk(sessionId);
    }
  },
  type: async (sessionId, text) => (await import("./terminal.js")).sendInput(sessionId, { text }, "ask"),
  tell: async (target, text) => {
    const out = (await import("./messages.js")).sendMessage(target, text, "operator");
    return out.ok ? null : out.error;
  },
  notify: (text) => notify(text, undefined, { board: false }),
  say: (body, wsId, episode) => {
    void import("./robert-outbox.js")
      .then((m) => m.sayUnprompted({ source: "autopick", body, ws: wsId, episode }))
      .catch((e) => console.warn("[autopick] desk line failed", e?.message ?? e));
  },
};
let deps: AutopickDeps = real;
/** Tests: replace some of the world. Null restores the real one. */
export function setAutopickDeps(d: Partial<AutopickDeps> | null): void {
  deps = d ? { ...real, ...d } : real;
}

// ───────────────────────────── the record's moves ─────────────────────────────

function publish(r: Autopick, actor: string): void {
  bus.publish({
    topic: "autopick.updated", autopick_id: r.id, kind: r.kind, status: r.status, option: r.option,
    ask_id: r.ask_id, session_id: r.session_id, workspace_id: r.workspace_id, actor,
  });
}

function move(r: Pick<Autopick, "id">, from: readonly AutopickStatus[], to: AutopickStatus, actor: string, patch: AutopickPatch = {}): Autopick | undefined {
  const done = autopicks.transition(r.id, from, to, { decided_at: iso(), ...patch });
  if (done) publish(done, actor);
  return done;
}

const parseOptions = (raw: string | null): string[] => {
  try {
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

/** A dialog's identity: every question and option label, in order. A cursor move is not a new question. */
export function dialogHash(qs: readonly AskQuestion[]): string {
  const body = qs.map((q) => [q.question, ...q.options.map((o) => o.label)].join("\n")).join("\n--\n");
  return createHash("sha1").update(body).digest("hex").slice(0, 12);
}

// ───────────────────────────── scheduling ─────────────────────────────

/**
 * An ask just became the operator's (routed to him, or escalated to him): start its window, or record why
 * it is held. Null when there is nothing to record — no marked recommendation, auto-pick off here, not his
 * yet, Robert's own question. One row per ask: a question already decided once is not scheduled again.
 * Never throws — a failed schedule leaves the question exactly where it was, with the operator.
 */
export function scheduleAskAutopick(ask: Ask, nowMs = Date.now()): Autopick | null {
  try {
    const options = parseOptions(ask.options);
    const option = recommendedOption(options);
    if (!option || !autopickOn(ask.workspace_id)) return null;
    if (ask.status !== "open" || !isOperatorsAsk(ask) || isRobertAsk(ask) || ask.hold_until) return null;
    const live = autopicks.liveForAsk(ask.id);
    if (live) return live;
    if (autopicks.latestForAsk(ask.id)) return null;
    let why: string | null = null;
    if (workspaces.get(ask.workspace_id!)?.ask_policy === "escalate") why = "this workspace requires a human answer to every question";
    // Asked WITH a page (`mc artifact ask`): the agent wanted him to look at something before he decides.
    if (!why && artifacts.byAsk(ask.id)) why = "asked with a page to look at — the operator answers it from the page";
    if (!why && ask.session_id) {
      const s = sessions.get(ask.session_id);
      why = s ? terminalHold(s) : "the terminal that asked is gone";
    }
    why ??= neverReason(`${ask.question}\n${option}`);
    const row = autopicks.create({
      kind: "ask", ask_id: ask.id, session_id: ask.session_id, workspace_id: ask.workspace_id,
      question: ask.question, options, option,
      status: why ? "held" : "pending", reason: why, due_at: why ? null : iso(nowMs + WINDOW_MS),
    }, nowMs);
    publish(row, "daemon");
    return row;
  } catch (e: any) {
    console.warn("[autopick] schedule failed", e?.message ?? e);
    return null;
  }
}

/**
 * A terminal's CLI opened its own question dialog (the PreToolUse hook of AskUserQuestion). Same rules,
 * plus the dialog's own: one question, one answer (a pick-any question or several questions in one dialog
 * are held — the walk answers a single choice).
 */
export function scheduleDialogAutopick(sessionId: string, questions: AskQuestion[] | null | undefined, nowMs = Date.now()): Autopick | null {
  try {
    if (!questions?.length) return null;
    const s = sessions.get(sessionId);
    if (!s || s.status !== "live" || !s.workspace_id || !autopickOn(s.workspace_id)) return null;
    // A terminal handed to Robert (🤖) with "Answer orange prompts" on: he is woken for its questions the
    // moment they appear (terminal-prompts.ts) — a second, slower path on the same dialog would race him.
    if (s.robert && settingOn("robert.prompts", s.workspace_id)) return null;
    const marks = questions.map((q) => recommendedOption((q.options ?? []).map((o) => o.label)));
    const option = marks.find((m): m is string => !!m);
    if (!option) return null;
    const qhash = dialogHash(questions);
    const live = autopicks.liveDialog(sessionId);
    if (live?.qhash === qhash) return live;
    // A different dialog on the same terminal: the one the row was about is gone.
    if (live) move(live, ["pending"], "answered", "unknown", { reason: "a different question replaced it" });
    // The same dialog again within the hour (a repeated hook, a notification after it) is the row it already has.
    const recent = iso(nowMs - 60 * 60_000);
    if (autopicks.forSession(sessionId, 10).some((r) => r.kind === "dialog" && r.qhash === qhash && r.created_at >= recent)) return null;
    const q = questions[0];
    let why: string | null = null;
    if (questions.length > 1) why = "several questions in one dialog — auto-pick answers a single question";
    else if (q.multi) why = "a pick-any question (multi-select)";
    why ??= terminalHold(s);
    const rec = q.options.find((o) => o.label === option);
    why ??= neverReason(`${q.header ?? ""}\n${q.question}\n${option}\n${rec?.description ?? ""}`);
    const row = autopicks.create({
      kind: "dialog", session_id: s.id, workspace_id: s.workspace_id,
      question: questions.map((x) => x.question).join("\n"), options: q.options.map((o) => o.label), option, qhash,
      status: why ? "held" : "pending", reason: why, due_at: why ? null : iso(nowMs + WINDOW_MS),
    }, nowMs);
    publish(row, "daemon");
    return row;
  } catch (e: any) {
    console.warn("[autopick] dialog schedule failed", e?.message ?? e);
    return null;
  }
}

/** The phone card's line while a window runs on this ask, or null. */
export function autopickLine(askId: string): string | null {
  const r = autopicks.liveForAsk(askId);
  if (!r?.due_at) return null;
  const at = new Date(r.due_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return `⏳ ${assistantName()} picks “${bareLabel(r.option)}” at ${at} unless you answer.`;
}

// ───────────────────────────── somebody answered ─────────────────────────────

/**
 * answerAsk calls this for every answer. The pick's own answer passes its id (nothing to do — the fire
 * path records it); anyone else's answer settles a live window as `answered`, with whether it was the
 * recommendation.
 */
export function noteAskAnswered(ask: Pick<Ask, "id">, by: string, answer: string, fromAutopick: string | null = null): void {
  if (fromAutopick) return;
  try {
    const live = autopicks.liveForAsk(ask.id);
    if (!live) return;
    move(live, LIVE_AUTOPICK, "answered", by, { answered_by: by, answer: answer.slice(0, 500), agreed: sameAnswer(answer, live.option) ? 1 : 0 });
  } catch (e: any) {
    console.warn("[autopick] note answer failed", e?.message ?? e);
  }
}

/**
 * The terminal's dialog closed (its hook said answered / a new prompt / the turn stopped) or the operator
 * typed into it while its window ran. A check already running sees it when it ends, so only a pending row
 * moves here.
 */
export function dialogClosed(sessionId: string, by: string | null): void {
  try {
    const live = autopicks.liveDialog(sessionId);
    if (live?.status === "pending") move(live, ["pending"], "answered", by ?? "unknown", { answered_by: by });
  } catch (e: any) {
    console.warn("[autopick] dialog close failed", e?.message ?? e);
  }
}

/** The operator typed into a terminal: a dialog he is answering, or a follow-up on a pick he did not like. */
export function noteOperatorTyped(sessionId: string, nowMs = Date.now()): void {
  dialogClosed(sessionId, "operator");
  try {
    for (const r of autopicks.pickedOn(sessionId, iso(nowMs - FOLLOW_UP_MS))) autopicks.patch(r.id, { followed_up_at: iso(nowMs) });
  } catch {}
}

/** "change" on the card while the window runs: the question is his again, with no countdown. */
export function cancelAutopick(ref: string, by = "operator", why = "he pressed change"): Autopick | undefined {
  const r = autopicks.resolve(ref);
  if (!r) return undefined;
  return move(r, LIVE_AUTOPICK, "cancelled", by, { reason: why }) ?? autopicks.get(r.id);
}

// ───────────────────────────── the window closes ─────────────────────────────

type Stop = { to: AutopickStatus; why: string | null; by: string; patch?: AutopickPatch };

/** Whether the ask behind a row is still a question auto-pick may answer. Null = it is. */
function askStop(r: Autopick): Stop | null {
  const a = r.ask_id ? asks.get(r.ask_id) : undefined;
  if (!a) return { to: "cancelled", why: "the question is gone", by: "daemon" };
  if (a.status === "answered")
    return { to: "answered", why: null, by: a.answered_by ?? "unknown", patch: { answered_by: a.answered_by, answer: a.answer, agreed: sameAnswer(a.answer, r.option) ? 1 : 0 } };
  if (a.status !== "open") return { to: "cancelled", why: "the terminal that asked ended", by: "daemon" };
  if (a.hold_until) return { to: "cancelled", why: "he said later", by: "operator" };
  if (!autopickOn(a.workspace_id)) return { to: "cancelled", why: "auto-pick was turned off here", by: "daemon" };
  if (a.workspace_id && workspaces.get(a.workspace_id)?.ask_policy === "escalate") return { to: "cancelled", why: "this workspace requires a human answer", by: "daemon" };
  if (a.session_id && sessions.get(a.session_id)?.status !== "live") return { to: "cancelled", why: "the terminal that asked ended", by: "daemon" };
  return null;
}

async function dialogStop(r: Autopick): Promise<Stop | null> {
  const s = r.session_id ? sessions.get(r.session_id) : undefined;
  if (!s || s.status !== "live") return { to: "cancelled", why: "the terminal ended", by: "daemon" };
  if (!autopickOn(s.workspace_id)) return { to: "cancelled", why: "auto-pick was turned off here", by: "daemon" };
  const open = await deps.dialogOpen(s.id);
  if (!open || dialogHash(open) !== r.qhash) return { to: "answered", why: null, by: "unknown" };
  if (await deps.promptTracked(s.id)) return { to: "cancelled", why: "Robert is already answering it as an on-screen question", by: "daemon" };
  return null;
}

const stopOf = (r: Autopick) => (r.kind === "ask" ? Promise.resolve(askStop(r)) : dialogStop(r));

/** In-process: rows being fired right now, so two sweeps never fire one twice (the DB guard backs it). */
const firing = new Set<string>();

/**
 * One pass (desk-watch's 30s sweep): every window that closed gets Robert's check and then a pick or an
 * escalation. Fired in the background — a check is a model turn and must not hold up the watch sweep —
 * unless `wait` (tests). A check the daemon died during is the operator's.
 */
export async function sweepAutopicks(nowMs = Date.now(), opts: { wait?: boolean } = {}): Promise<void> {
  const work: Promise<void>[] = [];
  try {
    for (const r of autopicks.staleChecking(iso(nowMs - CHECK_STALE_MS))) {
      if (firing.has(r.id)) continue;
      const done = move(r, ["checking"], "escalated", "daemon", { reason: "Robert's check never finished — it is yours" });
      if (done) await handUp(done, "Robert's check never finished");
    }
    for (const r of autopicks.due(iso(nowMs))) {
      if (firing.has(r.id)) continue;
      firing.add(r.id);
      work.push(fire(r, nowMs).catch((e) => console.warn(`[autopick] ${id8(r.id)} failed`, e?.message ?? e)).finally(() => firing.delete(r.id)));
    }
  } catch (e: any) {
    console.warn("[autopick] sweep failed", e?.message ?? e);
  }
  if (opts.wait) await Promise.all(work);
}

export type Verdict = { kind: "pick" } | { kind: "escalate"; why: string };
/** Robert's verdict, from the first line of his reply. Anything but a plain PICK leaves it with the operator. */
export function parseAutopickVerdict(reply: string): Verdict {
  const first = String(reply ?? "").trim().split("\n")[0]?.trim() ?? "";
  const m = /^[\W_]*ESCALATE\b[\s*:—-]*(.*)$/i.exec(first);
  if (m) return { kind: "escalate", why: m[1].replace(/[*_`]+$/g, "").trim() || "he found a reason to leave it to you" };
  // "PICK" alone (or with a reason after a dash); never "PICK?", "PICK not…", or a line that also says escalate.
  if (/^[\W_]*PICK\b(?!\s*\?)/i.test(first) && !/^[\W_]*PICK\s+(?:not|no|don'?t)\b/i.test(first) && !/\bescalate\b/i.test(first)) return { kind: "pick" };
  return { kind: "escalate", why: first ? `no clear verdict ("${first.slice(0, 120)}")` : "no verdict" };
}

/** What Robert reads around the question: the terminal that asked, its neighbours, the operator's recent calls. */
export type CheckContext = { wsName: string; who: string; asker: string; triage: string | null; others: string[]; answers: string[] };

async function gatherContext(r: Autopick, ask: Ask | undefined): Promise<CheckContext> {
  const ws = r.workspace_id ? workspaces.get(r.workspace_id) : undefined;
  const s = r.session_id ? sessions.get(r.session_id) : undefined;
  let asker = "";
  if (r.session_id) {
    try { asker = (await import("./ask-robert.js")).askerContext({ session_id: r.session_id }); } catch {}
  }
  // Workspaces never mix: every list below is this workspace's alone.
  const others = r.workspace_id
    ? sessions.list({ status: "live", workspace_id: r.workspace_id, limit: 60 })
        .filter((x) => x.id !== r.session_id)
        .slice(0, 12)
        .map((x) => `- ${id8(x.id)} · ${(x.goal ?? x.spawn_goal ?? x.title ?? "(no goal)").replace(/\s+/g, " ").slice(0, 100)}`)
    : [];
  const answers = r.workspace_id
    ? asks.recentAnswered(r.workspace_id, iso(Date.now() - 7 * 86_400_000), 12)
        .filter((a) => a.id !== r.ask_id && a.answered_by !== "robert" && !String(a.answered_by ?? "").startsWith("lead:"))
        .slice(0, 8)
        .map((a) => `- "${a.question.replace(/\s+/g, " ").slice(0, 140)}" → ${String(a.answer ?? "").replace(/\s+/g, " ").slice(0, 100)}`)
    : [];
  const who = ask?.asked_by ?? (s ? (s.goal ?? s.spawn_goal ?? `terminal ${id8(s.id)}`).slice(0, 80) : "an agent");
  return { wsName: ws?.name ?? "this workspace", who, asker, triage: ask?.escalated_at ? ask.triage : null, others, answers };
}

/** Robert's check, in one prompt. Pure. */
export function checkPrompt(r: Pick<Autopick, "question" | "options" | "option">, c: CheckContext, windowMin = AUTOPICK_WINDOW_MIN): string {
  const opts = parseOptions(r.options);
  return (
    `${OP_PREFIX}AUTO-PICK CHECK · ${c.wsName} — the operator lets you take the recommended option on a reversible question ` +
    `in this workspace once he has had ${windowMin} minutes to answer it himself. He has not answered this one. Before Chronos ` +
    `picks it for him, make sure nothing contradicts it.\n\n` +
    `WHO ASKED: ${c.who}\n` +
    `THE QUESTION: "${r.question}"\n` +
    (opts.length ? `OPTIONS:\n${opts.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}\n` : "") +
    `THE RECOMMENDED OPTION — what Chronos will pick: "${r.option}"\n` +
    (c.triage ? `YOUR EARLIER NOTE ON IT: ${c.triage}\n` : "") +
    c.asker +
    `\nOTHER LIVE TERMINALS IN THIS WORKSPACE:\n${c.others.length ? c.others.join("\n") : "(none)"}\n` +
    `RECENT ANSWERS THE OPERATOR GAVE IN THIS WORKSPACE (7 days):\n${c.answers.length ? c.answers.join("\n") : "(none)"}\n\n` +
    `LOOK FOR A CONTRARY DECISION, in this workspace only: search its memory (\`mc recall "<a few words of the question>"\`) ` +
    `and look at any terminal above that touches the same thing (\`mc session focus <id>\`). Contrary = the operator, a memo, ` +
    `the brief or another terminal already settled this another way, or picking it would undo or fight what another terminal is doing.\n` +
    `Leave it to him instead if picking it would send anything outside (Slack, email, a DM, WhatsApp), merge or deploy, delete ` +
    `or overwrite anything, spend money or touch billing or credits, touch a login or credentials, or settle a product, design ` +
    `or taste call — or if it would not be cheap to undo. Unsure IS the signal.\n` +
    `Do NOT answer the question and do NOT type into any terminal: on PICK, Chronos answers it and tells the operator, who can still change it.\n` +
    `Reply with ONE line, exactly one of:\nPICK\nESCALATE: <the contrary decision or the rule, in one line, written to the operator>`
  );
}

/** Robert's check turn as a row in his run ledger (store/robert-runs.ts). A witness: never throws. */
function ledger(r: Autopick, startedMs: number, out: Partial<CheckOut> & { outcome: "posted" | "empty" | "failed"; error?: string | null }): string | null {
  try {
    const u = out.usage;
    return robertRuns.record({
      workspace_id: r.workspace_id, started_at: iso(startedMs), ended_at: iso(),
      wakes: [{ key: `autopick:${r.id}`, topic: "ask.autopick" }],
      model: out.model ?? null, engine: out.engine ?? null, outcome: out.outcome, error: out.error ?? null,
      steps: out.steps ?? 0, reply_chars: (out.reply ?? "").length,
      tokens_in: u?.tokens_in ?? null, tokens_out: u?.tokens_out ?? null,
      tokens_cache_read: u?.tokens_cache_read ?? null, tokens_cache_write: u?.tokens_cache_write ?? null, cost_usd: u?.cost_usd ?? null,
    }).id;
  } catch (e: any) {
    console.warn("[autopick] ledger write failed", e?.message ?? e);
    return null;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 60_000)}m`)), ms);
    t.unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

async function fire(r: Autopick, nowMs: number): Promise<void> {
  const stop = await stopOf(r);
  if (stop) return void move(r, ["pending"], stop.to, stop.by, { reason: stop.why, ...stop.patch });
  const started = autopicks.transition(r.id, ["pending"], "checking", { started_at: iso(nowMs) });
  if (!started) return;
  publish(started, "robert");
  const ask = started.ask_id ? asks.get(started.ask_id) : undefined;
  const t0 = Date.now();
  let verdict: Verdict;
  let runId: string | null;
  try {
    const out = await withTimeout(deps.check(checkPrompt(started, await gatherContext(started, ask)), started.workspace_id), CHECK_TIMEOUT_MS);
    verdict = parseAutopickVerdict(out.reply);
    runId = ledger(started, t0, { ...out, outcome: (out.reply || "").trim() ? "posted" : "empty" });
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    runId = ledger(started, t0, { outcome: "failed", error: msg });
    verdict = { kind: "escalate", why: `Robert's check failed (${msg.slice(0, 120)})` };
  }
  if (runId) autopicks.patch(started.id, { run_id: runId });
  const cur = autopicks.get(started.id);
  // Answered, cancelled or changed while he looked: that stands.
  if (!cur || cur.status !== "checking") return;
  const gone = await stopOf(cur);
  if (gone) return void move(cur, ["checking"], gone.to, gone.by, { reason: gone.why, ...gone.patch });
  if (verdict.kind === "escalate") {
    const done = move(cur, ["checking"], "escalated", "robert", { reason: verdict.why.slice(0, 300) });
    if (done) await handUp(done, verdict.why);
    return;
  }
  const err = cur.kind === "ask" ? await pickAsk(cur) : await deps.pickDialog(cur.session_id!, cur.option);
  if (err === "answered") return;
  if (err) {
    const done = move(cur, ["checking"], "failed", "daemon", { reason: `the pick did not go through: ${err}`.slice(0, 300) });
    if (done) await handUp(done, `the pick did not go through (${err})`);
    return;
  }
  const done = move(cur, ["checking"], "picked", "robert", { answered_by: "robert", answer: cur.option, agreed: 1 });
  if (done) await tellPicked(done);
}

/** The ask's pick, through the one answer path. null = answered; "answered" = somebody beat it; else why not. */
async function pickAsk(r: Autopick): Promise<string | null> {
  const { answerAsk } = await import("./asks.js"); // late: asks.ts imports this module
  const out = await answerAsk(r.ask_id!, r.option, "robert", { autopick: r.id });
  if (out.ok) return null;
  const a = asks.get(r.ask_id!);
  if (a?.status === "answered") {
    move(r, ["checking"], "answered", a.answered_by ?? "unknown", { answered_by: a.answered_by, answer: a.answer, agreed: sameAnswer(a.answer, r.option) ? 1 : 0 });
    return "answered";
  }
  return out.error;
}

const whoAsked = (r: Autopick): string => {
  const a = r.ask_id ? asks.get(r.ask_id) : undefined;
  if (a?.asked_by) return a.asked_by;
  const s = r.session_id ? sessions.get(r.session_id) : undefined;
  return s ? `terminal ${id8(s.id)}${s.goal ? ` · ${s.goal.slice(0, 60)}` : ""}` : "an agent";
};

/** He acted for the operator, so the operator hears it — on the phone and in the Desk thread, with the way back. */
async function tellPicked(r: Autopick): Promise<void> {
  const who = whoAsked(r);
  const label = bareLabel(r.option);
  deps.say(`**Picked for you:** “${label}” — the recommended option, after ${AUTOPICK_WINDOW_MIN} minutes with no answer. _${who} asked:_ ${r.question.slice(0, 300)}`, r.workspace_id, r.ask_id ? `ask:${r.ask_id}` : `session:${r.session_id}`);
  await deps.notify(
    `🤖 <b>${esc(assistantName())} picked “${esc(label)}”</b> for you — the recommended option, ${AUTOPICK_WINDOW_MIN} min with no answer.\n` +
    `<i>${esc(who)} asked:</i> ${esc(r.question.slice(0, 400))}\n` +
    `Not what you want? <b>change</b> on its card on the Desk — the terminal is told.`,
  ).catch(() => {});
}

/** Robert would not (or could not) pick: the question is the operator's, with the reason on its card. */
async function handUp(r: Autopick, why: string): Promise<void> {
  if (r.kind === "ask" && r.ask_id) {
    const a = asks.get(r.ask_id);
    // His note goes on the card (the Desk shows an escalated ask's triage line); the card re-reads on autopick.updated.
    if (a?.status === "open") asks.escalate(a.id, [a.escalated_at ? a.triage : null, `Not auto-picked: ${why}`].filter(Boolean).join(" · ").slice(0, 300));
  }
  await deps.notify(
    `✋ <b>${esc(assistantName())} did not pick</b> “${esc(bareLabel(r.option))}” — ${esc(why)}\n<i>${esc(whoAsked(r))} asked:</i> ${esc(r.question.slice(0, 400))}\nIt waits for you.`,
  ).catch(() => {});
}

// ───────────────────────────── the operator changes it afterwards ─────────────────────────────

/** What the asking agent is told when the operator changes Robert's pick. One line (a pty submits on a newline). */
export function overrideLine(r: Pick<Autopick, "ask_id" | "question" | "option">, answer: string): string {
  return (
    `The operator changed Robert's auto-pick on your question${r.ask_id ? ` (ask ${id8(r.ask_id)})` : ""} "${r.question.replace(/\s+/g, " ").slice(0, 200)}": ` +
    `Robert picked "${bareLabel(r.option)}", the operator's answer is: ${answer.replace(/\s+/g, " ").trim()}. ` +
    `If you already acted on "${bareLabel(r.option)}", undo what no longer fits, then carry on with his answer.`
  );
}

/** Deliver the correction where the asker reads it. null = delivered, else why it could not be. */
async function deliverOverride(r: Autopick, answer: string): Promise<string | null> {
  const line = overrideLine(r, answer);
  if (r.session_id) {
    if (sessions.get(r.session_id)?.status !== "live") return "its terminal has ended";
    return deps.type(r.session_id, line);
  }
  // A headless run's question: its ticket's mailbox reaches whichever run carries it on; else that run.
  const a = r.ask_id ? asks.get(r.ask_id) : undefined;
  if (!a) return "the question is gone";
  if (a.ticket_id) {
    const { tickets } = await import("./store.js");
    const key = tickets.get(a.ticket_id)?.key;
    if (key) return deps.tell(key, line);
  }
  return a.run_id ? deps.tell(a.run_id, line) : "nothing to deliver it to";
}

export type OverrideResult = { ok: true; autopick: Autopick; delivered: boolean; why: string | null } | { ok: false; status: number; error: string };

/** The operator's answer replaces Robert's pick: recorded, and the asking agent is told. */
export async function overrideAutopick(ref: string, answer: string, by = "operator"): Promise<OverrideResult> {
  const r = autopicks.resolve(ref);
  if (!r) return { ok: false, status: 404, error: "not found" };
  const text = String(answer ?? "").trim();
  if (!text) return { ok: false, status: 400, error: "say what the answer is instead" };
  if (r.status === "overridden") return { ok: false, status: 409, error: "already changed" };
  if (r.status !== "picked") return { ok: false, status: 409, error: `Robert did not pick this one (${r.status})` };
  if (sameAnswer(text, r.option)) return { ok: false, status: 409, error: "that is what Robert picked" };
  const done = autopicks.transition(r.id, ["picked"], "overridden", { overridden_at: iso(), override_answer: text.slice(0, 500) });
  if (!done) return { ok: false, status: 409, error: "it changed meanwhile — reload" };
  publish(done, by);
  const why = await deliverOverride(done, text).catch((e) => String(e?.message ?? e));
  return { ok: true, autopick: done, delivered: why === null, why };
}

// ───────────────────────────── reading it ─────────────────────────────

/** What a card or a list shows of one row. */
export function autopickView(r: Autopick) {
  return {
    id: r.id, kind: r.kind, status: r.status, option: r.option, label: bareLabel(r.option), options: parseOptions(r.options),
    due_at: r.due_at, reason: r.reason, answered_by: r.answered_by, answer: r.answer, agreed: r.agreed,
    overridden_at: r.overridden_at, override_answer: r.override_answer, followed_up_at: r.followed_up_at,
    question: r.question, ask_id: r.ask_id, session_id: r.session_id, workspace_id: r.workspace_id,
    created_at: r.created_at, decided_at: r.decided_at,
  };
}
export type AutopickView = ReturnType<typeof autopickView>;

export interface AutopickTotals {
  /** Every question with a marked recommendation, in a workspace with auto-pick on. */
  questions: number;
  /** Kept with the operator by the never-list, by rule. */
  held: number;
  held_by: Record<string, number>;
  /** Given a window. */
  windows: number;
  /** Robert picked it (overridden ones included — they were picks). */
  picked: number;
  /** …and the operator changed it on the card afterwards. */
  overridden: number;
  /** …and the operator typed into that terminal within FOLLOW_UP_MS (a change he made by hand, maybe). */
  followed_up: number;
  /** Answered inside the window by somebody else (the operator, as a rule); `agreed` = it was the recommendation. */
  answered_first: number;
  agreed_first: number;
  escalated: number;
  cancelled: number;
  failed: number;
  /** Windows still open or being checked. */
  open: number;
  /** overridden / picked; null with no picks. */
  override_rate: number | null;
}

const totals = (): AutopickTotals => ({
  questions: 0, held: 0, held_by: {}, windows: 0, picked: 0, overridden: 0, followed_up: 0,
  answered_first: 0, agreed_first: 0, escalated: 0, cancelled: 0, failed: 0, open: 0, override_rate: null,
});
const RULE_KEY = new Map(NEVER.map((n) => [n.why, n.key]));

function add(t: AutopickTotals, r: Autopick): void {
  t.questions++;
  if (r.status === "held") {
    t.held++;
    const k = RULE_KEY.get(r.reason ?? "") ?? "terminal";
    t.held_by[k] = (t.held_by[k] ?? 0) + 1;
    return;
  }
  t.windows++;
  if (r.status === "picked" || r.status === "overridden") t.picked++;
  if (r.status === "overridden") t.overridden++;
  if ((r.status === "picked" || r.status === "overridden") && r.followed_up_at) t.followed_up++;
  if (r.status === "answered") { t.answered_first++; if (r.agreed === 1) t.agreed_first++; }
  if (r.status === "escalated") t.escalated++;
  if (r.status === "cancelled") t.cancelled++;
  if (r.status === "failed") t.failed++;
  if (r.status === "pending" || r.status === "checking") t.open++;
}

/** Pure: the window's totals, overall and per workspace (keyed by workspace id). */
export function rollupAutopicks(rows: Autopick[]): AutopickTotals & { by_workspace: Record<string, AutopickTotals> } {
  const out = { ...totals(), by_workspace: {} as Record<string, AutopickTotals> };
  for (const r of rows) {
    add(out, r);
    add((out.by_workspace[r.workspace_id ?? "default"] ??= totals()), r);
  }
  for (const t of [out, ...Object.values(out.by_workspace)]) t.override_rate = t.picked ? t.overridden / t.picked : null;
  return out;
}

// ───────────────────────────── wiring ─────────────────────────────

let started = false;
/** Boot: the operator's keystrokes close a dialog's window and mark follow-ups on picks. */
export function startAutopick(): void {
  if (started) return;
  started = true;
  bus.on("event", (e: BusEvent) => {
    try {
      if (e.topic === "session.input" && e.by === "operator") noteOperatorTyped(e.session_id);
    } catch (err) {
      console.error("[autopick]", err);
    }
  });
}
