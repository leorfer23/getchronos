import { EventEmitter } from "node:events";
import type { DeskPrompt as DeskPromptShape } from "./desk-prompt.js";
import type { LadderEvent } from "./resources/ladder.js";

// Central event bus: runner -> ws hub. Topics broadcast as JSON envelopes.
// `actor` is optional on every event: publishers that know who acted set it (e.g. reviews set
// human/ai:reviewer); otherwise the activity recorder derives it per-topic (see activity.ts).
export type BusEvent = (
  | { topic: "run.started"; run_id: string; job_id: string }
  | { topic: "run.event"; run_id: string; event: unknown }
  // Structured worker progress (mc steps): idx 0/"declared" on the initial checklist, then one event
  // per active/done/skipped transition. `progress` is the compact "2/4" string — see steps.progress.
  | { topic: "run.step"; run_id: string; ticket_id?: string | null; ticket_key?: string | null; workspace_id?: string | null; idx: number; label: string; status: string; progress: string }
  | { topic: "run.ended"; run_id: string; status: string; job_name?: string; ticket_id?: string | null; ticket_key?: string | null; workspace_id?: string | null }
  // Worker HITL question (`mc ask`) — see src/asks.ts. ask.created fires when a worker files one;
  // ask.answered fires once an operator (Telegram button / `mc answer` / API) answers it.
  // `run_id` is null for an ask filed from a Desk terminal (`mc ask-robert`) — those carry session_id
  // instead, and `route` says who was given it first (the operator's phone, or Robert to triage).
  | { topic: "ask.created"; ask_id: string; run_id: string | null; job_id?: string | null; session_id?: string | null; route?: string; ticket_id?: string | null; ticket_key?: string | null; workspace_id?: string | null; question: string }
  | { topic: "ask.answered"; ask_id: string; run_id: string | null; job_id?: string | null; session_id?: string | null; ticket_id?: string | null; ticket_key?: string | null; workspace_id?: string | null; answer: string; answered_by: string }
  // Operator/manager → worker mailbox (`mc tell`, src/messages.ts). Delivery is piggybacked on the
  // worker's own `mc step`/`mc note` checkpoints — no separate ack event, so this fires on SEND only.
  | { topic: "message.sent"; message_id: number; ticket_id?: string | null; ticket_key?: string | null; run_id?: string | null; workspace_id?: string | null; text: string; from: string }
  | { topic: "auth.needed"; workspace_id: string | null; backend: string; run_id: string; job_name: string; session_id?: string | null }
  | { topic: "job.updated"; job_id: string }
  | { topic: "trigger.fired"; trigger_id: string; matched: boolean; run_id?: string }
  | { topic: "ticket.updated"; ticket_id: string; status?: string; workspace_id?: string }
  | { topic: "ticket.created"; ticket_id: string; workspace_id: string }
  | {
      topic: "ticket.deleted";
      ticket_id: string;
      workspace_id: string;
      ticket_key?: string;
      title?: string;
    }
  | { topic: "ticket.delivered"; ticket_id: string; pr_url: string; ticket_key?: string }
  // Something happened TO a ticket that produced no run — a dispatch that died in pre-flight, a run
  // blocked by a budget cap. run.* only speaks for work that actually started, so without this the
  // ticket's thread reads as if nothing was ever attempted. See traceDispatch in tickets.ts.
  | { topic: "ticket.event"; ticket_id: string; text: string; workspace_id?: string }
  | { topic: "session.started"; session_id: string }
  | { topic: "session.ended"; session_id: string }
  | { topic: "session.updated"; session_id: string }
  // Turn boundary of a live pty (terminal.ts): "working" = bytes are flowing, "waiting" = the
  // terminal has been silent long enough that it's the human's turn. Drives the Desk wall's dots.
  | { topic: "session.activity"; session_id: string; state: "working" | "waiting"; prompt?: DeskPromptShape | null }
  // Keystrokes typed into a terminal from OUTSIDE its own websocket — a Desk quick action, or an
  // overseeing agent answering a card on the operator's behalf. Recorded like every other event, so
  // "who told the acme terminal to use the staging schema" has an answer.
  // `submit`: a line of text sent with its Enter — what answer-landing.ts checks was taken.
  | { topic: "session.input"; session_id: string; by: string; text: string; workspace_id: string | null; submit?: boolean }
  // The operator's yes on a terminal's hand-off card (card-approval-routes.ts): the PRs and commits it
  // covered, or — `moved` — the heads that changed since it was put to him, so no merge was typed.
  | {
      topic: "session.approval";
      session_id: string;
      workspace_id: string | null;
      result: "approved" | "moved";
      approval_id?: string;
      kind: string;
      outcome_at: string | null;
      prs: Array<{ url: string; sha?: string | null; was?: string; now?: string | null }>;
      surface: string;
    }
  // A terminal's `mc ask-run` moved (src/run-asks.ts): asked → he ran it (running → ran | failed) or
  // declined it, or a newer ask superseded it. On every change, so the Desk card follows live; written
  // to the activity trail like every event. Never the command itself: once he fills in a placeholder it
  // can hold his own details, and the trail is not where those go.
  // An auto-pick moved (src/autopick.ts): its window started, Robert picked or escalated, the operator
  // answered first, pressed change, or changed the pick afterwards. The card re-reads the row; the
  // activity trail keeps who did what (`actor`).
  | {
      topic: "autopick.updated";
      autopick_id: string;
      kind: string;
      status: string;
      option: string;
      ask_id: string | null;
      session_id: string | null;
      workspace_id: string | null;
      actor: string;
    }
  | {
      topic: "run_ask.updated";
      run_ask_id: string;
      session_id: string;
      workspace_id: string | null;
      status: string;
      why: string;
      exit_code?: number | null;
      duration_ms?: number | null;
      edited?: boolean;
      surface?: string | null;
    }
  // An agent left a Slack/Gmail draft (draft-notify.ts). Ids only: every bus event is written to the
  // activity table, and a draft's words are the operator's outgoing mail — the phone reads them from
  // GET /api/drafts instead.
  | { topic: "draft.ready"; session_id: string | null; workspace_id: string | null; draft_id: string }
  // A live terminal stopped on a credit/usage wall and the daemon moved it (terminal-failover.ts):
  // "model" = same terminal on another model, "backend" = a new terminal (to_session_id) took over,
  // "give_up" = nothing left to try — it waits for a human.
  | {
      topic: "session.failover";
      session_id: string;
      workspace_id: string | null;
      step: "model" | "backend" | "give_up";
      wall: "credit" | "limit";
      /** The wall as the CLI printed it. */
      detail: string;
      from_backend: string;
      from_model: string | null;
      to_backend?: string | null;
      to_model?: string | null;
      to_session_id?: string | null;
      reason: string;
    }
  // What a live terminal has spent so far — turns, context occupancy, dollars — read off the CLI's
  // own transcript. High-frequency and derivable, so activity.ts skips it.
  | { topic: "session.usage"; session_id: string; usage: unknown }
  // The resolved card of a terminal (term-status.ts): phase, one-liner, subagents, progress. Every
  // surface reads this instead of re-deriving it from activity + agent.state + focus events.
  | { topic: "session.status"; session_id: string; status: unknown }
  // Stuck work, to be SPOKEN now (src/stuck-alerts.ts): the first rung of the alert ladder. `client`
  // is the one live voice call picked to say it — every other page ignores it — and that page answers
  // POST /api/alerts/:id/spoken, or the alert moves on to the phone. Carries workspace_id so a Desk
  // locked to one client for a screen share drops another client's alert (static/desk-scope.js).
  | { topic: "alert.raised"; alert_id: string; workspace_id: string | null; session_id: string | null; kind: string; say: string; lang: string; client: string | null }
  // Someone read or wrote the operator's Mac clipboard through the daemon (`mc clip`). The CONTENT is
  // deliberately absent — only who, and a shape description — because the clipboard is exactly where
  // a password passes through, and an activity trail that quoted it would be the leak itself.
  // Robert (or a Lead over its worker) removed a worktree. Recorded because it is the one cleanup
  // that destroys a checkout. `actor` mirrors `by` so activity.ts attributes it (actorFor only
  // special-cases session.input's `by`).
  | { topic: "worktree.removed"; path: string; branch: string | null; by: string; actor?: string }
  // A computer's link to this brain came up or went down (src/hostlink/brain-link.ts, HOSTS.md).
  // Link down is NOT process dead: a host's terminals keep running through a Wi-Fi drop.
  | { topic: "host.online"; host_id: string; name: string; via: string }
  | { topic: "host.offline"; host_id: string; name: string; reason: string }
  // A live terminal on a computer that stayed offline past the grace was reopened elsewhere
  // (src/host-failover.ts). `session_id` is the ended one (end_reason host_failover), `to_session_id`
  // the terminal that continues it. mode: "resume" = its conversation came along, "brief" = a new chat
  // seeded with what it was doing. "stuck" = no computer could take it; it stays on its host.
  | {
      topic: "session.host_failover";
      session_id: string;
      workspace_id: string | null;
      from_host: string;
      to_host: string | null;
      to_session_id: string | null;
      mode: "resume" | "brief" | "stuck";
      reason: string;
    }
  // The operator changed a host from the Desk: name, policy, drain/enable, revoke.
  | { topic: "host.updated"; host_id: string; status: string; actor?: string }
  // A computer's inventory changed between hellos (protocol 1.5): a profile logged in or out, a CLI
  // installed, a repo cloned, a gh login. `changes` are short phrases ("profile claude-acme logged in").
  | { topic: "host.inventory"; host_id: string; name: string; reason: string; changes: string[] }
  // A claude run or terminal on a host failed on its login (hosts/auth-feedback.ts): placement skips that
  // host + profile until it works again. `reason` is a fixed CLI phrase, never anyone's output.
  | { topic: "host.login_dead"; host_id: string; profile: string; reason: string }
  // The company engine (COMPANY.md → Visibility): a request moved (verb = the transition), a log row
  // landed, a KPI reading was written, a proposal was filed or decided, a seat was created or changed.
  // Never a wake by themselves — delivery (PR 2) decides who hears what. `actor` is the company actor.
  | { topic: "company.item"; workspace_id: string; item_id: number; item_n: number; verb: string; status: string; from: string; to: string; actor: string }
  | { topic: "company.log"; workspace_id: string; log_id: number; kind: string; actor: string }
  | { topic: "company.kpi"; workspace_id: string; objective_id: number; slug: string; value: number; actor: string }
  | { topic: "company.proposal"; workspace_id: string; proposal_id: number; proposal_n: number; status: string; kind: string; actor: string }
  | { topic: "company.agent"; workspace_id: string; name: string; change: "created" | "updated"; actor: string }
  | { topic: "company.budget"; workspace_id: string; seat: string; level: 80 | 100; spend_usd: number; budget_month_usd: number }
  // A Lead closed its own done workers (`POST /leads/me/close-done`).
  | { topic: "lead.close-done"; lead_id: string; closed: string[]; by: string; actor: string }
  // A live Lead took over an ended Lead's workers/board/inbox (`mc lead adopt`).
  | {
      topic: "lead.adopted";
      lead_id: string;
      from_lead_id: string;
      workers: number;
      slices: number;
      events: number;
      by: string;
      actor: string;
      workspace_id?: string | null;
    }
  // A Lead (or admin) reopened an ended terminal; Lead path stamps by/actor lead:<id8>.
  | { topic: "session.reopened"; session_id: string; by: string; actor: string; workspace_id?: string | null }
  // Manual worklog write (admin or Lead). Lead author is forced to lead:<id8>.
  | { topic: "worklog.written"; workspace_id: string; what: string; by: string; actor: string }
  // A host refused a spawn by its local veto (CHRONOS_HOST_DENY), or the brain's own policy refused
  // one. Either means placement tried to put a workspace where it is not allowed.
  | { topic: "host.policy_violation"; host_id: string; workspace_id: string | null; session_id: string | null; reason: string }
  // HOSTS.md phase 4: placement chose a computer for a terminal, and why ("most headroom (…)").
  | { topic: "session.placed"; session_id: string; workspace_id: string | null; host_id: string; reason: string }
  // Artifacts (src/artifacts.ts): an HTML page an agent published, a new version of it, and what the
  // page sent back (kind submit|send). The Desk refreshes a page's card on these.
  | { topic: "artifact.created"; artifact_id: string; workspace_id: string | null; session_id: string | null; title: string; ask_id: string | null }
  | { topic: "artifact.updated"; artifact_id: string; workspace_id: string | null; session_id: string | null; version: number }
  | { topic: "artifact.event"; artifact_id: string; event_id: number; kind: string; workspace_id: string | null; session_id: string | null }
  // The leak reaper (src/resources/reaper.ts, RESOURCES.md) signalled processes a terminal or run
  // left behind: `reason` session_ended (its owner is gone), orphan (a leak-family process whose
  // launcher died) or escalate (SIGKILL after an ignored SIGTERM). `dry` = CHRONOS_REAPER=dry: it
  // would have. One event per kill(2) — `count` processes reached, `pid` the group or the process.
  // `left_running` (signal null, dry true) = an ended owner's process that daemonized on purpose or
  // is on the keep-list: deliberately NOT signalled, announced once with everything below it.
  | {
      topic: "proc.reaped";
      signal: "SIGTERM" | "SIGKILL" | null;
      reason: "session_ended" | "orphan" | "escalate" | "left_running";
      dry: boolean;
      pid: number;
      group: number | null;
      count: number;
      rss_mb: number;
      cmd: string;
      owner_kind: "session" | "run" | "service" | null;
      session_id?: string | null;
      run_id?: string;
      service_id?: string;
      workspace_id: string | null;
    }
  // The budget ladder (src/resources/ladder.ts, RESOURCES.md → PR 2): a workspace over its share of a
  // strained Mac was warned (budget.warn), had its heaviest subtrees reniced (budget.slow) or its
  // newest heavy process SIGSTOPped (budget.pause), or got them back (budget.resume, action cont|nice).
  // `dry: true` = the rung was reached but CHRONOS_LADDER does not let it act ("would renice/pause").
  | LadderEvent
  | { topic: "clipboard.read"; by: string; describe: string; chars: number }
  | { topic: "clipboard.write"; by: string; describe: string; chars: number }
  | {
      topic: "agent.state";
      kind: "session" | "run";
      id: string;
      name: string | null;
      state: string;
      /** The agent's own words for what it's doing / what it needs — shown on its Desk card. */
      state_label: string | null;
      blocked_reason: string | null;
      /** Quiet with no liveness evidence for several checks — the Desk marks it "needs a look". */
      demand_inspection?: boolean;
      workspace_id: string | null;
    }
  | { topic: "ci.failed"; ticket_id: string; pr_url: string; ticket_key?: string; workspace_id?: string }
  /** `lesson_topic` is the rule's topic (build/review/comms/any) — a comms one marks the voice page stale. */
  | { topic: "lesson.updated"; lesson_id: string; workspace_id: string; state: string; lesson_topic?: string }
  | { topic: "workspace.changed" }
  | { topic: "review.created"; review_id: string; run_id: string; ticket_id: string | null; ticket_key?: string; workspace_id?: string }
  | { topic: "review.updated"; review_id: string; state: string }
  | { topic: "note.updated"; note_id: string; workspace_id: string }
  | { topic: "egress.event"; workspace_id: string; host: string; action: string }
  | { topic: "guard.flagged"; workspace_id: string; where: string; rules: string }
  | { topic: "skill.created"; skill_id: string; workspace_id: string; status: string }
  | { topic: "skill.updated"; skill_id: string; workspace_id: string; status: string }
  | { topic: "idea.created"; idea_id: string; workspace_id: string }
  | { topic: "idea.decided"; idea_id: string; workspace_id: string; status: string }
  | { topic: "jot.ran"; jot_id: string; workspace_id: string; session_id: string }
  | { topic: "jot.updated"; jot_id: string; workspace_id: string }
  /** A scheduled follow-up opened a terminal on a note (src/jot-followup.ts). */
  | { topic: "jot.followup"; jot_id: string; workspace_id: string; session_id: string }
  // Continuations (src/continuations.ts, `mc when`): one was armed, checked, met or cancelled
  // (`updated`), and one was delivered — typed into its live terminal, resumed on the same transcript,
  // or handed to a fresh terminal (`fired`, how = typed|resumed|opened).
  | { topic: "continuation.updated"; continuation_id: string; workspace_id: string; session_id: string | null }
  | { topic: "continuation.fired"; continuation_id: string; workspace_id: string; session_id: string; how: string; outcome: string; label: string }
  // Workspace triggers (src/ws-triggers.ts, `mc trigger`): one was added, removed, switched on/off or
  // paused itself (`updated` — never per routine look, every event here is an activity row), and one
  // acted on an event (`fired`, outcome = opened|appended|filed|playbook|pending|skipped|failed).
  | { topic: "ws_trigger.updated"; trigger_id: string; workspace_id: string; enabled?: boolean }
  | { topic: "ws_trigger.fired"; trigger_id: string; workspace_id: string; outcome: string; session_id: string | null; label: string }
  /** The workspace inbox changed (src/inbox.ts): a row filed, dismissed, snoozed or dispatched. */
  | { topic: "inbox.updated"; workspace_id: string; item_id: string }
  | { topic: "launch.updated"; launch_id: string; workspace_id: string }
  | { topic: "launch.ran"; launch_id: string; workspace_id: string; session_id: string }
  // Services (src/services.ts, SERVICES.md): a service's status changed; or it gave up — a crash loop,
  // or a failed exit its restart policy leaves down — and the operator should look.
  | { topic: "service.changed"; service_id: string; workspace_id: string; name: string; status: string }
  | { topic: "service.alarm"; service_id: string; workspace_id: string; name: string; status: string; reason: string }
  // A playbook run moved (src/playbooks.ts): created (awaiting the operator's OK), OK'd, a step started
  // / done / failed, stopped. `ok` rides on the transition that recorded his OK: the PR + head SHA and
  // the gates it covered — the same binding the run row keeps.
  | {
      topic: "playbook.run";
      run_id: string;
      playbook_id: string;
      workspace_id: string;
      name: string;
      state: string;
      step?: number | null;
      step_status?: string | null;
      reason?: string | null;
      pr_url?: string | null;
      ok?: { sha: string | null; gates: Array<{ idx: number; gate: string }>; by: string; surface: string | null } | null;
    }
  | { topic: "focus.event"; session_id: string; event: unknown }
  // The board (src/board.ts, store/board.ts) — the Buzz-channel replacement. Fires on every post;
  // `depth` is the wake-chain depth (operator/system posts are 0, an exec's auto-reply is parent+1)
  // so mention-wakes can't ping-pong two executives forever — see BOARD_WAKE_MAX_DEPTH.
  | { topic: "board.posted"; post_id: string; thread_root_id: string | null; author: string; kind: string; mentions: string[]; ticket_id?: string | null; workspace_id?: string | null; depth: number }
  // ws = the workspace thread the turn belongs to (null/absent = the unscoped Telegram+briefings thread)
  | { topic: "agent.delta"; text: string; kind?: "text" | "thinking" | "tool" | "tool_done"; ws?: string | null; client?: string; turn?: string }
  | { topic: "agent.turn.done"; ws?: string | null }
  | { topic: "agent.push"; you: string; reply: string; at: string; source?: string; ws?: string | null; client?: string; turn?: string; steps?: unknown[]; attachments?: unknown[]; id?: number; quote?: { id: number; side: string; text: string }; engine?: string | null }
  /** One move Robert made mid-turn (robert-steps.ts), live, so the Desk draws the trail as it happens. */
  | { topic: "agent.step"; ws: string | null; turn: string; step: unknown; label?: string | null }
  /** A turn started: what was said and by which page — other surfaces draw the line right away, not when he answers.
   *  `voice` = he spoke it (the request ledger records how each request arrived). */
  | { topic: "agent.asked"; you: string; at: string; source?: string; ws?: string | null; client?: string; turn: string; voice?: boolean; attachments?: unknown[]; quote?: { id: number; side: string; text: string } }
  // The request ledger (src/ledger.ts, LEDGER.md): a request's derived state moved, or the operator
  // recorded his answer to one of its decision items. Recording is all a decision does — the executor acts.
  | { topic: "ledger.updated"; request_id: string; workspace_id: string | null; state: string }
  | { topic: "ledger.decided"; request_id: string; item_id: string; workspace_id: string | null; action: string; decision: string; by: string | null; target_hash: string | null }
  // A new question was put on a request (ledger.ts raiseItem) — what the verifier (src/request-verifier.ts)
  // wakes on — and what one verifier pass concluded. Ids and a reason only, never the work itself.
  | { topic: "ledger.item_raised"; request_id: string; item_id: string; workspace_id: string | null; action: string; deliverable_id: string | null }
  | { topic: "ledger.verified"; request_id: string; workspace_id: string | null; ready: boolean; told: boolean; reason: string | null }
  // The weekly self-retro (src/retro-pass.ts) gathered, applied, or a proposal was decided. Ids only.
  | { topic: "retro.updated"; workspace_id: string; run_id?: string | null; proposal_id?: string | null }
  // The executor (src/executor.ts) carried out — or could not carry out — one yes. `say` is what the
  // voice layer speaks ("Mergeado." / "No pude: …"); the audit row is in executor_log.
  | { topic: "executor.result"; request_id: string; item_id: string; approval_id: string | null; workspace_id: string | null; action: string; status: string; code: string; say: { es: string; en: string } }
  // The draft outbox (src/draft-outbox.ts): a draft was kept, edited, discarded, or a send of it ended.
  // Ids and the state only — the words stay behind GET /api/outbox, which checks who is asking.
  | { topic: "outbox.updated"; draft_id: string; workspace_id: string | null; state: string }
) & { actor?: string };

class Bus extends EventEmitter {
  publish(e: BusEvent) {
    this.emit("event", e);
  }

  override emit(eventName: string | symbol, ...args: any[]): boolean {
    if (eventName !== "event") {
      return super.emit(eventName, ...args);
    }

    const listeners = this.listeners(eventName);
    for (const listener of listeners) {
      try {
        const result = (listener as any)(...args);
        if (result instanceof Promise) {
          result.catch((err: any) => {
            console.error("[bus]", err);
          });
        }
      } catch (err) {
        console.error("[bus]", err);
      }
    }
    return listeners.length > 0;
  }
}

export const bus = new Bus();
bus.setMaxListeners(0);
