import fs from "node:fs";
import { INBOX_AUTO_RULES, inboxAutoDenyArgs, isInboxAuto } from "./inbox-guard.js";
import { ensureCursorNoSend, installClaudeSendGate, mergeDeny, NO_SEND_RULE, openMessageServers, openSlackSelfSend, operatorSlackIds } from "./no-send.js";
import path from "node:path";
import os from "node:os";
import type { WebSocket } from "ws";
import { CONFIG } from "./config.js";
import { detectPrompt, renderScreen, type DeskPrompt } from "./desk-prompt.js";
import { FLUSH_MS, clampRate, fanOut, type TermClient } from "./term-fanout.js";
import { SCROLLBACK, ScreenMirror, type Screen } from "./term-screen.js";
import { ModeTracker, isTerminalReply } from "./term-modes.js";
import { pasteOf, seedEnterMsFor, ttyCooked, typeSeed } from "./term-seed.js";
import { sessions, sessionGoals, workspaces, repos, tickets, runs, jobs, notes as notesStore, kv, hosts } from "./store.js";
import { backendAllowed, backendOff, getBackend, workspaceBackends } from "./backends/index.js";
import { ensureWsTicketsDir, sandboxWrap, workspaceSandboxAllow } from "./sandbox.js";
import { appendPromptToFile } from "./prompt-file.js";
import { DROP_ROOT, ensureDropDir } from "./drops.js";
import { claimStaged, dropsBrief } from "./capture.js";
import { claudeAddDirs, claudeTrustTargets, ensureBypassAccepted, ensureTrustedCwd, ensureTrustedDirs } from "./claude-trust.js";
import { ensureGrokTrustedCwd, grokHome } from "./grok-trust.js";
import { isEarlyDeath, reportEarlyDeath } from "./desk-incidents.js";
import { inFlightAtRestart, lastActivityState, reviveSeedFor, REVIVE_NUDGE } from "./revive.js";
import { kindOfBy, markInput, type InjectKind } from "./turn-source.js";
import { childEnv } from "./child-env.js";
import { trialProtocol } from "./red-team-trial.js";
import { sanitizeCwd } from "./spawn-guard.js";
import { ensureTicketWorktree, cleanupWorktree, cleanupRemoteWorktree } from "./worktrees.js";
import { egressBrokered, egressEnforced, egressEnv, egressLocked, egressPolicy } from "./egress.js";
import { niceWrap } from "./machine.js";
import { leanClaudeArgs, leanClaudeEnv } from "./lean-prompt.js";
import { slackWallRules, slackWalled, wallForeignSlack } from "./slack-wall.js";
import { findHost, hostFor, LOCAL_HOST_ID, type PtyHandle } from "./hosts/index.js";
import { brainPathsIn, buildRemoteSpawnSpec, profileNameFor } from "./hosts/spawn-spec.js";
import { hostProfiles, placeTerminal } from "./hosts/candidates.js";
import { hostAccepts, hostPolicy, workspaceDenied } from "./hosts/policy.js";
import { mirrorFile } from "./hosts/transcript-mirror.js";
import type { RemoteHost } from "./hosts/remote.js";
import { getBody, appendNote, updateTicket, ticketBranch } from "./tickets.js";
import { bus } from "./bus.js";
import { captureLearnings } from "./notes.js";
import { agentContext } from "./skills.js";
import { sharedReposBlock } from "./shared-repos.js";
import { markMemorySeen } from "./memory-tree.js";
import { relevanceBlock } from "./recall.js";
import { aiSessionDigest, quickTitle } from "./summarize.js";
import { indexSession } from "./session-search.js";
import { notify, notifyInfo } from "./telegram/api.js";
import { startFocus, stopFocus, snapshotFocus, liveFocusEvents, refreshLiveFocus, hasTranscript, type FocusEvent, type FocusCtx } from "./focus.js";
import { resolveGrokResumeId } from "./grok-resume.js";
import { snapshotUsage } from "./session-usage.js";
import { installClaudeHooks, installCursorHooks, installGrokHooks } from "./term-hooks.js";
import { agentBlock, agentPrompt } from "./agent-defs.js";
import { isClosedTicketStatus, type GoalKind, type NewSession, type Session, type SessionGoal, type Ship, type Workspace } from "./types.js";
import { goalLines, setGoals, splitGoalText } from "./goals.js";
import { ensureClaudeWorktreesDir, installMcCli, installMcSkill, syncAgentsMd } from "./agent-prep.js";
import { terminalPreflight } from "./terminal-preflight.js";
import { routeConfigDir, routeProfileForHost } from "./profile-route.js";
import { claudeDirFor, loginDeadFor } from "./login-dead.js";
import { setting, settingOn } from "./settings.js";
import { outreachBlock } from "./outreach.js";
import { dupGoal, tellRobertDup, type DupGoal } from "./dup-goal.js";
import { companyBlockFor, holdsSeat, seatOf } from "./company/prompt.js";
import { accountNotice } from "./account-hold.js";
import { modelForKind } from "./kind-model.js";

// Moved to agent-prep.ts (store-free, so `chronos host` runs the same code); re-exported for callers.
export { excludeChronosArtifacts, gitExcludePath, gitTrackedSync, insideGitRepo, mcSystemText, syncAgentsMd } from "./agent-prep.js";

// Standing instruction folded into every session (via system prompt where the CLI supports it, else the
// seed): the operator reads Focus — goal + finish line + progress, decisions, hand-off — not the raw
// output (2026-10-28). Each part is fed by an `mc` call the agent makes, so this says which, when.
// Raw terminal stays one key away for detail.
//
// Keep this SHORT — it rides every turn. Card / worktree / heavy detail lives in the mission-control
// skill (Claude) and AGENTS.md (Cursor); duplicate prose here was a standing ~2–3k-token tax.
export const FOCUS_CONTRACT = `## How your operator reads your work
They read a Focus board, never your raw output. It has four parts: the GOAL (the outcome, its finish line, a progress bar and a timer), the DECISIONS (every question you ask, with a button per option), the TALK (the conversation: every message they send you and everything you write back, with any image you show — so answer them first, plainly), and the HAND-OFF (your summary and proof, which they approve the merge/deploy from). Work in this order:
0. JUST TALKING? Questions, exploring, brainstorming, "tell me about X" — no change or deliverable asked for — is a chat: \`mc goal set "<topic>" --kind chat\` (no --done-when, no progress, no hand-off unless they ask for one), then answer. Their board becomes the conversation. It turns into work? Set a real goal then (step 1).
1. DEFINE FIRST, before any work. Open with one line "Understanding: …". If the goal or how we will know it is done is unclear — no goal, a vague one, two readings, unknown scope — ASK before you start: one question, 2–4 concrete options, your recommendation first and marked "(recommended)" (your CLI's question tool, or \`mc ask-robert "…" --options "a (recommended)|b" --operator\`). Then write it down: \`mc goal set "<one outcome>" --kind pr|ui|investigation|qa|product --done-when "<a check they can verify>"\` (2–4 checks) and \`mc progress 0/<steps> "plan" --eta 30m\`. A clear prompt needs no question — set both in your first minute.
2. KEEP THE BOARD MOVING: \`mc progress <n>/<total> "<step>" --eta <time left>\` as you cross each step, and \`mc goal check <n>\` the moment a done-when check is met — not all at the end. It is their only progress bar, checklist and countdown.
3. ASK, DON'T GUESS: a call only they can make → \`mc ask-robert "<question + what you'd do>" --options "a (recommended)|b"\` (exactly one option marked). Waiting on non-operator work → \`mc state waiting "…" --on command --eta 5m\`; a wall → \`mc state blocked "…" --reason auth\`; a command only they can allow (a guard, hook or permission refused it) → \`mc ask-run "<exact command>" --why "<one line>"\` and end your turn — never ask them to paste it into a terminal; \`{{your email}}\`-style placeholders where their own details go; they tap Run on the Desk and the output comes back to you as a message (not a way around DRAFT EVERYWHERE: ask to run a send only when they asked for that send); a long wait (CI, a review, a reply — ten minutes or more) or one that must outlive a deploy → \`mc when pr <url> --until checks --note "…"\` and finish your turn. Never stop silently. Never block your turn on a wait: run it in the background (your shell's background mode or a background subagent) and end the turn — it wakes you when it exits, as long as this terminal stays open — so they can talk to you while it runs. Their line can also land mid-step — what you were running moves to the background: answer them first, in a line or two, then pick the work back up from that task's output.
4. HAND-OFF when the finish line is met: \`mc outcome "<1–2 plain sentences>" --change "<what changed, in human words>" --proof "<check you ran → result>" --pr <url> --ask merge|deploy|merge+deploy|review|none\`; a visible change also gets \`--shot before-<screen>-phone=a.png --shot after-<screen>-phone=b.png\` (and -desktop). The proof answers each --done-when check. Then ship only as far as \`mc goal\` says you may (ask = stop at the open PR · merge = merge once green · deploy = merge and deploy) and say so with \`mc outcome --shipped "merged #12"\` (it adds to the hand-off on top). Follow-up work after that gets its own new \`mc outcome\`; earlier ones stay on the board.
5. END every turn: evidence bullets, then a \`---\` line and a "## 80/20" block, last. Its first line is always "✅ **Result:** <one line>" — your card's line; work still left goes in it ("— rebase left"). Then only the lines with real content: "👉 **Next:**" (numbered, only what the operator must do, action in bold) · "❓ **Decide:**" (his choice; options in bold, your pick first) · "⚠️ **Watch out:**" (a real risk) · "🔀 **Git:**" (branch → full PR URL → open/merged/deployed). Bold the key actions: the bold alone is the answer. Then \`mc goal done\`. More work after that? \`mc goal set\` the new goal first.
DELIVER WHERE IT WAS ASKED: a file he will send or share (xlsx, csv, pdf, zip, html export, chart png) goes in \`$MC_DOWNLOADS\` (not set on another computer: \`mc file put\` it), and so does every screenshot or file that backs a draft, so he can attach it ("Downloads" means that folder). A reply to someone is a draft where they asked: a Slack thread or DM → a Slack draft there; an email → an email draft in that thread. When the work came from the operator himself and has no thread to answer in, send him a Slack DM in his self-DM with the summary, paths and links. That DM is the only message you may send (the one exception to the no-send rule below). If the send tool is refused, leave the same text as a draft in his self-DM. Text he must paste where no draft tool reaches (a ClickUp comment, a form): \`mc clip set\` it. After a draft your reply shows its text once, quoted, then one line per piece: where the draft waits, clipboard, each file's full path. Before you say again that a draft waits for him, read that thread or his sent mail when you can: he may have sent it. Name each in the hand-off: \`--change "file: <full path>"\`, \`--change "draft: <where>"\`, \`--change "DM sent"\`.
SHOW, DON'T LIST: an image they should see (a screenshot, a chart, a mockup) → \`mc show <file|dir>… --caption "<what to look at>"\` (≤12 a call; one call per group). It appears in TALK under your reply. A file path, a folder or a Finder window shows them nothing.
Say every link (PR, doc) in full, once. Write for a human on a phone: fewest words, bullets of ≤ 12 words, never the same thing twice, no filler, no code dumps; mark outcomes ✅ done · ❌ failed · ⏭️ skipped · 🔍 not verified.

## Checkout + load
\`mc\` is a shell command: run it through your shell tool (Bash), never as a tool call of its own. Main checkouts are read-only — \`mc worktree <repo>\`, cd there, push before you finish. Full test/typecheck/build: \`mc heavy -- <cmd>\`. Prefer fff MCP tools for repo search when available; shell via RTK when installed (transparent).

${NO_SEND_RULE}`;

/**
 * The block a WORKER of a live Lead is opened with (LEADS.md), or "" for every other terminal.
 *
 * It exists because the worker side of a Lead was invisible from inside the worker: the agent did
 * not know it had a Lead, its only way to report was to stop and let its scrollback be scraped, and
 * `mc ask-robert` went over its Lead's head. Prose in `agents/_blocks/lead-worker.md` so the wording
 * is editable without a rebuild, like every other block; the two per-terminal values are filled here.
 * Never throws into a spawn: a missing or malformed block is a terminal that opens without it, not a
 * terminal that fails to open.
 */
export function leadWorkerBlock(row: Pick<Session, "lead_id">): string {
  // Resolved here rather than through robert-drive's `resolveLead`: that module imports this one, and
  // a spawn must not depend on the import order of the wake path.
  const lead = row.lead_id ? sessions.get(row.lead_id) : undefined;
  if (!lead || lead.status !== "live" || lead.role !== "lead") return "";
  try {
    // The company line is for a worker whose Lead holds a seat in a company workspace (COMPANY.md).
    const seated = !!lead.workspace_id && settingOn("company.enabled", lead.workspace_id) && holdsSeat(lead.workspace_id, seatOf(lead));
    const DROP = "\u0000drop\u0000";
    return agentBlock("lead-worker", {
      lead_id8: lead.id.slice(0, 8),
      lead_goal: (lead.goal ?? lead.spawn_goal ?? "").trim() || "(no goal set)",
      if_company: seated ? "" : DROP,
    }).split("\n").filter((l) => !l.includes(DROP)).join("\n");
  } catch (e) {
    console.error("[terminal] lead-worker block", e);
    return "";
  }
}

/**
 * The block every CLAUDE Desk terminal is opened with (agents/_blocks/artifact-choice.md), or "" for
 * other backends. Claude Code ships its own Artifact tool (claude.ai pages) that is told to publish
 * unasked, so it was silently winning over `mc artifact`: the agent now asks the operator which one.
 * Never throws into a spawn, like leadWorkerBlock.
 */
export function artifactChoiceBlock(backendName: string, workspaceId?: string | null): string {
  if (backendName !== "claude-code") return "";
  // No claude.ai Artifact tool in this workspace (lean-prompt.ts): there is no choice to ask about.
  if (!setting<boolean>("desk.artifact_tool", workspaceId ?? null)) return "";
  try {
    return agentBlock("artifact-choice");
  } catch (e) {
    console.error("[terminal] artifact-choice block", e);
    return "";
  }
}

/**
 * The browser rules every Desk terminal is opened with (agents/_blocks/browser.md): avoid a browser,
 * else `mc browser run`, never your own Chrome. Never throws into a spawn, like leadWorkerBlock.
 */
export function browserBlock(): string {
  try {
    return agentBlock("browser");
  } catch (e) {
    console.error("[terminal] browser block", e);
    return "";
  }
}

/** The real main checkouts among these repo paths (realpath'd, since the sandbox matches resolved paths). */
export function mainCheckouts(paths: Array<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (!p) continue;
    try {
      if (fs.statSync(path.join(p, ".git")).isDirectory()) out.add(fs.realpathSync(p));
    } catch {}
  }
  return [...out];
}

// A Desk terminal is spawned with an intent, not with a transcript: the operator types a goal, picks
// what shape of work it is, and optionally writes a brief. That IS the first prompt — typing it in
// means the agent is already working by the time the card finishes fading in, instead of sitting at
// an empty cursor waiting for someone to paste the same sentence again.
//
// The seed also carries the card contract, because the seed is the one channel every backend reads:
// the goal on the card is a starting label the agent is expected to sharpen (`mc goal set`) once it
// knows what the work actually is, and to tick off (`mc goal done`) when it is met.
const KIND_CONTRACT: Record<GoalKind, string> = {
  pr: "Shape of work: PR. Done means a pull request is open against the right branch with its tests green — not a plan, not a local diff.",
  investigation: "Shape of work: INVESTIGATION. Done means an answer with the evidence behind it. Read, reproduce, measure; change code only if asked.",
  qa: "Shape of work: QA. Done means a verdict: what you exercised, what passed, what failed, and the exact steps to reproduce each failure.",
  ui: "Shape of work: UI — a PR that changes what people see and use. Done means the PR is open with its tests green AND he can judge it without running it: before/after screenshots of every screen it changes, at desktop and phone width, on the hand-off (`mc outcome --shot before-<screen>-phone=a.png --shot after-<screen>-phone=b.png`, and the same with `-desktop` — the verifier fails a UI hand-off without a phone and a desktop pair per screen), and the user flow it touches walked through step by step, a shot per step (`mc show`). Navigation and feel are the hard part: check them yourself before you hand off.",
  product: "Shape of work: PRODUCT — a change to a product your operator owns and runs. Done means it is LIVE and checked: the PR merged and deployed (only as far as you are allowed — otherwise ask for it in `mc outcome --ask merge+deploy`), then verified in production after the deploy. A bug: reproduce it first and keep that evidence, then show it fixed. A reply to a customer is a draft he sends — never sent by you.",
  chat: "Shape of work: CHAT. Nothing to finish: answer, explore, think it through with him in plain words. No finish line, no progress bar, no hand-off unless he asks for one.",
};
// A chat has no finish line to agree on and nothing to ship, so its seed skips both paragraphs.
const CHAT_CARD = "You are one card on your operator's Desk, opened to talk. Keep the card's title on the topic " +
  "(`mc goal set \"<topic>\" --kind chat` when it shifts). If it turns into work, set a real goal then: " +
  "`mc goal set \"<outcome>\" --kind pr|ui|investigation|qa|product --done-when \"<check>\"`.";

// What it may do at the end, said once in the first prompt. `mc goal` re-reads it (the operator can
// change it later; the change is also typed in — api.ts PATCH /sessions/:id).
const SHIP_SEED: Record<Ship, string> = {
  ask: "When the work is green: open the PR (if it is code), file `mc outcome`, and stop — he approves the merge and any deploy.",
  merge: "When the work is green: you may merge the PR once its checks pass, without asking. Do not deploy — ask for that in `mc outcome`.",
  deploy: "When the work is green: you may merge the PR once its checks pass AND deploy it, without asking. Then file `mc outcome` with what you shipped.",
};

// A goal is optional (the Desk's Blank terminal has none). With one, the seed opens with it and the
// card contract explains that the title is a guess to sharpen; without one, the brief IS the task and
// the card has no title yet — so the same paragraph asks for the name instead of a correction.
export function deskSeed(
  goal: string,
  kind: GoalKind | null,
  description?: string | null,
  /** The rest of the queue, when this terminal was given more than one finish line (src/goals.ts).
   *  The agent is told all of them so it can plan the work, and told to tick them off ONE at a
   *  time — the card only ever shows the one it is on. */
  goals?: SessionGoal[] | null,
  /** What the operator lets it do once the work is green (src/session-outcome.ts). */
  ship?: Ship | null,
  /** A trial's protocol for this kind of work (red-team-trial.ts trialProtocol) — null while it is off. */
  protocol?: string | null,
): string {
  const brief = (description ?? "").trim();
  const g = (goal ?? "").trim();
  const list = (goals ?? []).length > 1 ? goals! : null;
  return [
    g ? `Goal: ${g}` : null,
    kind ? KIND_CONTRACT[kind] : null,
    protocol || null,
    list
      ? `Your operator gave this terminal ${list.length} goals, in this order:\n` +
        goalLines(list).join("\n") +
        "\n\nWork them in order. `mc goal done` ticks off the ONE you are on and moves your card to the " +
        "next — it does not end the terminal until the last one is ticked. `mc goal list` shows where you " +
        "are. If one of them turns out to be wrong or already true, say so and run `mc goal done` rather " +
        "than inventing work to fill it."
      : null,
    brief ? (g ? `Brief from your operator:\n${brief}` : brief) : null,
    kind === "chat" ? null : SHIP_SEED[ship ?? "ask"],
    kind === "chat" ? CHAT_CARD : g
      ? "You are one card on your operator's Desk, and the goal above is its title. It was typed before " +
        "the work started, so treat it as a starting label. Before any work, make sure the goal AND how we " +
        "will know it is done are clear — if either is not, ask him first (one question, 2–4 options, your " +
        "recommendation). Then run `mc goal set \"<sharper goal>\" --done-when \"<check>\"` (one short outcome, " +
        "2–4 checks he can verify) and `mc progress 0/<steps> \"plan\" --eta <time>`, and `mc goal done` when it is met."
      : "You are one card on your operator's Desk and your card has no title yet — he opened this " +
        "terminal without one. Before any work, make sure you know the goal AND how we will know it is " +
        "done — if not, ask him first (one question, 2–4 options, your recommendation). Then run " +
        "`mc goal set \"<goal>\" --done-when \"<check>\"` to name your own card (one short outcome, 2–4 checks " +
        "he can verify) and `mc progress 0/<steps> \"plan\" --eta <time>`, and `mc goal done` when it is met.",
    "Start now.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// node-pty ships a `spawn-helper` binary in prebuilds/ that can lose its exec bit on extraction,
// which makes posix_spawnp fail. Re-grant +x at boot (idempotent) so the first spawn works.
export function ensurePtyHelper() {
  try {
    const p = path.join(
      process.cwd(),
      "node_modules/node-pty/prebuilds",
      `${process.platform}-${process.arch}`,
      "spawn-helper"
    );
    if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
  } catch {}
}

// Env injected into every spawned agent so it can drive the backlog via the `mc` CLI (~/.mc/bin/mc):
// MC_* give it its context; PATH makes `mc` callable. ~/.mc/bin sits outside any workspace repo so
// the per-workspace sandbox still grants read+exec.
// MC_HOST_*: which computer the agent runs on (HOSTS.md → "Agents know where they are"). A host
// re-stamps all three from its own identity at spawn (hostd/terminals.ts, procs.ts), so a remote
// agent's values are the host's word, not the brain's guess.
export function mcEnv(workspaceId?: string | null, repoId?: string | null, ticketId?: string | null, hostId: string = LOCAL_HOST_ID): Record<string, string> {
  const ws = workspaceId ? workspaces.get(workspaceId) : undefined;
  const repo = repoId ? (repos.get?.(repoId) as any) : undefined;
  const tk = ticketId ? tickets.get(ticketId) : undefined;
  return {
    MC_API: `http://localhost:${CONFIG.port}/api`,
    ...hostEnv(hostId),
    MC_WORKSPACE: workspaceId ?? "",
    MC_WORKSPACE_NAME: ws?.name ?? "",
    // Scopes this session's `mc` calls to its own workspace (PER-24) — see checkScope in api.ts.
    MC_WORKSPACE_TOKEN: ws?.token ?? "",
    MC_REPO: repoId ?? "",
    MC_REPO_NAME: repo?.name ?? "",
    MC_TICKET: tk?.key ?? "",
    MC_TICKET_TITLE: tk?.title ?? "",
    PATH: `${os.homedir()}/.mc/bin:${process.env.PATH ?? ""}`,
  };
}

/** MC_HOST_ID / MC_HOST_NAME / MC_HOST_BRAIN for an agent on `hostId`, as the brain knows it. */
export function hostEnv(hostId: string = LOCAL_HOST_ID): Record<string, string> {
  return { MC_HOST_ID: hostId, MC_HOST_NAME: hostLabel(hostId), MC_HOST_BRAIN: hostId === LOCAL_HOST_ID ? "1" : "0" };
}

/** The operator's name for a computer (the Desk's Computers list), else its id. */
export function hostLabel(hostId: string): string {
  try { return hosts.get(hostId)?.name || hostId; } catch { return hostId; }
}

/**
 * The one line a terminal on ANOTHER computer is opened with (agents/_blocks/on-host.md), or "" on the
 * brain. Without it an agent on m2 told the operator to open http://localhost:5173 — which, clicked on
 * the Desk, opens the brain's port 5173. Never throws into a spawn, like leadWorkerBlock.
 */
export function onHostBlock(hostId: string): string {
  if (!hostId || hostId === LOCAL_HOST_ID) return "";
  try {
    return agentBlock("on-host", { host_name: hostLabel(hostId) });
  } catch (e) {
    console.error("[terminal] on-host block", e);
    return "";
  }
}

const BUF_CAP = 256 * 1024; // scrollback kept in memory for replay on (re)attach
// Silence that means "your turn". Long enough that a thinking pause or a slow tool call doesn't
// flip the card orange, short enough that a finished turn shows up before you look away.
const QUIET_MS = Math.max(1000, Number(process.env.CHRONOS_TERM_QUIET_MS ?? 6000));

interface Live {
  /** node-pty's IPty on this Mac; on another host (HOSTS.md phase 3) a proxy over the link. */
  pty: PtyHandle;
  buffer: string;
  /** Output waiting for the next coalesced send to attached clients (see flushOut). */
  pending: string;
  flushT?: NodeJS.Timeout;
  /** Re-arm for sockets that still owe a frame with no pty output to trigger one (paced, laggards). */
  paceT?: NodeJS.Timeout;
  clients: Set<TermClient>;
  /** The daemon's own parse of the terminal — text cards, prompt detection, agents, and the snapshot
   *  a (re)attaching socket gets (term-screen.ts). */
  screen: ScreenMirror;
  /** DEC private modes the stream has set (term-modes.ts) — replayed ahead of a raw tail (a snapshot
   *  carries its own), and what the seed reads to know the TUI takes bracketed paste. */
  modes: ModeTracker;
  focusCtx: FocusCtx;
  // first-prompt capture (bare chats only) → instant deterministic title
  inbuf: string;
  titleDone: boolean;
  // Turn detection (Desk wall): a pty that has gone silent is not working — it is waiting on the
  // human, whether that's a permission prompt, a question, or a finished turn. Byte-level and
  // backend-agnostic, so it holds for claude/codex/cursor/grok alike. An agent that reports its own
  // state via `mc state` overrides this (agent-lifecycle overlays) — this is the backstop that is
  // always right about one thing: nothing is being produced right now.
  lastOut: number;
  /** When someone last typed into it; 0 = not known (re-adopted after a brain restart). */
  lastIn: number;
  /** When the pty was spawned, and whether killSession (operator/Robert/close-done) ended it on purpose. */
  startedAt: number;
  killed?: boolean;
  /** Stopped only to come straight back under the same id (promoteToLead): the ticket keeps its worktree. */
  restarting?: boolean;
  /** Called once onExit has finished tearing this pty down — the id is free to reopen after it. */
  onExited?: () => void;
  quiet: boolean;          // true once the pty has been silent for QUIET_MS
  quietTimer?: NodeJS.Timeout;
  /** What the settled screen is asking (desk-prompt.ts). Set on the quiet flip, dropped on output. */
  prompt?: DeskPrompt | null;
  /** Ignore output before this ms — a raw replay forces a repaint (see replay's SIGWINCH jiggle),
   *  and a repaint is the terminal answering US, not the agent doing work. Without this, opening the
   *  wall turns every card green for one QUIET_MS window. */
  muteUntil?: number;
  /** The pty runs on another host (HOSTS.md phase 3): its paths are that machine's, not this one's. */
  remote?: boolean;
  /** The wall it was spawned behind (TerminalWall). Local ptys only. */
  wall?: TerminalWall;
}
/**
 * The wall a local terminal was spawned behind, kept exactly as built: its SBPL profile (null = it runs
 * unsandboxed, as its workspace's mode says), the env its CLI got, the directory it started in, and the
 * nice level it runs at. A command the operator runs for it from the Desk (`mc ask-run`,
 * src/run-asks.ts) runs behind this very wall — reused, never recomputed, so a click can never reach
 * wider than the terminal itself could (another workspace's files stay denied). Frozen at spawn.
 */
export type TerminalWall = Readonly<{ profile: string | null; env: Readonly<Record<string, string>>; cwd: string; nice: number }>;
const live = new Map<string, Live>();

// ── output path: pty → attached sockets ──────────────────────────────────────────────────────
// node-pty hands us output in many small chunks; sending each as its own WS frame made a chatty
// CLI cost one syscall + one client parse *per chunk*. Coalesce ~one frame's worth (16ms) into a
// single send, then fan out per socket (term-fanout.ts). The pty is NEVER paused: a stalled pty
// blocks the agent's writes, and a hidden terminal must not stall the work it is showing.
//
// One coalesced flush → every socket at its own pace (term-fanout.ts). A paced socket or a laggard
// leaves work for later that no pty output will trigger, so the tick re-arms itself.
//
// Two timers on purpose: flushT is the 16ms fast path armed by pty output; paceT is the slow re-arm
// for sockets that still owe a frame. Sharing one slot let a 5s pace block the fast path — new pty
// output saw a timer already armed and waited behind the slowest socket on the terminal.
function flushOut(e: Live) {
  if (e.flushT) { clearTimeout(e.flushT); e.flushT = undefined; }
  if (e.paceT) { clearTimeout(e.paceT); e.paceT = undefined; }
  const out = e.pending;
  e.pending = "";
  const { again, resync: stale } = fanOut(e.clients, out, Date.now());
  for (const c of stale) resync(e, c);
  if (again) e.paceT = setTimeout(() => flushOut(e), again);
}

// ── (re)attach: bringing a socket up to date ─────────────────────────────────────────────────
// A socket that needs the whole terminal — a pane just mounted, one that dropped frames while hidden,
// a laggard cut off past LAG_HIGH — gets the mirror's exact state at this byte of the stream
// (term-screen.ts serializeAt), then the stream from that byte on. Measured on two live Claude
// terminals (2026-10-27): 5 KB fullscreen and 24 KB inline with its history, where the raw tails were
// 261 and 328 KB for the browser to parse on every click (a full 500-line history at 209 columns is
// ~80 KB). And nothing is asked of the CLI — no SIGWINCH, so no repaint and no "working" flash on the
// card. The raw tail could be wrong as well as big: it starts wherever the 256 KB cut fell (mid-escape
// prints the rest as text), and it can't rebuild a fullscreen TUI that paints only what changed — the
// jiggle meant to fix that got no repaint from a Claude that sees its size come back unchanged.
// While its snapshot is taken the socket is held (term-fanout.ts _snap): its share of the output
// piles up and leaves right behind the snapshot.
const SNAP_TRIES = 5;
const SNAP_RETRY_MS = 30;
let snapGen = 0;

function resync(e: Live, ws: WebSocket, tries = 0) {
  const c = ws as TermClient;
  if (c.readyState !== 1) return;
  // A remote terminal's mirror is rebuilt from the host's 256 KB ring after a brain restart, and a
  // mirror that is not the pty's size (it floors at 20×4) is not the pty's frame: both go raw.
  if (e.remote || !e.screen.fits(e.pty.cols, e.pty.rows)) return replay(e, c);
  const gen = (c._snap = ++snapGen);
  flushOthers(e, c);
  e.screen.serializeAt((r) => {
    if (c._snap !== gen) return; // a newer resync of this socket owns it now
    if (r.ok) {
      c._snap = 0;
      if (c.readyState !== 1) return;
      c.send(r.data);
      if (c._acc) flushOut(e);
    } else if (r.busy && tries < SNAP_TRIES) {
      setTimeout(() => { if (c._snap === gen) resync(e, ws, tries + 1); }, SNAP_RETRY_MS);
    } else {
      c._snap = 0;
      replay(e, c);
    }
  });
}

// Every other socket gets what is waiting now; `c` gets it inside its catch-up (snapshot or tail),
// so from here on it is owed only what comes after this byte — never the same bytes twice.
function flushOthers(e: Live, c: TermClient) {
  if (e.pending) {
    const had = e.clients.delete(c);
    flushOut(e);
    if (had) e.clients.add(c);
  }
  c._acc = "";
}

// The raw road (remote terminals, and any snapshot that can't be had): the last BUF_CAP bytes behind
// the modes they need, then a jiggle — full-screen TUIs only paint on their own events or on
// SIGWINCH, and a raw tail doesn't reconstruct the current frame.
const replayTail = (e: Live) => e.modes.preamble() + (e.buffer.length > BUF_CAP ? e.buffer.slice(-BUF_CAP) : e.buffer);

function replay(e: Live, c: TermClient) {
  flushOthers(e, c);
  if (e.buffer && c.readyState === 1) c.send(replayTail(e));
  jiggle(e);
}

// Resize the pty ±1 row to force a repaint; reads size at fire time so we restore the client's dims.
// muteUntil: the repaint is the terminal answering US, not the agent working, and must not flip the
// card green.
function jiggle(e: Live) {
  e.muteUntil = Date.now() + 900;
  setTimeout(() => {
    try {
      const c = e.pty.cols, r = e.pty.rows;
      e.pty.resize(c, Math.max(2, r - 1));
      e.pty.resize(c, r);
    } catch {}
  }, 150);
}

// Workspace a session belongs to (for per-workspace backend routing of AI title/summary helpers).
function wsOfSession(id: string) {
  const wsId = sessions.get(id)?.workspace_id;
  return wsId ? workspaces.get(wsId) : undefined;
}

export function resolveCwd(s: { repo_id?: string | null; workspace_id?: string | null }): string {
  if (s.repo_id) {
    const r = repos.get?.(s.repo_id) as any;
    if (r?.path && fs.existsSync(r.path)) return r.path;
  }
  if (s.workspace_id) {
    // Workspace's chosen landing dir beats the first-repo accident: a multi-repo client wants
    // repo-less sessions to open in the parent folder holding all its checkouts (migration 105).
    const dd = workspaces.get(s.workspace_id)?.default_dir;
    if (dd && fs.existsSync(dd)) return dd;
    const r = repos.list(s.workspace_id)[0];
    if (r?.path && fs.existsSync(r.path)) return r.path;
  }
  return os.homedir();
}

// cwd for a fresh session: a ticket-bound session with a git repo gets an isolated worktree off
// fresh origin/main; everything else lands in the plain repo path. Worktree helper is null-safe, so
// any git problem transparently falls back to resolveCwd.
async function resolveSessionCwd(opts: { ticket_id?: string | null; repo_id?: string | null; workspace_id?: string | null }): Promise<string> {
  const t = opts.ticket_id ? tickets.get(opts.ticket_id) : undefined;
  const repo = opts.repo_id ? repos.get(opts.repo_id) : t?.repo_id ? repos.get(t.repo_id) : undefined;
  // Fall back through the TICKET's repo, not just the session's — a ticket terminal often carries
  // only ticket_id, and resolveCwd would otherwise drop it into the workspace's *first* repo, which
  // is how agents ended up running relative commands in an unrelated checkout.
  const base = resolveCwd({ repo_id: repo?.id ?? opts.repo_id, workspace_id: opts.workspace_id });
  // Isolation is independent of delivery mode: EVERY ticket-bound session gets its own worktree, so
  // two tickets in the same repo can never share one working tree. (Two agents on one checkout is a
  // silent data-loss race — a branch switch by one discards the other's uncommitted edits.)
  if (t && repo) {
    const wt = await ensureTicketWorktree(repo, t.key);
    if (wt) return wt;
  }
  return base;
}

// A repo's worktree root (`.chronos-worktrees/<repo>`) is granted to every terminal in the workspace
// (see the repoDirs comment below) so a later `mc worktree` claim never hits "Operation not
// permitted" — but nothing guarantees the root exists yet; it's created lazily by the first
// `mc worktree` in this repo. Best-effort create it now so the grant is real immediately; if that
// fails, return null rather than handing a backend a path that doesn't exist. cursor-agent's
// `--add-dir` exits at spawn on a missing dir (claude tolerates it), which is what killed a Personal
// terminal in ~1s when AgentsEmail had never had a worktree claimed (chronos.err.log:239982, 2026-09-19).
export function ensureWorktreeRoot(repoPath: string): string | null {
  const root = path.join(path.dirname(repoPath), ".chronos-worktrees", path.basename(repoPath));
  if (!fs.existsSync(root)) {
    try {
      fs.mkdirSync(root, { recursive: true });
    } catch {}
  }
  return fs.existsSync(root) ? root : null;
}

/**
 * A cwd the caller asked for, if — and only if — it is a directory the target host itself reported:
 * the reopened row's own cwd / claimed worktree, or the replaced terminal's on that same host. A
 * resume with no such request lands where the row last ran. Anything else is null: the host resolves.
 */
function hostReportedCwd(asked: string | null | undefined, resumed: Session | null, replaced: Session | undefined, hostId: string): string | null {
  const known = new Set<string>();
  for (const r of [resumed, replaced?.host_id === hostId ? replaced : null]) {
    if (r?.cwd) known.add(r.cwd);
    if (r?.worktree_path) known.add(r.worktree_path);
  }
  if (asked && known.has(asked)) return asked;
  return resumed?.cwd || null;
}

/** `workspaces.sandbox_allow` as the raw entries (a SpawnSpec re-resolves them on the host's home). */
export function parseAllowRaw(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Brain-side lock #1 (HOSTS.md → Security) on a spawn pinned to, or sticky on, another computer:
 * the host is connected, the workspace is not denied there — by the brain's policy for that host or
 * by the veto the host itself reported — and the work is something a host can run today. Throws the
 * reason; a policy refusal is also published as a violation, because it means something tried.
 */
export function assertRemotePlacement(hostId: string, workspaceId: string | null, backendName: string | null, resumeId: string | null): void {
  const h = findHost(hostId) as RemoteHost | undefined;
  if (!h) throw new Error(`unknown host \`${hostId}\` — not connected to this brain`);
  if (!h.online) throw new Error(`host ${h.hello?.name ?? hostId} is offline${resumeId ? " — this terminal lives there and reopens when it reconnects" : ""}`);
  // The operator's switch on that computer (the Desk's Computers panel): draining / disabled.
  const accepts = hostAccepts(hostId, !resumeId);
  if (!accepts.ok) throw new Error(`host ${h.hello?.name ?? hostId}: ${accepts.reason}`);
  const ws = workspaceId ? workspaces.get(workspaceId) : undefined;
  const deny = [...hostPolicy(hostId).deny, ...h.reportedDeny()];
  if (workspaceDenied(deny, ws)) {
    const reason = `workspace ${ws!.slug} is not allowed on host ${h.hello?.name ?? hostId}`;
    console.warn(`[terminal] POLICY: refused to place ${ws!.slug} on ${hostId} (brain policy / host veto)`);
    bus.publish({ topic: "host.policy_violation", host_id: hostId, workspace_id: ws!.id, session_id: resumeId, reason });
    throw new Error(reason);
  }
  const b = getBackend(backendName);
  if (b.kind === "cloud") throw new Error(`${b.name} runs on its provider's VM, not on a host`);
  // Phase 5: a host runs the workspace's egress proxy itself — but never one that brokers credentials
  // (the secret stays with the brain's proxy), and only a host that says it can (protocol 1.3).
  if (egressBrokered(workspaceId)) throw new Error("this workspace's egress brokers credentials, which only the brain's proxy may hold — it runs on the brain");
  if (egressEnforced(workspaceId) && !h.hello?.capabilities?.egress) throw new Error(`this workspace's egress is locked, and host ${h.hello?.name ?? hostId} runs no egress proxy (update it)`);
  if (h.hello && h.hello.platform !== "darwin") throw new Error(`host ${h.hello.name} is ${h.hello.platform}; terminals need a macOS host (Seatbelt)`);
  const mode = ws?.sandbox_mode ?? CONFIG.sandbox.defaultMode;
  if (mode !== "off" && h.hello && !h.hello.capabilities?.sandbox) throw new Error(`host ${h.hello.name} cannot sandbox (${mode}) — no sandbox-exec there`);
}

// Open an interactive PTY session running the chosen agent CLI, sandboxed to its workspace.
// - resumeId: revive an ended Chronos terminal (same row id, Claude --resume that id)
// - agentSessionId + resumeAgent: open a new Chronos terminal that --resumes a headless run's CLI session
/**
 * Model for a terminal opened without one: workspace default → fleet default. Leaving it null used
 * to mean "whatever the CLI profile says", which made most Desk spend land as unknown model.
 * Claude only: both defaults are claude aliases ("sonnet"/"opus"). Handed to cursor-agent they
 * override its own "auto" and hit Cursor's paid-model cap (every sonnet cursor terminal on
 * 2026-09-21 died at spawn this way); grok/codex reject them outright. Null lets those backends pick.
 */
export function defaultSessionModel(backend: string | null | undefined, wsDefault: string | null | undefined): string | null {
  if (getBackend(backend).name !== "claude-code") return null;
  return wsDefault ?? CONFIG.defaultModel ?? null;
}

/**
 * The model a terminal opened without one starts on: a fresh claude terminal on an investigation gets
 * the lighter model (src/kind-model.ts); anything else, and a reopen, keeps defaultSessionModel's.
 */
export function initialSessionModel(
  opts: { backend?: string | null; workspace_id?: string | null; goal_kind?: string | null; resumeId?: string; goals?: Array<string | { text: string; kind?: string | null }> | null },
  wsDefault: string | null | undefined,
): string | null {
  const first = opts.goals?.[0];
  const kind = opts.goal_kind ?? (first && typeof first === "object" ? first.kind ?? null : null);
  // Claude only, like defaultSessionModel: its aliases mean nothing to the other CLIs.
  const byKind = !opts.resumeId && getBackend(opts.backend).name === "claude-code" ? modelForKind(kind, opts.workspace_id) : null;
  return byKind ?? defaultSessionModel(opts.backend, wsDefault);
}

/** What `openSession` takes: a new terminal's fields plus how to open it. */
export type OpenSessionOpts = NewSession & {
    seed?: string;
    /** Free-text brief from the spawn dialog — folded into the seed under the goal. */
    description?: string | null;
    cols?: number;
    rows?: number;
    resumeId?: string;
    /** CLI transcript id (e.g. headless run.session_id) to --resume */
    agentSessionId?: string | null;
    resumeAgent?: boolean;
    /** A live terminal this one is about to replace (failover) — not counted against the cap. */
    replaces?: string | null;
    /** A live terminal on an OFFLINE computer this one takes over (host failover, host-failover.ts):
     *  not counted against the cap and admission-exempt — but NOT sticky to its
     *  host the way `replaces` is, because that host is exactly where it cannot run. */
    movedFrom?: string | null;
    /** More than one finish line, in the order they should be worked (src/goals.ts). The first one
     *  becomes the card's goal; `mc goal done` walks the rest. */
    goals?: Array<string | { text: string; kind?: GoalKind | null }> | null;
    /** Files the daemon staged before this terminal existed (src/capture.ts, by id): moved into its
     *  own drop dir once the row exists and named in its brief. Never from a request body. */
    stagedDrops?: string[] | null;
    /** Internal (openSession's retry): hosts that dropped while this open was spawning there. */
    avoidHosts?: string[] | null;
};

/**
 * A remote spawn lost its host mid-flight (the link dropped, or was already down) on a computer that
 * placement chose by itself — no pin, nothing sticky. Same message the caller always got; openSession
 * catches it once and opens the terminal elsewhere.
 */
export class HostDroppedError extends Error {
  constructor(message: string, readonly hostId: string, readonly sessionId: string) {
    super(message);
  }
}

/** The host link's own words for "that computer is gone" (brain-link.ts request / RemoteHost.spawnPty). */
export const HOST_GONE = /\blink down\b|\bis offline\b|\blink not writable\b/;

/**
 * Open a terminal (see openSessionOnce). When a host placement picked on its own drops while the
 * terminal is spawning there — a closed-lid laptop that woke for a few seconds — the open is placed
 * again without that host (usually: on the brain) instead of failing. Once: a second drop throws.
 */
export async function openSession(
  opts: OpenSessionOpts,
): Promise<Session & { duplicate_of?: DupGoal; account_notice?: { warning: string } }> {
  try {
    return await openSessionOnce(opts);
  } catch (e) {
    if (!(e instanceof HostDroppedError) || opts.avoidHosts?.includes(e.hostId)) throw e;
    console.warn(`[placement] ${e.sessionId.slice(0, 8)}: ${hostLabel(e.hostId)} dropped while the terminal was opening there (${e.message}) — placing it again without it`);
    return openSessionOnce({ ...opts, avoidHosts: [...(opts.avoidHosts ?? []), e.hostId] });
  }
}

async function openSessionOnce(
  opts: OpenSessionOpts,
): Promise<Session & { duplicate_of?: DupGoal; account_notice?: { warning: string } }> {
  ensurePtyHelper();
  // A terminal opened with a list is still opened with a goal: the first one is what the card, the
  // day's log and `spawn_goal` carry. The rest are queued onto the row right after it is created.
  // A goal typed as several lines IS a list — see splitGoalText.
  if (!opts.goals?.length && splitGoalText(opts.goal).length > 1) {
    opts = { ...opts, goals: splitGoalText(opts.goal) };
  }
  if (opts.goals?.length) {
    const first = opts.goals[0];
    opts = { ...opts, goal: typeof first === "string" ? first : first.text };
  }
  // Which computer this pty runs on, and whether it may (HOSTS.md phase 4, src/hosts/placement.ts).
  // One decision, before any row is written:
  //  - sticky: a reopen (resume, continue-headless), a failover stand-in, a ticket whose worktree is on
  //    one machine, or a brain directory the caller named, stays where that work is — or is refused
  //    with the reason. Never a silent move: the CLI transcript and the files live on that disk;
  //  - pinned: the computer the operator (or `mc session new --host`) chose;
  //  - otherwise the computer with the most headroom, the brain's reserve counted against it.
  // The machine governor rides along: an AGENT may not open a terminal onto a computer that is
  // already thrashing — another claude CLI on a load-38 box with full swap makes every existing
  // terminal slower and finishes nothing — judged per computer, on its own vitals. It is checked
  // BEFORE the per-workspace seat count, because seats are about one client's fair share and this is
  // about whether a machine can run a process at all. The operator is never refused: when he opens a
  // terminal by hand, that IS the priority. `created_by` is "operator" (or unset) for a Desk/API open
  // and the agent's handle otherwise. A stand-in for a walled terminal (`replaces`) is exempt for the
  // same reason the seat cap exempts it: it takes an existing terminal's place rather than adding a
  // process, and refusing it would strand the work on a dead CLI exactly when the machine is too busy
  // to notice. With one computer this is exactly the brain-only check it replaced, word for word.
  const openedBy = (opts.created_by ?? "operator").trim();
  const placed = placeTerminal(opts, openedBy);
  const targetHost = placed.host_id;
  const remote = targetHost !== LOCAL_HOST_ID;
  // Brain lock #1 again, as the design asks: placement checked policy and veto; this re-reads them
  // (and the host's link) at the last moment before anything is written for a remote spawn.
  if (remote) assertRemotePlacement(targetHost, opts.workspace_id ?? null, opts.backend ?? null, opts.resumeId || opts.replaces || null);
  // Guardrail: bound live sessions so a runaway agent can't fork unbounded terminals. Workers of a
  // Lead (`lead_id` set) count against THAT Lead's maxWorkers (CHRONOS_LEAD_MAX_WORKERS), not the
  // workspace seat cap — otherwise a Lead with >5 workers was impossible under the default of 6.
  // The Lead itself (and every terminal without a lead_id) still occupies a workspace seat.
  // Machine admission above still applies either way.
  if (opts.workspace_id) {
    // A stand-in for a walled terminal is opened BEFORE the walled one is closed — so the ticket's
    // worktree always has a live session on it — and must not be refused by the seat it is taking.
    const live = sessions
      .list({ workspace_id: opts.workspace_id, status: "live" })
      .filter((x) => x.id !== opts.replaces && x.id !== opts.movedFrom);
    if (opts.lead_id) {
      // A worker whose goal is ticked is finished work waiting to be closed, not a slot in use.
      const n = live.filter((x) => x.lead_id === opts.lead_id && !x.goal_done_at).length;
      const cap = CONFIG.leadDrive.maxWorkers;
      if (n >= cap) {
        throw new Error(
          `lead worker cap reached (${n}/${cap} unfinished) — tick finished ones (mc session done), close them (mc lead close-done) or raise CHRONOS_LEAD_MAX_WORKERS`,
        );
      }
    } else {
      const seats = live.filter((x) => !x.lead_id).length;
      const cap = setting<number>("limits.max_terminals", opts.workspace_id);
      if (seats >= cap) {
        throw new Error(
          `workspace session cap reached (${seats}/${cap}) — close a terminal or raise it in ⚙ Settings → Limits`,
        );
      }
    }
  }
  // A claude login known to be dead for this workspace (login-dead.ts, marked by the last terminal that
  // hit the wall): an agent's NEW terminal goes where a walled one fails over to — the first fallback
  // the workspace's allowlist permits, so no client work lands on a shared CLI login it did not allow —
  // or is refused. Never onto the dead profile to paint the same wall again. Never the operator's own
  // open (that terminal is how he logs in again), a reopen, or a stand-in.
  if (
    !remote && openedBy && openedBy !== "operator" && !opts.resumeId && !opts.replaces && !opts.movedFrom && !opts.agentSessionId &&
    getBackend(opts.backend).name === "claude-code"
  ) {
    const dead = loginDeadFor(opts.workspace_id, claudeDirFor(opts.workspace_id));
    if (dead) {
      const { loginDeadFallback } = await import("./terminal-failover.js");
      const fb = loginDeadFallback(opts.workspace_id);
      if ("why" in fb) {
        throw new Error(`refused: this workspace's Claude login is dead ("${dead.line}") and no fallback can take the terminal (${fb.why}) — the operator has to log in again`);
      }
      console.log(`[login-dead] new terminal (${openedBy}) → ${fb.to}${fb.model ? "/" + fb.model : ""}: this workspace's Claude login is dead ("${dead.line}")`);
      opts = { ...opts, backend: fb.to, model: fb.model };
    }
  }
  // Which CLIs this client may run. Enforced HERE rather than only in the Desk picker, because the
  // picker is one of several ways a terminal gets opened (`mc session new`, Robert, the API), and
  // the reason is a client boundary rather than a preference: cursor, grok and opencode have no
  // per-workspace config dir, so on a client workspace they would run that client's work through the
  // one shared login every other workspace uses.
  // Failover stand-ins (`replaces`) are exempt: the degrade ladder is an explicit operator choice
  // (workspace.fallback_backend + CHRONOS_TERMINAL_FALLBACK_BACKENDS) and must not be stranded by the
  // Desk picker's allowlist — same rule as terminal-failover.failoverUsable.
  // A backend switched off for this install (CHRONOS_BACKENDS_OFF) opens nothing: no workspace, no
  // failover stand-in and no revive is exempt.
  if (opts.backend && backendOff(opts.backend)) throw new Error(`\`${opts.backend}\` is switched off on this install (CHRONOS_BACKENDS_OFF)`);
  if (opts.workspace_id && opts.backend && !opts.replaces) {
    const ws0 = workspaces.get(opts.workspace_id);
    if (ws0 && !backendAllowed(ws0.backends, opts.backend)) {
      throw new Error(
        `${ws0.name} may not run \`${opts.backend}\` — allowed here: ${workspaceBackends(ws0.backends).join(", ")}`,
      );
    }
  }
  if (opts.agent_name) {
    const n = opts.agent_name.trim().toLowerCase();
    opts = { ...opts, agent_name: n };
    const taken = sessions.findByAgentName(n);
    if (taken) throw new Error(`agent_name \`${n}\` already in use by session ${taken.id.slice(0, 8)}`);
  }
  // resumeId → reopen an ended session in place (same id → transcript continues, Focus stays pinned).
  // agentSessionId (continue headless): pin Chronos session id to the CLI transcript id so Focus finds it.
  // Fresh sessions on a ticket get an isolated git worktree (resolveSessionCwd); resumes reuse the
  // worktree the row was created in (row.cwd) so the transcript and its files stay together.
  const wsEarly = opts.workspace_id ? workspaces.get(opts.workspace_id) : undefined;
  if (!opts.model) {
    const fallback = initialSessionModel(opts, wsEarly?.default_model);
    if (fallback) opts = { ...opts, model: fallback };
  }
  let row: Session;
  let cwd: string;
  if (opts.resumeId) {
    row = sessions.revive(opts.resumeId, opts.agent_name)!;
    cwd = row.cwd;
  } else if (opts.agentSessionId && opts.resumeAgent) {
    const existing = sessions.get(opts.agentSessionId);
    if (existing?.status === "live" && isLive(existing.id)) {
      return existing; // already open
    }
    if (existing) {
      row = sessions.revive(existing.id)!;
      cwd = row.cwd;
    } else if (remote) {
      // A remote row's cwd is the host's answer to the spawn below — never a brain path.
      cwd = "";
      row = sessions.create({ ...opts, cwd, id: opts.agentSessionId, host_id: targetHost });
    } else {
      cwd = sanitizeCwd(opts.cwd, opts.workspace_id) ?? (await resolveSessionCwd(opts));
      row = sessions.create({ ...opts, cwd, id: opts.agentSessionId });
    }
  } else if (remote) {
    cwd = "";
    row = sessions.create({ ...opts, cwd, host_id: targetHost });
  } else {
    cwd = opts.cwd || (await resolveSessionCwd(opts));
    row = sessions.create({ ...opts, cwd });
  }
  // Say where it went and why, once there was a choice to make (HOSTS.md phase 4): on the row for the
  // Desk card ("on m2 — most headroom"), in the log, and on the bus. A lone brain has nothing to say,
  // so a single-machine install's rows and logs read exactly as they did.
  if (placed.chose || remote) {
    const why = placed.reason;
    sessions.setPlacement(row.id, why);
    row = { ...row, placement: why };
    console.log(`[placement] ${row.id.slice(0, 8)} (${openedBy || "operator"}) → ${targetHost}: ${why}`);
    bus.publish({ topic: "session.placed", session_id: row.id, workspace_id: row.workspace_id, host_id: targetHost, reason: why });
  }
  // Files staged for it before it had an id ("Send to Chronos", src/capture.ts): into its own drop
  // dir — the one it is granted below — and into the brief, so the first prompt already points at
  // paths it can Read. Local only: a remote terminal's drop dir lives on its host.
  if (opts.stagedDrops?.length && !remote && !opts.resumeId) {
    const moved = claimStaged(opts.stagedDrops, ensureDropDir(row.id));
    if (moved.length) opts = { ...opts, description: [opts.description?.trim(), dropsBrief(moved)].filter(Boolean).join("\n\n") };
  }
  // Several finish lines, queued at spawn (src/goals.ts). The row keeps mirroring the FIRST one, so
  // everything downstream — the card, the title, the phase — sees a terminal with one goal; the list
  // only shows itself in the seed below and when the agent ticks one off.
  if (!opts.resumeId && opts.goals?.length) {
    setGoals(
      row.id,
      // The shape of work typed in the spawn dialog belongs to the FIRST goal — it is the one that
      // was on the card when the operator picked it. Without this the mirror would write a null kind
      // straight back over it and the card would lose its chip.
      opts.goals.map((g, i) =>
        typeof g === "string"
          ? { text: g, kind: i === 0 ? opts.goal_kind ?? null : null }
          : { ...g, kind: g.kind ?? (i === 0 ? opts.goal_kind ?? null : null) },
      ),
      "seed",
    );
    row = sessions.get(row.id)!;
  }
  const backend = getBackend(opts.backend);
  const ws = wsEarly;
  const pinnedDir = ws?.config_dir ?? CONFIG.profiles[CONFIG.defaultProfile] ?? CONFIG.profiles.claude;
  const pinnedProfile = profileNameFor(ws?.config_dir, CONFIG.profiles, CONFIG.defaultProfile);
  // A walled account hands a NEW claude terminal to its sibling login (profile-route.ts). The wall is
  // read here on the brain either way; a remote host switches only to a sibling it reports having, and
  // gets it by NAME (it resolves its own dir). `configDir` stays the brain dir of that account.
  const routed = backend.name !== "claude-code"
    ? { dir: pinnedDir, reason: null, profile: pinnedProfile, note: null }
    : remote
      ? routeProfileForHost(pinnedDir, pinnedProfile, opts.workspace_id, hostProfiles(targetHost))
      : { ...routeConfigDir(pinnedDir, opts.workspace_id), profile: pinnedProfile, note: null };
  const configDir = routed.dir;
  const onHost = remote ? ` (on ${targetHost})` : "";
  if (routed.reason) console.log(`[profile-route] ${row.id.slice(0, 8)}${onHost}: ${routed.reason}`);
  if (routed.note) console.log(`[profile-route] ${row.id.slice(0, 8)}${onHost}: ${routed.note}`);
  // Profile prep runs on the machine the CLI runs on. For a remote host that is `prepare()` inside
  // its spawn (hostd/terminals.ts) — the brain's own profile dirs are not the ones that CLI reads.
  if (!remote) {
    installMcSkill(configDir); // claude agents: skill in the config dir
    installCardHooks(backend.name, configDir, childEnv(ws).CURSOR_CONFIG_DIR);
    if (backend.name === "cursor-agent") ensureCursorNoSend(childEnv(ws).CURSOR_CONFIG_DIR); // no agent sends (no-send.ts)
    // claude asks "trust this folder?" on its first visit to any cwd, and a seeded terminal has no one
    // to tap Yes — answer it here, in the profile, before the spawn (see claude-trust.ts).
    if (backend.name === "claude-code" && ensureTrustedCwd(configDir, cwd) === "added")
      console.log(`[terminal] pre-trusted ${cwd} in ${path.basename(configDir)}`);
    // …and its one-time "Bypass Permissions mode" warning, for a profile that never answered it.
    if (backend.name === "claude-code" && ensureBypassAccepted(configDir) === "added")
      console.log(`[terminal] pre-accepted bypass-permissions mode in ${path.basename(configDir)}`);
    // grok asks the same question per folder (one account, ~/.grok, no per-workspace home) and types
    // the seed into the dialog when nobody answers — the pager quits on it (see grok-trust.ts).
    if (backend.name === "grok" && ensureGrokTrustedCwd(cwd) === "added")
      console.log(`[terminal] pre-trusted ${cwd} in ${grokHome()}`);
    await syncAgentsMd(cwd);   // cursor/other agents: AGENTS.md in the repo root (in sync with the skill)
  }
  const denyDirs = opts.workspace_id ? workspaces.isolationDenyDirs(opts.workspace_id) : [];
  const mode = (ws?.sandbox_mode as any) ?? CONFIG.sandbox.defaultMode;
  // Repo-scoped ★ memos load only for their repos: use the session's repo, falling back to its
  // ticket's repo (a ticket terminal may carry only ticket_id) — same resolution as resolveSessionCwd.
  const ctxRepoId = row.repo_id ?? (row.ticket_id ? tickets.get(row.ticket_id)?.repo_id ?? null : null);
  const ctx = opts.workspace_id ? [agentContext(opts.workspace_id, ctxRepoId), sharedReposBlock(opts.workspace_id, { paths: !remote })].filter(Boolean).join("\n\n") : "";
  // This spawn bakes today's memory into the prompt: only changes after now need a notice (memory-tree.ts).
  if (opts.workspace_id) markMemorySeen(row.id);
  // Ticket-bound Desk terminals get the same relevance pointers dispatched jobs get (tickets.ts):
  // FTS on the ticket's title surfaces the memos/skills worth reading in full before starting.
  const relTicket = row.ticket_id ? tickets.get(row.ticket_id) : undefined;
  const rel = ws && relTicket ? relevanceBlock(ws, relTicket.title, [], relTicket.key, { source: "spawn", session_id: row.id }) : "";
  // Every backend gets the Focus reporting contract; CLIs with a system-prompt channel carry it there,
  // the rest get it folded into the seed below. Claude and cursor let us pin the transcript id.
  const pinsSession = backend.pinsSession === true;
  // A worker of a live Lead is TOLD so (LEADS.md): without it the only thing it knew about its Lead
  // was that something typed into it occasionally, its only way to report was to stop and be scraped,
  // and its `mc ask-robert` went over its Lead's head to Robert.
  const leadBlock = leadWorkerBlock(row);
  // A Lead's persona goes first, ahead of the standing Focus/worktree contract (LEADS.md): it is
  // WHO the terminal is before it is told how to report. A worker's Lead block sits in the same slot
  // for the same reason — whose worker it is comes before how it reports.
  // Which computer it is on, when that is not the operator's own Mac: localhost, files, the browser
  // and dev servers all mean THAT machine (agents/_blocks/on-host.md). Nothing on the brain.
  const hostBlock = onHostBlock(targetHost);
  // What is missing on this machine right now — the agent Chrome down, a python module, `mc` — as one
  // line, so the agent does not spend turns finding out (terminal-preflight.ts). Local spawns only: a
  // remote terminal's machine is not the one this would probe. Bounded; "" when all is well.
  const preflight = remote ? "" : await terminalPreflight(ws);
  // The operator's one exception to DRAFT EVERYWHERE (outreach.ts): the Lead he named here, right after the rule.
  const outreach = outreachBlock(row, opts.workspace_id);
  // A Lead in a workspace that runs as a company is told its seat, objectives and open requests
  // (COMPANY.md → What agents are told) right after its persona — who it is in the org comes next.
  const companyBlk = companyBlockFor(row, !!row.workspace_id && settingOn("company.enabled", row.workspace_id));
  const sysArg = backend.appendsSystem
    ? ([row.role === "lead" ? agentPrompt("lead") : null, companyBlk, leadBlock, isInboxAuto(row) ? INBOX_AUTO_RULES : null, FOCUS_CONTRACT, outreach, hostBlock, browserBlock(), artifactChoiceBlock(backend.name, opts.workspace_id), preflight, ctx, rel].filter(Boolean).join("\n\n") || null)
    : null;
  // Seed the conversation: the ticket context (or a passed seed) is typed in once the CLI has booted.
  // Defined here (a remote spec carries it) but, for a local terminal, still EVALUATED after the spawn
  // below, exactly where it always was — the ticket's notes gain a line in between (bindTicket).
  // Precedence: an explicit seed, else a ticket's own brief, else the Desk intent (goal + kind +
  // description) — a terminal spawned with a goal starts working on it without a second paste.
  // A brief with no goal is still a first prompt: the Desk's goal field is optional, so "nothing to
  // type in" means neither one was filled — not that the goal box was left empty.
  const composeSeed = (): string | null => {
    let seed =
      opts.seed ??
      (row.ticket_id
        ? ticketSeed(row.ticket_id, remote)
        : (row.goal || opts.description?.trim()) && !opts.resumeId
          ? (row.role === "lead"
              ? `You are the LEAD for this goal in ${ws?.name ?? "this workspace"}. Read your instructions above, then start.\n\n` +
                deskSeed(row.goal ?? "", row.goal_kind ?? null, opts.description, sessionGoals.list(row.id), row.ship, trialProtocol(row.goal_kind, opts.workspace_id))
              : deskSeed(row.goal ?? "", row.goal_kind ?? null, opts.description, sessionGoals.list(row.id), row.ship, trialProtocol(row.goal_kind, opts.workspace_id)))
          : null);
    // Backends without a system-prompt channel (cursor) get the standing notes + Focus contract folded
    // into the seed instead — but only when there's an actual task/context to run (never paste the
    // contract alone into a bare exploratory chat).
    // A resumed chat already carries them from its first prompt: pasting them again would be a new turn.
    if (!backend.appendsSystem && !opts.resumeId && (seed || ctx)) {
      const pre = [companyBlk, leadBlock, isInboxAuto(row) ? INBOX_AUTO_RULES : null, FOCUS_CONTRACT, outreach, hostBlock, browserBlock(), preflight, ctx].filter(Boolean).join("\n\n");
      seed = pre + (seed ? `\n\n--- Your task ---\n${seed}` : "");
    }
    return seed;
  };
  let term: PtyHandle;
  let env: Record<string, string>;
  /** Local spawns only: the wall below, kept on the live entry (TerminalWall). */
  let wall: TerminalWall | undefined;
  let cliSessionId: string | null;
  let spawnSessionId: string | null;
  /** A remote terminal's seed is typed host-side; composed before the spawn so it rides in the spec. */
  let remoteSeed: string | null = null;
  if (!remote) {
    // Workspace = the access boundary: let a ticket terminal read/write EVERY repo in its workspace
    // (cross-repo work), not just cwd, plus the workspace's ticket-files dir (~/chronos is another
    // workspace's denied root, so it must be re-granted explicitly). Repo is optional — a no-repo
    // session lands in the first repo or home and can still reach them all. Both walls get the dirs:
    // OS sandbox (addDirs) + claude (--add-dir).
    // Also every repo's WORKTREE ROOT, not just the repo: a Desk terminal claims its worktree
    // mid-session (`mc worktree`, once it knows which repo it needs), long after this profile is
    // baked into the pty and can no longer be widened. Under `guard` the write happens to be allowed
    // anyway — guard is `allow default` plus targeted denies — but `strict` is an allowlist, and
    // without this line a strict workspace's agent would `cd` into its worktree and get "Operation
    // not permitted" on every write, with nothing explaining why. Granting the ROOT (not a specific
    // worktree) is what makes it work for whichever repo the agent turns out to need.
    // Shared-in repos (repo_shares) count as the workspace's own here — reachable, worktree root
    // writable — and, like every own repo, their main checkout is read-only (sharedCheckouts below).
    const reachable = opts.workspace_id ? repos.accessible(opts.workspace_id) : [];
    const ticketsDir = ws ? ensureWsTicketsDir(ws.slug) : null;
    const repoDirs = opts.workspace_id
      ? [
          ...reachable.flatMap((r) =>
            r.path && fs.existsSync(r.path) ? [r.path, ensureWorktreeRoot(r.path)].filter((p): p is string => !!p) : [],
          ).filter((p) => p !== cwd),
          ...(ticketsDir ? [ticketsDir] : []),
        ]
      : [];
    // …and this terminal's own drop dir (src/drops.ts): where a file the operator drags from Finder
    // onto the stage is written. Both walls again — without the `--add-dir` claude asks permission to
    // Read a path outside its cwd, and the point of a drop is that the path just works. Added
    // unconditionally, like wsTicketsDir above, and created here so `--add-dir` (claude AND cursor)
    // never points at a path that does not exist yet.
    repoDirs.push(ensureDropDir(row.id));
    // …and the workspace's folder in the operator's Downloads (src/downloads.ts), where a file for him
    // goes: both walls again (strict writes nowhere else), its path in MC_DOWNLOADS. Every other
    // workspace's folder is in denyDirs (isolationDenyDirs).
    const downloads = opts.workspace_id ? workspaces.ensureDownloadsDir(opts.workspace_id) : null;
    if (downloads) repoDirs.push(downloads);
    // claude 2.1.326 asks "Adding a new directory … trust?" at startup for every --add-dir it has no
    // trust record for, and a seeded terminal has nobody to answer (2026-11-17: every new terminal sat
    // on it, brief unsent). The tickets folder stays a sandbox grant only; claude still asks about it
    // inside the sandbox whatever the record says. Every folder claude does get is trusted first
    // (claude-trust.ts).
    // Nor any folder whose git root the sandbox denies (claude-trust.ts repoRootDenied): it asks about
    // those whatever the trust records say.
    const cliDirs = backend.name === "claude-code" ? claudeAddDirs(repoDirs, [ticketsDir], mode !== "off" ? denyDirs : []) : repoDirs;
    if (backend.name === "claude-code" && ensureTrustedDirs(configDir, claudeTrustTargets(cwd, cliDirs, DROP_ROOT)) === "added")
      console.log(`[terminal] pre-trusted ${cliDirs.length} added dir(s) in ${path.basename(configDir)}`);
    // CLI session id for transcript: prefer agentSessionId (headless continue), else Chronos row id.
    // Every workspace repo's MAIN checkout is read-only to the agent, whatever it was spawned in. Two
    // terminals pointed at one repo would otherwise share a working tree, and one's `git checkout`
    // swaps the files under the other mid-edit (inventory-docs, 2026-09-14). An agent that means to
    // change a repo claims its own worktree (`mc worktree`, created by the daemon, outside the sandbox)
    // and works there. Only real main checkouts: `.git` a directory, so a repo registered at a worktree
    // or a non-git folder (nowhere to claim a worktree from) stays writable.
    // A repo shared in from another workspace is no exception: its borrower claims a worktree too.
    const sharedCheckouts = opts.workspace_id ? mainCheckouts(reachable.map((r) => r.path)) : [];
    // …with `.claude/worktrees` re-granted for claude's own subagent worktrees, usable only once
    // `.claude` exists — which the deny would refuse the agent to create (agent-prep.ts).
    if (backend.name === "claude-code" && mode !== "off") for (const c of sharedCheckouts) await ensureClaudeWorktreesDir(c);
    const doResume = !!(opts.resumeId || opts.resumeAgent);
    // Pin / resume id for CLIs that store the transcript under a UUID we choose (claude, cursor, grok).
    // Bus/Focus stay keyed by this Chronos id. Grok before pinning minted its own UUID under cwd —
    // resolve that on-disk id for the spawn args only so Desk reopen continues the real chat
    // (grok-resume.ts) without retargeting focus.event session_id.
    cliSessionId = pinsSession ? (opts.agentSessionId || row.id) : null;
    spawnSessionId = cliSessionId;
    if (backend.name === "grok" && doResume && cliSessionId) {
      const siblings = sessions
        .list({ limit: 200 })
        .filter((s) => s.backend === "grok" && s.cwd === cwd && s.id !== row.id)
        .map((s) => ({ id: s.id, createdAt: s.created_at }));
      spawnSessionId = resolveGrokResumeId({
        cwd,
        sessionId: cliSessionId,
        createdAt: row.created_at,
        siblings,
      });
    }
    const iArgs = backend.interactiveArgs
      ? backend.interactiveArgs(opts.model ?? null, sysArg, cliDirs, spawnSessionId, doResume)
      : [];
    // An auto-opened inbox terminal: the CLI itself refuses merges, deploys and messaging (inbox-guard.ts).
    if (isInboxAuto(row) && backend.name === "claude-code") mergeDeny(iArgs, inboxAutoDenyArgs(openMessageServers(childEnv(ws)))[1]);
    // What every request of this terminal re-sends before it has done anything (lean-prompt.ts).
    if (backend.name === "claude-code") iArgs.push(...leanClaudeArgs(configDir, opts.workspace_id ?? null));
    // A Slack that is not this workspace's own (a shared profile's login) never reaches it (slack-wall.ts).
    if (backend.name === "claude-code") wallForeignSlack(iArgs, opts.workspace_id ?? null);
    // The one send (no-send.ts): a Slack DM to the operator, when this workspace names his ids — after
    // leanClaudeArgs, so the gate's hook joins the one --settings. Never in a terminal that opened by itself.
    const selfDm = backend.name === "claude-code" && !isInboxAuto(row)
      ? openSlackSelfSend(iArgs, operatorSlackIds(childEnv(ws)), { profileDir: configDir })
      : null;
    // Credential stores this client is trusted with (Globex ↔ ~/.config/gcloud, so `bq` can auth).
    // Empty for every workspace that hasn't been given one explicitly.
    const allowSecrets = workspaceSandboxAllow(ws?.sandbox_allow);
    // Its standing brief goes to the CLI as a file only this terminal may read — never in its command
    // line, which any process on the Mac can list (prompt-file.ts). Removed when the terminal exits.
    const prompt = appendPromptToFile(iArgs, { scope: opts.workspace_id ?? null });
    // pinnedDir: on a sibling login, a workspace pinned to the operator's profile keeps his Claude home.
    const sandboxed = sandboxWrap(mode, cwd, repoDirs, configDir, denyDirs, backend.bin(), prompt.args, egressLocked(opts.workspace_id), sharedCheckouts, allowSecrets, { pinnedDir });
    // …and `nice` OUTSIDE the sandbox wrapper: this CLI and everything it forks (vitest, tsc, its own
    // subagents) run below the Desk webview and the daemon. One wrap for every way a terminal is
    // opened — fresh, reopened, resumed, or a failover stand-in — since they all land here.
    const { cmd, cmdArgs } = niceWrap(sandboxed.cmd, sandboxed.cmdArgs);

    env = {
      ...childEnv(ws),
      ...backend.env({} as any, configDir),
      ...(backend.name === "claude-code" ? leanClaudeEnv(opts.workspace_id ?? null) : {}),
      ...mcEnv(opts.workspace_id, opts.repo_id, row.ticket_id),
      ...(downloads ? { MC_DOWNLOADS: downloads } : {}),
      // Where its one allowed send goes (no-send.ts): unset = the gate is shut, so it drafts.
      ...(selfDm ? { MC_OPERATOR_SLACK_DM: selfDm } : {}),
      // Lets the agent talk about ITSELF: `mc state working|blocked|done`, `mc goal set "…"`.
      MC_SESSION: row.id,
      ...egressEnv(opts.workspace_id),
      // A Lead (LEADS.md): its own credential to type into other terminals of this workspace
      // (MC_LEAD_TOKEN → x-mc-lead), the handle `mc session new` signs its workers' created_by with
      // (MC_AGENT_NAME, overriding mcEnv's plain agent naming), and a flag a worker can check to
      // refuse ever opening a Lead of its own.
      ...(row.role === "lead"
        ? { MC_LEAD_TOKEN: sessions.leadToken(row.id) ?? "", MC_AGENT_NAME: `lead:${row.id.slice(0, 8)}`, MC_LEAD: "1" }
        : {}),
      // …and, on a WORKER, which Lead it belongs to. An id, not a credential: it grants nothing (the
      // daemon resolves the Lead from the worker's own row) and only lets `mc` say whose worker this is.
      ...(leadBlock && row.lead_id ? { MC_LEAD_ID: row.lead_id } : {}),
    } as Record<string, string>;
    // The same profile, env, cwd and nice the pty gets on the next line — what a run-ask reuses.
    wall = Object.freeze({ profile: sandboxed.profile, env: Object.freeze({ ...env }), cwd, nice: CONFIG.agentNice });
    // Through the row's host (HOSTS.md): today always the brain, which is node-pty's spawn exactly as
    // before. `pid` is a process id on THAT host, which is why the row carries host_id beside it.
    try {
      term = await hostFor(row).spawnPty({
        id: row.id,
        cmd,
        args: cmdArgs,
        cwd,
        env,
        cols: opts.cols ?? 100,
        rows: opts.rows ?? 30,
      });
    } catch (e) {
      prompt.cleanup();
      throw e;
    }
    term.onExit(prompt.cleanup);
    sessions.setPid(row.id, term.pid ?? null);
  } else {
    // A remote host (HOSTS.md phase 3): the same decisions, sent as intent. The host resolves the
    // checkout, worktree, profile dir, sandbox and env base on its own disk (hostd/terminals.ts).
    const doResume = !!(opts.resumeId || opts.resumeAgent);
    cliSessionId = pinsSession ? (opts.agentSessionId || row.id) : null;
    spawnSessionId = cliSessionId;
    // What a local spawn's env would carry, minus what only the brain can reach (the egress proxy on
    // its loopback) — buildRemoteSpawnSpec then strips the base the host supplies and rewrites home paths.
    env = {
      ...childEnv(ws),
      ...Object.fromEntries(Object.entries(backend.env({} as any, configDir)).filter(([, v]) => v !== configDir)),
      ...mcEnv(opts.workspace_id, opts.repo_id, row.ticket_id, targetHost),
      MC_SESSION: row.id,
      ...(row.role === "lead"
        ? { MC_LEAD_TOKEN: sessions.leadToken(row.id) ?? "", MC_AGENT_NAME: `lead:${row.id.slice(0, 8)}`, MC_LEAD: "1" }
        : {}),
      ...(leadBlock && row.lead_id ? { MC_LEAD_ID: row.lead_id } : {}),
    } as Record<string, string>;
    remoteSeed = composeSeed();
    const t = row.ticket_id ? tickets.get(row.ticket_id) : undefined;
    const repo = (row.repo_id ? repos.get(row.repo_id) : undefined) ?? (t?.repo_id ? repos.get(t.repo_id) : undefined);
    // Continuing a headless run that ran on this host: claude files its transcript per cwd, so the
    // terminal must start where that run ran — the directory the host reported for it (runs.cwd).
    const fromRun = opts.agentSessionId && opts.resumeAgent ? runs.bySession(opts.agentSessionId) : undefined;
    const runCwd = fromRun && fromRun.host_id === targetHost ? fromRun.cwd ?? null : null;
    const { spec, dropped } = buildRemoteSpawnSpec({
      sessionId: row.id,
      workspace: ws ? { id: ws.id, slug: ws.slug } : null,
      backend: backend.name,
      model: opts.model ?? null,
      role: row.role ?? "human",
      cliSession: spawnSessionId,
      resume: doResume,
      repo: repo ? { id: repo.id, git_remote: repo.git_remote } : null,
      // Shared-in repos too: the host grants them like own repos, main checkout read-only (hostd/terminals.ts).
      wsRepos: opts.workspace_id ? repos.accessible(opts.workspace_id).map((r) => ({ id: r.id, git_remote: r.git_remote })) : [],
      worktree: t && repo ? { branch: ticketBranch(t.key), base: repo.default_branch } : null,
      // Only a path the HOST reported: this row's cwd or claimed worktree (a resume), or those of the
      // terminal this one stands in for on the same host (failover). Never a brain-chosen directory.
      resumeCwd: hostReportedCwd(opts.cwd, doResume ? row : null, opts.replaces ? sessions.get(opts.replaces) : undefined, targetHost) || runCwd,
      profile: routed.profile,
      // The host locks to ITS proxy (phase 5): the workspace's mode decides, not the brain's listener.
      sandbox: { mode, allowRaw: parseAllowRaw(ws?.sandbox_allow), egressLocked: egressEnforced(opts.workspace_id) },
      egress: egressPolicy(opts.workspace_id),
      system: sysArg,
      env,
      nice: CONFIG.agentNice,
      cols: opts.cols ?? 100,
      rows: opts.rows ?? 30,
      seed: remoteSeed,
      seedEnterMs: seedEnterMsFor(backend.name),
      brainHome: os.homedir(),
      brainPaths: [process.cwd(), configDir],
      // The host's profile of the same name carries the same shared login: same wall (slack-wall.ts).
      deny: backend.name === "claude-code" && slackWalled(opts.workspace_id ?? null) ? slackWallRules() : [],
    });
    if (dropped.length) console.warn(`[terminal] remote ${row.id.slice(0, 8)}: not sent to host ${targetHost} (brain-only paths): ${dropped.join(", ")}`);
    // HOSTS.md's rule, checked on every spawn rather than trusted: no brain path reaches a host.
    const leaks = brainPathsIn(spec, [os.homedir(), process.cwd(), configDir, ...(opts.workspace_id ? repos.accessible(opts.workspace_id).map((r) => r.path) : [])]);
    if (leaks.length) {
      sessions.end(row.id, "spawn refused: brain path in remote spec");
      throw new Error(`refusing to send brain paths to host ${targetHost}: ${leaks.join("; ")}`);
    }
    try {
      term = await hostFor(row).spawnPty(spec);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      // The host's own veto (lock #2) refused: placement put a workspace where it is not allowed.
      if (msg.startsWith("veto:")) {
        console.warn(`[terminal] POLICY VIOLATION: host ${targetHost} refused ${ws?.slug ?? "?"} — ${msg}`);
        bus.publish({ topic: "host.policy_violation", host_id: targetHost, workspace_id: ws?.id ?? null, session_id: row.id, reason: msg });
      }
      sessions.end(row.id, `spawn failed on host ${targetHost}`);
      // Nobody tied it to that computer and the computer is simply gone: openSession places it again.
      if (placed.movable && HOST_GONE.test(msg)) {
        throw new HostDroppedError(`host ${targetHost}: ${msg}`, targetHost, row.id);
      }
      throw new Error(`host ${targetHost}: ${msg}`);
    }
    // Where the host put it — a path on THAT machine, and what a later --resume must start in.
    if (term.cwd) { cwd = term.cwd; sessions.setCwd(row.id, cwd); }
    sessions.setPid(row.id, term.pid ?? null);
  }

  // Ticket binding: mark the ticket as actively worked + record which session/backend is on it.
  // (A ticket can carry several live sessions — multiple agents/terminals — so we never "unclaim".)
  if (row.ticket_id) {
    bindTicket(row.ticket_id, row, backend.name, opts.role ?? "human", "opened");
  }

  // Ticket sessions already have a meaningful name (the ticket); seed it so titleDone is satisfied.
  // Bare chats get an instant title from the first submitted line. Their first Understanding can
  // refine the card without a separate helper-model call (desk-title.ts).
  const ticketTitle = row.ticket_id ? tickets.get(row.ticket_id)?.title ?? null : null;
  if (ticketTitle) sessions.setMeta(row.id, { title: ticketTitle });
  else if (opts.title) sessions.setMeta(row.id, { title: opts.title });
  // A Lead's card reads "Lead · <goal>" so it stands out on the wall from its own workers.
  else if (row.role === "lead" && (row.goal ?? "").trim()) sessions.setMeta(row.id, { title: `Lead · ${(row.goal ?? "").trim()}` });

  // Focus tails the CLI transcript by session id (must match --resume / --session-id). Bus events
  // always use the Chronos row id; legacy grok may need transcriptSessionId for the on-disk UUID.
  const focusSessionId = cliSessionId || row.id;
  const focusCtx: FocusCtx = {
    sessionId: focusSessionId,
    backend: backend.name,
    cwd,
    configDir,
    sinceMs: Date.now(),
    cursorConfigDir: env.CURSOR_CONFIG_DIR,
    ...(spawnSessionId && spawnSessionId !== focusSessionId ? { transcriptSessionId: spawnSessionId } : {}),
    // A remote CLI writes its transcript on its host, which streams it into this mirror.
    ...(remote ? { transcriptFile: mirrorFile(row.id), hostName: hostLabel(targetHost) } : {}),
  };
  const entry = installLive(row, term, focusCtx, { titleDone: !!ticketTitle, backendName: backend.name, configDir, workspaceId: opts.workspace_id ?? null, remote });
  if (wall && !remote) entry.wall = wall;

  const seed = remote ? remoteSeed : composeSeed();
  if (seed) {
    // A revive's continue-nudge is not the terminal's first prompt: keep the one it was opened with.
    if (!opts.resumeId) sessions.setMeta(row.id, { first_prompt: seed });
    // Typed by the daemon — the transcript will say the operator typed it (turn-source.ts).
    const seedKind: InjectKind = !opts.resumeId ? "seed" : seed === REVIVE_NUDGE ? "revive" : openedBy === "continuation" ? "continuation" : "system";
    markInput({ session_id: row.id, workspace_id: opts.workspace_id ?? null, kind: seedKind, by: openedBy, text: seed });
    // A remote host types it itself, next to the pty (it rode in the SpawnSpec).
    // (term-seed.ts: wait for the input box, then one paste and its own Enter.)
    if (!remote) typeSeed({ write: (d) => entry.pty.write(d), lastOut: () => entry.lastOut, modes: entry.modes, gone: () => live.get(row.id) !== entry, cooked: () => ttyCooked(entry.pty) }, seed, backend.name);
  }

  indexSession(row.id);
  bus.publish({ topic: "session.started", session_id: row.id });
  const opened = sessions.get(row.id)!;
  // A Lead taking a seat (open or revive) hears the requests that waited for it: ONE digest
  // (src/company/deliver.ts). Lazy: deliver.ts reaches robert-drive, which imports this module.
  if (opened.role === "lead" && opened.agent_name && companyBlk)
    void import("./company/deliver.js").then((m) => m.deliverBacklog(opened)).catch((e) => console.error("[company] backlog", e?.message ?? e));
  // Same job as a terminal already live in this workspace (src/dup-goal.ts)? Warn, never refuse: the
  // opener reads it in the response, Robert on his queue. A reopen, stand-in or move is the same
  // terminal's own work coming back, not a second copy of it.
  // The pty is already up: a check that throws is logged, never turned into a failed open.
  const fresh = !opts.resumeId && !opts.replaces && !opts.movedFrom && !(opts.agentSessionId && opts.resumeAgent);
  let dup: DupGoal | null = null;
  try {
    dup = fresh ? dupGoal(opened) : null;
  } catch (e: any) {
    console.error("[dup-goal] check failed", e?.message ?? e);
  }
  // Its account is out, or nearly through its 5-hour window (src/account-hold.ts)? Same rule: say it.
  let accountWarning: string | null = null;
  try {
    accountWarning = fresh && backend.name === "claude-code" ? accountNotice(configDir) : null;
  } catch (e: any) {
    console.error("[account-hold] notice failed", e?.message ?? e);
  }
  const withNotice = accountWarning ? { ...opened, account_notice: { warning: accountWarning } } : opened;
  if (!dup) return withNotice;
  console.warn(`[dup-goal] ${row.id.slice(0, 8)} looks like ${dup.id.slice(0, 8)} (${dup.score.toFixed(2)})`);
  void tellRobertDup(opened, dup).catch((e) => console.error("[dup-goal] Robert notice failed", e?.message ?? e));
  return { ...withNotice, duplicate_of: dup };
}

/**
 * Put a spawned pty on the Desk: the Live entry, its Focus tail, and the output and exit paths every
 * terminal shares. A local spawn, a remote spawn and a remote terminal re-adopted after a brain
 * restart all come through here, so a terminal on another host reaches the wall, the screen mirror,
 * turn detection and the close-out through exactly the code a local one does.
 */
function installLive(
  row: Session,
  term: PtyHandle,
  focusCtx: FocusCtx,
  w: { titleDone: boolean; backendName: string; configDir: string; workspaceId: string | null; remote: boolean; startedAt?: number; adopted?: boolean },
): Live {
  const cwd = focusCtx.cwd;
  const configDir = w.configDir;
  const backendName = w.backendName;
  const entry: Live = {
    pty: term, buffer: "", pending: "", clients: new Set(), focusCtx,
    // History only where a snapshot is served from it: a remote terminal replays raw (resync).
    screen: new ScreenMirror(term.cols, term.rows, w.remote ? 0 : SCROLLBACK), modes: new ModeTracker(),
    inbuf: "", titleDone: w.titleDone,
    lastOut: Date.now(), lastIn: w.adopted ? 0 : Date.now(), startedAt: w.startedAt ?? Date.now(), quiet: false,
    remote: w.remote,
  };
  live.set(row.id, entry);

  // Focus view: tail this session's transcript → plain-English feed on the bus (focus.ts, per-backend).
  startFocus(focusCtx);

  term.onData((d) => {
    entry.buffer += d;
    // Trim at 2× and cut back to 1×: slicing 256KB on *every* chunk of a chatty pty was constant
    // GC churn in the same process that serves the sockets. Replay always sends ≤ BUF_CAP (replayTail).
    if (entry.buffer.length > BUF_CAP * 2) entry.buffer = entry.buffer.slice(-BUF_CAP);
    entry.pending += d;
    entry.modes.feed(d);
    entry.screen.write(d);
    if (!entry.flushT) entry.flushT = setTimeout(() => flushOut(entry), FLUSH_MS);
    markBusy(row.id, entry); // working ↔ waiting for the Desk wall
  });
  term.onExit(() => {
    if (entry.quietTimer) clearTimeout(entry.quietTimer);
    if (entry.flushT || entry.paceT) flushOut(entry); // last bytes reach the wall
    // Keep tailing briefly so the agent's trailing "Summary:" lines get picked up before we stop.
    // …unless the same id is live again by then (promoteToLead reopens it at once): that tail is its.
    setTimeout(() => { if (!live.has(row.id)) stopFocus(row.id); }, 2000);
    const transcript = entry.buffer;
    // Consume the last appended transcript records before the process-local Focus cache feeds the
    // closing digest. This stays incremental; it never reparses the full transcript on the event loop.
    try { refreshLiveFocus(row.id); } catch {}
    // Freeze the ledger BEFORE the row goes cold: turns, tokens, dollars, lines, and the branch the
    // work landed on. The transcript is still on disk right now; in a month it may not be.
    // (A remote terminal's cwd is a path on its host: there is no branch to read from here.)
    try { snapshotUsage(row.id, w.remote ? {} : { cwd }); } catch {}
    // A seeded terminal that dies in seconds with its goal unticked is a Chronos incident, not a
    // closed chat: the screen it died on is the evidence, and it is gone the moment we dispose it.
    try {
      const cur = sessions.get(row.id);
      const aliveMs = Date.now() - entry.startedAt;
      if (cur && isEarlyDeath({ aliveMs, seeded: !!cur.first_prompt, killed: !!entry.killed, goalDone: !!cur.goal_done_at }))
        reportEarlyDeath(cur, aliveMs, entry.screen.snapshot().lines);
    } catch {}
    sessions.end(row.id);
    live.delete(row.id);
    entry.screen.dispose();
    // Questions this terminal was blocked on can never be answered now — nothing is listening. Drop
    // them rather than leaving open asks on the fleet board pointing at a dead pty. (The watch, if
    // any, is left armed on purpose: the sweeper owes this terminal one closing report first.)
    // Late import — ask-robert.ts reads this module's focusEvents, and a static cycle here would
    // have terminal.ts half-initialised at its top level.
    void import("./ask-robert.js").then((m) => m.cancelSessionAsks(row.id)).catch(() => {});
    // One haiku boot for both: search summary+tags AND (auto-memory) durable learnings.
    runExitDigest(row.id, w.workspaceId, configDir, digestText(row.id, transcript));
    // If no other live session is still on this ticket, log that the terminal closed and reclaim the
    // worktree — only if clean and no build is mid-run (cleanupWorktree no-ops on a dirty tree).
    if (row.ticket_id && !entry.restarting && !sessions.list({ ticket_id: row.ticket_id, status: "live" }).length) {
      try { appendNote(row.ticket_id, `terminal session closed (${backendName})`, "system"); } catch {}
      const repo = row.repo_id ? repos.get(row.repo_id) : undefined;
      const latest = runs.latestForTicket(row.ticket_id);
      const buildRunning = latest?.status === "running" || latest?.status === "queued";
      // A remote terminal's worktree is on its host, under that host's checkout: the host removes it
      // by the same rule (clean only), or keeps it for the reaper while it is offline.
      if (repo?.path && !buildRunning && !w.remote) void cleanupWorktree(repo.path, cwd);
      else if (repo && !buildRunning && w.remote && row.host_id) void cleanupRemoteWorktree(row.host_id, repo, cwd || row.cwd);
      bus.publish({ topic: "ticket.updated", ticket_id: row.ticket_id });
    }
    bus.publish({ topic: "session.ended", session_id: row.id });
    entry.onExited?.();
  });
  return entry;
}

/**
 * Open an interactive terminal that continues a headless run's agent conversation
 * (Claude: --resume <run.session_id>). Operator can take over, refine, or push further work.
 */
export async function continueFromRun(
  runId: string,
  opts: { cols?: number; rows?: number; seed?: string } = {},
): Promise<Session> {
  const run = runs.get(runId);
  if (!run) throw new Error("run not found");
  const job = jobs.get(run.job_id);
  if (!job) throw new Error("job not found");

  // Headless process holds the CLI session — stop it so we can resume interactively. Signalled on
  // the run's own host: its pid means nothing anywhere else.
  if (run.status === "running" || run.status === "queued") {
    if (run.host_id && run.host_id !== LOCAL_HOST_ID) {
      // A run on another computer (phase 5) is stopped through its channel, not by pid.
      (findHost(run.host_id) as RemoteHost | undefined)?.killRun?.(runId, "SIGTERM");
    } else if (run.pid) {
      const host = hostFor(run);
      try {
        host.signal(run.pid, "SIGTERM");
      } catch {
        /* already dead */
      }
      setTimeout(() => {
        try {
          host.signal(run.pid!, "SIGKILL");
        } catch {
          /* ignore */
        }
      }, 3000);
    }
    runs.setStatus(runId, "killed");
  }

  const backend = getBackend(job.backend);
  const t = job.ticket_id ? tickets.get(job.ticket_id) : undefined;
  const title =
    (t ? `${t.key} · continue` : null) ||
    (job.name ? `${job.name} · continue` : "continue run");

  const canResume =
    !!run.session_id &&
    backend.supportsResume &&
    backend.name === "claude-code";

  const seed =
    opts.seed ||
    (canResume
      ? `Operator took over this session from headless run ${runId.slice(0, 8)} (${job.name}, status was ${run.status}). ` +
        `Transcript context is already loaded. Ready for follow-ups, improvements, or fixes.`
      : `Continue work from headless job "${job.name}" (run ${runId.slice(0, 8)}, ${run.status}). ` +
        (run.summary ? `Last summary: ${run.summary.slice(0, 500)}\n\n` : "") +
        (t ? `Ticket ${t.key}: ${t.title}. Read the ticket file for full context. ` : "") +
        `Operator is here in an interactive terminal — help them improve or finish the work.`);

  return openSession({
    workspace_id: job.workspace_id,
    repo_id: t?.repo_id ?? null,
    ticket_id: job.ticket_id,
    backend: job.backend,
    model: job.model,
    cwd: job.cwd,
    role: "human",
    title,
    seed,
    cols: opts.cols,
    rows: opts.rows,
    ...(canResume
      ? { agentSessionId: run.session_id, resumeAgent: true }
      : {}),
  });
}

// ──────────────────────── deterministic title (display + search) ────────────────────────

// Feed raw client keystrokes; once the first line is submitted on a bare chat, title it immediately.
function captureFirstPrompt(entry: Live, id: string, data: string) {
  if (entry.titleDone) return;
  for (const ch of data) {
    if (ch === "\r" || ch === "\n") {
      const p = entry.inbuf.trim();
      entry.inbuf = "";
      if (p.length >= 3) { entry.titleDone = true; onFirstPrompt(id, p); return; }
    } else if (ch === "\x7f" || ch === "\b") {
      entry.inbuf = entry.inbuf.slice(0, -1);
    } else if (ch === "\x1b") {
      break; // escape sequence (arrows etc.) — stop scanning this chunk
    } else if (ch >= " ") {
      entry.inbuf += ch;
      if (entry.inbuf.length > 500) entry.inbuf = entry.inbuf.slice(-500);
    }
  }
}

function onFirstPrompt(id: string, prompt: string) {
  // Focus Understanding refines this on the first agent turn. A separate model boot duplicated
  // reasoning the main agent was already about to do.
  sessions.setMeta(id, { first_prompt: prompt, title: quickTitle(prompt) });
  indexSession(id);
  bus.publish({ topic: "session.updated", session_id: id });
}

// Any pty byte means the agent is producing → working. Silence for QUIET_MS means the turn is over
// (or it's sitting on a prompt) → waiting on you. Only the flips publish, so a chatty terminal costs
// one bus event per turn, not one per chunk.
function markBusy(id: string, entry: Live) {
  const now = Date.now();
  entry.lastOut = now;
  if (now < (entry.muteUntil ?? 0)) return; // attach repaint, not work
  if (entry.quiet) {
    entry.quiet = false;
    entry.prompt = null;
    bus.publish({ topic: "session.activity", session_id: id, state: "working" });
  }
  if (entry.quietTimer) clearTimeout(entry.quietTimer);
  entry.quietTimer = setTimeout(() => {
    const e = live.get(id);
    if (!e || e.quiet) return;
    e.quiet = true;
    const at = e.lastOut;
    // What it is sitting on rides with the flip, so the wall can put the question in its strip
    // without a second fetch. The screen has settled (nothing written for QUIET_MS); render it
    // and read the prompt off the frame. If output resumed while rendering, the flip is stale.
    void readPrompt(e).then((p) => {
      const cur = live.get(id);
      if (!cur || cur.lastOut !== at || !cur.quiet) return;
      cur.prompt = p;
      bus.publish({ topic: "session.activity", session_id: id, state: "waiting", prompt: p });
    });
  }, QUIET_MS);
}

async function readPrompt(e: Live): Promise<DeskPrompt | null> {
  try { await e.screen.settle(); return detectPrompt(e.screen.snapshot().lines); }
  catch {
    try { return detectPrompt(await renderScreen(e.buffer, e.pty.cols, e.pty.rows)); }
    catch { try { return detectPrompt(e.buffer); } catch { return null; } }
  }
}

/** The current frame of a live terminal as text (null when not live). Cheap: it is already parsed. */
export function sessionScreen(id: string): Screen | null {
  const e = live.get(id);
  if (!e) return null;
  try { return e.screen.snapshot(); } catch { return null; }
}
/** The frame once every byte written so far is parsed — for reading a TUI back right after a key (dialog-answer.ts). */
export async function settledScreen(id: string): Promise<Screen | null> {
  const e = live.get(id);
  if (!e) return null;
  try { await e.screen.settle(); return live.get(id) === e ? e.screen.snapshot() : null; } catch { return null; }
}

/** A socket sets its own frame pace — the pane you are reading wants 16ms, one across the wall 250. */
export function setClientRate(id: string, ws: WebSocket, ms: unknown) {
  const e = live.get(id);
  if (!e || !e.clients.has(ws as TermClient)) return;
  const c = ws as TermClient;
  c._rate = clampRate(ms);
  // Dropping to a faster pace must not wait for the slow slot to come round.
  if (!c._rate && c._acc && !e.flushT) e.flushT = setTimeout(() => flushOut(e), 0);
}
/**
 * What a quiet terminal is asking (desk-prompt.ts), read off its screen at the quiet flip. Null
 * while it is working: a half-painted frame is not a prompt, and the wall would answer the wrong
 * thing.
 */
export function sessionPrompt(id: string): DeskPrompt | null {
  const e = live.get(id);
  if (!e || !e.quiet) return null;
  return e.prompt ?? null;
}

/**
 * The numbered menu on a live terminal's frame right now, quiet or not — for a menu its CLI keeps
 * painting under: claude's permission menu sits beside a pending tool whose ⏺ blinks every ~600ms,
 * so sessionPrompt never gets it. Null when the frame shows no menu.
 */
export function sessionMenu(id: string): DeskPrompt | null {
  const e = live.get(id);
  if (!e) return null;
  try { const p = detectPrompt(e.screen.snapshot().lines); return p?.kind === "select" ? p : null; } catch { return null; }
}

/** Turn state of a live pty. `quiet` = nothing written to the terminal for QUIET_MS. */
export function sessionActivity(id: string): { live: boolean; quiet: boolean; last_out: number | null; last_in: number | null; started_at: number | null } {
  const e = live.get(id);
  if (!e) return { live: false, quiet: true, last_out: null, last_in: null, started_at: null };
  return { live: true, quiet: e.quiet, last_out: e.lastOut, last_in: e.lastIn || null, started_at: e.startedAt };
}

// Exit path: ONE haiku call → both the search summary and the durable learnings (was two cold boots).
// Fire-and-forget; per-field fallback lives in aiSessionDigest, so a failed call is a silent no-op.
/**
 * What the digest should read: the session's STORY, not its screen.
 *
 * The digest used to get `entry.buffer` — the raw pty bytes, i.e. whatever the TUI happened to be
 * painting when the process died. That's a spinner, a box-drawing frame and half a diff, which is why
 * the day's log filled up with summaries like "session showing typecheck errors and MCP prompts".
 * The Focus feed is the same session parsed from the CLI's own transcript: Understanding → narration
 * → Summary. Fall back to the screen only when there's no transcript to read (a CLI we can't parse).
 */
export function digestText(id: string, fallback: string): string {
  let feed: FocusEvent[] = [];
  try { feed = focusEvents(id); } catch {}
  if (feed.length < 2) return fallback;
  const s = sessions.get(id);
  const head = [
    s?.spawn_goal ? `Asked for: ${s.spawn_goal}` : null,
    s?.goal && s.goal !== s.spawn_goal ? `Turned out to be: ${s.goal}` : null,
    s?.goal_kind ? `Shape of work: ${s.goal_kind}` : null,
  ].filter(Boolean).join("\n");
  // Keep the opening Understanding (what it thought it was doing) and the tail (what it ended up
  // doing) — the middle of a long session is tool narration the summary doesn't need.
  const understanding = feed.find((e) => e.kind === "understanding");
  const tail = feed.slice(-60).map((e) => `[${e.kind}] ${e.text}`).join("\n");
  return [head, understanding ? `[understanding] ${understanding.text}` : null, tail]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Close a terminal's row in the day's log: freeze what it spent, then write the summary of what it
 * did. Runs when the agent says it's finished (`mc goal done`) — while the transcript is warm and the
 * work is fresh — and again when the pty dies, because plenty of terminals never declare anything.
 * The digest LLM is claimed once per session: goal-done + exit must not fire two haiku boots.
 */
export function closeOutSession(id: string, opts: { cwd?: string; transcript?: string } = {}) {
  // A remote terminal's cwd is a path on its host: reading "its branch" here would read this Mac's.
  const row = sessions.get(id);
  const here = !row?.host_id || row.host_id === LOCAL_HOST_ID;
  try { snapshotUsage(id, opts.cwd && here ? { cwd: opts.cwd } : {}); } catch {}
  const s = sessions.get(id);
  if (!s) return;
  const ws = s.workspace_id ? workspaces.get(s.workspace_id) : undefined;
  const configDir = routeConfigDir(ws?.config_dir ?? CONFIG.profiles[CONFIG.defaultProfile] ?? CONFIG.profiles.claude, s.workspace_id).dir;
  runExitDigest(id, s.workspace_id ?? null, configDir, digestText(id, opts.transcript ?? ""));
}

// The vault's existing bullet facts, handed to Robert's digest pass so it never re-records them.
function knownFacts(workspaceId: string | null): string[] {
  if (!workspaceId) return [];
  const memo = notesStore.bySlug(workspaceId, "session-learnings");
  if (!memo) return [];
  return memo.body.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- "));
}

const digestKey = (id: string) => `session.digest:${id}`;

/** True once goal-done or pty exit has claimed the digest slot for this session. */
export function digestClaimed(id: string): boolean {
  return kv.get(digestKey(id)) !== undefined;
}

/**
 * Claim the one exit-digest LLM call for a session. Synchronous (better-sqlite3) so goal-done and
 * onExit racing cannot both pass. Returns false when another path already owns the slot.
 */
function claimExitDigest(id: string): boolean {
  if (digestClaimed(id)) return false;
  kv.set(digestKey(id), new Date().toISOString());
  return true;
}

function runExitDigest(id: string, workspaceId: string | null, configDir: string, transcript: string) {
  if (!settingOn("memory.summaries", workspaceId)) return;
  if (!claimExitDigest(id)) return;
  aiSessionDigest(transcript, configDir, wsOfSession(id), knownFacts(workspaceId))
    .then(({ summary, learnings }) => {
      if (summary && (summary.summary || summary.tags.length)) {
        sessions.setMeta(id, { summary: summary.summary, tags: summary.tags });
        indexSession(id);
        bus.publish({ topic: "session.updated", session_id: id });
      }
      if (workspaceId && settingOn("memory.learnings", workspaceId) && learnings.length) captureSessionLearnings(id, workspaceId, learnings);
    })
    .catch(() => {});
}

// Auto-memory: append a finished session's durable learnings to the workspace memo + notify.
function captureSessionLearnings(id: string, workspaceId: string, facts: string[]) {
  const s = sessions.get(id);
  const label = s?.ticket_key || s?.title || "session";
  const memo = captureLearnings(workspaceId, facts, label);
  if (memo) {
    const ws = workspaces.get(workspaceId);
    notifyInfo(`🧠 <b>${ws ? ws.name : "memory"}</b> · ${facts.length} learning${facts.length > 1 ? "s" : ""} captured from “${label}”\n` +
      facts.slice(0, 3).map((f) => "• " + f).join("\n")).catch(() => {});
  }
}

// Opening a terminal on a ticket marks it actively worked and logs which agent/session is on it.
// Tickets group the backlog; the terminal is where work happens — this keeps both views in sync.
function bindTicket(ticketId: string, row: Session, backendName: string, role: string, phase: "opened") {
  try {
    const t = tickets.get(ticketId);
    if (!t) return;
    // Don't drag a ticket back out of review, or back onto the board after it closed, just because
    // someone opened a terminal on it.
    if (t.status !== "review" && !isClosedTicketStatus(t.status)) updateTicket(ticketId, { status: "in_progress" });
    appendNote(ticketId, `${role} terminal ${phase} (${backendName}${row.model ? "/" + row.model : ""}) · session ${row.id.slice(0, 8)}`, "system");
    bus.publish({ topic: "ticket.updated", ticket_id: ticketId });
  } catch {}
}

function ticketSeed(ticketId: string, remote = false): string | null {
  const t = tickets.get(ticketId);
  if (!t) return null;
  const ws = workspaces.get(t.workspace_id);
  const repo = t.repo_id ? (repos.get?.(t.repo_id) as any) : undefined;
  const where = `workspace ${ws?.name ?? "?"}${repo?.name ? " · repo " + repo.name : ""}`;
  // No specific repo → tell the agent the workspace's repos so it knows it can work across any of them.
  const wsRepos = ws ? repos.list(ws.id).map((r) => r.name) : [];
  // On another host the cwd is that host's landing dir or checkout (hostd/landing.ts), not the brain's first repo.
  const cwdNote = remote ? "cd into the one you need" : `cwd is ${wsRepos[0]}; cd into others as needed`;
  const repoNote = !repo && wsRepos.length ? ` You may work across any repo in this workspace: ${wsRepos.join(", ")} (${cwdNote}). ` : " ";
  const body = getBody(t).slice(0, 4000);
  // The ticket file is a path on the BRAIN's disk; a terminal on another host reads it through `mc`.
  const read = remote ? `Run \`mc ticket get ${t.key}\` for full context.` : `Read ${t.file_path} for full context.`;
  return `You are in ${where}, working ticket ${t.key} "${t.title}". ${read}${repoNote}${body ? "Summary: " + body + " " : ""}Backlog tools (shell): \`mc note "<progress>"\` logs to this ticket, \`mc review\` moves it to review when done, \`mc ticket new --title "..."\` files a follow-up. Start now: first ask me any clarifying questions you need to do this well, then get to work.`;
}

export function attach(id: string, ws: WebSocket): boolean {
  const e = live.get(id);
  if (!e) return false;
  e.clients.add(ws);
  ws.on("close", () => e.clients.delete(ws));
  resync(e, ws); // the terminal as it is now, then the stream from here on
  return true;
}

/** A client whose pane was hidden dropped its stream — send it the whole terminal again. */
export function refreshClient(id: string, ws: WebSocket) {
  const e = live.get(id);
  if (e) resync(e, ws);
}

/** `machine`: the daemon typing on its own (cache-keeper.ts) — not "someone typed to it", so a goal it
 * reached stays reached and nothing reads it as the operator's hand. */
export function writeTo(id: string, data: string, machine = false) {
  const e = live.get(id);
  if (!e) return;
  if (!machine && !isTerminalReply(data)) e.lastIn = Date.now();
  try { e.pty.write(data); } catch {}
  captureFirstPrompt(e, id, data);
}
/**
 * Type into a live terminal from outside its websocket — the verb the Desk's quick actions and an
 * overseeing agent both need, and the one thing Chronos could not do: `mc session attach` needs a
 * real TTY, so nothing headless could ever answer another agent's prompt.
 *
 * Two rules are baked in rather than left to callers:
 *   · Enter is its own write, 200ms after the text. In one write a TUI in bracketed-paste mode reads
 *     the trailing \r as part of the paste and never submits (same bug as the spawn seed).
 *   · A cap per terminal per minute. An overseer that answers a card, sees it go quiet, and answers
 *     again is a loop that costs real tokens on both ends; the cap turns that into an error it can
 *     see instead of a bill you find later.
 */
export type NamedKey = "enter" | "esc" | "tab" | "up" | "down" | "ctrl-c" | "ctrl-d";
const KEYS: Record<NamedKey, string> = {
  enter: "\r", esc: "\x1b", tab: "\t", up: "\x1b[A", down: "\x1b[B", "ctrl-c": "\x03", "ctrl-d": "\x04",
};
/**
 * The keystrokes that submit a typed line. Enter, except "send now" to a Claude terminal: Claude Code's
 * Ctrl+X Ctrl+S, which moves what it is running — a long command, a subagent — to the background and
 * reads the line in the same turn, where Enter queues it until that step ends. Measured on Claude Code
 * 2.1.314: a question typed during a 100s foreground command was answered in ~5s with Ctrl+X Ctrl+S
 * and in ~35s (once the command ended) with Enter; on an idle prompt both just send. Claude only: in
 * another CLI those two bytes are an editor chord, not a send. Two writes, so the TUI reads a chord.
 */
export function submitKeys(now: boolean, backend: string | null | undefined): string[] {
  return now && backend === "claude-code" ? ["\x18", "\x13"] : ["\r"];
}
export const INPUT_WINDOW_MS = 60_000;
export const KEY_GAP_MS = 120;
/** From here on sendInput's text is a paste, not typing (≈ a tty's MAX_INPUT; see term-seed.ts). */
export const PASTE_MIN = 1000;
export const INPUT_MAX = Number(process.env.CHRONOS_TERM_INPUT_MAX ?? 12);
const inputLog = new Map<string, number[]>();

export function inputAllowed(id: string, at = Date.now()): boolean {
  const hits = (inputLog.get(id) ?? []).filter((t) => at - t < INPUT_WINDOW_MS);
  inputLog.set(id, hits);
  return hits.length < INPUT_MAX;
}
/** Record one injected input against the cap. Separate from the check so tests can drive the window. */
export function noteInput(id: string, at = Date.now()): void {
  const hits = inputLog.get(id) ?? [];
  hits.push(at);
  inputLog.set(id, hits);
}

const operatorLines = new Map<string, number>();
/** When the operator last typed a line into this terminal through the daemon, or null. */
export const operatorSaidAt = (id: string): number | null => operatorLines.get(id) ?? null;

/**
 * Returns null on success, or a human-readable reason it did not happen. `kind` is who the line is
 * really from (turn-source.ts), when the caller knows better than `by` — an approval tap or a daemon
 * line typed under the operator's name, a Lead typing with no name of its own. Never from a request body.
 */
export function sendInput(
  id: string,
  req: { text?: string | null; key?: NamedKey | null; keys?: NamedKey[] | null; enter?: boolean; now?: boolean; machine?: boolean },
  by = "operator",
  kind?: InjectKind,
): string | null {
  if (!live.has(id)) return "terminal is not live";
  if (!req.text && !req.key && !req.keys?.length) return "nothing to send — pass text, key or keys";
  const at = Date.now();
  if (!inputAllowed(id, at)) return `rate limit — ${INPUT_MAX} inputs per minute per terminal`;
  noteInput(id, at);
  // A line from the operator (not a menu key, not the daemon): the moment a later hand-off becomes a
  // follow-up rather than a correction (session-outcome.ts fileOutcome).
  if (by === "operator" && req.text) operatorLines.set(id, at);
  // Its transcript will record this line as typed by the operator; the mark says who it really was.
  if (req.text) markInput({ session_id: id, workspace_id: sessions.get(id)?.workspace_id ?? null, kind: kind ?? kindOfBy(by), by, text: req.text });

  if (req.key) writeTo(id, KEYS[req.key]);
  // A sequence is one answer ("down, down, enter" = the third option), spaced so a TUI reads
  // separate keystrokes rather than one paste — the same reason Enter is its own write below.
  if (req.keys?.length) {
    req.keys.forEach((k, i) => {
      if (i === 0) writeTo(id, KEYS[k]);
      else setTimeout(() => writeTo(id, KEYS[k]), KEY_GAP_MS * i).unref?.();
    });
  }
  if (req.text) {
    // One line: a pty is a stream, and a stray newline mid-text submits half a thought.
    const line = req.text.replace(/\r?\n/g, " ");
    // A long message (a Lead's brief, Robert's handoff) goes as one bracketed paste when the TUI takes
    // one, so it lands whole instead of by the CLI's guess at how fast it was typed. A short answer
    // stays keystrokes: a menu reads "1" as a key, not as pasted text.
    const e = live.get(id)!;
    writeTo(id, pasteOf(line, line.length >= PASTE_MIN && e.modes.isOn(2004)), req.machine);
    if (req.enter !== false)
      submitKeys(req.now === true, sessions.get(id)?.backend).forEach((k, i) =>
        setTimeout(() => writeTo(id, k, req.machine), 200 + KEY_GAP_MS * i).unref?.());
  }
  // Persisted by activity.ts like every other bus event — who typed what into whose terminal is
  // exactly the trail you want the day an agent says something you didn't.
  bus.publish({
    topic: "session.input",
    session_id: id,
    by,
    text: req.text ? req.text.slice(0, 200) : req.keys?.length ? req.keys.map((k) => `<${k}>`).join("") : `<${req.key}>`,
    workspace_id: sessions.get(id)?.workspace_id ?? null,
    // A line sent with its Enter: answer-landing.ts checks the CLI took it.
    ...(req.text && req.enter !== false ? { submit: true } : {}),
  });
  return null;
}

export function resize(id: string, cols: number, rows: number) {
  const e = live.get(id);
  if (!e) return;
  const c = Math.max(2, cols | 0), r = Math.max(2, rows | 0);
  // Same size = no-op. Every real resize is a SIGWINCH, and N panes refitting to the dims they
  // already have used to make N CLIs repaint their full screens at once.
  if (e.pty.cols === c && e.pty.rows === r) return;
  try { e.pty.resize(c, r); } catch {}
  e.screen.resize(c, r);
}
/**
 * Close a terminal from the outside — the wall's ✕, `mc session kill`, Robert's hand.
 *
 * This CLOSES THE ROW first, exactly as `mc goal done` does, instead of trusting the pty's `onExit`
 * to do it on the way out. Two ways that trust was misplaced, both of which end a terminal's row
 * with no ledger and no summary — it disappears from the day's log having apparently done nothing,
 * and the transcript it could have been rebuilt from is no longer the newest one on disk:
 *
 *  - **No live pty at all.** `live` is in-memory, so after a daemon restart every row still says
 *    `live` while its process is gone. Closing one of those hit `if (e)` → false, and the ONLY
 *    thing that ran was `sessions.end`. No snapshot, no digest, nothing.
 *  - **`onExit` never fires.** A pty already dead, a `kill()` that throws, a process that outlives
 *    the handler — `sessions.end` had already marked the row ended, so nothing downstream would
 *    ever revisit it.
 *
 * Close-out is idempotent by design (`snapshotUsage` re-reads the transcript, and the exit digest is
 * documented to run both on `mc goal done` and again on pty death), so doing it here as well is
 * belt-and-braces, not a double-write.
 */
export function killSession(id: string, reason?: string | null) {
  const e = live.get(id);
  // While the transcript is still warm and this row is still the newest for its session id.
  try { closeOutSession(id, { cwd: e?.remote ? undefined : e?.focusCtx.cwd, transcript: e?.buffer }); } catch {}
  if (e) { e.killed = true; try { e.pty.kill(); } catch {} }
  sessions.end(id, reason);
}
/**
 * What reopening an ended row takes: its own backend/model/role, and the directory it ACTUALLY
 * worked in. A terminal that claimed a worktree mid-session has a `cwd` frozen at the shared checkout
 * it started in — resuming there would put the agent back outside the tree holding its own hour of
 * work, on the wrong branch. Cursor is the exception: its chat lives under the directory it started in.
 */
export function resumeOpts(old: Session) {
  // A remote row's paths are on its host: whether its worktree still exists is the host's to check
  // (it falls back when the dir is gone), not something this Mac's disk can answer.
  const remote = !!old.host_id && old.host_id !== LOCAL_HOST_ID;
  return {
    resumeId: old.id,
    workspace_id: old.workspace_id, repo_id: old.repo_id, ticket_id: old.ticket_id,
    backend: old.backend, model: old.model, role: old.role,
    cwd: (old.worktree_path && (remote || fs.existsSync(old.worktree_path)) && !getBackend(old.backend).transcriptPerCwd) ? old.worktree_path : old.cwd,
  };
}

/**
 * A terminal still running on another host, re-adopted after THIS brain restarted (HOSTS.md →
 * Reconnect: "boot reconciles, re-attach"). Nothing in memory knew it; its row is still `live`
 * because boot only reaps local rows. It gets the same Live entry a fresh spawn gets, so the wall,
 * input, turn detection and close-out all work — the caller then asks the host to resend.
 */
export function adoptRemoteSession(row: Session, term: PtyHandle): boolean {
  if (live.has(row.id) || !row.host_id || row.host_id === LOCAL_HOST_ID) return false;
  const backend = getBackend(row.backend);
  const ws = row.workspace_id ? workspaces.get(row.workspace_id) : undefined;
  const configDir = ws?.config_dir ?? CONFIG.profiles[CONFIG.defaultProfile] ?? CONFIG.profiles.claude;
  const focusCtx: FocusCtx = {
    sessionId: row.id, backend: backend.name, cwd: row.cwd, configDir,
    sinceMs: Date.parse(row.created_at) || 0, transcriptFile: mirrorFile(row.id), hostName: hostLabel(row.host_id),
  };
  // Its scrollback was in the dead brain's memory; the host resends what it still holds, and the
  // attach jiggle repaints a full-screen TUI. The title and first prompt are already on the row.
  // Nobody typed into it just because this brain came back: an input time of "now" would read as
  // "one more thing" and un-tick every done goal on the host at each deploy (goalReachedStands).
  installLive(row, term, focusCtx, { titleDone: true, backendName: backend.name, configDir, workspaceId: row.workspace_id ?? null, remote: true, adopted: true });
  bus.publish({ topic: "session.updated", session_id: row.id });
  return true;
}

/** Is a remote session's transcript here (mirrored) — what makes it resumable after its host restarts. */
export function remoteResumable(row: Session): boolean {
  const b = getBackend(row.backend);
  return b.supportsResume || (b.pinsSession === true && fs.existsSync(mirrorFile(row.id)));
}

/** Why this terminal may not become a Lead, or null. Same walls as `mc lead new` (LEADS.md). */
export function leadPromotionError(s: Pick<Session, "role" | "lead_id" | "workspace_id">): string | null {
  if (s.role === "lead") return "already a Lead";
  if (s.lead_id) return "a Lead's worker cannot become a Lead — no nesting";
  if (!s.workspace_id) return "a Lead is bound to a workspace, and this terminal has none";
  return null;
}

export function promotionSeed(goal: string | null | undefined, appendsSystem: boolean): string {
  const g = (goal ?? "").trim();
  return [
    appendsSystem ? null : agentPrompt("lead"),
    `The operator just promoted you to LEAD${g ? ` for this goal: ${g}` : " for the work in this conversation"}. ` +
      `Your Lead instructions are ${appendsSystem ? "in your system prompt" : "above"} and MC_LEAD_TOKEN is now set. ` +
      "Keep what you already know from this conversation; from here, split what is left into workers " +
      "(`mc lead board add`, `mc session new`) and steer them rather than doing it all yourself.",
  ].filter(Boolean).join("\n\n");
}

/**
 * Right-click → Promote to Lead on the Desk. A Lead's persona (system prompt) and credential
 * (MC_LEAD_TOKEN) are baked in at spawn, so a live terminal cannot just be relabelled: it is stopped,
 * its row flips to role=lead, and it is reopened under the same id with `--resume` — conversation
 * intact, now a Lead. The old pty's onExit must finish first, or its `sessions.end`/`live.delete`
 * would land on the new one.
 */
export async function promoteToLead(id: string, size: { cols?: number; rows?: number } = {}): Promise<Session> {
  const s = sessions.get(id);
  if (!s) throw new Error("not found");
  const err = leadPromotionError(s);
  if (err) throw new Error(err);
  const e = live.get(id);
  if (e) {
    const exited = new Promise<void>((r) => { e.onExited = r; });
    e.restarting = true;
    e.killed = true;
    try { e.pty.kill(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
    if (live.has(id)) throw new Error("the terminal did not stop — try again");
  } else if (s.status === "live") {
    sessions.end(id);
  }
  sessions.setRole(id, "lead");
  return openSession({ ...resumeOpts(sessions.get(id)!), ...size, seed: promotionSeed(s.goal, getBackend(s.backend).appendsSystem === true) });
}

export function isLive(id: string): boolean {
  return live.has(id);
}

/**
 * The wall a LOCAL live terminal was spawned behind (TerminalWall), or null: not live in this daemon,
 * on another computer, or a pty this daemon did not spawn. What a run-ask runs behind.
 */
export function liveWall(id: string): TerminalWall | null {
  const e = live.get(id);
  return e && !e.remote && e.wall ? e.wall : null;
}

/** The homes a live terminal was spawned with — a walled account may have routed it to a sibling login. */
export function liveHomes(id: string): { configDir: string; cursorConfigDir?: string } | null {
  const e = live.get(id);
  return e ? { configDir: e.focusCtx.configDir, cursorConfigDir: e.focusCtx.cursorConfigDir } : null;
}

// Where a workspace's cursor-agent keeps its chats: the CURSOR_CONFIG_DIR its secrets_file hands the CLI,
// or undefined for the operator's default ~/.cursor.
function workspaceCursorDir(ws: Workspace | null | undefined): string | undefined {
  return ws ? childEnv(ws).CURSOR_CONFIG_DIR || undefined : undefined;
}

// A live terminal is already being tailed incrementally, so opening it must only copy that cache.
// Dormant history is reconstructed from SQLite + its transcript solely when explicitly requested.
export function focusEvents(id: string): FocusEvent[] {
  const cached = liveFocusEvents(id);
  if (cached !== null) return cached;
  const s = sessions.get(id);
  if (!s) return [];
  const ws = s.workspace_id ? workspaces.get(s.workspace_id) : undefined;
  const configDir = ws?.config_dir ?? CONFIG.profiles[CONFIG.defaultProfile] ?? CONFIG.profiles.claude ?? "";
  const backend = getBackend(s.backend).name;
  // A terminal that ran on another host: its story is in the mirror its host streamed here.
  const remote = !!s.host_id && s.host_id !== LOCAL_HOST_ID;
  return snapshotFocus({ sessionId: id, backend, cwd: s.cwd ?? os.homedir(), configDir, sinceMs: 0, cursorConfigDir: workspaceCursorDir(ws), ...(remote ? { transcriptFile: mirrorFile(id), hostName: hostLabel(s.host_id!) } : {}) });
}
// The card's lifecycle hooks (term-hooks.ts), for whichever CLI this terminal runs. Idempotent, and a
// failure only costs the card its hook signals — the pty fallback still paints it.
function installCardHooks(backend: string, configDir: string, cursorDir?: string) {
  if (process.env.CHRONOS_TEST) return; // tests spawn with real profile dirs; never rewrite the operator's configs
  try {
    if (backend === "claude-code") {
      installClaudeHooks(configDir);
      installClaudeSendGate(configDir); // no-send.ts — the same gate his own sessions in this profile get
    } else if (backend === "cursor-agent") {
      installCursorHooks(path.join(os.homedir(), ".cursor"));
      if (cursorDir) installCursorHooks(cursorDir);
    } else if (backend === "grok") installGrokHooks(grokHome());
  } catch (e: any) {
    console.warn(`[terminal] ${backend} card hooks install failed:`, e?.message ?? e);
  }
}

// The send gate into every Claude profile's settings.json (no-send.ts): a session the operator starts by
// hand (`claude-<profile>`) carries no deny flag, so this hook is what holds it to the rule. Merged,
// backed up once, idempotent; tests never touch the real profiles.
function installAllSendGates() {
  if (process.env.CHRONOS_TEST) return;
  const dirs = new Set<string>(Object.values(CONFIG.profiles).filter(Boolean));
  for (const w of workspaces.list()) if (w.config_dir) dirs.add(w.config_dir);
  for (const d of dirs) installClaudeSendGate(d);
}

// Install the skill into every config dir we know about (workspaces + profile map + default).
function installAllMcSkills() {
  const dirs = new Set<string>();
  for (const w of workspaces.list()) if (w.config_dir) dirs.add(w.config_dir);
  for (const p of Object.values(CONFIG.profiles)) if (p) dirs.add(p);
  const def = CONFIG.profiles[CONFIG.defaultProfile] ?? CONFIG.profiles.claude;
  if (def) dirs.add(def);
  for (const d of dirs) installMcSkill(d);
}

async function syncAllAgentsMd() {
  for (const r of repos.list()) if ((r as any).path) await syncAgentsMd((r as any).path);
}

// Boot: any session row left 'live' is stale (its pty died with the previous daemon). Instead of
// just reaping, RE-SPAWN each one so terminals survive a daemon restart — the row, transcript and
// cwd all persisted, so openSession(resumeId) brings it back live (claude --resumes its transcript;
// bare shells restart in the same cwd). This set is bounded: reapAll runs every boot, so only the
// sessions open when the previous daemon died are ever 'live' here.
export async function startTerminals() {
  ensurePtyHelper();
  installMcCli();
  // No agent sends: every cursor config dir in use gets the deny rules + send hook up front (no-send.ts).
  for (const d of new Set([undefined, ...workspaces.list().map((w) => childEnv(w).CURSOR_CONFIG_DIR).filter(Boolean)])) ensureCursorNoSend(d);
  try {
    const { installRtkRewriteScript } = await import("./efficiency-tools.js");
    installRtkRewriteScript();
  } catch (e: any) {
    console.warn("[terminal] rtk-rewrite install failed:", e?.message ?? e);
  }
  installAllMcSkills();
  installAllSendGates();
  await syncAllAgentsMd();
  // Only this machine's: a terminal on another host did not die with this daemon (HOSTS.md,
  // "Reconnect and restarts") and is re-attached, never revived here. All of them, until hosts ship.
  const stale = sessions.list({ status: "live" }).filter((s) => s.host_id === LOCAL_HOST_ID);
  sessions.reapAll(); // clean baseline: everything local → ended; successful revives flip back to live
  let revived = 0, skipped = 0;
  for (const s of stale) {
    // Non-resumable backends can't restore their transcript — reviving just spawns a fresh CLI on the
    // main screen masquerading as the old live session. Leave it ended so the UI shows the truth.
    // Cursor/grok resume a chat pinned to this session id (or, for legacy unpinned grok, the on-disk
    // UUID resolveGrokResumeId finds); older cursor rows with no pin stay ended.
    const b = getBackend(s.backend);
    const resumable = b.supportsResume ||
      (b.pinsSession === true && hasTranscript({
        sessionId: s.id, backend: b.name, cwd: s.cwd, configDir: "", sinceMs: 0,
        cursorConfigDir: workspaceCursorDir(s.workspace_id ? workspaces.get(s.workspace_id) : undefined),
      }));
    if (!resumable) { skipped++; continue; }
    // A resume restores the transcript, not the turn: one that was mid-work — or that ended its turn
    // waiting on its own background work, which died too — comes back at its prompt and stays there. Tell it to continue
    // (revive.ts); one that finished its turn, or is waiting on the operator, is left alone.
    const seed = reviveSeedFor(lastActivityState(s.id), inFlightAtRestart(s.id));
    try {
      await openSession({
        resumeId: s.id,
        workspace_id: s.workspace_id, repo_id: s.repo_id, ticket_id: s.ticket_id,
        backend: s.backend, model: s.model, role: s.role, cwd: s.cwd,
        // reapAll above cleared its handle; it comes back with the same one (sessions.revive).
        ...(s.agent_name ? { agent_name: s.agent_name } : {}),
        ...(seed ? { seed } : {}),
      });
      revived++;
      if (seed) console.log(`[terminal] revived ${s.id.slice(0, 8)} had work in flight when the daemon died — nudged to continue`);
    } catch (e: any) {
      console.warn(`[terminal] revive ${s.id} failed (stays ended, resumable in UI):`, e?.message ?? e);
    }
  }
  console.log(`[terminal] PTY sessions ready · revived ${revived}/${stale.length} across restart (${skipped} non-resumable left ended) · mc CLI + skill + AGENTS.md installed`);
}
