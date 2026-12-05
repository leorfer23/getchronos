# Configuration

Chronos reads everything from the environment. There is no config file format to learn: a
gitignored `.secrets` at the repo root is sourced into `process.env` at boot (`src/env.ts`), and
anything already in the environment wins over it.

```bash
cp .secrets.example .secrets
$EDITOR .secrets
```

Two things are true of every setting below, and they are the reason there is no `config.json`:

- **It has a working default.** The daemon boots with an empty `.secrets` and no arguments. Nothing
  in this document is required to start.
- **A machine's settings never reach git.** `.secrets` is ignored, so two machines can run the same
  checkout with different paths, ports, accounts and budgets, and neither one's config breaks when
  the other opens a pull request.

---

## The five minutes that matter

Most of the ~150 knobs below exist because one of them was once wrong at 3am. These are the ones to
actually think about on day one.

### 1. Put a ceiling on spend

Chronos spawns agent CLIs that cost money and can loop. **Both caps ship unset, which means
unlimited** — the daemon says so in `GET /api/health` under `operational.issues`, and you should
believe it.

```bash
CHRONOS_DAILY_BUDGET=20        # USD/day across every project. 0 = no cap.
CHRONOS_MAX_CONCURRENT=3       # simultaneous headless runs. 0 = no cap.
```

Per-project overrides live on the project row (`daily_budget_usd`, `max_concurrent`) and take
precedence. There is a second, separate ceiling that does not care about your budget at all — the
burn guard, which halts the fleet on a *rate* rather than a total:

```bash
CHRONOS_BURN_ALERT_RUNS=60     # runs/hour → alert
CHRONOS_BURN_HALT_RUNS=100     # runs/hour → stop dispatching
CHRONOS_BURN_ALERT_USD=40      # $/hour → alert
CHRONOS_BURN_HALT_USD=60       # $/hour → stop dispatching
```

Leave the burn guard alone unless you know why you are raising it. It is the thing that catches a
loop at 3am, and a budget cap is not a substitute: a runaway can burn a day's budget in four minutes
and then sit there having done it.

### 2. Decide what agents can reach

Headless agents run with permissions skipped — that is the whole point, and it is also the risk. The
sandbox is what stands between an agent and the rest of your machine.

```bash
CHRONOS_SANDBOX_DEFAULT=guard  # off | guard | strict
```

`guard` is the default and the right answer for most work: the agent reads and writes its own
working directory, everything else is denied. `strict` adds a network lockdown. `off` is for when
you have decided, deliberately, that this run needs the whole machine.

Every API call has to say who is calling: the admin token (the Desk, your `mc`, Robert's derived
credential) or a workspace token (each agent's own). A call with neither is refused:

```bash
CHRONOS_TOKENLESS=deny  # deny (default) | log | allow
```

Leave it on `deny`. The daemon only listens on localhost, but localhost is not only you: every local
process can reach it, and a tunnel (`tailscale serve`, `cloudflared`) replays your phone's requests
there too. Under `log` a tokenless call is let through and recorded (`GET /api/authz/tokenless` lists
who made one); `allow` is the old behaviour. Both hand anything that can reach the port the power to
start an agent with permissions skipped.

The deny list has a portable baseline (`~/.ssh`, `~/.aws`, `~/.config/gcloud`, `~/.config/gws`,
`~/.kube`, the admin token, the database, the CA private keys, browser profiles). **Two things are
machine-specific and have no sensible default**, so set them:

```bash
# Where THIS machine keeps its checkouts. Denied to guard/strict jobs EXCEPT the job's own cwd —
# so a job scoped into one project cannot read a sibling project. Unset, the daemon warns at boot.
CHRONOS_PROTECTED_DIRS_EXTRA=/Users/you/code

# Project-level secret files, appended to the baseline. Colon-separated absolute paths.
CHRONOS_PROTECTED_SECRETS_EXTRA=/Users/you/code/api/.env:/Users/you/code/api/.dev.vars
```

Files an agent makes for you (a spreadsheet, a PDF, an export) go in `~/Downloads/<Workspace name>/`.
Each workspace's agents get their own folder there, and every other workspace's folder is denied to
them, including the folder a workspace had before it was renamed. `CHRONOS_DOWNLOADS_DIR` moves the
parent (default `~/Downloads`).

### 3. Point it at your accounts

A **profile** is a CLI config directory: its own login, settings, skills and MCP servers. Whichever
profile a job runs under decides which account is billed and which tools the agent has.

Profiles are discovered, not declared. `~/.claude` is always available as `claude`; every
`~/.claude-<name>` directory is offered as `claude-<name>`. So a second account becomes available by
existing:

```bash
CLAUDE_CONFIG_DIR=~/.claude-acme claude   # log in once, in that directory
```

…and it is then pinnable on a project. **Pin one per project that belongs to a client.** That
pinning is what keeps one client's work off another's account and out of another's skills — a
project's `config_dir` beats every default below.

```bash
CHRONOS_DEFAULT_PROFILE=claude                 # used only when a project pins nothing
CHRONOS_PROFILES=work=/opt/shared/.claude-work # for directories that don't follow the convention
```

Agents on a client's profile are walled off from your own `~/.claude` in guard and strict mode: they
write nothing in it (its settings hooks and skills run in your own sessions), and read only the
instructions and extensions a client profile links in — top-level `*.md`, `rules`, `skills`,
`commands`, `agents`, `output-styles`, `workflows`, `hooks` ([SECURITY.md](./SECURITY.md)). A script
of yours that a client profile's MCP server or hook runs from `~/.claude` has to be named, read-only:

```bash
CHRONOS_CLAUDE_SHARED_EXTRA=mcp-launcher.sh:mcp-wrappers   # relative to ~/.claude, colon-separated
```

`GET /api/isolation/audit` lists every such path a client profile names that the wall hides.

### 4. Optional: reach it from your phone

The Phone surface (`/phone`) is a PWA. The daemon itself still only listens on localhost — Chronos
does **not** ship a public tunnel. Two outbound options need no inbound port at all (Telegram and
the optional relay Worker). To open Desk / Phone from the public internet the way this project is
run day-to-day, put **Cloudflare Tunnel + Cloudflare Access** in front of `127.0.0.1:7777`.

**No domain?** Tailscale pairs a phone in about a minute, reachable only from your own tailnet:
Desk → ⋯ → 📱 Phone ([docs/guide/phone.md](./docs/guide/phone.md)).

Telegram and the relay are off unless configured, and the daemon says so at boot:

```bash
CHRONOS_TG_TOKEN=            # from @BotFather; enables the Telegram bot
CHRONOS_TG_CHAT_ID=          # locks control + notifications to one chat. /start returns the id.

CHRONOS_RELAY_URL=wss://your-relay.workers.dev/ws   # see relay/ — remote triggers, no inbound port
CHRONOS_RELAY_TOKEN=
```

#### Cloudflare Tunnel + Access (recommended for `/phone`)

This matches the reference setup: a named tunnel whose only public hostname points at the local
daemon, with a Zero Trust Access app on that hostname so strangers never reach the admin token or
the terminal WebSocket. Access is the authenticator; Chronos stays a single-operator local daemon
behind it. See [SECURITY.md](./SECURITY.md).

**You need:** a domain on Cloudflare, a [Zero Trust](https://one.dash.cloudflare.com/) team (the
free tier is enough for one operator), Homebrew `cloudflared`, and Chronos already serving
`http://127.0.0.1:7777` (default `CHRONOS_PORT`).

1. **Create a named tunnel.** In Zero Trust → *Networks* → *Tunnels* → *Create a tunnel* →
   Cloudflared. Name it something stable (`chronos-desk`). Cloudflare shows an install token once —
   copy it.

2. **Save the token on the Mac** (never commit it):

   ```bash
   mkdir -p ~/.cloudflared
   # paste the token only — one line, no quotes
   pbpaste > ~/.cloudflared/chronos-desk.token
   chmod 600 ~/.cloudflared/chronos-desk.token
   ```

   The filename `chronos-desk.token` is what `npm run install:launchd -- --all` looks for when it
   installs the optional `sh.chronos.cloudflared` agent. Use that name, or edit the generated plist
   later.

3. **Public hostname → localhost.** Still on the tunnel: *Public Hostname* → *Add*.

   | field | value |
   |---|---|
   | Subdomain | e.g. `desk` |
   | Domain | your zone |
   | Type | HTTP |
   | URL | `127.0.0.1:7777` |

   Leave path empty so `/desk`, `/phone`, `/api`, and the WebSocket upgrade all share one host.
   Save. Cloudflare stores the ingress remotely — `cloudflared tunnel run --token-file …` needs no
   local `config.yml`.

4. **Protect it with Access.** Zero Trust → *Access* → *Applications* → *Add an application* →
   *Self-hosted*.

   - Application domain: the same hostname (`desk.example.com`).
   - Session duration: something phone-friendly (e.g. 30 days / `720h`) so you are not re-authing
     every morning.
   - Identity providers: leave the team defaults (One-time PIN / Google / etc.).
   - Policy: **Allow**, include only *Emails* → your address (or a tight group). Name it clearly
     (`you only`). No bypass policies, no “Everyone”.

5. **Run `cloudflared` at login.** From the Chronos checkout:

   ```bash
   brew install cloudflared          # once
   npm run install:launchd -- --all  # loads sh.chronos.cloudflared when the token file exists
   ```

   That renders `launchd/sh.chronos.cloudflared.plist.template` with this machine's paths and
   bootstraps it (`RunAtLoad` + `KeepAlive`). Equivalent manual command:

   ```bash
   cloudflared tunnel run --token-file ~/.cloudflared/chronos-desk.token
   ```

6. **Install the PWA.** On the phone, open `https://desk.example.com/phone`, complete the Access
   login, then use the browser's *Add to Home Screen*. After that, Web Push (`CHRONOS_PUSH`) and the
   service worker talk to the same origin through the tunnel.

**Checks.** Tunnel *Healthy* in the Zero Trust UI; `curl -sI https://desk.example.com/` returns an
Access redirect (or 200 only *after* you have an Access session cookie); without a session you must
not see Chronos HTML. If the tunnel is up but Access is missing, you have published an unauthenticated
shell to the internet — fix Access before you bookmark it.

**Not the same as** the optional `relay/` Worker (daemon dials *out* for remote triggers) or the
sandbox egress “tunnel” (agent CONNECT proxy). Those are unrelated knobs.

---

## Optional upgrades — what works without them

A plain Mac with one agent CLI runs every core feature. Everything below is optional: each one has a
free default that keeps the feature working, or simply adds something new. `GET /api/setup/optional`
(operator token) answers the same list live for this Mac — `status` is `on` (set up), `default` (not
set up; the default below is in use) or `off` (not set up; the feature is not there) — and never
returns a key, only whether it is present.

| Upgrade | Without it | To turn it on |
|---|---|---|
| Robert's neural voice (Kokoro, local, Apple Silicon) | macOS `say` with the best installed voice in the call's language | `bash scripts/install-tts.sh` (needs `uv`) |
| Speech-to-text: the mic, calls (whisper.cpp, local) | the mic answers *"Speech-to-text isn't set up on this Mac yet"*, said once in the log | `bash scripts/install-whisper.sh` (Homebrew whisper.cpp + ffmpeg, the `small` model, ~470 MB) |
| Sharper hearing for whole sentences (large-v3-turbo) | the small model hears them too | `bash scripts/install-whisper.sh --accurate` (+1.5 GB) |
| Cloud transcription on calls (ElevenLabs, paid) | local whisper | `ELEVENLABS_API_KEY` in `.secrets`, then ⚙ Settings → Voice → `cloud`. The call's audio then leaves the Mac |
| Telegram | Mac notifications (and phone push once a phone is paired) | `CHRONOS_TG_TOKEN` + `CHRONOS_TG_CHAT_ID` (§4 above) |
| Phone over HTTPS | the Desk on this Mac | §4 above |
| Calendar | no agenda | `POST /api/calendars {"name","ics_url"}` with a private ICS link |
| A stand-in CLI when a terminal hits its limit | the terminal tries `/model <fallback>`, then waits for you | install and sign in to another CLI, then ⚙ Settings → Failover. Only backends installed (and, for grok, signed in; for cursor, with `CURSOR_API_KEY`) are ever used — the boot line `[terminal-failover]` prints the plan this Mac can actually take |
| GitHub CLI | repos set to deliver as a PR cannot open one | `brew install gh && gh auth login` |
| A browser agents drive (`mc browser`) | `mc browser` says what to install | `npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer` |
| fff (search MCP) / RTK (smaller shell output) | agents use grep and full output | `brew install dmtrKovalenko/fff/fff-mcp` / `brew install rtk`, then restart |

On an Intel Mac, Homebrew lives in `/usr/local`: the installers and the launchd agents look there as
well as in `/opt/homebrew`. whisper.cpp has no Intel bottle, so `brew` builds it from source (a few
minutes); Kokoro needs Apple Silicon and `say` stays the voice.

---

## How the daemon finds its own state

Everything Chronos writes lives beside its code: the database, the admin token, the notes mirror,
attachments, tickets, backups, reports, logs. That root is resolved from the module's own location,
so the checkout can live anywhere.

| Variable | Default | What it moves |
|---|---|---|
| `CHRONOS_HOME` | the checkout root | **all** of the state below, in one move |
| `CHRONOS_DB` | `<root>/chronos.db` | the database (`:memory:` for tests) |
| `CHRONOS_PORT` | `7777` | HTTP + WebSocket |
| `CHRONOS_ATTACHMENTS` | `<root>/attachments` | uploaded files |
| `CHRONOS_TICKETS_DIR` | `<root>/tickets` | no-repo ticket markdown (`<dir>/<ws-slug>/<KEY>.md`) |
| `CHRONOS_LOG_DIR` | the checkout root | `chronos.out.log` / `chronos.err.log` |
| `CHRONOS_BROKER_FILE` | `<root>/.broker.json` | broker credentials (sandbox-denied) |
| `CHRONOS_EGRESS_CA_DIR` | `<root>/ca` | the local TLS CA (its keys are sandbox-denied) |
| `CHRONOS_ADMIN_TOKEN` | generated into `<root>/.admin-token` | the admin credential |
| `CHRONOS_PROMPTS_DIR` | `~/.mc/prompts` | each agent's appended system prompt, one 0600 file per process (`<dir>/<workspace id>/`), passed as `--append-system-prompt-file` instead of argv text; denied to every sandboxed agent except the one file its own argv names; removed when the process exits, leftovers swept at boot |
| `CHRONOS_LANDING_ROOT` | `~/.mc/landing` | each workspace's own folder (`<dir>/<workspace id>`), where its repo-less runs land when it has neither a `default_dir` nor a repo — never `$HOME`; denied to every other workspace |

Moving `CHRONOS_BROKER_FILE` or `CHRONOS_EGRESS_CA_DIR` moves the deny-list entry with it — that
resolution is deliberate, so an operator cannot accidentally relocate a credential *out* of the
sandbox's protection.

Under test (`CHRONOS_TEST=1` or the node test runner) with no `CHRONOS_HOME`, the notes mirror,
tickets and attachments dirs default to per-process temp dirs (`$TMPDIR/chronos-test-<name>-<pid>`)
instead of the checkout — see `resolveStateDir` in `src/repo-root.ts`. An explicit override still wins.

---

## Everything else

Grouped by what it does. Anything not listed here is in the table at the bottom.

### Scheduling and autonomy

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_AUTOPLAN_MIN` | `5` | sweep cadence for read-only planners, minutes. `0` = off |
| `CHRONOS_PLAN_CONCURRENCY` | `1` | simultaneous planning agents per project |
| `CHRONOS_PLAN_COOLDOWN_MIN` | `120` | do not re-plan a failed ticket for this long |
| `CHRONOS_BUILD_CONCURRENCY` | `1` | simultaneous build agents per project |
| `CHRONOS_REVIEW_CONCURRENCY` | `2` | simultaneous reviewers |
| `CHRONOS_REVIEW_MAX_ITER` | `3` | build↔review cycles before a human is asked |
| `CHRONOS_AUTO_MERGE` | **on** | let the merge gate land an approved PR. `0` to disable |
| `CHRONOS_AUTO_CI_FIX` | **on** | dispatch a fixer when CI goes red on an open PR. `0` to disable |
| `CHRONOS_CI_FIX_MAX` | `2` | attempts per ticket before it stops trying |
| `CHRONOS_SELF_DEPLOY` | **on** | rebuild and restart the daemon when its own `main` moves. `0` to disable |

Autonomy is also per project (`auto_plan`, `auto_build`, `auto_review`) — the variables above are
ceilings, not switches, and a project with all three off never dispatches anything on its own. Turn
them on for one project first.

Three of these default to **on**, which surprises people, so they are worth a second look before you
point Chronos at a repo you care about:

- `CHRONOS_AUTO_MERGE` lets the merge gate run `gh pr merge` once a PR passes review and gates. It
  cannot fire on a project whose `auto_review` is off — nothing produces an approval to act on — but
  the moment you enable review on a repo, this is live.
- `CHRONOS_AUTO_CI_FIX` dispatches an agent at a red PR and pushes to the same branch.
- `CHRONOS_SELF_DEPLOY` watches **this** checkout: when its default branch moves and the fleet is
  idle, it runs the test suite, rebuilds, and restarts the daemon. That is very useful when Chronos
  is developing itself and surprising otherwise. `CHRONOS_SELF_DEPLOY=0` turns it off.

### Supervision — the part that notices things went wrong

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_STALL_MINUTES` | `15` | no step update for this long → quiet, and the liveness check runs |
| `CHRONOS_STALL_INSPECT_COUNT` | `3` | quiet checks with no evidence before "needs a look" |
| `CHRONOS_PAUSE_RESURFACE_MIN` | `240` | how often a declared wait is re-surfaced |
| `CHRONOS_STALL_WALK_PRUNE` | `node_modules .git dist build .next target vendor` | directories the write probe skips |
| `CHRONOS_STALL_WALK_MAXDEPTH` | `6` | how deep that probe walks |
| `CHRONOS_STALL_WALK_TIMEOUT_MS` | `2000` | wall-clock bound on one walk |
| `CHRONOS_STALL_TICKET_HRS` | `24` | a ticket in flight this long → flagged |
| `CHRONOS_ASK_REMIND_HOURS` | `2` | re-surface an unanswered human question |
| `CHRONOS_HOLD_AGED_HOURS` | `72` | a "later" with NO date reads `aged` after this long (§5b). Aging is only a presentation safety net — it gets a once-a-day nudge line, never a re-card; the date is what actually brings a hold back. `0` = no aging, dates only |
| `CHRONOS_ASK_ROBERT` | on | route a terminal's question to the coordinator first |
| `CHRONOS_ASK_TRIAGE_MIN` | `3` | how long he has before it becomes yours anyway |
| `CHRONOS_TERMINAL_PROMPTS` | on | wake him when a terminal STOPS on a question (🟠) so he answers or escalates it (§5b) |
| `CHRONOS_ROBERT_DRIVE` | on | wake him when a terminal STOPS without a question — turn finished, goal done (review), decide, declared blocked, `waiting --on robert` — so he sends the next step, ticks it done or hands it up (`src/robert-drive.ts`) |
| `CHRONOS_ROBERT_DRIVE_GRACE_SEC` | 90 | how long a finished turn must stay idle before he hears about it (declared stops use at most 45s, waiting-on-Robert 20s) |
| `CHRONOS_ROBERT_DRIVE_PER_TERMINAL_HOUR` / `CHRONOS_ROBERT_DRIVE_PER_HOUR` | 4 / 30 | rolling-hour caps per terminal and daemon-wide |
| `CHRONOS_ROBERT_DRIVE_MAX_AGE_H` | 12 | a stop older than this when first seen is a parked terminal, not news |
| `CHRONOS_ROBERT_HANDS` | `answers` | what he does himself in chat (⚙ Settings → Robert, per project too). `answers`: he runs Chronos (any number of API / `mc` calls); work inside a project goes to an agent terminal — the fifth call outside Chronos (files, searches, shell, the web) in a chat turn hands it to one; every project's folders are read-only to him and he has only his declared built-in tools (`src/robert-hands.ts`). `anything`: the old behaviour |
| `CHRONOS_LEAD_DRIVE_GRACE_SEC` | `15` | a Lead's worker reaches its Lead this fast (`LEADS.md`). Only ever LOWERS the grace above — a Lead sits in `mc lead wait`, so Robert's 90s is dead air per worker turn |
| `CHRONOS_LEAD_DIGEST_DEBOUNCE_SEC` / `CHRONOS_LEAD_DIGEST_MAX_WAIT_SEC` | 5 / 20 | a Lead that is NOT pulling its inbox gets one typed digest per burst: wait this long for siblings, never hold the oldest longer than this |
| `CHRONOS_LEAD_DRIVE_PER_WORKER_HOUR` / `CHRONOS_LEAD_DRIVE_PER_LEAD_HOUR` | 20 / 120 | rolling-hour caps on reaching a Lead, tracked apart from Robert's. Over them, the stop becomes Robert's |
| `CHRONOS_LEAD_ASK_FALLBACK_MIN` | `10` | how long a worker's question (`mc ask-lead`) may sit with its Lead before it becomes Robert's anyway — the worker is blocked the whole time |
| `CHRONOS_COMPANY_ITEMS_PER_SEAT_DAY` | `30` | company engine (`COMPANY.md`): requests one seat may create in a rolling 24 h — over it, a 409 (the operator is exempt) |
| `CHRONOS_COMPANY_OPEN_PER_TARGET` | `50` | open requests addressed to one seat at once — over it, a 409 naming the seat |
| `CHRONOS_COMPANY_HOPS_MAX` | `3` | forwards per request; the next forward sends it to robert instead (409 says so) |
| `CHRONOS_COMPANY_REOPENS_MAX` | `2` | times a requester may reopen a done request |
| ⚙ `company.enabled` (setting, per workspace) | off | the company digest: 08:00 local daily (the 7-day one on Mondays) into Robert's outbox + a `system` log row. Seat budgets and their 409s apply whether it is on or not |
| ⚙ `company.approvers` (setting, per workspace) | empty | JSON, proposal kind → `operator`\|`robert` (e.g. `{"handbook":"operator"}`); kinds left out keep the defaults (objective/budget/charter → operator, the rest → robert) |
| `CHRONOS_TERMINAL_PROMPT_CONFIRM_SEC` | `90` | after his answer, how long before the daemon checks the terminal actually moved on |
| `CHRONOS_TERMINAL_PROMPT_DEADLINE_MIN` | `8` | how long a terminal's prompt may sit with him before you get it as buttons |
| `CHRONOS_TERMINAL_FAILOVER` | on | a Desk terminal stopped on a credit/usage wall moves on by itself: `/model <CHRONOS_AGENT_MODEL_FALLBACK>` in the same terminal, then a new terminal on the next backend (`src/terminal-failover.ts`). The walled terminal stays open for you to close — Chronos never auto-kills it. `off` = it waits for you with no stand-in |
| `CHRONOS_TERMINAL_FALLBACK_BACKENDS` | `grok,cursor` | backends tried in order after `workspace.fallback_backend`; unregistered, uninstalled, signed-out (grok without its `auth.json`) or not-allowed ones are skipped. The boot line names only the ones this Mac can use |
| `CHRONOS_TERMINAL_FAILOVER_MAX` | `3` | failover steps per terminal lineage (the original plus every stand-in) before it gives up and tells you |
| `CHRONOS_TERMINAL_FAILOVER_TYPING_SEC` | `20` | someone typed into the terminal this recently → hold off, look again after |
| `CHRONOS_RECOVER_SWEEP_MIN` | `30` | look for abandoned work this often |
| `CHRONOS_JOB_CHECK` | on | the daily job check (`src/job-check.ts`); `0` removes the check jobs |
| `CHRONOS_JOB_CHECK_CRON` | `0 17 * * *` | when it runs |
| `CHRONOS_JOB_CHECK_AUTO_RERUN` | off | default of ⚙ Settings → *Daily job check fixes and re-runs failed jobs*. Off: a red check files a recovery card and waits for you. On: a terminal opens at once to fix and re-run. An install that had projects before this existed is pinned on (migration 160) |
| `CHRONOS_TRIGGERS` | on | default of ⚙ Settings → *Triggers open work* (`mc trigger`, `src/ws-triggers.ts`). `0`: no workspace trigger looks at anything or opens work |
| `CHRONOS_TRIGGER_QUIET_HOURS` | empty | default of ⚙ Settings → *Trigger quiet hours*, local `start-end` (`22-07`). Inside them triggers neither look nor open work; what happened meanwhile is seen once they end |
| `CHRONOS_RECOVER_MAX_ASK` | `3` | recovery cards open at once |
| `CHRONOS_MONITOR_MIN` | `5` | general sweep cadence |
| `CHRONOS_CI_POLL_SEC` | `25` | fast CI poll while a PR is open |

Recovery never retries on its own — and neither does the daily job check unless you turned on its
automatic re-runs. It files a card and waits for you — that is deliberate, and
`CHRONOS_RECOVER_MAX_ASK` is there so a bad night files three cards rather than forty.

Quiet on its own is not a stall. Past `CHRONOS_STALL_MINUTES` the sweep looks for positive evidence
the agent is still alive — run events or step updates, then output from a terminal on the same
ticket, then a file written under the run's own checkout — and stops at the first one it finds. With
evidence it defers silently and labels the run ("quiet 22m, still writing files"); an agent writing
source, then tests, then docs never alarms again. Only quiet with no evidence at all escalates, and
`CHRONOS_STALL_INSPECT_COUNT` consecutive evidence-free checks mark the run `demand_inspection`. Work
parked on an open question, or on a ticket you are holding, is a declared wait rather than a stall:
it never escalates and is only re-surfaced every `CHRONOS_PAUSE_RESURFACE_MIN`, naming what it waits
on. The write probe is bounded (`_PRUNE` / `_MAXDEPTH` / `_TIMEOUT_MS`) and taken only in the branch
about to escalate; a walk that fails or runs out of time counts as no evidence, never as alive.
Nothing here kills, restarts or steers anything.

### Models and backends

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_DEFAULT_MODEL` | `sonnet` | model for new jobs when nothing else says |
| `CHRONOS_GRADER_BACKEND` / `_MODEL` | `claude-code` / `sonnet` | second-pass difficulty grader |
| `CHRONOS_MERGE_GATE_MODEL` | `sonnet` | the last read before a merge |
| `CHRONOS_INTAKE_MODEL` | `sonnet` | turns a brain-dump into tickets |
| `CHRONOS_VOICE_MODEL` | `opus` | the warm coordinator process (Desk Robert default; overridable in the chat UI) |
| `CHRONOS_AGENT_MODEL` | `opus` | one-shot Telegram turns |
| `CHRONOS_AGENT_FALLBACK_BACKEND` / `_MODEL` | `grok` / `grok-4.5` | Robert's engine when Claude hits a rate limit or loses its login — only if that CLI is installed and signed in here (cursor: with a `CURSOR_API_KEY`). None usable → the limit itself is the answer, no engine swap |
| `CHRONOS_AGENT_FALLBACK_CHAIN` | `cursor` | tried after the fallback backend, same rule (`backend` or `backend/model`, comma-separated) |
| `CHRONOS_ROUTE_MODELS` | `1=haiku,2=haiku,3=sonnet,4=opus,5=opus` | difficulty tier → model, overridable per project |
| `CHRONOS_QUOTA_GATE` | `warn` | `off` / `warn` / `enforce` — see below |
| `CHRONOS_QUOTA_TOKENS_5H` | `0` | token ceiling for the rolling 5h window (`0` = unmeasured, and it stays that way) |
| `CHRONOS_QUOTA_HORIZON_SEC` | `1800` | how long a run is assumed to need when there is no history to median |
| `CHRONOS_QUOTA_FLOOR` | — | `anthropic=10,anthropic:profile:.claude-atlas=25` — percent floors, per family or one exact credential |
| `CHRONOS_QUOTA_DECISIONS` | `20` | gate verdicts kept for `GET /api/quota` / `mc quota` |

Before every dispatch the quota gate (`src/quota-gate.ts`) asks whether the credential this run would
spend can actually FINISH it: three gates — is the candidate eligible (installed, allowed here,
credential not proven unusable), does it meet the difficulty tier the ticket needs, and does its known
runway outlast the run — and only then a single `spendPriority` scalar to rank whatever survived. Read
the current picture with `mc quota` or `GET /api/quota`.

`warn` is the default and what a first deploy should run: the verdict is recorded on the run as a
`route:` event and nothing is ever blocked. `enforce` parks a run no candidate can serve (`blocked`,
with the reason), messages the operator once per credential per hour and queues a Robert wake. `off`
skips the gate entirely — including its `/api/operational` issues.

Two things it deliberately will not do: it never treats an unmeasured window as healthy OR as empty
(only a recorded rate limit, an error naming credits, or a credential store that does not exist blocks
anything), and it never drops a ticket to a cheaper tier to conserve quota — if the class it needs has
no viable backend, it stops and says so. A measured percentage only becomes a refusal against a floor
you declared in `CHRONOS_QUOTA_FLOOR`.

Alternate CLIs are found on `PATH` or pointed at explicitly. Chronos drives each one's own binary,
so you bring your own auth for each:

```bash
CHRONOS_CLAUDE_BIN=claude
CHRONOS_CODEX_BIN=codex
CHRONOS_CURSOR_BIN=cursor-agent
CHRONOS_GROK_BIN=grok
CHRONOS_OPENCODE_BIN=opencode
```

### Proactive messages

Every one of these is a message you did not ask for, so every one of them can be turned off, and
several are off already.

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_DAY_HEARTBEAT` | on | periodic fleet check-in. Not armed while there are no projects: it starts by itself when the first one exists |
| `CHRONOS_DAY_HEARTBEAT_CRON` | `*/30 * * * *` | how often |
| `CHRONOS_DAY_HEARTBEAT_START` / `_END` | `09:00` / `20:00` | active window |
| `CHRONOS_DIGEST_HOUR` | `8` | daily digest hour. `-1` = off **and disables the nightly backup** |
| `CHRONOS_DREAM_HOURS` | `13,22` | local hours of the dream slot, when memory maintenance runs. Empty or `-1` = off. **Independent of `CHRONOS_DIGEST_HOUR`** — see Memory and learning |
| `CHRONOS_STANDUP` | on | daily standup |
| `CHRONOS_STANDUP_WORKSPACES` | *(empty)* | which project slugs get one. Empty = none |
| `CHRONOS_STANDUP_CRON` / `_TZ` | `0 10 * * *` / machine tz | when |
| `CHRONOS_PERSONAL_HEARTBEAT` | off | unwired; needs an executive that owns it |
| `CHRONOS_MAIL_SWEEP` | off | unwired; needs an executive with a Gmail MCP |
| `CHRONOS_DESKTOP_NOTIFY` | on | macOS notifications |
| `CHRONOS_PUSH` | on | Web Push to the phone PWA |
| `CHRONOS_REMINDER_LEAD` | `10` | minutes before a calendar event. `0` = off |

To go quiet without stopping the daemon, set `CHRONOS_DAY_HEARTBEAT=0`, `CHRONOS_STANDUP=0`,
`CHRONOS_AUTOPLAN_MIN=0` and `CHRONOS_ASK_REMIND_HOURS=0`. Note that `CHRONOS_DIGEST_HOUR=-1` takes
the nightly database backup with it; the hourly backups continue.

### Robert threads — which project an untagged message lands on

You type into one thread and the daemon picks whose Robert answers (MISSION-CONTROL.md §5c). The
project's slug and name always route — `#atlas`, "en atlas", `ATL-7`, one of its repo names — so
these two knobs are only for shorthand and for how long the thread stays where you left it.

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_THREAD_STICKY_MIN` | `90` | minutes an untagged message keeps landing on the project the last one did. `0` = forever (it still releases on a fleet-wide question like "status") |
| `CHRONOS_THREAD_ALIASES` | *(empty)* | your shorthand for a project, `alias=slug` pairs: `CHRONOS_THREAD_ALIASES="at=atlas,cd=cedar"` makes `#at`, `#cd` and a bare "cd" route. Two characters is enough for an alias you declared; a slug or name needs three |
| `CHRONOS_THREAD_ROUTER_MODEL` | `haiku` | the model that reads each untagged chat message together with the open terminals and the recent thread and picks the project (`src/route-model.ts`); the keyword rules become its hints and its fallback. `off` = rules only. An explicit `#slug` never goes to the model |
| `CHRONOS_THREAD_ROUTER_TIMEOUT_MS` | `15000` | past this the router falls back to the rules |
| `CHRONOS_THREAD_ROUTER_API_KEY` | *(falls back to `ANTHROPIC_API_KEY`)* | with a key the router calls the Messages API directly (~1s, fractions of a cent); without one it runs the claude CLI on your subscription — free, but 3–11s per message |

Nothing else needs configuring: `#all` / `#fleet` / `#shop` always mean the whole shop, and when the
daemon cannot tell it asks instead of guessing.

The voice front (`src/talker.ts`, VOICE.md) — every knob is also a Desk setting (⚙ Settings → Voice):

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_TALKER` | *(off)* | `1` = every line to Robert is answered by the fast front, which reads every project's ledger and hands work to that project's Robert |
| `CHRONOS_TALKER_ENGINE` | `cli` | `cli` = its own warm `claude -p` on your subscription (no key); `api` = the Messages API (needs a key below; falls back to `cli` without one) |
| `CHRONOS_TALKER_CLI_MODEL` | `haiku` | Claude Code alias for the `cli` engine |
| `CHRONOS_TALKER_API_MODEL` | `claude-haiku-5-5` | model id for the `api` engine (the gateway form is derived) |
| `CHRONOS_TALKER_PROVIDER` | `auto` | `api` engine key: `auto` (Anthropic first, else gateway), `anthropic`, `gateway` |
| `CHRONOS_TALKER_PERSONA_FILE` | `local/talker-persona.md` in the checkout, when it exists | setting `voice.talker_persona_file`. A text file that tells the front who you are, your languages and how to speak to you; appended after the generic prompt, read every turn, never in the repo (`local/` is gitignored) |
| `CHRONOS_TALKER_API_KEY` | *(falls back to `ANTHROPIC_API_KEY`)* | Anthropic key for the `api` engine; `AI_GATEWAY_API_KEY` is used for `gateway`. Keys live in `.secrets`, never in a setting |
| `CHRONOS_VOICE_FINAL_ENGINE` | `accurate` | setting `voice.final_engine`. `accurate` = a finished sentence goes to the second whisper (`sh.chronos.whisper-final`, a larger model on its own port) while the live words keep the fast one; one-word answers stay on the fast one; falls back to the fast one whenever the second is not running. `fast` = one engine for everything. `cloud` = the finished sentence goes to ElevenLabs Scribe first (**the audio of what you say on a call leaves the machine**; needs `ELEVENLABS_API_KEY`; see VOICE.md → Hearing in the cloud), then the same local chain on any failure |
| `ELEVENLABS_API_KEY` | *(none)* | `.secrets` only. Used by `voice.final_engine = cloud` and nothing else; the daemon takes it out of its own environment at boot, so no spawned process inherits it. Missing with the setting on: sentences stay local, said once in the log and in `GET /api/voices` → `hearing.cloud` |
| `CHRONOS_TRANSCRIBE_CLOUD_MODEL` | `scribe_v2` | the batch model the cloud engine asks for (`scribe_v3` exists; on the test clips it was no more accurate and had a slower tail) |
| `CHRONOS_TRANSCRIBE_CLOUD_TIMEOUT_MS` | `2500` | how long a sentence waits on the cloud before the local engine takes it (500–15000) |
| `CHRONOS_TRANSCRIBE_CLOUD_ZERO_RETENTION` | *(off)* | `1` adds `enable_logging=false` (the provider's zero-retention mode). **Enterprise accounts only** — any other plan answers 403 and every sentence falls back to local |
| `CHRONOS_VOICE_VOCAB` | *(empty)* | setting `voice.vocab`: names and terms you say on calls, comma-separated. Given to whisper as a `prompt` with every finished sentence longer than a word or two. Instance data — set it in Settings or `.secrets`, never in code |
| `CHRONOS_TRANSCRIBE_FINAL_URL` | `http://127.0.0.1:7781/inference` | where the second engine listens; `off` = none. Only used beside the local fast engine unless set explicitly |
| `CHRONOS_TRANSCRIBE_FINAL_AUDIO_CTX` | `768` | whisper `audio_ctx` sent to the second engine for clips up to 8 s (15 s of context instead of 30 — about half the time per sentence on large-v3-turbo); `0` = always the full window |
| `CHRONOS_WHISPER_FINAL_MODEL` | *(largest other multilingual model in ~/.cache/whisper)* | which ggml file `install-launchd` puts in `sh.chronos.whisper-final`; with none present the agent is skipped and finished sentences stay on the fast engine |
| `CHRONOS_WHISPER_FINAL_PORT` | `7781` | the second engine's port — read by `install-launchd` and by the daemon alike, so set it in `.secrets` |
| `CHRONOS_WHISPER_PORT` | `7778` | the fast engine's port, same rule — for a Mac where 7778 is taken |
| `CHRONOS_VOICE_CLIPS` | `~/.mc/voice-clips` | where the last 40 call clips are kept while setting `voice.keep_clips` is on (off by default; sealed from every agent sandbox; deleted when it goes off) |
| `CHRONOS_WHISPER_MODEL` | *(best in ~/.cache/whisper)* | which ggml model file `install-launchd` puts in `sh.chronos.whisper` (default: small — fastest; `ggml-large-v3-turbo.bin` hears mixed Spanish-English far better at ~1 s more per sentence; English-only `.en` models last). `bash scripts/install-whisper.sh` fetches `small` (and `--accurate` large-v3-turbo), checksum-verified |

### Memory and learning

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_AUTO_MEMORY` | on | agents append what they learned to the project's memo |
| `CHRONOS_WORKLOG` | on | every finished terminal/build is summarized into the project's worklog + Robert's brief |
| `CHRONOS_BRIEF_RECENTLY_MAX` | `12` | lines the brief's "Recently" keeps before the oldest roll off (the ledger keeps all) |
| `CHRONOS_WORKLOG_MODEL` | — | model for the worklog summarizer; unset = the project's review model, else haiku |
| `CHRONOS_WORKLOG_MIN_SESSION_SEC` | `120` | a terminal shorter than this that produced nothing is not a piece of work |
| `CHRONOS_LESSON_PROMOTE_AFTER` | `2` | how many sightings before a reviewer's rule binds everyone |
| `CHRONOS_LESSON_IDLE_TTL_DAYS` | `120` | archive a rule nothing has matched in this long |
| `CHRONOS_LESSON_DEDUPE` | on | near-duplicate rules collapse instead of stacking |
| `CHRONOS_MEMORY_BUDGET_TOKENS` | `4000` | token ceiling for one agent's always-injected memory |
| `CHRONOS_STOW_PASS_HORIZON` | off | `1` also decays by unreinforced stow passes, not by date alone |

Memory maintenance runs in the **dream slot**: `CHRONOS_DREAM_HOURS`, a comma list of local hours
(default `13,22`, after the two work blocks of the day). It does not depend on `CHRONOS_DIGEST_HOUR`:
turning the morning digest off leaves maintenance running. A slot missed while the Mac slept or the
daemon was down runs as soon as the daemon is up again — only the latest missed slot, never a backlog —
and the last slot run is kept in the database, so a restart does not run it twice. `-1` or an empty
value turns the slot off.

At every slot, the **dream pass** (`src/dream-pass.ts`, persona `agents/dreamer/`) runs one job per
workspace that has had activity since its last pass — inbox lines waiting, worklog entries, ended
terminals, new lessons, memory reads. Each job runs on that workspace's own Claude profile and default
model, read-only on code, and writes memory only through `mc dream apply`, where the daemon enforces
every cap: the ★ `memory-index` (3000 chars, lines ≤200), the ★ `memory-hot` page rebuilt from the
last 14 days (1500), and the `memory-<topic>` / `memory-repo-<repo>` branches (6000). It triages the
`session-learnings` inbox a chunk at a time (≤12k chars per round) and empties what it triaged. An
index line nothing used for 30 days moves to its branch, a branch line unused for 90 days is archived;
a `## Pinned` section in the index never ages. Everything removed goes to `memory-archive` (never
injected) with where it came from and why, and every pass can be undone: `mc dream runs`,
`mc dream undo <run>`, or ↶ Undo in the Desk's 🧠 Memory dialog. `mc dream run [--workspace slug]`
dreams now, outside the slots.

Weekly memory hygiene (lesson decay and the persona stow pass) takes the first slot on a day at least
six days after its last run.

A persona's memory file is tiered and decays (the stow pass — MISSION-CONTROL.md §10): entries are
`aging` (stale 30 days after they were last reinforced), `perishable` (7 days) or `pinned` (no clock).
The budget is per agent and an agent may lower its own with `memory_budget:` in its `AGENT.md`
frontmatter. Nothing is ever deleted — what leaves goes to `notes/personal/memory-archive-<agent>.md`,
which is never injected and never counted. Turn `CHRONOS_STOW_PASS_HORIZON` on only if you stow daily:
it adds a second horizon in passes (10 aging / 3 perishable) so entries decay at the rate the fleet
actually runs, rather than against a wall clock a daily pass never reaches.

### Hosts — more than one Mac

A **host** is another Mac that runs agents for this daemon (the **brain**); see [HOSTS.md](./HOSTS.md).
With nothing set, there are no hosts and nothing listens beyond `127.0.0.1:7777`: a single-machine
install is unchanged — the Desk shows no Computers chip, tag or picker until a second Mac joins.
Hosts join, report vitals and capabilities, and are listed and edited on the Desk (⋯ → Computers).
A Desk terminal can be pinned to a connected host ("+ Terminal" picker, `POST /sessions` `host_id`,
`mc session new --host m2`) and runs there end to end (Phase 3).

**Placement (Phase 4).** A terminal that is not pinned goes wherever there is room: every open —
the Desk's "Auto", `mc session new`, Robert, Leads, failover stand-ins, revives — runs one function
(`place()`, `src/hosts/placement.ts`). Work that already lives somewhere stays there (a resume, a
revive, a stand-in, a ticket whose worktree is on one Mac, a `cwd` on the brain), or is refused with
the reason — never moved silently. Otherwise each eligible computer (online, not draining, workspace
allowed by policy and by its veto, the CLI installed, the workspace's profile present, the repo
cloned or `CHRONOS_HOST_AUTO_CLONE=1`, an egress lock only onto a host that runs the proxy itself,
never a workspace whose egress brokers credentials) is judged by the governor on its own vitals
and scored by free capacity; the brain's score has `CHRONOS_BRAIN_RESERVE` taken off, so hosts take
work first. When nobody has room the operator still gets the least-loaded computer and an agent is
refused with every computer's reason. The pick and why are on the session (`placement`), in the log
(`[placement] …`) and on the bus (`session.placed`). `mc heavy` / `mc machine` from an agent on a host
use that host's own pool (`ncpu / 6` of that Mac) and vitals.

**Headless runs (Phase 5).** Jobs place the same way, at dispatch: a build (`ticket:`), a CI fix, a
merge gate, a planner, grader, reviewer, distiller or idea miner — and any job whose `cwd` is a
workspace repo's checkout — goes to the host with the most headroom that can run it (a host that
reports headless support, the CLI, the profile, the repo, `gh` for work that pushes). A ticket's
worktree is created on the host its build is placed on, and everything after it — gates, the review
diff and commit, the mergeability check, the reviewer, the PR, a commit-delivery landing on that
host's checkout, the verifier — runs there through the host (`exec`), with the host enforcing each
timeout. Runs never wait or fail for load: when no host has room, or a run cannot move, it runs on the
brain exactly as before. What always stays on the brain: `intake:` / `prose:` (they read Slack/MCP
through the brain's profile login), `dream:` (no repo; brain state), cloud hand-offs, unscoped jobs,
jobs started in any other brain directory, and a job whose goal names a file only the brain has (a
ticket's attachments, a no-repo ticket's markdown). Each run row carries `host_id`, `cwd` (on that
host) and `placement` (why, when there was a choice). A run on a host survives a brain restart (it is
re-adopted when its host says hello) and a link drop (its output is resent once); a run whose host
restarted is marked `interrupted`, naming the host.

Per workspace, `placement` (`PATCH /api/workspaces/:id {"placement": "brain" | "hosts" | null}`)
keeps that workspace's jobs on the brain (`brain`) or lets them move (`hosts`, the default while
`CHRONOS_PLACEMENT=auto`). A workspace's egress proxy runs on the host next to its agents
(`audit` and `enforce` alike, audit records flow back to the brain's log); a workspace with an
intercepting broker credential stays on the brain.

On the brain:

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_HOST_LISTEN` | off | the dedicated LAN listener, e.g. `0.0.0.0:7779`. TLS with a self-signed brain cert (made on first use with `/usr/bin/openssl`), pinned by hosts at join. Serves `/host` WebSocket upgrades with a host token and a bare 404 for everything else |
| `CHRONOS_HOST_PUBLIC_URL` | — | the `wss://<desk-domain>/host` tunnel URL(s), comma-separated, advertised in join codes. The tunnel door (`/host` on the loopback API) is always there and always needs a host token |
| `CHRONOS_HOSTLINK_DIR` | `<root>/hostlink` | the brain cert and its key (sandbox-denied). Joined hosts and their token **hashes** live in the `hosts` table; a Phase 2 `hosts.json` found here is imported once at boot and left in place |
| `CHRONOS_HOST_REPO_URL` | `repository` in package.json, else `https://github.com/leorfer23/getchronos` | what the git join command clones on a new Mac |
| `CHRONOS_HOST_INSTALL` | `git` | how the join command installs Chronos on a new Mac: `git` (clone + `npm ci` into `$HOME/.chronos-host/app`) or `npm` (`npx -y getchronos@<the brain's version> host join …` — only once the package is published) |
| `CHRONOS_HOST_TRANSCRIPTS` | `<hostlink dir>/transcripts` | where the brain mirrors remote terminals' CLI transcripts (one `<session>.jsonl` each), which Focus and the usage ledger read |
| `CHRONOS_HOST_FAILOVER` | on | a computer offline for longer than the grace below with live Desk terminals on it: each one is reopened on an online computer (the brain first, when it has the repo) — a claude terminal resumes its mirrored conversation, any other gets a brief — and the old one is ended with `end_reason` `host_failover`. When the host comes back its copy is killed, never resumed. One line per host in the Desk chat (`src/host-failover.ts`). `off` = they wait for the host |
| `CHRONOS_HOST_FAILOVER_GRACE_MIN` | `20` | minutes a host must stay offline before its terminals move (counted from the brain's boot and last wake too, so a restart or a closed lid never moves work that simply has not reconnected yet). Sent to every host in its welcome: a host freezes its own work a little before it passes (HOSTS.md → The fence), so the original and its stand-in never run together |
| `CHRONOS_PLACEMENT` | `auto` | the kill switch, for terminals AND headless runs. `auto`: sticky, then pinned, else most headroom. `pinned`: Phase 3 — only a pinned or sticky terminal leaves the brain, and no new run does. `local`: every new terminal and run starts on the brain and a pin to another computer is refused (409); work that already lives on a host (a terminal, a ticket worktree, a resumed transcript) still goes back there |
| `CHRONOS_BRAIN_RESERVE` | `25` | headroom points (0–100 scale: half CPU against `CHRONOS_MAX_LOAD_PER_CORE`, half free RAM, minus 25/50 for memory pressure warning/critical) taken off the brain's score before computers are compared, so the brain — which also runs the daemon, the Desk and Robert — takes overflow, not first pick. `0` = the brain competes as an equal |

Adding a host: Desk → ⋯ → **Computers** → **+ Add**, or with the admin token
`POST /api/hosts/join-codes {name?}`. It returns a single-use code (15 minutes) and the command to
paste on the new Mac — `commands.lan` when the listener is up, `commands.tunnel` when
`CHRONOS_HOST_PUBLIC_URL` is set, `command` the best of the two:

```bash
node -e '<fails unless node is 22–26>' && D="$HOME/.chronos-host/app" \
  && { [ -d "$D/.git" ] && git -C "$D" fetch -q origin main && git -C "$D" reset -q --hard FETCH_HEAD || git clone -q <CHRONOS_HOST_REPO_URL> "$D"; } \
  && cd "$D" && npm ci --no-audit --no-fund && npm run host -- join <url> <code>
# CHRONOS_HOST_INSTALL=npm:
node -e '…' && npx -y getchronos@<version> host join <url> <code>
```

`npm run host` (and `npx getchronos host`) enters through `bin/getchronos.mjs`, which runs a
dependency-free preflight — node range, a finished `npm ci`, a git that can fetch over https — and
prints one pasteable fix per failure before loading `src/hostd` through tsx (or `dist/` in the npm
package); there is no build step for a clone. `GET /api/hosts` lists every
computer (never a token hash): link, vitals history, admission, live terminals, and a checklist per
workspace (allowed?, profile logged in?, repos cloned?). `PATCH /api/hosts/:id`
`{name?, policy?: {deny: [workspace id or slug]}, status?: "draining"|"online"|"disabled", reserve?}`
edits one; `DELETE /api/hosts/:id` revokes it (status `disabled`, token hash forgotten, link dropped —
re-joining is the only way back). `GET /api/hosts/links` is the raw link list.

Updates (HOSTS.md → Updating a host): each computer in `GET /api/hosts` carries `version`, `commit`,
`install` (`git` | `npm` | `dev`, null for a host older than self-update) and `update` —
`{available, supported, target: {version, commit}, manual, status}`. `POST /api/hosts/:id/update`
asks one connected host to update to what the brain runs (its version + `git rev-parse HEAD`);
`POST /api/hosts/update-all` asks every connected one that is behind (`{started, skipped}`). The host
builds the new version beside the running one and only swaps and restarts after it installed and
passed its own preflight; its terminals come back `--resume` on the same host.

On the host — `join` writes these into `~/.chronos-host/.secrets` (mode 600) and installs
`~/Library/LaunchAgents/sh.chronos.host.plist`, which runs `bin/getchronos.mjs host run` under the node
that installed it (by Homebrew's `opt/<formula>` path when that is the same binary, so `brew cleanup`
cannot delete it from under launchd). `host doctor` prints the setup checklist, `host status` the live
link and installed version, `host update` updates by hand, `host uninstall [--purge]` removes the
LaunchAgent (and with `--purge` the whole `~/.chronos-host`). From a clone: `npm run host -- <cmd>`;
from npm: `npx getchronos host <cmd>`.

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_HOST_BRAINS` | written by join | brain URLs, tried in order. LAN names and IPs (`192.168.…`, `*.local`, `*.lan`) are **pinned** to the brain cert; public names get normal CA checks (the tunnel). Plain `ws://` is refused except to loopback |
| `CHRONOS_HOST_ID` / `CHRONOS_HOST_TOKEN` | written by join | this host's credential. The token is never printed or logged |
| `CHRONOS_HOST_CERT_FP` | written by join | the pinned brain cert's SHA-256 |
| `CHRONOS_HOST_DENY` | — | local veto: workspace slugs (or ids) this Mac refuses, whatever the brain says — checked before anything is forked. The brain's own deny list for this host (its `policy` frame) is applied too, and can only add refusals |
| `CHRONOS_HOST_AUTO_CLONE` | `0` | `1` = a terminal for a repo this Mac has no checkout of clones it into the first `CHRONOS_HOST_ROOTS` entry; otherwise the spawn is refused with the remote named |
| `CHRONOS_HOST_FENCE` | `on` | `off` = never freeze this Mac's terminals and runs when the brain has been unreachable for (almost) its failover grace, or refuses this host. On by default: it is what keeps a moved terminal and its stand-in from both working (HOSTS.md → The fence) |
| `CHRONOS_HOST_AWAKE` | `on` | hold `caffeinate -i` while this Mac has unfrozen work, so it does not idle-sleep and look gone to the brain. `off` = never |
| `CHRONOS_HOST_AWAKE_ON_BATTERY` | `on` | keep holding it on battery (`off` = release on battery, like the brain) … |
| `CHRONOS_HOST_AWAKE_MIN_BATTERY` | `20` | … down to this charge (%) |
| `CHRONOS_HOST_ROOTS` | `~/Documents/GitHub` | where to look for checkouts (comma- or colon-separated): each root, its children, and one grouping level below (`<root>/<client>/<repo>`) |
| `CHRONOS_HOST_MC_PORT` | `7777`, then `7787`–`7796` | the loopback `mc` forwarder agents' `MC_API` points at. Unset, it takes 7777 or — when that is taken, e.g. by a Chronos daemon on the same Mac — the first free port of 7787–7796; set it to pin one. The menu bar item (HOSTS.md → Menu bar) reads this one key from `.secrets` to find the host, and probes the same list otherwise |
| `CHRONOS_HOST_HOME` | `~/.chronos-host` | the host's state dir (`.secrets`, logs) and its code (`app/`: the clone, or npm's install of `getchronos`; `app.prev/` is the version before the last update) |
| `CHRONOS_HOST_PACKAGE_SPEC` | `getchronos@<version>` | what an npm-installed host installs on join and update — a mirror, or a local `.tgz` to test a package before it is published |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | — | Cloudflare Access service token, sent only to tunnel (CA-verified) URLs, never to a LAN IP |

### Shared headless browser — `mc browser`

One headless browser per machine (brain and each host), started on the first `mc browser` lease and
stopped `CHRONOS_BROWSER_IDLE_MS` (10 min) after the last; agents get a fresh browser context each,
never their own Chrome ([RESOURCES.md → Shared headless browser pool](./RESOURCES.md)). It uses the
newest `chrome-headless-shell` in `~/.cache/puppeteer`, else Chrome for Testing — never
`/Applications/Google Chrome.app`. Nothing is downloaded at runtime; install it once with
`npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer` (or set
`CHRONOS_BROWSER_AUTO_INSTALL=1`). Caps: `CHRONOS_BROWSER_MAX_CONTEXTS` per machine (1 per 2 GB of RAM,
at most 8) and `CHRONOS_BROWSER_MAX_PER_WS`, a workspace's fair share (half of it) — past it a workspace
is granted only while no other workspace waits. A host reads the same knobs from its own
`~/.chronos-host/.secrets`.

### Retention

| Variable | Default | Meaning |
|---|---|---|
| `CHRONOS_RUN_EVENTS_RETAIN` | `300000` | transcript events kept per run |
| `CHRONOS_ACTIVITY_RETAIN` | `20000` | bus events kept |
| `CHRONOS_BACKUP_RETAIN` | `14` | nightly database backups |
| `CHRONOS_HOURLY_BACKUP_RETAIN` | `24` | hourly database backups |
| `CHRONOS_BACKUP_KEEP` | `5` | `predeploy-*.db` copies |
| `CHRONOS_BACKUP_CAP_GB` | `30` | ceiling for all of `backups/`: oldest backup first across tiers, the newest of each tier always kept |
| `CHRONOS_DISK_HYGIENE` | on (`0`/`off` = off) | daily sweep: orphaned/finished worktrees → `<worktree root>/.trash/<date>/`, purged later; backups held to the ceiling |
| `CHRONOS_DISK_HYGIENE_EVERY_HOURS` | `24` | how often that sweep runs |
| `CHRONOS_WORKTREE_QUIET_DAYS` | `3` | a worktree folder changed more recently than this is never moved |
| `CHRONOS_WORKTREE_PURGE_DAYS` | `7` | days a moved worktree waits in `.trash` before it is deleted |
| `CHRONOS_LOG_ROTATE_MAX_MB` / `_RETAIN` | `20` / `3` | rotate past N MB, keep N gzipped |

---

## Full variable list

Every `CHRONOS_*` the code reads, with its default and where it is read. `—` means there is no
literal default: the value is either optional, computed, or a feature switch that is off when unset.

| Variable | Default | Read in |
|---|---|---|
| `CHRONOS_ACTIVITY_RETAIN` | `20000` | `src/config.ts` |
| `CHRONOS_ADMIN` | — | `scripts/mc` |
| `CHRONOS_ADMIN_TOKEN` | — | `scripts/mc` |
| `CHRONOS_AGENT_BACKEND` | `"claude-code"` | `src/config.ts` |
| `CHRONOS_AGENT_BUDGET` | `0.5` | `src/config.ts` |
| `CHRONOS_AGENT_FALLBACK_BACKEND` | `"grok"` | `src/config.ts` |
| `CHRONOS_AGENT_FALLBACK_MODEL` | `"grok-4.5"` | `src/config.ts` |
| `CHRONOS_AGENT_MODEL` | `"opus"` | `src/config.ts` |
| `CHRONOS_AGENT_NICE` | `10` | `src/config.ts` |
| `CHRONOS_AGENT_MODEL_FALLBACK` | `"opus"` | `src/config.ts` |
| `CHRONOS_AGENT_PROFILE` | `"claude"` | `src/config.ts` |
| `CHRONOS_AGENT_TIMEOUT` | `180` | `src/config.ts` |
| `CHRONOS_ASK_REMIND_HOURS` | `2` | `src/config.ts` |
| `CHRONOS_ASK_ROBERT` | — | `src/ask-robert.ts` |
| `CHRONOS_ASK_TRIAGE_MIN` | `3` | `src/ask-robert.ts` |
| `CHRONOS_BRAIN_RESERVE` | `25` | `src/config.ts` |
| `CHRONOS_ATTACHMENTS` | `inRepo` | `src/repo-root.ts` |
| `CHRONOS_AUTOPLAN_MIN` | `5` | `src/config.ts` |
| `CHRONOS_AUTO_CI_FIX` | — | `src/config.ts` |
| `CHRONOS_AUTO_MEMORY` | `"1"` | `src/config.ts` |
| `CHRONOS_AUTO_MERGE` | — | `src/config.ts` |
| `CHRONOS_BACKUP_CAP_GB` | `30` | `src/config.ts` |
| `CHRONOS_BACKUP_KEEP` | `5` | `scripts/predeploy-backup.mjs`, `src/config.ts` |
| `CHRONOS_BACKUP_RETAIN` | `14` | `src/config.ts` |
| `CHRONOS_BRIEF_RECENTLY_MAX` | `12` | `src/config.ts` |
| `CHRONOS_BROKER_FILE` | — | `src/broker.ts` |
| `CHRONOS_BROWSER` | `on` (`off` = no `mc browser` leases on this machine) | `src/resources/browser-engine.ts` |
| `CHRONOS_BROWSER_AUTO_INSTALL` | off (`1` = install chrome-headless-shell once when none is found) | `src/resources/browser-engine.ts` |
| `CHRONOS_BROWSER_DATA_DIR` | `<state>/.browser-pool` | `src/resources/browser-pool.ts` |
| `CHRONOS_BROWSER_IDLE_MS` | `600000` | `src/resources/browser-engine.ts` |
| `CHRONOS_BROWSER_MAX_CONTEXTS` | 1 per 2 GB RAM, 1..8 | `src/resources/browser-engine.ts` |
| `CHRONOS_BROWSER_MAX_PER_WS` | `ceil(max contexts / 2)` | `src/resources/browser-engine.ts` |
| `CHRONOS_BROWSER_PATH` | — (discovered; never `/Applications/Google Chrome.app`) | `src/resources/browser-engine.ts` |
| `CHRONOS_BUILD_CONCURRENCY` | `1` | `src/config.ts` |
| `CHRONOS_BURN_ALERT_RUNS` | `60` | `src/config.ts` |
| `CHRONOS_BURN_ALERT_USD` | `40` | `src/config.ts` |
| `CHRONOS_BURN_HALT_RUNS` | `100` | `src/config.ts` |
| `CHRONOS_BURN_HALT_USD` | `60` | `src/config.ts` |
| `CHRONOS_BURN_SAMPLE_MIN` | `2` | `src/config.ts` |
| `CHRONOS_CAL_IGNORE_CALS` | — | `src/config.ts` |
| `CHRONOS_CAL_IGNORE_TITLES` | — | `src/config.ts` |
| `CHRONOS_CI_FIX_MAX` | `2` | `src/config.ts` |
| `CHRONOS_CI_POLL_SEC` | `25` | `src/config.ts` |
| `CHRONOS_CLAUDE_BIN` | `"claude"` | `src/config.ts` |
| `CHRONOS_CLAUDE_SHARED_EXTRA` | — | `src/config.ts` |
| `CHRONOS_CLIPBOARD` | — | `src/clipboard.ts` |
| `CHRONOS_CLIPBOARD_MAX` | `100_000` | `src/clipboard.ts` |
| `CHRONOS_CODEX_BIN` | `"codex"` | `src/config.ts` |
| `CHRONOS_COMPANY_HOPS_MAX` | `3` | `src/config.ts` |
| `CHRONOS_COMPANY_ITEMS_PER_SEAT_DAY` | `30` | `src/config.ts` |
| `CHRONOS_COMPANY_OPEN_PER_TARGET` | `50` | `src/config.ts` |
| `CHRONOS_COMPANY_REOPENS_MAX` | `2` | `src/config.ts` |
| `CHRONOS_CONNECTOR_SYNC_MIN` | `30` | `src/config.ts` |
| `CHRONOS_CONNECTOR_SYNC_RETAIN` | `2000` | `src/config.ts` |
| `CHRONOS_CRON_CATCHUP_HOURS` | `24` | `src/config.ts` |
| `CHRONOS_CRITIC_DIR` | `~/.mc/critic` (one subdir per workspace, denied to every other workspace) | `src/repo-root.ts` |
| `CHRONOS_CURSOR_BIN` | `"cursor-agent"` | `src/config.ts` |
| `CHRONOS_DAILY_BUDGET` | `0` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT` | `"1"` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT_CRON` | `"*/30 * * * *"` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT_DIGEST_SKIP` | `"1"` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT_END` | `"20:00"` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT_GATE_MODEL` | `"haiku"` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT_RECENT_MIN` | `12` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT_START` | `"09:00"` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT_TG` | `"1"` | `src/config.ts` |
| `CHRONOS_DAY_HEARTBEAT_TZ` | `""` | `src/config.ts` |
| `CHRONOS_DB` | `path.join` | `scripts/predeploy-backup.mjs` |
| `CHRONOS_DEFAULT_MODEL` | `"sonnet"` | `src/config.ts` |
| `CHRONOS_DEFAULT_PROFILE` | `"claude"` | `src/config.ts` |
| `CHRONOS_DELIVERY_POLL_MIN` | `15` | `src/config.ts` |
| `CHRONOS_DESKTOP_NOTIFY` | — | `src/config.ts` |
| `CHRONOS_DIGEST_HOUR` | `8` | `src/config.ts` |
| `CHRONOS_DISK_HYGIENE` | on | `src/config.ts` |
| `CHRONOS_DISK_HYGIENE_EVERY_HOURS` | `24` | `src/config.ts` |
| `CHRONOS_DREAM_HOURS` | `"13,22"` | `src/config.ts` |
| `CHRONOS_DRIFT_CHECK_MIN` | `30` | `src/config.ts` |
| `CHRONOS_EGRESS_BASE_ALLOW` | — | `src/config.ts` |
| `CHRONOS_EGRESS_CA_DIR` | — | `src/egress-ca.ts` |
| `CHRONOS_EGRESS_LOG_CAP` | `5000` | `src/config.ts` |
| `CHRONOS_EGRESS_SYSTEM_ROOTS` | — | `src/egress-ca.test.ts` |
| `CHRONOS_FAKE_ARGV` | — | `src/telegram/fake-claude.mjs` |
| `CHRONOS_FAKE_FAIL_ONCE` | — | `src/telegram/fake-claude.mjs` |
| `CHRONOS_GATE_TIMEOUT_SEC` | `900` | `src/config.ts` |
| `CHRONOS_GRADER_BACKEND` | `"claude-code"` | `src/config.ts` |
| `CHRONOS_GRADER_MODEL` | `"sonnet"` | `src/config.ts` |
| `CHRONOS_GROK_BIN` | `path.join` | `src/config.ts` |
| `CHRONOS_GWS_BIN` | `"gws"` | `src/config.ts` |
| `CHRONOS_HEARTBEAT_MIN` | `5` | `src/config.ts` |
| `CHRONOS_HEAVY_SLOTS` | `max(1, ncpu / 6)` (the brain's pool; each host's is `ncpu / 6` of that host) | `src/config.ts` |
| `CHRONOS_HEARTBEAT_URL` | `""` | `src/config.ts` |
| `CHRONOS_HOLD_AGED_HOURS` | `72` | `src/config.ts` |
| `CHRONOS_HOME` | — | `src/agent-memory.test.ts` |
| `CHRONOS_HOSTLINK_DIR` | `inRepo("hostlink")` | `src/hostlink/join.ts` |
| `CHRONOS_HOST_BRAINS` | — | `src/hostd/index.ts` |
| `CHRONOS_HOST_CERT_FP` | — | `src/hostd/index.ts` |
| `CHRONOS_HOST_AUTO_CLONE` | `0` | `src/hostd/index.ts` |
| `CHRONOS_HOST_DENY` | — | `src/hostd/inventory.ts` |
| `CHRONOS_HOST_AWAKE` | `"on"` | `src/hostd/index.ts` |
| `CHRONOS_HOST_AWAKE_MIN_BATTERY` | `20` | `src/hostd/index.ts` |
| `CHRONOS_HOST_AWAKE_ON_BATTERY` | `"on"` | `src/hostd/index.ts` |
| `CHRONOS_HOST_FAILOVER` | `"on"` | `src/config.ts` |
| `CHRONOS_HOST_FAILOVER_GRACE_MIN` | `20` | `src/config.ts` |
| `CHRONOS_HOST_FENCE` | `"on"` | `src/hostd/index.ts` |
| `CHRONOS_HOST_HOME` | `~/.chronos-host` | `src/hostd/env.ts` |
| `CHRONOS_HOST_ID` | — | `src/hostd/index.ts` |
| `CHRONOS_HOST_LISTEN` | — | `src/config.ts` |
| `CHRONOS_HOST_MC_PORT` | `7777` (fallback 7787–7796) | `src/hostd/index.ts` |
| `CHRONOS_HOST_PUBLIC_URL` | — | `src/hostlink/brain-link.ts` |
| `CHRONOS_HOST_REPO_URL` | package.json `repository` | `src/hostlink/brain-link.ts` |
| `CHRONOS_HOST_ROOTS` | `"~/Documents/GitHub"` | `src/hostd/inventory.ts` |
| `CHRONOS_HOST_TOKEN` | — | `src/hostd/index.ts` |
| `CHRONOS_HOST_TRANSCRIPTS` | `<hostlink>/transcripts` | `src/hosts/transcript-mirror.ts` |
| `CHRONOS_HOURLY_BACKUP_RETAIN` | `24` | `src/config.ts` |
| `CHRONOS_ICAL_BIN` | `"/opt/homebrew/bin/ical"` | `src/config.ts` |
| `CHRONOS_IDEA_EXPIRED_COOLDOWN_DAYS` | `30` | `src/config.ts` |
| `CHRONOS_INTAKE_MODEL` | `"sonnet"` | `src/config.ts` |
| `CHRONOS_LAUNCHD_LABEL` | `"sh.chronos.daemon"` | `src/config.ts` |
| `CHRONOS_LESSON_DEDUPE` | `0.55` | `src/config.ts` |
| `CHRONOS_LESSON_IDLE_TTL_DAYS` | `120` | `src/config.ts` |
| `CHRONOS_LESSON_PROMOTE_AFTER` | `2` | `src/config.ts` |
| `CHRONOS_LEAD_ASK_FALLBACK_MIN` | `10` | `src/config.ts` |
| `CHRONOS_LEAD_DIGEST_DEBOUNCE_SEC` | `5` | `src/config.ts` |
| `CHRONOS_LEAD_DIGEST_MAX_WAIT_SEC` | `20` | `src/config.ts` |
| `CHRONOS_LEAD_DRIVE_GRACE_SEC` | `15` | `src/config.ts` |
| `CHRONOS_LEAD_DRIVE_PER_LEAD_HOUR` | `120` | `src/config.ts` |
| `CHRONOS_LEAD_DRIVE_PER_WORKER_HOUR` | `20` | `src/config.ts` |
| `CHRONOS_LADDER` | `warn` (`off` · `warn` · `slow` · `on`; the Desk's global setting `resources.ladder` overrides it live — RESOURCES.md → PR 2) | `src/resources/ladder.ts` |
| `CHRONOS_LADDER_HEAVY` | — (extra regex over the executable name: build tools the pause rung may stop) | `src/resources/ladder.ts` |
| `CHRONOS_LADDER_MAX_ACTIONS` | `3` (subtrees reniced per workspace, and SIGCONTs, per tick) | `src/resources/ladder.ts` |
| `CHRONOS_LADDER_NICE` | `20` | `src/resources/ladder.ts` |
| `CHRONOS_LADDER_RESERVE_MB` | `3072` (RAM kept for the OS, daemon and Desk: max of this and `_RESERVE_PCT`) | `src/resources/ladder.ts` |
| `CHRONOS_LADDER_RESERVE_PCT` | `20` | `src/resources/ladder.ts` |
| `CHRONOS_LADDER_SLOW_AFTER_MS` | `120000` | `src/resources/ladder.ts` |
| `CHRONOS_LADDER_STATE` | `<CHRONOS_DB>.ladder-paused.json` (none for `:memory:`) | `src/config.ts` |
| `CHRONOS_LADDER_WARN_EVERY_MS` | `600000` (min 60000) | `src/resources/ladder.ts` |
| `CHRONOS_LESSON_PROPOSED_TTL_DAYS` | `60` | `src/config.ts` |
| `CHRONOS_LOG_DIR` | `path.join` | `scripts/install-launchd.mjs`, `scripts/brainbar.mjs` (the brain menu bar item's plist) |
| `CHRONOS_LOG_ROTATE_MAX_MB` | `20` | `src/config.ts` |
| `CHRONOS_LOG_ROTATE_RETAIN` | `3` | `src/config.ts` |
| `CHRONOS_MAIL_SWEEP` | `"0"` | `src/config.ts` |
| `CHRONOS_MACHINE_GOVERNOR` | on | `src/config.ts` |
| `CHRONOS_MAIL_SWEEP_MIN` | `60` | `src/config.ts` |
| `CHRONOS_MAX_CONCURRENT` | `0` | `src/config.ts` |
| `CHRONOS_MAX_LOAD_PER_CORE` | `2.5` | `src/config.ts` |
| `CHRONOS_MAX_WS_SESSIONS` | `6` | `src/config.ts` |
| `CHRONOS_MAX_SWAP_USED_PCT` | `90` | `src/config.ts` |
| `CHRONOS_MEMORY_BUDGET_TOKENS` | `4000` | `src/config.ts` |
| `CHRONOS_MERGE_GATE_MAX_FIXES` | `2` | `src/config.ts` |
| `CHRONOS_MERGE_GATE_MODEL` | `"sonnet"` | `src/config.ts` |
| `CHRONOS_MONITOR_MIN` | `5` | `src/config.ts` |
| `CHRONOS_NOTIFY_ALL` | — | `src/telegram/api.ts` |
| `CHRONOS_OPENCODE_BIN` | `"opencode"` | `src/config.ts` |
| `CHRONOS_OPENSSL` | `"/usr/bin/openssl"` | `src/hostlink/join.ts` |
| `CHRONOS_OUTBOX_MODEL` | `"sonnet"` | `src/draft-sender.ts` |
| `CHRONOS_OUTBOX_TIMEOUT_SEC` | `180` | `src/draft-sender.ts` |
| `CHRONOS_PANEL_MIN_DIFFICULTY` | `4` | `src/config.ts` |
| `CHRONOS_PERSONAL_HEARTBEAT` | `"0"` | `src/config.ts` |
| `CHRONOS_PERSONAL_HEARTBEAT_CRON` | `"*/5 * * * *"` | `src/config.ts` |
| `CHRONOS_PERSONAL_HEARTBEAT_END` | `"22:00"` | `src/config.ts` |
| `CHRONOS_PERSONAL_HEARTBEAT_START` | `"08:30"` | `src/config.ts` |
| `CHRONOS_PLACEMENT` | `"auto"` | `src/config.ts` |
| `CHRONOS_PLAN_CONCURRENCY` | `1` | `src/config.ts` |
| `CHRONOS_PLAN_COOLDOWN_MIN` | `120` | `src/config.ts` |
| `CHRONOS_PORT` | `"7777"` | `scripts/install-launchd.mjs`, `scripts/brainbar.mjs` (the brain menu bar item's plist) |
| `CHRONOS_PROFILES` | `""` | `src/config.ts` |
| `CHRONOS_PROTECTED_DIRS` | — | `src/config.ts` |
| `CHRONOS_PROTECTED_DIRS_EXTRA` | — | `src/config.ts` |
| `CHRONOS_PROTECTED_SECRETS` | — | `src/config.ts` |
| `CHRONOS_PROTECTED_SECRETS_EXTRA` | — | `src/config.ts` |
| `CHRONOS_PUSH` | — | `src/config.ts` |
| `CHRONOS_PUSH_SUBJECT` | `"mailto:chronos@localhost"` | `src/push.ts` |
| `CHRONOS_PUSH_SUBS_FILE` | `path.join` | `src/push.ts` |
| `CHRONOS_QUOTA_DECISIONS` | `20` | `src/config.ts` |
| `CHRONOS_QUOTA_FLOOR` | — | `src/config.ts` |
| `CHRONOS_QUOTA_GATE` | `"warn"` | `src/config.ts` |
| `CHRONOS_QUOTA_HORIZON_SEC` | `1800` | `src/config.ts` |
| `CHRONOS_QUOTA_TOKENS_5H` | `0` | `src/config.ts` |
| `CHRONOS_REAPER` | `on` (`dry` = log only, `off` = no ledger; RESOURCES.md) | `src/resources/reaper.ts` |
| `CHRONOS_REAPER_KEEP` | — (extra keep-list regex over argv) | `src/resources/reaper.ts` |
| `CHRONOS_REAPER_KILL_GRACE_MS` | `10000` | `src/resources/reaper.ts` |
| `CHRONOS_REAPER_MAX_SIGNALS` | `20` | `src/resources/reaper.ts` |
| `CHRONOS_REAPER_ORPHAN_FAMILY` | browsers + workerd regex | `src/resources/reaper.ts` |
| `CHRONOS_REAPER_ORPHAN_GRACE_MS` | `120000` | `src/resources/reaper.ts` |
| `CHRONOS_REAPER_PROTECT` | — | `src/resources/reaper.ts` |
| `CHRONOS_REAPER_TICK_MS` | `10000` | `src/resources/reaper.ts` |
| `CHRONOS_RECOVER_MAX_ASK` | `3` | `src/config.ts` |
| `CHRONOS_RECOVER_SWEEP_MIN` | `30` | `src/config.ts` |
| `CHRONOS_RECOVER_WINDOW_HRS` | `24` | `src/config.ts` |
| `CHRONOS_RELAY_TOKEN` | `""` | `src/config.ts` |
| `CHRONOS_RELAY_URL` | `""` | `src/config.ts` |
| `CHRONOS_REMINDER_LEAD` | `10` | `src/config.ts` |
| `CHRONOS_REPO_SCAN_MIN` | `1440` | `src/config.ts` |
| `CHRONOS_RESUME_RL_MAX_HOURS` | `6` | `src/config.ts` |
| `CHRONOS_RETENTION_SWEEP_MIN` | `60` | `src/config.ts` |
| `CHRONOS_REVIEW_CONCURRENCY` | `2` | `src/config.ts` |
| `CHRONOS_REVIEW_MAX_ITER` | `3` | `src/config.ts` |
| `CHRONOS_REVIEW_MAX_REWORKS` | `1` | `src/config.ts` |
| `CHRONOS_REVIEW_PANEL_QUORUM` | `2` | `src/config.ts` |
| `CHRONOS_ROBERT_WAKE` | — | `src/config.ts` |
| `CHRONOS_ROUTE_MODELS` | `"1=haiku,2=haiku,3=sonnet,4=opus,5=opus,trivial=haiku,easy=sonnet,medium=opus,hard=opus"` | `src/config.ts` |
| `CHRONOS_RUNS_PER_JOB_HOUR` | `12` | `src/config.ts` |
| `CHRONOS_RUN_EVENTS_RETAIN` | `300000` | `src/config.ts` |
| `CHRONOS_SANDBOX_DEFAULT` | `"guard"` | `src/config.ts` |
| `CHRONOS_SELF_DEPLOY` | `"1"` | `src/config.ts` |
| `CHRONOS_SELF_DEPLOY_MAX_ATTEMPTS` | `3` | `src/config.ts` |
| `CHRONOS_SELF_DEPLOY_POLL_SEC` | `60` | `src/config.ts` |
| `CHRONOS_SELF_DEPLOY_RETRY_MIN` | `30` | `src/config.ts` |
| `CHRONOS_SELF_DEPLOY_TEST_MIN` | `20` | `src/config.ts` |
| `CHRONOS_SELF_DEPLOY_WAIT_MIN` | `90` | `src/config.ts` |
| `CHRONOS_SLACK_TRIAGE_CRON` | `"*/30 9-20 * * 1-5"` | `src/config.ts` |
| `CHRONOS_SLACK_WATCH_CRON` | `"*/3 9-20 * * 1-5"` | `src/config.ts` |
| `CHRONOS_SLACK_TRIAGE_MODEL` | `"haiku"` | `src/config.ts` |
| `CHRONOS_SLACK_TRIAGE_TZ` | `LOCAL_TZ` | `src/config.ts` |
| `CHRONOS_STALL_MINUTES` | `15` | `src/config.ts` |
| `CHRONOS_STALL_TICKET_HRS` | `24` | `src/config.ts` |
| `CHRONOS_STANDUP` | `"1"` | `src/config.ts` |
| `CHRONOS_STANDUP_CRON` | `"0 10 * * *"` | `src/config.ts` |
| `CHRONOS_STANDUP_TZ` | `LOCAL_TZ` | `src/config.ts` |
| `CHRONOS_STOW_PASS_HORIZON` | — | `src/config.ts` |
| `CHRONOS_STANDUP_WORKSPACES` | `""` | `src/config.ts` |
| `CHRONOS_TERMINAL_PROMPTS` | — | `src/config.ts` |
| `CHRONOS_ROBERT_DRIVE` | — | `src/config.ts` |
| `CHRONOS_ROBERT_DRIVE_GRACE_SEC` | `90` | `src/config.ts` |
| `CHRONOS_ROBERT_DRIVE_PER_TERMINAL_HOUR` | `4` | `src/config.ts` |
| `CHRONOS_ROBERT_DRIVE_PER_HOUR` | `30` | `src/config.ts` |
| `CHRONOS_ROBERT_DRIVE_MAX_AGE_H` | `12` | `src/config.ts` |
| `CHRONOS_TERMINAL_PROMPT_CONFIRM_SEC` | `90` | `src/config.ts` |
| `CHRONOS_TERMINAL_PROMPT_DEADLINE_MIN` | `8` | `src/config.ts` |
| `CHRONOS_TERMINAL_FAILOVER` | `"on"` | `src/config.ts` |
| `CHRONOS_TERMINAL_FALLBACK_BACKENDS` | `"grok,cursor"` | `src/config.ts` |
| `CHRONOS_TERMINAL_FAILOVER_MAX` | `3` | `src/config.ts` |
| `CHRONOS_TERMINAL_FAILOVER_TYPING_SEC` | `20` | `src/config.ts` |
| `CHRONOS_STUCK_RUN_HRS` | `2` | `src/config.ts` |
| `CHRONOS_STUCK_SESSION_HRS` | `8` | `src/config.ts` |
| `CHRONOS_STYLE_LEARN` | on (`0` = the house style page is rewritten only by `mc style learn`) | `src/house-style.ts` |
| `CHRONOS_STYLE_MODEL` | `CHRONOS_PROSE_MODEL` (`opus`) | `src/house-style.ts` |
| `CHRONOS_TERM_INPUT_MAX` | `12` | `src/terminal.ts` |
| `CHRONOS_TERM_QUIET_MS` | `6000` | `src/terminal.ts` |
| `CHRONOS_TERM_SCROLLBACK` | `500` | `src/term-screen.ts` |
| `CHRONOS_TEST` | — | `src/broker.ts` |
| `CHRONOS_TEST_LEAK` | — | `src/calendar.test.ts` |
| `CHRONOS_TEST_SECRET` | — | `src/agent-defs.test.ts` |
| `CHRONOS_THREAD_ALIASES` | — | `src/config.ts` |
| `CHRONOS_THREAD_STICKY_MIN` | `90` | `src/config.ts` |
| `CHRONOS_THREAD_ROUTER_MODEL` | `haiku` | `src/config.ts` |
| `CHRONOS_THREAD_ROUTER_TIMEOUT_MS` | `15000` | `src/config.ts` |
| `CHRONOS_THREAD_ROUTER_API_KEY` | — | `src/config.ts` |
| `CHRONOS_TALKER` | — | `src/settings.ts` |
| `CHRONOS_TALKER_ENGINE` | `cli` | `src/settings.ts` |
| `CHRONOS_TALKER_CLI_MODEL` | `haiku` | `src/settings.ts` |
| `CHRONOS_TALKER_API_MODEL` | `claude-haiku-5-5` | `src/settings.ts` |
| `CHRONOS_TALKER_PROVIDER` | `auto` | `src/settings.ts` |
| `CHRONOS_TALKER_PERSONA_FILE` | `local/talker-persona.md` | `src/settings.ts` |
| `CHRONOS_TALKER_API_KEY` | — | `src/talker.ts` |
| `CHRONOS_WHISPER_MODEL` | — | `scripts/install-launchd.mjs` |
| `CHRONOS_TG_CHAT_ID` | `""` | `src/config.ts` |
| `CHRONOS_TG_PROPOSAL_CAP` | `40` | `src/config.ts` |
| `CHRONOS_TG_PROPOSAL_TTL_MS` | `24` | `src/config.ts` |
| `CHRONOS_TG_TOKEN` | `""` | `src/config.ts` |
| `CHRONOS_TIMEOUT` | `3600` | `src/config.ts` |
| `CHRONOS_TOKENLESS` | `"deny"` (unknown values deny too) | `src/config.ts`, `src/authz.ts` |
| `CHRONOS_TRANSCRIBE_MODEL` | — | `src/transcribe.ts` |
| `CHRONOS_TRANSCRIBE_URL` | — | `src/telegram.test.ts` |
| `CHRONOS_TRANSCRIBE_FINAL_URL` | `http://127.0.0.1:7781/inference`; `off` = no second engine | `src/transcribe.ts` |
| `CHRONOS_TRANSCRIBE_FINAL_AUDIO_CTX` | `768`; `0` = full window | `src/transcribe.ts` |
| `CHRONOS_TRANSCRIBE_CLOUD_MODEL` | `scribe_v2` | `src/transcribe-cloud.ts` |
| `CHRONOS_TRANSCRIBE_CLOUD_TIMEOUT_MS` | `2500` | `src/transcribe-cloud.ts` |
| `CHRONOS_TRANSCRIBE_CLOUD_ZERO_RETENTION` | — | `src/transcribe-cloud.ts` |
| `CHRONOS_VOICE_FINAL_ENGINE` | `accurate` | `src/settings.ts` |
| `CHRONOS_VOICE_VOCAB` | — | `src/settings.ts` |
| `CHRONOS_VOICE_CLIPS` | `~/.mc/voice-clips` | `src/voice-clips.ts` |
| `CHRONOS_WHISPER_FINAL_MODEL` | — | `scripts/install-launchd.mjs` |
| `CHRONOS_WHISPER_FINAL_PORT` | `7781` | `scripts/install-launchd.mjs`, `src/voice-setup.ts` |
| `CHRONOS_WHISPER_PORT` | `7778` | `scripts/install-launchd.mjs`, `src/voice-setup.ts` |
| `CHRONOS_TTS_URL` | `"http://127.0.0.1:7779"` (Kokoro, `scripts/tts-server.py`); `off` = `say` only | `src/speak.ts` |
| `CHRONOS_VAPID_FILE` | `path.join` | `src/push.ts` |
| `CHRONOS_VERIFIER_CRITIC` | on (`0` = the visual critic is off by default; per workspace in ⚙ Settings → Safety) | `src/visual-critic.ts` |
| `CHRONOS_VERIFY_MODE` | `"enforce"` | `src/config.ts` |
| `CHRONOS_VOICE_EN` | best installed male voice, else `"Zoe (Premium)"` | `src/speak.ts` |
| `CHRONOS_VOICE_ES` | best installed male voice, else `"Marisol (Premium)"` | `src/speak.ts` |
| `CHRONOS_VOICE_MODEL` | `"opus"` | `src/config.ts` |
| `CHRONOS_VOICE_RATE` | — (say default) | `src/speak.ts` |
| `CHRONOS_WORKLOG` | `"1"` | `src/config.ts` |
| `CHRONOS_WORKLOG_MIN_SESSION_SEC` | `120` | `src/config.ts` |
| `CHRONOS_WORKLOG_MODEL` | — | `src/config.ts` |
| `CHRONOS_WORKTREE_PURGE_DAYS` | `7` | `src/config.ts` |
| `CHRONOS_WORKTREE_QUIET_DAYS` | `3` | `src/config.ts` |
| `CHRONOS_WRITEBACK_CARD` | — | `src/config.ts` |

`CHRONOS_TEST`, `CHRONOS_TEST_LEAK`, `CHRONOS_TEST_SECRET`, `CHRONOS_FAKE_ARGV` and
`CHRONOS_FAKE_FAIL_ONCE` are set by the test suite and have no use in a running daemon.
