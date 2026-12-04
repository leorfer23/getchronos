/**
 * Worker HITL questions (`mc ask`) — service layer shared by the API route and the Telegram callback,
 * same split as reviews.ts (approve/requestChanges/merge used by both api.ts and telegram.ts).
 *
 * Flow: a worker files an ask (POST /api/asks) → operator is notified (Telegram card) → the worker long-polls GET /asks/:id/wait in-process. If answered while the run is
 * still alive, the long-poll just returns it — no dispatch. If the run already ended (parked, or a
 * late answer after a crash), answerAsk re-dispatches the same job with the answer folded into the
 * trigger context, resuming the prior conversation when the backend supports it.
 */
import type { Job, Run, Ticket } from "./types.js";
import { asks, continuations, jobs, runs, sessions, tickets, workspaces, type Ask } from "./store.js";
import { bus } from "./bus.js";
import { dispatch } from "./dispatcher.js";
import { isReadOnlyRun } from "./runner.js";
import { reportAgentState } from "./agent-lifecycle.js";
import { notify, esc } from "./telegram/api.js";
import { kb, type Btn } from "./telegram/keyboards.js";
import { sayUnprompted } from "./robert-outbox.js";
import { askMarker, heldBy, isRobertAsk } from "./robert-asks.js";
import { autopickLine, noteAskAnswered, scheduleAskAutopick } from "./autopick.js";
import { isLoginCardHead, loginPeers } from "./login-asks.js";

function parseOptions(ask: Ask): string[] {
  try {
    return ask.options ? (JSON.parse(ask.options) as string[]) : [];
  } catch {
    return [];
  }
}

/** Full id or id8 — same lookup shape as `runs.findByIdPrefix` callers use throughout the API. */
export function resolveAsk(idOrPrefix: string): Ask | undefined {
  return asks.get(idOrPrefix) ?? asks.findByIdPrefix(idOrPrefix);
}

/**
 * Is this `by` an AGENT deciding for the operator, rather than a person?
 *
 * The two that exist: Robert's own auto-answer (`robert`) and a Lead answering one of its workers
 * (`lead:<id8>`). `ask_policy: "escalate"` outranks both — the whole point of that policy is that no
 * agent decides here, and a Lead answering what Robert may not would have been a way around it.
 */
export const isAgentAnswer = (by: string): boolean => by === "robert" || by.startsWith("lead:");

/**
 * Side effects for a freshly created ask: bus event, blocked/question overlay (no TTL — an ask can
 * sit open for a long time; it's cleared explicitly on answer, or superseded by the paused-run state
 * once the run exits) and Telegram card. The asks row itself is what the ticket timeline renders.
 */
export async function notifyAskCreated(ask: Ask, job: Job | undefined, opts: { desk?: boolean } = {}): Promise<void> {
  const tk = ask.ticket_id ? tickets.get(ask.ticket_id) : undefined;
  bus.publish({
    topic: "ask.created",
    ask_id: ask.id,
    run_id: ask.run_id,
    job_id: ask.job_id,
    session_id: ask.session_id,
    route: ask.route,
    ticket_id: ask.ticket_id,
    ticket_key: tk?.key ?? null,
    workspace_id: ask.workspace_id,
    question: ask.question,
  });
  // Whichever it came from — a run or a terminal — the asker is now blocked, and its card/row says
  // what on. `mc ask-robert` from a terminal is the only reason a Desk card can read "blocked" with
  // a question on it rather than an unexplained silence.
  const askerId = ask.run_id ?? ask.session_id;
  if (askerId) {
    reportAgentState(askerId, {
      state: "blocked",
      blocked_reason: "question",
      state_label: ask.question.slice(0, 80),
      ttl_ms: null,
    });
    if (ask.session_id) sessions.countBlocked(ask.session_id);
  }

  // Routed to the asking terminal's own Lead (`mc ask-lead`): it becomes a row in that Lead's inbox
  // and nothing else happens — no Robert turn, no card on the phone. The Lead answers it with the
  // ordinary `mc answer`, and src/lead-asks.ts hands it to Robert if it does not (or ends first).
  if (ask.route === "lead") {
    void import("./lead-asks.js")
      .then((m) => m.fileAskToLead(ask))
      .catch((e) => console.error("[asks] lead inbox failed", e));
    return;
  }

  // Routed to Robert: he gets first refusal and the operator's phone stays quiet until there is either an
  // escalation or an answer to be told about. Late import — ask-robert.ts calls answerAsk back.
  if (ask.route === "robert") {
    void import("./ask-robert.js")
      .then((m) => m.triageAsk(ask.id))
      .catch((e) => console.error("[asks] robert triage failed", e));
    return;
  }

  // His from the start: a marked recommendation starts Robert's auto-pick window where the workspace
  // allows it (autopick.ts), before the card goes out, so the card can say when.
  scheduleAskAutopick(ask);
  // Another terminal here already waits on the same sign-in: this one joins that card (login-asks.ts) —
  // the "? N" list draws them as one, and his answer to it answers all of them. No second phone card.
  if (!isLoginCardHead(ask)) return;

  // It is the operator's from the start, so it is a card in the Desk chat too — the live Ask widget,
  // not a sentence he has to scroll back for. Robert's own asks skip this: his reply already carries
  // the card, in the bubble where he asked.
  if (opts.desk !== false) sayUnprompted({ source: "ask", body: askMarker(ask.id), ws: ask.workspace_id ?? null, episode: `ask:${ask.id}` });

  const card = askCard(ask, job);
  await notify(card.text, card.keyboard, { board: false }).catch((e) =>
    console.error("[asks] telegram notify failed", e)
  );
}

/**
 * The operator's ask card, composed once. The resurface sweep (src/holds.ts) re-sends THIS card with
 * a lead line when a hold comes due, so "back from later" is the same question with the same buttons,
 * not a second, differently-shaped notice.
 */
export function askCard(ask: Ask, job: Job | undefined, lead?: string): { text: string; keyboard: ReturnType<typeof kb> } {
  const tk = ask.ticket_id ? tickets.get(ask.ticket_id) : undefined;
  const who = ask.asked_by ?? tk?.key ?? job?.name ?? "job";
  const id8 = ask.id.slice(0, 8);
  const options = parseOptions(ask);
  const lines = lead ? [esc(lead)] : [];
  lines.push(`❓ <b>${esc(who)}</b> asks:`, esc(ask.question));
  if (options.length) lines.push(`Options: ${options.map(esc).join(" / ")}`);
  const auto = autopickLine(ask.id);
  if (auto) lines.push(esc(auto));
  lines.push(`Free-form: <code>mc answer ${id8} "..."</code>`);
  const rows: Btn[][] = [];
  for (let i = 0; i < options.length; i += 2) {
    rows.push(options.slice(i, i + 2).map((opt, j) => ({ text: opt.slice(0, 32), data: `ak.${id8}.${i + j}` })));
  }
  // "Later" is an answer too: it dates the question out of the live list instead of leaving it live
  // or inviting a guess. Always offered — a free-form ask has no option buttons at all otherwise.
  rows.push([{ text: "⏰ Later", data: `hd.a.${id8}` }]);
  return { text: lines.join("\n"), keyboard: kb(rows) };
}

// Compose the answer's trigger context — folded onto the resume run's goal by the backend's
// buildArgs the same way any other trigger context is (claude: "--- Trigger context ---").
function answerContext(ask: Ask): string {
  return (
    `## Answer to your question\nQ: ${ask.question}\nA: ${ask.answer} (answered by ${ask.answered_by})\n` +
    `Continue the ticket from where you left off; your prior work is intact in the working tree.`
  );
}

// Only when the asking run already ended: a live run's own long-poll (GET /asks/:id/wait) delivers
// the answer in-process, so dispatching here too would run the ticket twice. Always threads the
// prior session id — execute() decides how to continue it: native --resume when the backend's
// headless args consume it, else the prior run's transcript replayed into context (replay.ts).
// Gating on backend capability HERE would starve the replay path (a non-resume backend would never
// see a resume_session and silently start fresh — the exact bug replay exists to fix).
function resumeAskingRun(job: Job, run: Run, ask: Ask): { run_id: string; status: string } | { error: string } {
  const context = answerContext(ask);
  // resume_session rides INTO dispatch (5th arg), never patched after it returns: pump() starts the
  // executor synchronously and execute() reads the column in its sync prologue, so a late patch
  // would silently drop the conversation resume (fresh session, prior context lost).
  return dispatch(job.id, `answer:${ask.id.slice(0, 8)}`, 0, context, run.session_id ?? null);
}

async function notifyAnswered(ask: Ask, tk: Ticket | undefined): Promise<void> {
  // A terminal ask has no job to name it — `asked_by` is the terminal, which is the better label anyway.
  const who = tk?.key ?? ask.asked_by ?? ask.job_id ?? "agent";
  await notify(
    `✅ <b>${esc(who)}</b> answered: ${esc(ask.answer ?? "")} <i>(by ${esc(ask.answered_by ?? "")})</i>`,
    undefined,
    { board: false },
  ).catch(() => {});
}

/**
 * Mark an ask answered and follow through: live run → clear the blocked overlay (long-poll picks it
 * up); ended run → re-dispatch/resume. Idempotent against a double-answer: `asks.answer` only
 * transitions an OPEN ask, so a race (Telegram tap vs. `mc answer`) can't double-fire the resume.
 */
export async function answerAsk(
  idOrPrefix: string,
  answerText: string,
  by: string,
  /**
   * typedIn: the terminal he typed it into (ask-in-terminal.ts) — that one already has it on screen.
   * autopick: the auto-pick row this answer IS (autopick.ts) — Robert taking the recommended option.
   * fanout: one of the answers his single answer to a login card hands on (login-asks.ts).
   */
  opts: { typedIn?: string; autopick?: string; fanout?: boolean } = {},
): Promise<{ ok: true; ask: Ask } | { ok: false; error: string; status?: number }> {
  const cur = resolveAsk(idOrPrefix);
  if (!cur) return { ok: false, error: "ask not found" };
  // Robert's own question is the operator's to answer — an agent answering it would be Robert
  // answering himself.
  if (isAgentAnswer(by) && isRobertAsk(cur)) {
    return { ok: false, error: "Robert asked this one — only the operator answers it", status: 403 };
  }
  // Hard gate: "robert" is the one distinctive `by` Robert's auto-answer path uses (see
  // agents/_blocks/coordinator.md — it literally passes by:"robert"), and `lead:<id8>` is a Lead
  // answering one of its own workers (LEADS.md). Both are AGENTS deciding for the operator, so a
  // workspace that requires human answers outranks both — a Lead is not a way around a policy that
  // stops Robert. Every other `by` (human, telegram, an operator's own name) is a human action and
  // always passes, policy or not. The ask stays OPEN, so the refusal parks it rather than losing it.
  if (isAgentAnswer(by)) {
    const ws = cur.workspace_id ? workspaces.get(cur.workspace_id) : undefined;
    if (ws?.ask_policy === "escalate") {
      return { ok: false, error: "workspace requires human answers", status: 403 };
    }
  }
  const updated = asks.answer(cur.id, answerText, by);
  if (!updated) return { ok: false, error: `ask already ${cur.status}` };
  // Somebody answered inside Robert's auto-pick window (or it is the pick itself): the row says which.
  noteAskAnswered(updated, by, answerText, opts.autopick ?? null);

  // A terminal's ask has no run behind it — while its `mc ask-robert` is sitting on the long-poll, the
  // bus event below is the whole delivery (deliverToAsker covers after). Everything from here that
  // touches a run is run-only.
  const run = updated.run_id ? runs.get(updated.run_id) : undefined;
  const job = run ? jobs.get(run.job_id) : undefined;
  const tk = updated.ticket_id ? tickets.get(updated.ticket_id) : undefined;
  // Capture before we clear `paused` below — resume still needs "was ended, not live".
  const askingRunEnded = !!run && run.status !== "running";
  // Read before the event: `mc when ask` fires on it, and its own delivery types the news in.
  const parked = !!updated.session_id &&
    continuations.armedFor("ask", updated.id).some((c) => c.session_id === updated.session_id);

  bus.publish({
    topic: "ask.answered",
    ask_id: updated.id,
    run_id: updated.run_id,
    job_id: updated.job_id,
    ticket_id: updated.ticket_id,
    ticket_key: tk?.key ?? null,
    workspace_id: updated.workspace_id,
    answer: answerText,
    answered_by: by,
    // Verbatim `by`, not a telegram|human binary: Robert answers asks himself (by:"robert", per his
    // ask-wake prompt), and the activity ledger recorded that as "human" — a lie that undercounts
    // what the manager agent does on its own.
    actor: by,
  });

  if (run?.status === "running" && updated.run_id) {
    reportAgentState(updated.run_id, { state: "working", state_label: null, blocked_reason: null, ttl_ms: null });
  }
  // The terminal that asked is unblocked by the same token — its card goes green again on the wall.
  if (updated.session_id) {
    reportAgentState(updated.session_id, { state: "working", state_label: null, blocked_reason: null, ttl_ms: null });
    if (updated.session_id === opts.typedIn || parked) handed.delete(updated.id);
    else void deliverToAsker(updated);
  }

  // Robert asked it himself, in a turn that is long over: the answer reaches him as a queued wake.
  if (isRobertAsk(updated)) await tellRobertAnswered(updated, opts.typedIn ?? null);

  // Parked run: the process already exited 0 and we only kept status=paused so the open ask
  // stayed visible on the fleet board. Once that ask is answered, the park is over — finalize to
  // success so activeByWorkspace / rollup drop it. The resume below is a NEW run; leaving the
  // predecessor paused forever was PER-17 (ghost blocked agents) / PER-15.
  if (run?.status === "paused") {
    runs.patch(run.id, { status: "success" });
    reportAgentState(run.id, { state: "done", state_label: null, blocked_reason: null, ttl_ms: null });
  }

  // The Telegram callback already confirms in-chat (edits/replies the tapped card) — a second
  // service-level notice for that same tap would say the same thing twice. An auto-pick sends its own
  // (with the way to change it), and the rest of a login card's answers ride on the first one's.
  if (by !== "telegram" && !opts.autopick && !opts.fanout) void notifyAnswered(updated, tk).catch((e) => console.error("[asks] telegram confirm failed", e));

  // Read-only runs (plan:/review:/…) never park and their asks are advisory (a planner's
  // fire-and-forget question, a reviewer that already fell back to `changes`): re-dispatching on
  // answer would re-run a whole plan/review that already delivered its output. The answer still
  // lands where it matters — the asks table the ticket timeline renders — for the next human/agent.
  // Gate on pre-finalize status (askingRunEnded): we just patched paused→success above, but the
  // resume must still fire for that former park. Read-only runs never re-dispatch.
  if (run && job && askingRunEnded && !isReadOnlyRun(job.name)) {
    const resumed = resumeAskingRun(job, run, updated);
    if ("error" in resumed) {
      const msg = `⚠️ answered ${updated.id.slice(0, 8)} but could not resume — ${resumed.error}`;
      void notify(msg).catch(() => {});
    }
  }

  // One card per login (login-asks.ts): his answer to one sign-in question answers every other open one
  // in this workspace waiting on the same login, so every waiting terminal hears it now. Only a person's
  // answer is handed on — never Robert's or a Lead's, never an auto-pick, never one already handed on.
  if (!isAgentAnswer(by) && !opts.autopick && !opts.fanout) {
    for (const peer of loginPeers(updated, { anyRoute: true })) {
      await answerAsk(peer.id, answerText, by, { fanout: true }).catch((e) => console.warn("[asks] login fan-out failed", e?.message ?? e));
    }
  }

  return { ok: true, ask: updated };
}

/**
 * Types an answer into the terminal holding Robert's question: null when it was typed, else why not
 * ("terminal is not live", the input cap). Late import, like the wake below. Test seam.
 */
type HolderDelivery = (sessionId: string, text: string) => Promise<string | null>;
let deliverToHolder: HolderDelivery = async (sessionId, text) =>
  (await import("./terminal.js")).sendInput(sessionId, { text }, "ask");
export function setHolderDelivery(fn: HolderDelivery): void { deliverToHolder = fn; }

/** The line the holder terminal's agent reads when the answer came from a card, not its keyboard. */
export const holderAnswerLine = (ask: Ask): string =>
  `The operator answered Robert's question (ask ${ask.id.slice(0, 8)}) on its card. Q: ${ask.question.slice(0, 300)} — A: ${ask.answer}`;

/**
 * The operator answered a question Robert raised. A wake, not a direct turn: it is durable across a
 * restart, and it queues behind whatever he is doing instead of racing it. Late import — the wake
 * queue imports the manager, which is a long way from the asks layer.
 *
 * A question riding on a terminal is that terminal's too: its agent waits for the answer there
 * (holderBrief). Typed into it, it already has it. Answered anywhere else — the Ask card, Focus,
 * Telegram — nothing reached its pty, so the answer is typed in here, once, and Robert is told which
 * happened. Telling him "its agent got it" either way is how answers sat unseen in their terminals on
 * 2026-10-28 until he or the operator retyped them.
 */
async function tellRobertAnswered(ask: Ask, typedIn: string | null): Promise<void> {
  const on = heldBy(ask.id);
  const carry = `If the decision is that terminal's work, let it carry it out and only check it did; act yourself on the part that is yours.`;
  let held = `Act on it now, the way you said you would when you asked.`;
  if (on && on === typedIn) {
    held = `He answered by typing in terminal ${on.slice(0, 8)}, so its agent got the answer too. ${carry}`;
  } else if (on) {
    const why = await deliverToHolder(on, holderAnswerLine(ask)).catch((e) => String(e?.message ?? e));
    held = why
      ? `He answered from a card, not in terminal ${on.slice(0, 8)}, and it could not be typed there (${why}) — its agent does NOT have it. Act on it yourself.`
      : `He answered from a card, not in terminal ${on.slice(0, 8)}, so Chronos typed the answer into it — its agent has it now. ${carry}`;
  }
  const say =
    `The operator answered the question you asked him (ask \`${ask.id.slice(0, 8)}\`).\n` +
    `Q: ${ask.question}\nA: ${ask.answer}\n` +
    held;
  await import("./wake-queue.js")
    .then((m) => m.enqueueWake({ topic: "ask.answered", key: `robert-ask:${ask.id}`, workspace_id: ask.workspace_id, payload: { say } }))
    .catch((e) => console.error("[asks] robert wake failed", e));
}

/**
 * Terminal asks whose answer a long-poll handed back. `mc ask-robert` stops waiting after its --wait
 * (15m by default), or dies with the shell that ran it; an answer after that reaches nobody unless
 * it is typed into the terminal that asked.
 */
const handed = new Set<string>();
/** How long an answer waits for the asker's next poll — `mc` re-polls every ≤55s, at once. */
export const POLL_GRACE_MS = 5_000;
let pollGraceMs = POLL_GRACE_MS;
export function setPollGrace(ms: number): void { pollGraceMs = ms; }

/** The line a terminal's agent reads when the answer to its own question came after it stopped waiting. */
export const askerAnswerLine = (ask: Ask): string =>
  `Your question (ask ${ask.id.slice(0, 8)}) was answered by ${ask.answered_by} after you stopped waiting on it. ` +
  `Q: ${ask.question.slice(0, 300)} — A: ${ask.answer}`;

/**
 * An answer to a terminal's own question that no long-poll took: typed into that terminal, once.
 * The grace covers the gap between two polls of a CLI that is still waiting.
 */
async function deliverToAsker(ask: Ask): Promise<void> {
  const sid = ask.session_id!;
  if (!handed.has(ask.id)) await new Promise((r) => setTimeout(r, pollGraceMs).unref?.());
  if (handed.delete(ask.id)) return;
  const why = await deliverToHolder(sid, askerAnswerLine(ask)).catch((e) => String(e?.message ?? e));
  if (why) console.warn(`[asks] late answer to ${ask.id.slice(0, 8)} not typed into ${sid.slice(0, 8)}: ${why}`);
}

/**
 * Event-driven long-poll: resolves as soon as `ask.answered` fires for this id, else after
 * `timeoutMs` with the ask's current (still-open) row. No sleep loop — one bus listener + one timer.
 * `signal`: the client hung up — stop waiting, so an answer after that counts as nobody's.
 */
export function waitForAskAnswer(id: string, timeoutMs: number, signal?: AbortSignal): Promise<Ask> {
  const handOver = (a: Ask): Ask => {
    if (a.status === "answered" && a.session_id) handed.add(a.id);
    return a;
  };
  const cur = asks.get(id);
  if (!cur || cur.status !== "open") return Promise.resolve(cur ? handOver(cur) : cur!);
  return new Promise((resolve) => {
    let settled = false;
    const settle = (a: Ask) => {
      settled = true;
      clearTimeout(timer);
      bus.off("event", onEvent);
      signal?.removeEventListener("abort", onAbort);
      resolve(a);
    };
    const onEvent = (e: { topic: string; ask_id?: string }) => {
      if (settled || e.topic !== "ask.answered" || e.ask_id !== id) return;
      settle(handOver(asks.get(id)!));
    };
    const onAbort = () => { if (!settled) settle(asks.get(id) ?? cur); };
    const timer = setTimeout(() => {
      if (!settled) settle(asks.get(id) ?? cur);
    }, timeoutMs);
    timer.unref?.();
    bus.on("event", onEvent);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}
