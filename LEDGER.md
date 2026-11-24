# The request ledger

> One durable record per thing the operator asked for: **what he said → where it went → what state it is
> in → what came back → what decision he owes.** Written by code at every entry point, moved by events
> the daemon already publishes, never by a model re-reading screens. It is the floor the coordinator,
> the verifier, the executor and the voice front stand on.
>
> Code: `src/ledger-model.ts` (pure: vocabulary, work types, roll-up, queue order, compact text) ·
> `src/store/requests.ts` (rows, migration 156) · `src/ledger.ts` (writers, sweep, decisions, read views) ·
> `src/ledger-routes.ts` (`/api/ledger`) · `mc ledger` (scripts/mc) · the executor: `src/executor.ts`,
> `src/store/executor.ts` (migration 159), `src/executor-routes.ts`, `mc executor` · the draft outbox:
> `src/draft-outbox.ts`, `src/draft-sender.ts`, `src/store/drafts.ts` (migration 173), `src/draft-outbox-routes.ts`.

## The model

| Table | One row per | Holds |
|---|---|---|
| `requests` | thing asked for | his words verbatim · `via` (how it arrived) · `surface` · `turn_id` · work type (`kind`) · `prereqs` · derived `state` + `state_line` · `result_at` · `closed_at` · `parent_id` |
| `request_terminals` | (request, terminal) | `role` · `is_primary` · the window `[linked_at, until)` its hand-offs count in |
| `request_deliverables` | thing that came back | `kind` (pr · deploy · slack_draft · email_draft · artifact · dashboard · doc · answer) · `ref` (what it is) · `target_hash` (what it is *now*) · `state` |
| `request_decisions` | question put to him | `action` (merge · deploy · send · review · answer) · bound `target_hash` · `status` (open · held · decided · superseded) · `decision` (yes · no · later · change · answered) + his `words`, `decided_by`, `decided_at`, `hold_until`, `audio_ref` |
| `request_checks` | verifier check run | `name` · pass/fail/skip/na · `evidence[]` refs (+ meta: screen, viewport, side) · `target_hash` it ran against · `ran_by`, `ran_at` — written by the verifier (below) |
| `request_verifications` | verifier pass | why it ran (`trigger`) · the targets it judged (`target_key`) · `ready` · `reason` · `told` (one of the two rounds) · `round` (migration 158) |

- **A request fans out, a terminal carries on.** A request links to any number of terminals; a terminal can
  serve a later request too. Each terminal has at most one open *primary* link: the request that owns what
  it hands off. Hand-offs (`mc outcome`) are attributed by time — an outcome filed at `t` belongs to the
  primary link whose window holds `t`.
- **A workspace is a wall.** A request has one workspace (or none = the operator's own); it only ever links
  terminals of that workspace. A message to the whole shop gets one workspace-less row for what he said and
  one child row per project it reached (`parent_id`), so every project's row stays inside that project.
- **Work type = goal kind.** One vocabulary (`GOAL_KINDS`), set where it already is (the spawn dialog,
  `mc goal set --kind`); the request mirrors its primary terminal's kind unless the opener set it.
  `WORK` in `ledger-model.ts` says, per type, what done means, what it may produce, what it usually asks,
  and which evidence slots a verifier fills:

| kind | done means | decisions | evidence slots (required) |
|---|---|---|---|
| `pr` | PR open, tests green, nothing else broke | merge | tests · regression · goal_test · data_diff · code_review · pr_ready · matches_request |
| `ui` | PR + before/after shots per screen and width + a walkthrough | merge | tests · regression · shots · walkthrough · data_diff · code_review · pr_ready · matches_request |
| `investigation` | an answer in the form asked for — a draft, a page, a dashboard | send · review | matches_request · queries · crosscheck · assumptions (the last three only when it states figures from data) |
| `qa` | a verdict with repro steps | review | exercised · repro_steps |
| `product` | live: merged, deployed, checked in production; bugs reproduced before, fixed after; replies as drafts | merge · deploy · send | tests · pr_ready · post_deploy · data_diff · code_review · matches_request (+ repro_before · fixed_after for a bug) |
| `chat` | nothing to finish | — | — |

  `prereqs` holds what must hold before the work can run: today an analysis or QA request in a workspace
  with a VPN configured gets `vpn` (`mc vpn up` first).

## Where requests come from

| Entry | Seen as | `via` |
|---|---|---|
| His words to Robert (Desk, phone, bar, voice) | `agent.asked` (turn id, words, surface, `voice`) — the row is written when that turn opens or steers a terminal | `voice` / `typed` |
| Robert opens a terminal in that turn | `session.started`, created_by `robert`, while that workspace's Robert is on the turn | (the turn's) |
| Robert types his words into a terminal | `session.input` by `robert`, same turn test (see *Steers*) | (the turn's) |
| Robert opens one on his own (a wake, a self-wake) | the turn running is not an operator turn — one row per turn, in Robert's words | `robert` |
| A terminal opened by hand (Desk, phone, his shell, a launch, Plan tomorrow) | `session.started`, created_by `operator`; words = goal as typed + his dialog brief | `hand` |
| Capture, inbox, job-check, proactive, follow-up | `session.started` by `created_by` | `capture` · `inbox` · `job-check` · `robert` · `follow-up` |
| A Lead's worker | `session.started` with `lead_id` — joins its Lead's request | — |
| Failover / host-failover / continuation stand-ins | `session.failover` · `session.host_failover` · `continuation.fired` — links move to the stand-in, the old window closes | — |
| Anything live and unknown (a ship terminal, a handoff, a missed event) | the sweep adopts it after a 2-minute grace | from `created_by` |
| Live when the ledger first started | the boot sweep backfills it (goal as words) | `backfill` |

**The turn test needs nothing from the model.** A workspace runs more than one Robert at once — his conversation
(the operator lane) and the daemon's wakes (the wake lane: wakes, ask triage, desk watches) — on separate
processes with the same credential, so a terminal they open or a line they type says nothing about which turn
sent it. What does: every tool call a turn makes is announced before it runs (`agent.step`), and
`robert-steps.ts terminalMove` reads the announcement back — `mc session new --goal "…"` says the goal,
`mc session send <id> "…"` / `mc session key <id> …` / `POST /sessions/<id>/input` name the terminal and the
words. The ledger keeps every turn at work per workspace (its lane: operator if `agent.asked` named it, else
wake; its announcements; which came back — `tool_done`, known for the operator lane) and matches each
open/keystroke to the announcement that describes it (`ledger-model.ts pickTurn`):

| tier | evidence | `attribution` |
|---|---|---|
| 0 | an unspent, in-flight announcement that names it — the goal; the terminal typed into, its words | `exact` |
| 1–2 | an announcement of that kind of move that names nothing (a raw POST), or another goal | `step` |
| 3–4 | no announcement: the turns with a call in flight, else whoever moved last | `recent` |

One candidate at the best tier is the answer. Several: the oldest announcement (an earlier call lands first);
within a second of each other, or with no announcement at all, **the operator's turn** — losing his words is the
costlier error — and the link is marked `ambiguous` (`GET /api/ledger?ambiguous=1`, `mc ledger --ambiguous`).
An ambiguous keystroke never moves who owns a terminal's hand-offs: it only rides along as a steer. A spent
announcement accounts for one terminal; one older than 2 minutes (a refused open) is not evidence. A turn is
over when its `agent.push` names it, or after 3 minutes without a move. The seam: when the API knows the caller's
turn or lane (a lane-tagged credential per Robert process — planned), it puts `turn` / `lane` on
`session.started` / `session.input` and nothing is guessed (`attribution: caller`). The voice front can open a
request first and `bindTurn(turn, request)` so what a project Robert opens in that turn joins it.

**Steers.** Robert typing the operator's words into a terminal that is still working on its own request is an
adjustment: the new request rides along as a secondary link and closes once the terminal hands off (its result
belongs to the terminal's own request). Typed into a terminal that already handed its request off, the words are
new work: the new request takes the terminal over and the old window closes. Robert typing during a turn of his
own (answering a prompt) is driving existing work and writes nothing.

## States

Five, most urgent first. A request's state is the most urgent of its parts (`rollUp`):

| state | means |
|---|---|
| `needs_operator` | a decision item is open, or a terminal serving it asks him (`decide`) or is `blocked` |
| `stuck` | a terminal `stalled`, stopped (`your_turn`) or ended without a hand-off; or nothing picked it up within 10 minutes |
| `working` | a terminal is `working` / `waiting` on it and nothing is owed |
| `done` | the work is finished and nothing is owed now — but something is still open: a terminal not yet closed, a "later", a yes the executor has not carried out |
| `closed` | he closed it; or every link ended / handed over, nothing is owed, and every yes was carried out |

Terminal phases come from `term-status.ts` (the one resolved status per terminal). A chat terminal that stops
is finished, not stuck; a terminal that stopped on a question he put off ("later") is parked — `done`, held —
not stuck. A request whose links all moved on before any hand-off is `closed` — "continued in a
later request". A fleet-wide row is as urgent as its most urgent child.

## What came back, and what he owes

A hand-off becomes deliverables and decision items, from its `ask`:

- `merge` → one `merge` item per PR · `deploy` → a `deploy` deliverable and item · `merge+deploy` → both ·
  `review` → a `review` item on the PR, or on the hand-off itself (`answer`) · `none` → nothing to decide.
  An analysis or QA hand-off is itself an `answer` deliverable, and every link its summary or changes name (not
  its proof — that is evidence) is a `doc` deliverable, or a `dashboard` when the link says so.
- What the agent already shipped (`mc outcome --shipped "merged #12"`) settles the deliverable and asks nothing;
  a PR GitHub reports merged or closed (`session_prs`, polled by the ship loop) settles it on the next sweep.
- A draft (`mc hook` on a Slack/Gmail draft tool) is a `slack_draft` / `email_draft` deliverable with a `send` item.
- His open questions (asks routed to him, or escalated) are `answer` items. They are answered on the ask
  (`POST /api/asks/:id/answer`); the ledger follows — one decision, written once.
- An item is asked once per version of its target. A newer hand-off or a rewritten draft raises a new item
  and supersedes the older open one on the same target (within the workspace), so he never hears one PR twice.

**Target hashes.** Every executable item (merge · deploy · send) is bound to its deliverable's `target_hash`:

- PR → its head SHA. The verifier stamps it (`requests.bindTarget(deliverable, sha)`) when it reads the PR,
  and re-stamps it when its sweep sees the head move; the executor merges with `--match-head-commit`. Re-binding moves every open item on that
  deliverable in one statement, so a yes he gave to an older head matches nothing.
- Draft → `draftHash` = `sha256:` + sha256 of `JSON.stringify([channel, to, subject, text])`, channel and
  recipient trimmed and lower-cased, subject trimmed (`""` for Slack), text verbatim; recipients of an email
  joined with `", "`. `mc hook` computes it where the text is — the text never reaches the daemon — and the
  executor recomputes it from the draft it is about to send. Two implementations of one formula, kept in step
  by `src/ledger-mc.test.ts`.
- Page → `v<version>` (artifact.updated).
- Deploy → the commit that would go out. **Not filled yet** — the verifier or the executor binds it, so a
  deploy yes is refused until then (he can still say later, no or change).

## Reading it

- `GET /api/ledger` — rows, most urgent first. `?state=` a comma list, `open`, `active` (default: not closed) or
  `all` · `?needs=decision` · `?workspace=` (operator only) · `?since=2h|ISO` · `?session=<id>` ·
  `?format=text` for the compact block.
- `GET /api/ledger/:id` — one request in full: terminals (goal, done-when, phase), result (the hand-offs in its
  windows), deliverables, decisions, checks, the expected evidence slots of its work type, and the operator's
  hand-off card approvals on its terminals (`approvals`: who, where, each PR at the commit approved, when, the
  hand-off — src/card-approval.ts). A card approval also decides the PR's open merge item yes on that commit.
- `GET /api/ledger/queue` — every open item, in the order he should hear it: questions blocking a terminal ·
  executable, bound and verified · bound, unverified · reviews · unbound · failing checks; oldest first inside
  each. Held items are listed apart. Each carries a speakable `line`.
- `ledgerText(ws)` / `ledgerLines(rows)` — one short plain-language line per open request, capped, ids only on
  rows he may have to act on. Meant to replace `fleet-line.ts`'s per-terminal block; **not wired into Robert's
  prompt yet**.
- `mc ledger [list|show <id>|queue|mine|text]`.

**The wall.** The operator's token reads every workspace, and so does the fleet-wide Robert's credential (reads
only — he granted that; every write here is the operator's hand). A project Robert's token or a workspace token reads
only its own workspace's rows; a foreign id is the same 404 as a missing one; a workspace-less row is never
theirs. There is no tokenless read: the ledger holds what he said in every workspace.

## Deciding

`POST /api/ledger/:id/decision {item?, decision: yes|no|later|change, words?, target_hash?, until?, by?, audio_ref?, surface?, how?, override?}`
records his answer. With the executor on, a yes on a merge or a send is then carried out (see *Executing*);
otherwise nothing runs. It takes the operator's hand: his token itself from this Mac (`isOperator` — no Robert
process holds it: each carries a credential derived from it, which the server tells apart), no agent header
(`x-mc-lead` / `x-mc-session` / `x-mc-agent` / `x-mc-workspace-token`) and `x-mc-operator: 1`.

- A request owing more than one decision needs `item` (id or prefix); the 409 lists them.
- `yes` on merge/deploy/send needs a bound item and `target_hash` equal to the item's and its deliverable's
  current one — otherwise 409 with what the target is now. Any decision that names a target must match it.
- `change` needs his words. `later` takes `until` (ISO, `+30m`, `+2h`, `+1d`) — a dated hold comes back on the
  sweep after its date; an undated one waits until he picks it up.
- `POST /api/ledger/:id/close {words?}` — he closed it; whatever it owed stops being a question.
- Every decision is published as `ledger.decided` (kept by the activity trail); every state move as `ledger.updated`.

## Executing

`src/executor.ts` — the execution owner. Daemon code, not a model: it carries out one thing he said yes to, that
exact version, once. `executor.enabled` (⚙ Settings → Executor, default **off**): off, a yes is recorded exactly as
before and the response says `executed: false, executor: "off"`.

**The only door.** The decision route above, from his hand, after `recordDecision` checked the yes names the target
he was shown. Then `approve()` writes ONE row in `executor_approvals` (migration 159; a unique index on the decision
item): action, target ref, `target_hash`, when, `approved_by`, surface, his exact words, how (`tap` · `voice_strong` ·
`voice_confirmed` — from the body, else from `by`; a weak spoken yes carries nothing out), `audio_ref`, an optional
override, `expires_at` (`executor.ttl_minutes`, default 5). `executeApproval()` claims it in one conditional UPDATE
(single use: a replay or a race gets `replay`; past its time it is `expired`, used up, and asked again). No route takes
an approval id; `carryOutDecision` has one caller (a test reads the source to hold that). At boot an unused approval is
voided, never run late.

**Before anything runs**, read at that moment: the switches; the request still in the workspace the yes was given in;
the item still `decided`/`yes` and still bound to the approved hash; the deliverable not already final; the workspace
real (a workspace-less request has no identity of its own to act under).

| action | re-reads the real thing | then | refuses when |
|---|---|---|---|
| `merge_pr` (`executor.merge_pr`, default on) | `gh pr view` — GitHub's live head, under the workspace's own env (`childEnv`: its `GH_TOKEN`/`GH_CONFIG_DIR`, else the login its agents use) | `gh pr merge <url> --<merge_method> --match-head-commit <approved sha>` — never `--admin`/`--auto`/`--delete-branch`, never deploys; confirms MERGED (else `queued`) | the PR is not this workspace's (`prBelongsTo`) · checks (below) · not open / a draft · head ≠ approved |
| `send_draft` on a ledger item (`executor.send_draft`, default off) | the channel's `DraftSender.read` — the provider's live draft, never a kept copy (`GET /api/drafts` is display only) | `send` exactly what was read and hashed (`draftHash`) | always today: no channel has a `DraftSender` (Slack cannot have one — see *Sending*). Slack drafts go out from the outbox instead |
| `deploy` | — | never: a disabled seam, it will need its own yes each time | always (`executed: false`) |

**Checks** (`request_checks`, read only — the verifier writes them): only a check naming THIS head counts; the newest run
of each counts; any `fail` refuses; a required check of the work type (`WORK`) not `pass` refuses. No rows at all:
`executor.no_checks` = `refuse` (default) or `allow`; or his one-off override (`override: "no_checks"` with the yes,
operator-only like everything on this route) — either way the log says which.

**After.** Every ending writes `executor_log`: who approved, his words, surface, how, the approved and the live hash,
what ran, status (`done` · `refused` · `failed` · `queued` · `void`), a reason code, the error text, any override.
Done → the deliverable moves (`merged` / `sent`, twins too) and the live terminal is told not to do it again. A failure
a later yes could fix (checks, a GitHub refusal, expiry) retires the spent yes and raises a fresh item; when what he
approved is gone (`moved`) the deliverable is unbound too, so no yes passes until the verifier binds the new version.
No sender / deploy / switched off: nothing is re-asked — he does it himself, as today. Each result is published as
`executor.result` with `say: {es, en}` ("Mergeado." / "No pude: …") for the voice layer, and returned in the response:
`{ok, item, request, executed, executor?, execution?}`. `GET /api/executor/log` (operator only) · `GET
/api/executor/status` · `mc executor log|status`.

**Sending: the draft outbox.** He sends an agent's Slack draft from Chronos, not from Slack. Every draft an agent
leaves is kept in `drafts` (migration 173): the terminal's PostToolUse hook and a headless run's stream at its end
both feed `keepDraft` — workspace, terminal or run, the destination as the tool was given it (the name for display;
the Slack conversation id and thread ts when the call carried ids), and the words verbatim. He may put his own
words instead (`edited_text`; the agent's stay on the row).

*What a send is bound to.* **Chronos is the holder of the words.** Slack's API cannot read back a draft a person
left, so the executor's rule for a ledger item — re-read the provider's live copy — cannot hold for Slack, and the
outbox does not pretend it does: the source of truth is the row he was shown and approved. `outboxHash` = `sha256:`
+ sha256 of `JSON.stringify(["outbox-v1", kind, destination id, thread ts or "", subject or "", text])`
(`src/draft-outbox-model.ts`; `mc` computes the same from the send call — one formula, two implementations, kept in
step by `src/draft-outbox-gate.test.ts`). An edit changes it, so a yes given to the older words matches nothing.
What goes out is a NEW message with those words; the draft the agent left in Slack's own Drafts list stays there —
he deletes it, or ignores it.

| Route | Who | Does |
|---|---|---|
| `GET /api/outbox` `?state=live\|all\|open,failed,…` `?workspace=` `?limit=` | the operator and the fleet-wide Robert's read: every workspace · a workspace token or a project Robert: its own only | `{drafts: [{id, state, kind, workspace: {id, slug, name}, session_id, run_id, origin, label, destination: {channel, channel_id, thread_ts, to, subject}, text, original_text, edited, hash, sendable, unsendable_why, sent: {ts, permalink, at}?, error, maybe_sent, created_at, updated_at}], sending: {enabled, why}}` |
| `PATCH /api/outbox/:id {text}` | his hand only (`operatorHand`) | his words instead; the hash moves |
| `POST /api/outbox/:id/discard` | his hand only | `discarded` |
| `POST /api/outbox/:id/send {target_hash, words?, by?, surface?, how?}` | his hand only | the yes. 409 `{code: "moved", target_hash}` when it does not name the draft as it is now; 409 `off` / `no_sender` / `state` / `weak`. Otherwise `{ok, sent, draft, execution: {status, code, error, maybe_sent, say}}` |

*The yes, carried out* (`sendApproved` → `executeOutboxApproval`). Both switches on (`executor.enabled` and
`executor.send_draft`, each **off** by default — off, nothing is spawned and no approval is written). ONE row in
`outbox_approvals`: the draft, its workspace, the hash, who, where, how (a weak spoken yes sends nothing), his words,
`expires_at` (`executor.ttl_minutes`). Claimed in one conditional UPDATE (a replay or a race is refused; expired is
used up); the row re-read and re-hashed against the approval; the draft still in the approval's workspace; the draft
taken `open`/`failed` → `sending` in one conditional UPDATE, so two yeses racing send one message. No route takes an
approval id, and `sendApproved` has one caller, the send route. Every ending is a row in `executor_log`
(`action: send_draft`, `target_ref: outbox:<draft> slack:<conversation>`). At boot an unused approval is void, and a
draft caught `sending` is `failed`.

*The sender* (`src/draft-sender.ts`). The daemon holds no Slack token and reads none. A send is ONE headless
`claude -p` on the profile of the draft's own workspace, using that profile's official Slack MCP login — and only
when that Slack is the workspace's own (`slack-wall.ts`: Slack on, no other live workspace on the profile) and no
managed policy turns hooks off. The process has no built-in tool (`--tools ""`), no permission bypass, one allowed
tool (`mcp__slack__slack_send_message`), the agents' whole deny list minus that tool's two rules, an empty working
directory, and a PreToolUse hook on every tool in its own `--settings` (`disableAllHooks: false`):
`mc hook send-gate --exact <hash>`. The hook refuses any other tool; for the send tool it accepts only `channel_id`
or `channel`, `message` or `text`, and `thread_ts`, hashes them, compares with the approved hash, and asks the daemon
(`POST /api/outbox/gate`, as that workspace, with the approval's own secret from the process's env) to spend the
approval's single pass — so a second call, the same words included, is refused. A profile's own send-gate hook sees
the call too: in that process it asks the same question for its own single pass. The hook fails closed (anything
but its exact pass line is exit 2; an `mc` older than this gate never prints that line). The words reach the model
as JSON on stdin; a model that changes one character is refused, so the worst it can do is fail to send.

*Sent or not* is read from the process's stream (the tool call, its result not an error) AND the gate's own record
that it let the call through — never from the model's prose. Sent: `sent`, with the message ts and link when the
tool's result carries them, and the ledger's `send` item for that draft is settled. Anything else: `failed` with the
reason, still in front of him, sent again only by a new yes — never retried. `maybe_sent` is set when the gate let
the call through and no confirmation came back (a timeout, a crash, a restart): look in Slack before sending again.

*Unverified until a live send to his own DM* (the Slack MCP's schema could not be inspected from here):
that the send tool is `slack_send_message` on a server mounted as `slack`, taking `channel_id` (or `channel`),
`message` (or `text`) and `thread_ts` and nothing else that is required; that it accepts a user id as the
conversation for a DM; what its result looks like (the ts/link extraction is by field name and pattern, and a result
that reports failure without `is_error` is recognised only as `{"ok": false}` / `"error": …` / a leading "Error");
that `--tools ""`, `--allowed-tools` and a `"*"` hook matcher behave in `claude -p` as documented, and that a hook
refusal shows in the stream as an error result (if not, the send is still refused — it is only reported as
`unconfirmed`). A draft whose tool call named a conversation by name only is listed and editable, not sendable:
nothing here resolves a name to an id.

*Not sent from here:* email drafts (below), a draft with no workspace, a workspace on a shared profile.
The sender runs on the brain: a workspace whose Slack login exists only on another host cannot send yet.

**Email.** Gmail drafts are made through the claude.ai Gmail connector of each workspace's Claude profile
(credentials held by claude.ai); the daemon holds no Gmail credential, so email drafts are kept, shown and editable
in the outbox, and sent by him from Gmail. The Gmail API could carry a ledger `DraftSender` (`users.drafts.get`
format=raw, then `users.drafts.send` with that same raw message) given, per workspace: a Google OAuth client +
refresh token with `gmail.compose`, the draft id captured by `mc hook` from the tool's response, and a measured
canonical form between the connector's MIME and the hook's text. The agents' no-send deny list is unchanged.

**The phone** (`static/phone-deck.js decideLedger`, owned elsewhere — not edited here) still answers a carried-out
yes with "Recorded.". Its yes branch should speak the result:
`var r = await post("yes", { target_hash: L.target_hash, words: meta.words || null });`
`if (r && r.execution) return t(r.execution.say.es, r.execution.say.en);` — and, once `GET /api/executor/status`
says `enabled` with `merge_pr.on`, never fall back to typing the approval line for an unbound merge: say it is not
verified yet instead, so merges only go through the executor.

**What this stops, and what it does not.** It stops a model — any Robert (project rw/ro, fleet-wide, either lane), a
terminal, a Lead, a job — that follows a bad instruction or a prompt injection, or is simply confused, from recording or
carrying out a yes: none of them holds a credential the decision route accepts, and their sandbox denies the token
file. It stops a yes from covering anything but the version he was shown, from being used twice or late, from crossing
workspaces, and from merging past failing or missing checks. It does not stop anything running as the operator's OS user
outside the sandbox (malware, an unsandboxed terminal or a workspace whose sandbox he set to off, a daemon command
that reads the token file for an agent): such a process can read the admin token and speak as him. Agents also keep
their own `gh pr merge` (Leads have merge authority; a card approval — `POST /api/sessions/:id/approve` — asks a terminal
to merge one PR at one commit) — the executor
adds a guarded road, it does not close that one.

## Restart, replay, backfill

Every write is an upsert keyed so a replayed event writes nothing new; every state is re-derived from rows, so
events may arrive repeated or out of order (a hand-off filed before the open is processed still lands — the
window opens at the terminal's own creation). A restart loses only the in-memory turn map, whose turns died with
the process. Every hand-off in a window is part of the result, but only the newest one raises questions — live,
each hand-off is the newest when it lands, and a backfill does not bring back hand-offs he already dealt with. Thirty seconds after boot and every minute after, the sweep reopens due holds, settles PRs GitHub
already settled, adopts orphans, backfills terminals older than `kv ledger.since`, and re-derives every open row.

## The verifier

`src/request-verifier.ts` (runs it) · `src/verify-model.ts` (pure: what each check concludes) · readiness in
`ledger-model.ts` (`slotsFor`, `readiness`) and `ledger.ts` (`itemReadiness`). "Ready for his yes" is decided by
code and evidence, never by the terminal's own claim.

- **Trigger.** Every new decision item (`ledger.item_raised`, published by `raiseItem`): a hand-off asking for a
  merge, review or deploy, or a draft. A burst from one hand-off is one pass (5 s debounce); at most two passes run
  at once. A pass whose targets (items + their hashes) match the last finished one is not repeated. The sweep
  (every 3 min) re-reads the head of every open PR item: a moved head is re-bound at once and re-checked.
- **Where it runs.** In the workspace that owns the request, never workspace-less ones: gh reads with that
  workspace's read env (`ghReadEnv`), only for a PR of its own repos (`prBelongsTo`); the repo's checks in the
  terminal's own worktree through its sandbox (`sandboxWrap`), under `nice` and a heavy slot (`mc heavy`); the
  reader as a `review:` run of that workspace (its sandbox, its review engine). Read-only to the outside world:
  no merge, send, deploy, PR comment or post.
- **Checks.** Any PR: `pr_ready` (open, not a draft, no conflict, not behind its base, CI not red), `tests` (the
  repo's `gate_cmds` re-run at the PR head — only when the worktree is exactly at that head and clean; output kept
  on the check; no command configured = `skip` with that reason, never `pass`), `matches_request` (a second
  reader, never the model that wrote it — `pickReviewer` — given his words and the goal; no Bash, no writes, so it
  cannot park on an ask or post anything). Backend: `goal_test` (a test file in the diff; skip when undecidable),
  `regression` (skip: not machine-checked). UI: `shots` (before/after per screen at phone AND desktop width,
  labels `before-<screen>-phone` …, evidence meta `{screen, viewport, side}` for the phone's card) and
  `walkthrough` (`mc show` steps). Analysis, with the red-team trial on: `red_team` (*Trials* below). Analysis/QA: the reader judges `queries` · `crosscheck` · `assumptions` /
  `exercised` · `repro_steps`. The analysis three are owed only by figures derived from data
  (`verify-model.ts` `answerFigures`): when every word of the answer is on file (the hand-off, the drafts, no
  link but a PR's) and none is a figure — names like R-042 or #311, dates, clock times, labels like
  "exit 143" and a count restated from the request do not count — they are `na`, decided in code and not asked
  of the reader. Otherwise the reader judges them true/false, or `"n/a: <why>"` when the answer rests on no
  figure from data (its numbers are names, dates, restated counts or context); an n/a without a reason is a
  skip. Drafts: `draft_bound` — the words on file re-hashed with `draftHash` (the formula `mc hook` uses) and
  bound, or matched against what the hook bound.
- **Code review** (`code_review`, every PR; `src/code-review.ts`, `src/repo-memory.ts`). One more read before
  he hears it, by an engine that did not write the PR (`pickReviewer`; the writer's model is the terminal's,
  else its workspace's default), over the full diff (150k characters, the rest from the files), as a `review:`
  run (`review:code-…`, read-only like the second reader). It is given the repo's **review memory** and the
  operator's own corrections, and reports only what should stop a merge — each finding numbered (`R1`, `R2`,
  … across the PR's life). Findings are a fail told back in the same rounds as every other fail; the terminal
  fixes each or justifies it and its new hand-off says which (`R1 fixed: …` / `R2 justified: …`). **One review
  per head SHA** (`code_reviews`, per workspace + PR + head): a new head is read again, with the findings still
  open and what the hand-off says of each, so the reviewer judges each fix and justification; a new head
  with byte-for-byte the last reviewed diff (a clean rebase) carries that review over unread; while the head
  does not move nothing is re-read — an open finding is settled by a justification on the hand-off (it is on
  the check's evidence for him), never by a "fixed" the diff cannot hold, never by a justification the
  reviewer already turned down at this head. Same engine as the writer, no verdict, no diff: `skip` (a gap
  said with the yes, not a gate). The reviewer posts nothing: no Bash, no web, no writes.
- **Review memory** (`repo_review_memory`, per workspace + repo — two workspaces with a repo of the same name
  or remote never share one): at most 12 one-line rules learned from human review of the repo's past PRs —
  review summaries, inline comments and conversation on its 25 most recently updated PRs, from people, not
  bots, not the PR's own author — read with the workspace's own GitHub read access (`ghReadEnv`, one GraphQL
  query, only for the workspace's own repo) and distilled by its own helper model. GitHub is asked at most
  hourly, when a review is about to use the memory; comments it has not folded in rewrite the whole list
  (never appended; a failed or empty rewrite keeps the old list). Beside it the reviewer gets the operator's
  corrections: the review-feedback lessons already learned from his changes-requested notes (`lessons`, this
  repo's and the workspace-wide ones) and his latest `change` answers on this repo's PRs in the ledger.
- **Data diff** (`data_diff`, every PR; `src/data-diff.ts`). A **data repo** has a `dbt_project.yml` or an
  Airflow `dags/` directory at its root or one level down, or the operator says so (`repos.data_repo`,
  `mc repo patch <id> --data-repo yes|no|auto`; a Robert credential may only set it to yes). A PR there that
  changes models, SQL or transforms (`.sql`, dbt python models, seeds, DAG code — not tests or docs) hands off
  with `mc outcome --data-diff diff.json`: per changed model or table, rows and 1–3 key aggregates before vs
  after over a bounded range, the query behind them, and in a dbt project the model's own tests run
  (`dbt build`/`dbt test` — `dbt compile` is not a test; a green dbt CI check on the PR counts). Every changed
  dbt model must be in it. A row count or aggregate that moves past `verifier.data_swing_pct` (⚙ Safety,
  ±20% by default) carries its `explain`, or it fails. The agent measures with its workspace's own warehouse
  tools and vars; the daemon reads only what the hand-off filed, never a warehouse. Not a data repo, or no
  such file in the diff: `na` (the executor does not count an `na` slot as owed).
- **Ready** = on the item's CURRENT target: every required slot has a result, none failed, and every gate passed
  (`pr_ready`, `matches_request`, `shots`, `draft_bound` — a skip or an `na` is not enough). Other required
  slots may be skipped with a reason; the queue line says them ("checks pass (not checked: tests, regression)").
  An `na` slot does not apply: not missing, not a gap, never a pass, and never told back. A check run against an
  older head or older words is stale and counts for nothing.
- **Fail → the terminal.** A fail the terminal can fix is typed into it (`[verifier] Not ready… round n of 2`),
  at most two rounds; after that, and when its terminal is closed, the request surfaces as not ready with the
  reason (`GET /api/ledger/:id` → `verification`, the queue line). Infrastructure trouble (GitHub unreachable, no
  verdict) is a skip and is never told.
- **Reading and re-running.** `GET /api/ledger/:id` → `checks` (each with `stale`), `readiness` per open item,
  `verification` (passes, rounds told); the queue item → `verification` (ready, failed, gaps, evidence).
  `POST /api/ledger/:id/verify` / `mc ledger verify <id>` — the operator's token only (a workspace token reads
  its own checks, never re-runs). Setting `verifier.enabled` (Safety) turns the automatic verifier off per
  workspace; the operator's re-run still works.
- **Visual** (`src/visual-critic.ts`, `src/visual-capture.ts`, house style in `src/house-style.ts`). A hand-off whose
  answer is a page, a dashboard or a document — every `mc artifact` page the terminal published, the links an analysis
  hands off (code hosts and trackers are references), screenshots it attached that are not a UI before/after pair —
  is rendered in the shared headless browser on a lease of that workspace (its egress proxy) at desktop and phone
  width, sliced into screens, and judged by a read-only `review:critic-…` run against the bar and the workspace's
  house style (`mc style`). `visual` is a non-required slot on answer items: absent when there was nothing to look
  at, but a fail (fixes, or charts to **remove**) is a fail, told in the same two rounds. A page behind a login (or
  an error page) is never guessed at: judged from what was attached, said so on the check, and with nothing
  attached the terminal is asked for screenshots. Renders live in `~/.mc/critic/<workspace>/` (denied to every
  other workspace); a page of another workspace named in a hand-off is never opened. Setting `verifier.critic`.

## Trials: hypotheses first, then a red team

An experiment per workspace (`trial.red_team`, ⚙ Settings → Trials, **off** by default), measured so the operator
can tell after a week whether it helped. Code: `src/red-team.ts` (pure) · `src/red-team-trial.ts` (setting, rows,
report) · `src/store/trials.ts` (migration 161) · the pass in `src/request-verifier.ts`.

- **Protocol.** An `investigation` terminal opened while the trial is on carries one more paragraph in its first
  prompt (`terminal.ts deskSeed`): restate the question and the finish line; 2-4 hypotheses, each with the test that
  would falsify it; run them and record which survived; check the known traps (units, duplicated snapshots or
  versions, cohort and filter definitions, time windows, joins that fan out). It hands off with
  `mc outcome … --hypothesis "<claim> | <test> | survived|rejected"`.
- **Red team.** In the verifier's pass over an analysis's hand-off (its `answer`), once per request, and only when
  the answer states figures (`answerFigures`): a `review:redteam-…` run — read-only like the reader, beside it, on an
  engine other than the worker's (`pickReviewer`; none = `skip`, not run) — tries to break the conclusion and
  answers `REDTEAM {"findings":[…]}` (at most 4). Findings are a `red_team` **fail**, typed back one line each inside
  the verifier's own round (the same two rounds — no loop of its own). No verdict is a `skip`, never told, and the
  run is spent all the same. Every newer hand-off must answer each finding,
  `--finding "F1=fixed: <what changed>"` or `--finding "F1=holds-not: <why>"`: all answered = `pass`, any left out =
  a told `fail`. The hand-off carries both tables; the daemon puts each finding's words beside its answer, and
  Focus shows them under the proof.
- **The slot.** `red_team` is a non-required slot of `investigation` marked `trial`: listed only where a check ran
  (a workspace without the trial never sees it missing); a fail blocks ready, a skip or a pass never does.
- **Measured, on or off.** One `trial_handoffs` row per analysis hand-off chain (terminal × request): its arm (the
  setting at its first hand-off), whether its first prompt carried the protocol, hypotheses on its fullest
  hand-off, the verifier's told rounds and the checks each was for (`rejections` = rounds that were not only the red
  team's), the red team's findings and how many its answers fixed, the operator's own typed turns after the
  hand-off (his composer, his `mc session send`, his pane — never a line the daemon, Robert, a Lead or the verifier
  typed; once the terminal takes on another request his lines are that one's), and asked → hand-off → ready.
  `mc trial report red-team [--ws slug] [--days 30]` (`GET /api/trials/red_team/report`) prints on vs off for a
  workspace: a workspace token reads its own, another workspace is the same 404 as none; the operator reads any.
  Rows start at deploy, so the off arm fills while the trial is off: leave it off a few days for a baseline.

## Not yet

- **Sending**: Slack drafts go out from the outbox, on his Send — backend only so far: the Desk has no outbox view
  yet (the routes are in *Executing → Sending*), the phone's draft card still reads `GET /api/drafts` and records a
  ledger yes that sends nothing, and the live terminal is not told its draft went out. Not verified against the real
  Slack MCP yet (same section). Email has no sender; a yes on a ledger `send` item alone still sends nothing; deploys
  are a disabled seam.
- **Voice front**: built (VOICE.md, `src/talker.ts`, setting `voice.talker`, off by default) — it speaks from
  `ledgerText` + `queueView` and opens one request per delegation with `openRequest` (turn bound).
- Telegram turns do not publish `agent.asked`, so a terminal Robert opens from Telegram is recorded as his own.
- Dashboards and documents are read from links in the hand-off's text: the hand-off has no link field of its own
  yet, and nothing tells an agent to name its deliverable's link (KIND_CONTRACT for `investigation` is unchanged).
- Migration 156 lands next to 155 and 157 from parallel work: deploy them in order — a database that reaches 156
  before 155 exists would skip 155. Likewise 159 (the executor) after 158 (the verifier), and 163 (code
  review, review memory, `repos.data_repo`) after 161 and 162.
- The review memory has no page or route of its own yet: what it learned is on each `code_review` check
  (the rule count) and in the reviewer run's prompt.
