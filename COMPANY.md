# The company engine — seats, objectives, requests, a log, budgets and a loop that improves

## Why

The operator now runs named, recurring Leads (e.g. `sales-owner`, `seo-owner` in one
workspace) and wants 10–30 agents working in parallel "like a real company": they ask each other
for things, everyone can see the work and where each objective stands, the company learns and
tunes itself, and the operator, Robert and every Lead can trace who did what, why, and what it cost.

Research (2026-12-05, `~/.claudedocs/reports/Empresa de agentes que coordinan.md`) is blunt about
what survives in practice: **coordination through durable objects with one owner, not chat**;
a wake only on assignment; written hand-offs; "done" backed by proof; hard caps on hops, spend and
fan-out; irreversible actions gated by a human. Agent-to-agent chat, CEO/CTO role-play and
vector memory are what fail (41–87 % multi-agent failure rates, ping-pong loops, budget overruns).
This engine is that design, built on what Chronos already has (Leads, `lead_events`, the wake
queue, memory tree, worklog, outbox, the no-send wall).

## Principles (each is enforced in code, not prose)

1. **One owner per object.** A request has exactly one target seat; only that seat moves it.
2. **No wake without assignment.** Mentions, log lines and KPI updates never wake anyone. Only a
   request addressed to a seat (or a state change on a request you sent) does.
3. **Rows, not keystrokes.** Everything travels as rows; delivery to a live Lead reuses
   `lead_events` + `notifyLead` (pull via `mc lead wait`, or one debounced digest).
4. **Caps everywhere.** Hops, reopenings, open items per seat, items created per seat per day,
   monthly $ per seat. Over a cap = a clear 409 that says what to do, never silent drops.
5. **Done needs a result; proof when asked.** A request closes with a written result; evidence
   URLs are carried and shown.
6. **Workspace is the wall.** Every row carries `workspace_id`; another workspace's object is a 404
   (same rule as `checkScope`). Seats never cross workspaces.
7. **Humans keep the irreversible.** Budget raises, objective changes and charter changes are the
   operator's (configurable per kind to Robert). The no-send wall is untouched: nothing here sends
   anything outside Chronos.
8. **Deterministic spine, model on top.** Digests, budgets, caps and delivery are plain code — no
   model call is needed for the engine to run.

## Vocabulary

- **Seat** — a role in a workspace's org chart, e.g. `sales-owner`. A row in `company_agents`.
  A live Lead *occupies* a seat when its `agent_name` equals the seat name (agent_name is already
  unique while live and survives revive). Implicit seats: `robert`, `operator`. An unnamed Lead acts
  as `lead:<id8>` (can request and be targeted by that name while live, has no budget/charter).
- **Actor** — who is calling, resolved by the daemon, never read from the body:
  - admin token + `x-mc-operator: 1` → `operator`
  - admin token otherwise → `robert` (Robert's web surface and the launchd launchers use admin)
  - `x-mc-lead` → the Lead's seat (its `agent_name`) or `lead:<id8>`
  - workspace token from a worker (`MC_SESSION` whose `lead_id` is a live Lead) → **its Lead's
    seat** (workers act on behalf of their Lead), recorded with `session_id` for traceability
  - workspace token from any other terminal → `session:<id8>` (may read, log and request; may not
    be targeted)
  - workspace token with no `x-mc-session` → may read, may not write (403 "say which terminal you are")
  - `x-mc-session` is the claim every route reads; on the brain it is not a secret, so inside ONE
    workspace a terminal could name another's id. The workspace stays the wall.
- **Objective** — a measurable goal with a KPI, an owner seat, a target and a period.
- **Request** (`company_items`, shown as `R-<n>`) — one seat asking another for one thing.
- **Log** (`company_log`) — append-only record: hand-offs, decisions, KPI readings, request
  transitions, learnings, proposals, budget events.
- **Proposal** (`P-<n>`) — a suggested adjustment (objective, budget, charter, handbook, process,
  prompt, setting) that someone with authority approves or rejects.

## Data (migrations 176–181)

All tables: `workspace_id TEXT NOT NULL` (including `company_kpi_readings` and `company_item_notes`),
ISO timestamps like the rest of the store, indexes on `(workspace_id, …)` for every list query. Text
caps enforced in validation (zod) AND in store. Ids are `INTEGER PRIMARY KEY AUTOINCREMENT`.

- **176 `company_agents`** — `id, workspace_id, name` (agent_name regex `[a-z][a-z0-9_-]{0,31}`,
  `UNIQUE(workspace_id, name)`; `robert`/`operator`/`lead:*`/`session:*` reserved), `title` (≤80),
  `charter` (≤2000: mission, scope, "never" clauses), `reports_to` (seat name or `robert`, default
  `robert`), `may_request` (JSON array of seat names or `["*"]`, default `["*"]`),
  `budget_month_usd REAL NULL` (NULL = no cap), `status active|paused|retired`, `created_at, updated_at`.
- **177 `company_objectives`** — `id, workspace_id, slug` (`UNIQUE(workspace_id, slug)`), `title`
  (≤120), `metric` (≤120, how it is measured), `unit` (≤16), `direction up|down`, `baseline REAL`,
  `target REAL`, `current REAL NULL`, `period_start, period_end` (dates), `owner` (seat), `status
  active|met|missed|dropped`, timestamps.
  **`company_kpi_readings`** — `id, objective_id, value REAL, source` (≤500, URL or how), `note`
  (≤300), `by` (actor), `session_id NULL`, `at`. Writing a reading updates `current`.
- **178 `company_items`** — `id, workspace_id, n` (per-workspace sequence, computed inside the
  insert transaction), `title` (≤200), `body` (≤4000), `from_actor`, `to_actor`, `objective_id
  NULL`, `status submitted|working|input_required|done|failed|cancelled`, `claimed_session NULL`,
  `hops INT 0`, `reopens INT 0`, `dedupe_key` (≤120; default = normalized title), `due_at NULL`,
  `result` (≤4000), `evidence` (JSON array ≤5 http(s) URLs), `created_by_session NULL`,
  two-click fields `ask` (≤140, one line), `options` (JSON, 2–4 labels ≤40), `recommended` (one of
  them), `close_on_answer` (0/1), `created_at, updated_at, closed_at`. Partial unique index
  `(workspace_id, from_actor, to_actor, dedupe_key) WHERE status IN ('submitted','working','input_required')`.
  **`company_item_notes`** — `id, item_id, by, session_id NULL, kind comment|status|forward|reopen,
  text` (≤2000), `at`.
- **179 `company_log`** — `id, workspace_id, actor, session_id NULL, kind
  handoff|decision|kpi|item|learning|proposal|budget|objective|system`, `summary` (≤600), `body`
  (JSON ≤8 KB: next[], blocked[], decisions[], learned[], refs[], kpis{}), `objective_id NULL`,
  `item_id NULL`, `proposal_id NULL`, `cost_usd REAL NULL`, `at`. No update or delete route, ever.
  Pruned only by age (keep 400 days).
- **180 `company_proposals`** — `id, workspace_id, n, by, session_id NULL, kind
  objective|budget|charter|handbook|process|prompt|setting`, `title` (≤200), `summary` (≤140, one
  line: what changes and why), `recommended approve|reject` (default approve), `rationale` (≤2000),
  `change` (JSON ≤4 KB — structured for objective/budget/charter, free text otherwise), `evidence`
  (≤5 URLs), `objective_id NULL`, `status proposed|approved|rejected|applied|withdrawn`,
  `decided_by, decided_at, decision_note` (≤500), `applied_by, applied_at`, `created_at`.

- **181 `sessions.seat`** — the last `agent_name` a terminal held, stamped whenever one is set and
  never cleared (agent_name is cleared on end). Seat spend finds last week's Leads by it.

The **handbook** is not a table: it is the ★ memo `company-handbook` in the workspace notes
(loaded through the existing memory pipeline), writable only by operator/robert or by applying an
approved `handbook` proposal.

## Request lifecycle

```
submitted ──claim──▶ working ──done(result)──▶ done
    │                  │  ▲                       │ requester reopen (≤2) ─▶ working
    │                  │  └──answer──┐            
    │                  └─need(q)──▶ input_required
    │                  └─fail(why)──▶ failed
    └─forward(seat, why) (hops ≤3) ──▶ submitted (new target)
requester/operator: cancel ─▶ cancelled (from any open state)
```

- Only the **target seat** (any session acting as it: the Lead or its workers) may claim, mark
  working, need, done, fail, forward. Only the **requester seat** may answer an `input_required`
  (a note of kind comment flips it back to `working`), reopen a `done`, or cancel. The operator may
  do anything; Robert may forward/cancel anything (he is the escalation point).
- `done` requires a non-empty `result`. `--evidence <url>` (repeatable) is stored and shown.
- **Hop cap**: `hops > 3` → 409 `"R-<n> has been forwarded 3 times — it goes to robert"` and the
  item is forwarded to `robert` automatically (that last forward does not count).
- **Ping-pong guard**: creating A→B with dedupe_key K while B→A with K is open → 409 naming the
  open item. Forwarding back to the seat that forwarded it to you → 409.
- **may_request**: a seat may only target seats in its `may_request` (robert/operator are always
  allowed targets and always allowed requesters).
- **Caps** (CONFIG.company, env-overridable): `itemsPerSeatDay` 30 created,
  `openPerTarget` 50 open addressed to one seat, `reopensMax` 2, `hopsMax` 3. Target must be an
  active seat, `robert`, `operator`, or a live `lead:<id8>`; anything else → 404 "no such seat".
- Every transition writes one `company_item_notes` row AND one `company_log` row (kind `item`) and
  publishes `company.item` (creation too: a `status` note "submitted to X"). Notes and log row are in
  the item's transaction; a write that finds the item moved meanwhile writes nothing (409).
- **Requests to `operator`** must be pre-chewed (two-click rule below): `ask` + 2–4 `options` +
  `recommended`, else 400. He answers by picking an option (`answer {option, text?}`): the pick is the
  note and the `result`, and the item goes to `done` (a pick always closes it; the requester opens a new request if it needs more). A second
  pick is a no-op (`already: true`).
- The requester's `note` on an `input_required` item flips it to `working`, same as `answer`.

## Delivery (who hears what, when)

- **Target is a seat with a live Lead** → one `lead_events` row, kind `request`, `lead_id` = that
  Lead, `session_id` = **the Lead's own session id** (a Lead never types into itself, so
  `ackForWorker` never clears it), payload `{ item_n, from, title, body≤1200, objective, due }`,
  then `notifyLead`. Acked (`acked_at`, also marks it seen) when the target acts on the item (claim,
  need, done, fail, forward, a note) or the item leaves the seat or closes. The target gets a fresh
  `request` (payload `verb` forward|reopen|answer|note) when the item is forwarded to it, reopened, or
  handed back by the requester's answer on `input_required`.
  The requester's Lead gets kind `request_update` on need/done/failed/forwarded, and `answered` when the
  target answered it (the operator's pick). The newest update supersedes (acks) older ones; the
  requester acting on the item acks them. Robert/operator/`session:*` requesters get no update rows.
- **Everything here only runs with the workspace setting `company.enabled`** (default off, ⚙ Settings →
  Autonomy) — the same switch gates the prompt block, the backlog digest and the hand-off gate. Delivery
  can never undo a transition: `deliverCompanyEvent` (src/company/deliver.ts) logs and swallows.
- **Target seat has no live Lead** → nothing is typed anywhere; the item waits. When a Lead opens
  (or revives) with that `agent_name`, its prompt block lists the open items, and the daemon emits
  one `request` digest for the backlog.
- **Target `robert`** → `enqueueWake` (topic `company.request`, key `company:<ws>:R-<n>:…` — one per
  transition, no subject debounce), drained in his normal turn; only while `robert.enabled`.
- **Target `operator`** → a workspace inbox row (source and kind `company`, ref `R-<n>`, title = the
  `ask`, why = the recommended pick) + the Desk Company badge. Never auto-dispatched to a terminal;
  resolved by itself when he answers, the item moves on, or closes. Never a phone push (`--urgent` by
  robert is not built yet).
- `request`/`request_update` events are **not** `DRIVE_KINDS`: if the Lead cannot be reached they
  stay unseen in its inbox and in the item list; they are never escalated to Robert as stops.

## What agents are told (prompt block)

`companyBlock(ws, seat)` (src/company/prompt.ts), ≤1800 chars, appended to a Lead's system prompt
at spawn/revive when the workspace has `company.enabled`:

1. `You hold the seat <name> — <title>.` + first 300 chars of the charter.
2. Objectives you own: `slug: current/target unit (period end)`; then the other active objectives
   in one line each (≤5).
3. Open requests to you: `R-12 from seo-owner: <title> (working, due …)` (≤8, then "+N more").
4. Requests you sent still open (≤5).
5. Your seat's last hand-off summary (≤400 chars).
6. Pointers: `mc company`, `mc request`, `mc item`, `mc handoff`, `mc kpi`, `mc propose`.

Workers of a seated Lead get one line in `lead-worker.md`: requests and hand-offs are the Lead's
to send; a worker may read (`mc company`, `mc item <n>`) and may `mc item <n> note`.

## Hand-offs and learnings

- `mc handoff "<summary>" [--next "…"]… [--blocked "…"]… [--decision "…"]… [--learned "…"]…
  [--kpi slug=value]… [--ref URL]…` → one `company_log` row (kind `handoff`), each `--decision`
  also a `decision` row, each `--kpi` a reading, each `--learned` a `learning` row AND a
  `captureLearnings` entry (the existing `mc learn` inbox, so the dream pass and promotion flow see
  it). It also writes the existing worklog entry (`what` = summary, `next`, `pending` = blocked).
- **Gate**: `mc goal done` on a **seated** Lead is refused (409, "write `mc handoff` first") unless
  that session wrote a hand-off in the last 3 hours (src/company/gate.ts, in `PATCH /sessions/:id`).
  Seated = a live Lead whose agent_name is an active seat, in a workspace with `company.enabled`. The
  operator's and Robert's hands (admin, project/fleet Robert) are not gated.
- The Lead persona's loop gains: start with `mc company`; end every wake with `mc handoff`.

## Objectives and KPIs

- Operator/robert create and edit objectives (`POST/PATCH /company/:ws/objectives`). A Lead
  proposes changes (`mc propose --kind objective`).
- `mc kpi set <slug> <value> [--source URL] [--note "…"]` — allowed to the owner seat, robert,
  operator. `mc kpi` lists objectives with the last 5 readings and the delta vs. 7 days ago.

## Budgets (monthly $ per seat, hard stop on new work)

- **Spend** of a seat for the calendar month = Σ cost of every session of the workspace whose `seat`
  (migration 181) = seat OR whose `lead_id` is a session that held the seat, created this month —
  live sessions via `snapshotUsage`, ended ones via the frozen cost columns. Closed workers count, and
  `leadCostRollup` now counts them too (`workers` stays the live count, `workers_ended` the rest).
  The month is the **local** calendar month of the daemon's time zone (src/company/spend.ts). Spend is
  cached ≤60 s per seat. `GET /company/:ws/spend` (every non-retired seat, spend vs budget).
- **At 80 %** → one `budget` log row + one Robert outbox line per seat per month (durable kv
  marker, so a restart never repeats it). Jumping straight past 100 % writes only the 100 % notice.
  Notices fire from the gates and from the monitor tick, so a seat nobody types to is still noticed.
- **At 100 %** the seat is **over budget** until the month rolls or the budget is raised:
  - `POST /sessions` with that `agent_name` → 409 `"seat <name> is over its monthly budget (US$x of
    US$y) — raise it on the Desk or wait for <date>"`. (This stops the launchd launchers' daily opens.)
  - a Lead of that seat opening workers (`POST /sessions` with its `x-mc-lead`) → same 409.
  - `POST /sessions/:id/input` into that Lead from anyone but the operator → same 409 (stops the
    launchers' hourly wakes; the operator can still type). "The operator" here = admin token, no agent
    header, and `x-mc-operator: 1` or `by: "operator"` (what the Desk composer and the phone send).
    Admin with no `by` (a launcher's curl) or `by: "robert"` is refused.
  - one `budget` log row + Robert outbox line + the "Para vos" budget entry (Desk badge: PR 4).
  Nothing running is killed: work in flight finishes; no new work starts.
- Raising a budget = operator PATCH (Desk) or approving a `budget` proposal.

## Proposals — the improvement loop

- `mc propose --kind <k> "<title>" --summary "<one line>" [--why "…"] [--change '<json or text>']
  [--recommended approve|reject] [--evidence URL]… [--objective slug]`. Caps: 10 open proposals per
  seat. A `budget` proposal must carry the concrete amount (`{"seat","budget_month_usd"}`), an
  `objective` one the concrete target (`{"slug","target"}`) — 400 otherwise.
- **Approver per kind** (workspace setting `company.approvers`, JSON, kinds left out keep the default): default
  `objective|budget|charter → operator`, `handbook|process|prompt|setting → robert`. The operator
  can always decide. Deciding = `POST /company/:ws/proposals/:n/decide {approve|reject, note}`.
- **Approved** →
  - `budget` / `objective` / `charter` with a structured `change` → applied by the daemon at once
    (`applied_by: daemon`), log row.
  - everything else (including a charter whose `change` is not `{"seat","charter"}`) → becomes a
    request `R-n` from the decider to the proposing seat: "apply P-<n>" (to `robert` when the proposer
    is the operator, a `session:*` or a seat that is gone); closing that request **done** marks the
    proposal `applied` (by whoever closed it). Failed/cancelled leave it `approved`.
  - Both deciding paths (the decide route and the operator's one-tap act) apply through one function
    (src/company/apply.ts); approving again is a no-op that never applies twice or opens a second
    request (and retries an apply that failed).
- Robert sees open proposals in his digest; the operator sees them in the Desk Company panel.

## Visibility

- **Digest** (deterministic, no model): `GET /company/:ws/digest?days=1|7` →
  KPI deltas, requests opened/closed/stale (working > 48 h, input_required > 24 h), hand-offs per
  seat, learnings, proposals waiting, spend per seat vs budget — "Para vos" (this workspace's entries
  only) first. A monitor tick posts the daily one from 08:00 local on (caught up later that day after
  sleep; on Mondays the 7-day one instead) to Robert's outbox (`sayUnprompted`, so repeats are
  suppressed) and writes it as a `system` log row; once per workspace per day (durable kv marker).
  Only for workspaces with `company.enabled`. The route answers anyone in the workspace.
- **`mc company`** — the same summary for agents, plus "your seat" first.
- **Desk** — `🏢 Company` (⋯ menu, per workspace): Objectives (current/target, readings sparkline),
  Board (requests grouped by target seat and status), Seats (live/idle, spend bar, charter), Log
  (filter by seat/kind, newest first, paged), Proposals (Approve / Reject — operator only,
  `x-mc-operator`). Live via `company.*` bus events. Theme tokens only (no hex, no animation).
- **Bus/activity**: `company.item`, `company.log`, `company.kpi`, `company.proposal`,
  `company.budget`, `company.agent` — all recorded by activity.ts like the lead.* topics.

## For the operator (what is mine)

One list across **all** workspaces of what is the operator's to do — `GET /api/company/for-operator`
(src/company/for-operator.ts + for-operator-routes.ts). Admin token AND `x-mc-operator: 1`, no agent
header (`operatorHand`); anything else is 403 — no agent ever sees cross-workspace rows. Pure read,
indexed queries, capped at 200 entries. `?counts=1` answers only `{counts}` for a badge poll.
Response: `{ items, counts: {total, by_workspace}, lines }`. Most urgent first, newest first within:

1. `budget` — a seat at ≥100 % of its monthly budget (quieter: ≥80 %), from src/company/spend.ts.
2. `request` — requests addressed to `operator`, open.
3. `stuck` — requests the operator sent that are `input_required`, and requests escalated past the hop
   cap that robert has not picked up within 24 h.
4. `proposal` — proposals whose approver for their kind is `operator`, still `proposed`.
5. `objective` — active objectives off-track: current behind the straight line from baseline (at
   `period_start`) to target (at `period_end`) by more than 20 % of the progress expected by now.
   No reading yet, or a period not started → not off-track.

Each entry: `ref` (`<ws id>:<kind>:<n|name|slug>`), `workspace`, `kind`, one-line `title`, ≤2-line
`context`, `age`, `actions: [{id, label, primary}]` (the recommended one first and primary — never an
entry without one), and `link` (`item_n` / `proposal_n` / `seat` / `objective`). The daily digest
(PR 3) puts this "Para vos" block first; the Desk (PR 4) shows it as a top-level "Para vos"
badge+panel. The daemon never pushes these to the phone except robert-marked urgent.

**The two-click rule.** Confirming takes him one or two clicks, so agents pre-chew every decision:

- requests to `operator` carry `ask`, 2–4 `options`, `recommended` (400 without them);
- proposals carry `summary` + `recommended` and, for budget/objective, the concrete number;
- a seat at ≥100 % gets daemon-computed buttons: "Subir a US$<budget×1.5 rounded to 10>",
  "Subir a US$<budget×2>", "Pausar el puesto", "Esperar al mes que viene" (≥80 %: the two raises +
  "Visto"); an off-track objective: "Pedir plan a <owner>" (opens a request to the owner) + "Visto".
- ONE endpoint does any button: `POST /api/company/for-operator/act {ref, action, note?}` — same
  operator-only gate; idempotent (acting on an entry already settled answers 200 `already: true` and
  never applies twice); returns the new `counts` so the UI drops the row without a refetch. Every act
  that applies writes a `company_log` row with actor `operator` (an `already` act writes nothing).
  "Visto"/"Esperar" hide the entry for the rest of the calendar month.
- **PR 4 (Desk)**: rows with the buttons inline, Enter = primary, Y/N = approve/reject, J/K to move,
  no dialogs; the row disappears on act with a 5 s "Deshacer" where the act is reversible.

## API (src/company-routes.ts, mounted from api.ts, all under `/api/company/:ws`)

Every route: resolve actor (`companyActor`), then workspace check (404 on mismatch). Writes are
zod-validated.

| Route | Who |
|---|---|
| `GET /summary` | anyone in the ws |
| `GET/POST /agents`, `PATCH /agents/:name` | read: ws · write: operator, robert |
| `GET/POST /objectives`, `PATCH /objectives/:slug` | read: ws · write: operator, robert |
| `POST /objectives/:slug/readings` | owner seat, robert, operator |
| `GET /items?to=&from=&status=&mine=1&limit=&before=` | ws |
| `POST /items` | any actor (a `session:*` actor may create but can never be a target) |
| `GET /items/:n` (with notes) | ws |
| `POST /items/:n/{claim,working,need,done,fail,forward,note,answer,reopen,cancel}` | per lifecycle rules |
| `GET /log?actor=&kind=&objective=&limit=&before=` · `POST /log` (handoff/decision/learning) | ws |
| `GET/POST /proposals`, `POST /proposals/:n/{decide,withdraw}` | ws · decide per approvers |
| `GET /spend` · `GET /digest?days=` | ws (PR 3) |
| `GET /api/company/for-operator[?counts=1]` · `POST /api/company/for-operator/act` | operator's hand only |

## mc

`mc company` · `mc seats` · `mc request <seat> "<title>" [--body …] [--objective slug] [--key K]
[--due 2026-12-08]` · `mc items [--mine|--sent|--all] [--status s]` · `mc item <n>` ·
`mc item <n> claim|working|need "q"|done "result" [--evidence URL]…|fail "why"|forward <seat>
"why"|note "…"|answer "…"|reopen "why"|cancel` · `mc handoff …` · `mc kpi [set …]` ·
`mc propose …` · `mc proposals`. Credentials: `x-mc-lead` when `MC_LEAD_TOKEN` is set, else the
workspace token (+ `MC_SESSION`), else admin. Output is the server-rendered `lines` (one renderer).

## Scale (10–30 agents)

- Coordination cost is O(rows): one `lead_events` row per delivered transition, one long-poll per
  Lead, digests debounced — no keystroke storms.
- The real ceilings are `limits.max_terminals` (default 6 seats-without-lead per workspace; a Lead
  takes one), `CHRONOS_LEAD_MAX_WORKERS` (10 per Lead) and machine admission/hosts. 30 agents in one
  workspace = e.g. 5 seated Leads × 5 workers: raise `limits.max_terminals` for that workspace in
  Settings (operator), and spread workers over hosts.
- Every list route is paged and indexed; prompt block and digest are capped in characters.

## Rollout

1. **PR 1 — core**: migrations, store, actor resolution, lifecycle + caps, routes, `mc`, bus
   events, tests, the operator's "Para vos" list + one-tap act (two-click rule). Nothing delivers
   or enforces yet; proposals are decided but not applied; the `company.approvers` setting is PR 3
   (defaults are in code).
2. **PR 2 — delivery + prompts**: `request`/`request_update` lead_events (every kind switch:
   `HEAD`, `leadEventLines`, `DIGEST_LABEL`, `digestText`, `publicLeadEvent`), Robert/operator
   delivery, backlog on spawn, `companyBlock`, persona + worker block, `mc handoff` gate on goal done.
3. **PR 3 — budgets, proposals apply, digest**: spend (incl. closed workers), the three 409 gates,
   80/100 % notices, approver routing + auto-apply, daily/weekly digest tick + route.
4. **PR 4 — Desk Company panel.**
5. **Seed** (operator, after deploy): seats `sales-owner`, `seo-owner` with charters from their
   MISSION.md, objectives (MRR, partners, organic clicks), budgets; switch the launchers to find
   their Lead by `agent_name` instead of goal prefix; `company.enabled` on that workspace.
