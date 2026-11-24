# The assistant

The assistant runs your agents the way a lead runs a team. He is called **Robert** unless you give him
another name. He plans, opens terminals, unblocks, checks quality and tells you what matters. He does
not write the code himself — agents do that.

**Robert runs Chronos, agents do the work.** He does the admin himself — projects, terminals,
tickets, jobs, memory, briefs, settings — with as many Chronos calls as it takes. Work inside a project
(code, research, writing) goes to an agent terminal. He still answers a question about a project when a
few lookups settle it, but the fifth call outside Chronos in one turn (reading files, the web, a shell
command) ends the turn: a terminal opens in that project with your request and what he found, and he
names it in one line. Your projects' folders are read-only to him. The setting is ⚙ Settings → Robert →
**What Robert does himself**: `answers` (the default) or `anything` (no limits, as before).

## Talk to him

- **Desk:** 🤖 or ⌘K opens his chat. Type in plain words. ⌘⇧K puts him full screen.
- **Name a project with `#`:** `#acme what's left on the checkout bug?` Without a tag he works out the
  project from what you wrote (a ticket key, a repo name, the last project you talked about). If he
  cannot tell, he asks — he never guesses.
- **Phone, voice, Telegram:** the same assistant. See [Phone](phone.md) and [Voice](voice.md). On
  Telegram he proposes and you confirm.

Useful things to say:

- "what now" / "status" → four short sections: **Needs you · Landed · Underway · Next**. A quiet day
  is one line: "Quiet shop."
- "open a terminal on acme to fix the flaky login test"
- "every weekday at 9, check the nightly export and tell me if it failed" → a [job](jobs.md)
- "tell me when the PR for the login fix is merged" → a watch
- "remember: PRs on acme target develop" → [memory](memory.md)

## One per project

Behind the one chat there is one assistant per project: its own account, its own conversation, its
own [brief](briefs.md). That is how projects stay apart — he only sees the project he is working for.

## What he watches, and when he wakes

You do not need to ask. He wakes when:

- **a terminal stops** — it finished, is blocked, needs a decision, or is waiting on him;
- **an agent asks him** (`mc ask-robert`) — he answers what is routine and passes the rest to you with
  his recommendation (see [Asks](asks.md));
- **a terminal shows an on-screen question** (a menu, a y/n) — he answers it when it is plainly in
  scope and reversible; otherwise, or if he has not answered within a few minutes, it comes to you;
- **terminals are working** — every few minutes he looks over the project and pushes what is stuck;
- **nothing is running but something changed** (a green PR, a red job, a terminal left waiting) — he
  may open **one** terminal to move it, inside his hours (09–21 by default), at most one per project
  per hour. He never sends you a message for this; the terminal is the message.

Every wake is capped per terminal and per hour, so he cannot loop. Each switch lives in ⚙ Settings →
Robert, per project.

## What he unblocks

When a terminal stops on something he can clear, he clears it and logs one line instead of describing it:

- **Its turn died when the Mac slept or the network dropped** — Chronos resumes it itself, naming its goal
  and the step it was on, once the Mac has been awake a couple of minutes and the network is back. His
  own turns wait for the network too: nothing is spent on a dead one.
- **It needs the project's VPN** — where the project has a VPN set in Chronos he holds it for that
  terminal (`mc vpn up --for <id>`) and tells it to retry. No VPN set, or it needs a login: one question
  to you.
- **Its browser is down** — he tells it to start its own debug browser again and retry. A sign-in page:
  one question to you for the project, not one per terminal.
- **A hook or guard refused a command** — he tells it the allowed way (`mc worktree rm`, a draft, or
  `mc ask-run` for a command only you may run), never a way around.
- **It asks something already decided** — he answers with the earlier decision or memory and names it.
- **Its PR already shipped elsewhere** — Chronos writes "merged …" on its hand-off itself, and he closes
  it where you let him close finished terminals.
- **An answer did not land** — every answer typed into a stopped terminal (yours from the Desk, a card
  answer typed in for you, his, a Lead's) is checked about 20 seconds later. A line sitting unsent in its
  composer gets one Enter. One that still did not take is marked on the terminal's row ("… did not
  land") instead of being typed again — a question dialog never gets a blind Enter.

His answer to a wake is a log line — `unblocked <id>: …`, or `needs you: <id> — …` for what only you
can do — and nothing at all when there was nothing to do.

## What he said on his own

Everything he says without being asked — a wake's answer, a question he answered or passed to you, a
watch report, a page's card — is written down first, then posted where it always went. With ⚙ Settings →
Robert → **Robert posts on his own** off (the default) it does not appear in the chat, but it is kept:
`mc robert outbox` lists the last day (`--since 2h`, `--ws <project>`, `--status held`, `--json`).

He reads that last day back each time he wakes, so he knows what he already told you. The exact same
words about the same terminal, PR or question within 6 hours are kept but not posted again.

## What he never does

- **Send anything — except a Slack DM to you.** No email, comment, review or Slack message to anyone
  else goes out from him or any agent. They leave a draft and tell you where it is. The one send allowed
  is a DM to you, in a project where you named your Slack ids (see [Safety](safety.md)).
- **Move your screen.** He names the terminal or ticket; you tap it.
- **Mix projects.** Work for another project goes to that project's assistant.
- **Write standing orders.** Those are yours (see [Briefs](briefs.md)).

## He gets better

Correct him once ("don't ping me for green CI") and he writes it down as a rule — a lesson that
changes how every agent in that project works or reports.

## Daily buttons

- **Start the day** — one terminal per project reads what happened and proposes today's work; nothing
  starts until you answer. No Desk button: ask the assistant (`POST /api/startday`).
- **Plan tomorrow** — one planner per project files the next workday's cards. No Desk button: ask the
  assistant (`POST /api/nextday`).

## Rename him

The first-run welcome asks for a name. Change it later in ⚙ Settings → Robert (the group carries his
current name) → **Name**, or with `PUT /api/assistant {"name": "…"}`. Up to 24 letters, digits,
spaces or `. - '`. Only the name you see and hear changes — on the Desk, the phone, out loud and on
Telegram; ids and commands stay `robert`.

---

**Under the hood:** persona `agents/robert/` + `agents/_blocks/` · what he does himself
`src/robert-hands.ts` · his name `src/assistant-routes.ts`, `src/settings.ts` · one per project
`src/thread-router.ts` · wakes `src/robert-drive.ts`, `src/terminal-prompts.ts`, `src/robert-sweep.ts`, `src/robert-selfwake.ts`,
`src/wake-queue.ts` · unblocking `src/robert-unblock.ts`, `src/net-nudge.ts`, `src/answer-landing.ts` · what he said on his own `src/robert-outbox.ts` · watches `src/watches.ts` · no-send `src/no-send.ts` · lessons `src/lessons.ts` ·
☀️ `src/startday.ts`, 🌙 `src/nextday.ts` · switches `src/settings.ts` ·
[MISSION-CONTROL.md §5c](../../MISSION-CONTROL.md).
