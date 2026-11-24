# Terminals

A **terminal** is a real terminal running an agent CLI (Claude Code, Codex, Cursor, Grok or opencode)
inside one project: its sandbox, its account, its memory. The **Desk** (`/desk`) shows them all.

## The Desk

- **The rail** (left) lists live terminals, sorted by who needs you: *needs you* → *to review* →
  *your turn* → *stalled* → *in flight*. Below it: **Background**, **Waiting** (work parked until
  something happens — see [asks](asks.md#waiting-and-mc-when)) and **Recent** (ended terminals you can
  reopen with their context).
- **Background** (folded) holds terminals Chronos opened on its own (the inbox, the job check, Ship,
  triggers, follow-ups) that need nothing from you yet. One moves up to the rail by itself when it
  needs you: a question, a wall, a hand-off that asks for something. One that finishes asking nothing
  closes itself after 10 minutes and shows in Recent with its summary. Type into one and it is yours.
  ⚙ Settings → Autonomy: *Automatic terminals run in the background* and *Close a finished background
  terminal after (min)*.
- **The stage** (right) shows the terminal you picked.
- **The bar** (top): counts, your CLI usage, 🤖 the assistant (⌘K), ⋯ for Jobs, Briefs, Memory,
  Settings and the rest.

## Open one

- **Quick:** pick the project, CLI and model in the quick bar, type the goal, press ⏎. An empty ⏎ opens
  a blank terminal. The *ask* button beside it sets how far it may ship: ask → merge → merge + deploy.
- **Full dialog:** `⇧N` — working folder, a longer brief, several goals (one per line), which
  computer, or open it as a [Lead](leads.md).
- **From inside another terminal:** `mc session new --goal "…"`.

Write the goal as an outcome: "the login test passes on CI and a PR is open". The agent is told to turn
it into a goal plus 2–4 **done when** checks before it starts, and to ask if it is unclear.

## Focus

Open a card and you see **Focus**, not a wall of tool output:

1. **Status** (top) — its state (*Working*, *Needs you*, *Blocked*, *Done*…), what it is on, one
   progress measure, how long it has run and its time left. When something needs you, it is right
   there with the button that answers it: an open question, a command it asked you to run, the
   **Approve merge / deploy** of its hand-off, or what its last turn's `## 80/20` asked of you (👉 Next →
   **Listo, seguí**; ❓ Decide → one button per option).
2. **Goal** (left) — the outcome, its finish line check by check, what was decided, and two settings:
   what it may ship (*ask*, *merge* or *merge + deploy*) and *Close when done*.
3. **Talk** (right) — what you typed to it, its reply, and any screenshots it shows you.
4. **Hand-off** — once filed, it leads the left column: the summary, what changed, the proof,
   before/after screenshots and the PR.

The raw terminal is always one key away: ⌘E. ◨ (⌘⇧T) puts a companion with the goal and the clock
beside it.

## The seven states

| State | Means | You |
|---|---|---|
| ■ blocked | hit a wall it cannot pass | look now |
| ? decide | a decision only you can make | answer it |
| ✓ review | finished — read the hand-off | approve or ask for changes |
| ↩ your turn | its turn ended | reply, or leave it |
| ! stalled | silent with no sign of work | look, then retry or kill |
| ⧗ waiting | waiting on CI, a subagent, a person… with an ETA | nothing |
| ● working | working | nothing |

The state comes from what the agent declares (`mc state`), its CLI's hooks, and the screen itself.
⌘J jumps to the next terminal that needs you.

## Hand-off and shipping

- The agent files its hand-off with `mc outcome` — written for someone who will not open the diff.
- Before you hear "ready", a verifier checks a hand-off that asks for a merge, review or deploy: the PR
  is open and mergeable, the repo's check command passes at the PR head, and a second model reads the
  diff against what you asked. A fail goes back to the agent first.
- A click on **Approve merge** reads the PR's head on GitHub and types an approval naming that PR and
  that commit into the terminal; the agent merges exactly that commit and says so. If the head moves
  before it merges (or had moved since a card bound to one commit was put to you), nothing is merged:
  the terminal hands off again for you to approve the new head.
- It never ships further than you allowed (ask / merge / deploy), set when you open it or on the Goal
  card.
- A green PR whose terminal already closed comes back once, in a **Ship** terminal that asks you one
  question.

## Quick actions

Each state shows a few one-tap chips under the terminal: ✓ Approve, 🔀 Merge, 🔍 QA pass,
▶ Continue, 🎲 Your call, ❓ Status, ⏸ Pause, ↻ Retry, 🤖 Ask Robert, ⏹ Kill. Edit the list, add your
own, or give one a key from the chips' edit button.

## It keeps going

- **Restarts and crashes:** terminals live in the daemon, not in a window. When the daemon comes back,
  each terminal reopens on its own transcript; one that was mid-work is told to continue.
- **Out of credits:** a terminal that hits its CLI's limit switches model, or opens a stand-in on the
  next CLI with the goal and the story so far (⚙ Settings → Failover) — only a CLI that is installed
  and signed in on this Mac. The old one stays open.
- **Ended:** reopen it from **Recent** (or `mc session reopen <id>`) with its context intact.

---

**Under the hood:** `src/terminal.ts` (open, revive) · states `src/term-status.ts` · Focus
`src/focus.ts` · hand-off and verifier `src/request-verifier.ts` · ship loop `src/ship-loop.ts` ·
quick actions `src/quick-actions.ts` · failover `src/terminal-failover.ts` · several goals
`src/goals.ts` · the agent's side: `skills/mission-control/SKILL.md`.
