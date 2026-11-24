/**
 * Robert unblocks (src/robert-unblock.ts): which blocker a stopped terminal is on, named from what the
 * daemon holds, and the one fix his playbook gives for it — plus the unblocks the daemon does itself,
 * logged as his moves so the Desk's supervision log draws them (robert-desk.ts actionLine).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { bus, type BusEvent } from "./bus.js";
import { classifyBlocker, noteUnblock, RESUME_OPENING, UNBLOCK_LABEL, UNBLOCK_STEPS, unblockLine, type Blocker } from "./robert-unblock.js";
import { actionLine, isUnprompted } from "./robert-desk.js";
import { humanizeStep, VPN_ON } from "./robert-steps.js";
import { NETWORK_NUDGE, networkNudge } from "./net-nudge.js";

// What the CLI and the guards really print (shapes from a week of transcripts, names made generic).
const DIED = "server_error: API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
const SLEPT = "Your computer went to sleep mid-response";
const GUARD_RM = "run rm -rf /tmp/scratch/out failed: PreToolUse:Bash hook error: BLOCKED by deletion guard: recursive/forced 'rm' (rm -rf /tmp/scratch/out)";
const GUARD_WT = "run git worktree remove --force ../wt/fix-login failed: PreToolUse:Bash hook error: BLOCKED by deletion guard: 'git worktree remove --force' (git worktree remove --force ../wt/fix-login)";
const SEND_GATE = "mcp__slack__slack_send_message failed: PreToolUse:mcp__slack__slack_send_message hook error: Chronos blocked mcp__slack__slack_send_message: agents do not send — Leave a draft instead";

const ctx = { id8: "ab12cd34", vpn: "Tailscale", resume: networkNudge({ goal: "refresh the sales dashboard" }) };

test("network: a turn that died on the network or a sleep is named by its own error, whatever it said", () => {
  for (const err of [DIED, SLEPT]) {
    const b = classifyBlocker({ turnError: err, words: "I was in the middle of the export." });
    assert.equal(b?.kind, "network", err);
  }
  assert.equal(classifyBlocker({ turnError: "rate_limit: API Error: Rate limit reached" }), null, "a limit is not the network");
});

test("vpn: it says it needs its workspace's private network — not that the VPN is fine", () => {
  for (const words of [
    "The promote is stuck: the CI server does not resolve without the VPN.",
    "I need the VPN on to reach the internal registry.",
    "Tailscale is off, so the private hosts are unreachable.",
    "Está frenado porque el CI no resuelve sin la VPN.",
  ]) assert.equal(classifyBlocker({ words })?.kind, "vpn", words);
  for (const words of ["The VPN is on and the deploy went through.", "Shipped the dashboard; nothing else pending."])
    assert.equal(classifyBlocker({ words }), null, words);
});

test("browser: its debug browser refuses connections — the port is read, and a sign-in page is noticed", () => {
  const b = classifyBlocker({ words: "The chrome MCP fails: connect ECONNREFUSED 127.0.0.1:9223, so I cannot open the dashboard." });
  assert.equal(b?.kind, "browser");
  assert.equal((b as Extract<Blocker, { kind: "browser" }>).port, 9223);
  assert.equal((b as Extract<Blocker, { kind: "browser" }>).login, false);
  const login = classifyBlocker({ words: "Chrome is not running on the debug port, and the vendor portal needs a log in." });
  assert.equal(login?.kind, "browser");
  assert.equal((login as Extract<Blocker, { kind: "browser" }>).login, true);
  assert.equal(classifyBlocker({ words: "The browser test passed and the PR is open." }), null, "a browser that works is no blocker");
});

test("hook: a refused command it stopped over — the allowed way depends on what was refused", () => {
  const rm = classifyBlocker({ words: "The deletion guard blocked the cleanup, so I stopped.", errors: [GUARD_RM] });
  assert.deepEqual([rm?.kind, (rm as any)?.alt], ["hook", "ask-run"]);
  const wt = classifyBlocker({ words: "I can't remove the worktree: a hook refused it.", errors: [GUARD_WT] });
  assert.deepEqual([wt?.kind, (wt as any)?.alt], ["hook", "worktree"]);
  const send = classifyBlocker({ words: "The send was blocked; please send it yourself.", errors: [SEND_GATE] });
  assert.deepEqual([send?.kind, (send as any)?.alt], ["hook", "draft"]);
  // It hit the guard, worked around it the allowed way, and finished: the refusal is not why it stopped.
  assert.equal(classifyBlocker({ words: "Cleaned up with mc worktree rm and opened the PR.", errors: [GUARD_WT] }), null);
});

test("most stops are no blocker: a finished turn, a plain question", () => {
  assert.equal(classifyBlocker({ words: "Tests green, PR #214 open — ready for review." }), null);
  assert.equal(classifyBlocker({ words: "Which of the two schemas should I keep?" }), null);
  assert.equal(classifyBlocker({}), null);
});

test("unblockLine: the exact command for the fix he may do himself, and the operator only for what is his", () => {
  const net = unblockLine({ kind: "network", evidence: DIED }, ctx);
  assert.match(net, /^UNBLOCK · its last turn died on the network or a sleep/);
  assert.match(net, /mc session send ab12cd34 "Your last turn died because the network was down \(or the Mac slept\): it is back now\. Your goal: refresh the sales dashboard\./);
  assert.match(net, /needs you:/, "dies again → his, in one line");

  const vpn = unblockLine({ kind: "vpn", evidence: "does not resolve without the VPN" }, ctx);
  assert.match(vpn, /This workspace's VPN is Tailscale in Chronos: `mc vpn up --for ab12cd34`/);
  assert.match(vpn, /mc session send ab12cd34 "The VPN is on now — retry what needed it\."/);
  const noVpn = unblockLine({ kind: "vpn", evidence: "needs the VPN" }, { ...ctx, vpn: null });
  assert.doesNotMatch(noVpn, /mc vpn up/, "no VPN in Chronos: nothing to switch on from here");
  assert.match(noVpn, /ONE question to the operator for the whole workspace, not one per terminal/);
  assert.match(noVpn, /mc when ask <ask-id> --for ab12cd34/, "an open question about it already → park on it");

  const browser = unblockLine({ kind: "browser", evidence: "ECONNREFUSED 127.0.0.1:9223", port: 9223, login: false }, ctx);
  assert.match(browser, /mc session send ab12cd34 "Your browser on port 9223 was stopped — start it again/);
  const login = unblockLine({ kind: "browser", evidence: "sign-in page", port: null, login: true }, ctx);
  assert.match(login, /A sign-in page is in the way → ONE question/);

  assert.match(unblockLine({ kind: "hook", evidence: GUARD_WT, alt: "worktree" }, ctx), /use mc worktree rm <path\|branch> instead/);
  assert.match(unblockLine({ kind: "hook", evidence: SEND_GATE, alt: "draft" }, ctx), /leave it as a draft and say where it is/);
  const ask = unblockLine({ kind: "hook", evidence: GUARD_RM, alt: "ask-run" }, ctx);
  assert.match(ask, /mc ask-run '<the exact command>' --why '<one line>'/);
  assert.match(ask, /never a way around/);
});

test("unblockLine: what it suggests typing pastes into mc session send as it stands — no double quote inside", () => {
  const all: Blocker[] = [
    { kind: "network", evidence: DIED },
    { kind: "vpn", evidence: "needs the VPN" },
    { kind: "browser", evidence: "ECONNREFUSED", port: 9222, login: true },
    { kind: "hook", evidence: GUARD_RM, alt: "ask-run" },
    { kind: "hook", evidence: GUARD_WT, alt: "worktree" },
    { kind: "hook", evidence: SEND_GATE, alt: "draft" },
  ];
  for (const b of all) {
    const line = unblockLine(b, { ...ctx, resume: 'a "quoted" goal' });
    for (const m of line.matchAll(/`mc session send ab12cd34 "([^`]*)"`/g)) assert.doesNotMatch(m[1], /"/, `${b.kind}: ${m[1]}`);
    assert.equal(line.includes("\n"), false, "one line in the wake");
  }
});

test("the resume line opens the way the daemon's own does, so the log and turn-source read both the same", () => {
  assert.ok(NETWORK_NUDGE.startsWith(RESUME_OPENING));
  assert.ok(networkNudge({ goal: "x", step: "1/2" }).startsWith(RESUME_OPENING));
});

test("noteUnblock: the daemon's own unblock is one of Robert's moves, in that terminal's workspace, drawn as a line", () => {
  const seen: BusEvent[] = [];
  const on = (e: BusEvent) => { if (e.topic === "agent.step") seen.push(e); };
  bus.on("event", on);
  try {
    noteUnblock({ ws: "ws-acme", sid: "ab12cd34-0000-0000-0000-000000000000", icon: "↻", text: UNBLOCK_STEPS.resumed });
    noteUnblock({ ws: "ws-acme", sid: "ef56ab78-0000", icon: "📝", text: UNBLOCK_STEPS.shipped, detail: "merged #264 (on GitHub)" });
  } finally {
    bus.off("event", on);
  }
  assert.equal(seen.length, 2);
  const [a, b] = seen as Array<Extract<BusEvent, { topic: "agent.step" }>>;
  assert.equal(a.ws, "ws-acme");
  assert.equal(a.label, UNBLOCK_LABEL);
  assert.ok(isUnprompted(a.label), "unprompted: the panel's log takes it");
  assert.match(a.turn, /^unblock:/);
  assert.deepEqual(actionLine(a.step as any), { icon: "↻", text: UNBLOCK_STEPS.resumed, sid: "ab12cd34" });
  assert.deepEqual(actionLine(b.step as any), { icon: "📝", text: "Wrote what shipped on its hand-off: merged #264 (on GitHub)", sid: "ef56ab78" });
});

test("his own unblock moves read as what they did in the log: a resume, a browser restart, the VPN held", () => {
  const told = (text: string) => humanizeStep(`run ~/.mc/bin/mc session send ab12cd34 "${text}"`)!;
  assert.deepEqual(actionLine(told(networkNudge({ goal: "refresh the dashboard" }))), { icon: "↻", text: UNBLOCK_STEPS.resumed, sid: "ab12cd34" });
  assert.deepEqual(actionLine(told("Your browser on port 9223 was stopped — start it again and retry once.")), { icon: "🌐", text: "Told it to restart its browser", sid: "ab12cd34" });
  assert.match(actionLine(told("Your branch is behind main — rebase first."))!.text, /^Told it “Your branch is behind main/, "any other line is still what he told it");
  const vpn = humanizeStep("run ~/.mc/bin/mc vpn up --for ab12cd34")!;
  assert.equal(vpn.kind, "act", "holding a VPN is a move, not a look");
  assert.equal(vpn.sid, "ab12cd34");
  assert.deepEqual(actionLine(vpn), { icon: "🔐", text: VPN_ON, sid: "ab12cd34" });
  assert.equal(humanizeStep("run mc vpn status")!.kind, "read");
});
