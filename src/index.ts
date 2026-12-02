import "./env.js";
import { CONFIG } from "./config.js";
import { startServer } from "./api.js";
import { catchUpMissedCron, reloadSchedules } from "./scheduler.js";
import { startTelegram } from "./telegram.js";
import { startRelay } from "./relay-client.js";
import { startNotify } from "./notify.js";
import { startPush } from "./push.js";
import { sessionActivity, sessionPrompt } from "./terminal.js";
import { startCalendar } from "./calendar.js";
import { startReminders } from "./reminders.js";
import { startTerminals } from "./terminal.js";
import { startRemoteTerminals } from "./remote-terminals.js";
import { startHostFailover } from "./host-failover.js";
import { startRemoteRuns } from "./remote-runs.js";
import { startConnectorSync } from "./connectors/index.js";
import { startRepoScan } from "./repo-scan.js";
import { startMonitor } from "./monitor.js";
import { startFollowUps } from "./jot-followup.js";
import { startContinuations } from "./continuations.js";
import { startWorkspaceTriggers } from "./ws-triggers.js";
import { startNetNudge } from "./net-nudge.js";
import { startAutoPlan } from "./autoplan.js";
import { startBurnGuard } from "./burn-guard.js";
import { startIdeas } from "./ideas.js";
import { startWriteback } from "./writeback.js";
import { startIntake } from "./intake.js";
import { installAllSlackMcp } from "./slack.js";
import { ensureAllCleanupJobs, startNoteWorkerHook } from "./inbox-cleanup.js";
import { ensureAllCheckJobs } from "./job-check.js";
import { installAllFffMcp, installRtkRewriteScript } from "./efficiency-tools.js";
import { startEgress } from "./egress.js";
import { startActivity } from "./activity.js";
import { startMachineGovernor } from "./machine.js";
import { startProcReaper } from "./resources/brain.js";
import { startBrowserPool } from "./resources/browser-pool.js";
import { startVpn } from "./vpn.js";
import { startServices } from "./services.js";
import { startAwake } from "./awake.js";
import { startWatches } from "./watches.js";
import { startDayHeartbeat, startStandup } from "./heartbeat.js";
import { startMergeGate } from "./merge-gate.js";
import { startSelfDeploy } from "./self-deploy.js";
import { startAgentLifecycleBridge } from "./agent-lifecycle.js";
import { startDeskTitles } from "./desk-title.js";
import { startUsageTicker } from "./session-usage.js";
import { startCacheKeeper } from "./cache-keeper.js";
import { startLimitPostmortem } from "./limit-postmortem-run.js";
import { startTermStatus, statusOf } from "./term-status.js";
import { startLedger } from "./ledger.js";
import { startVerifier } from "./request-verifier.js";
import { startExecutor } from "./executor.js";
import { startDraftOutbox } from "./draft-outbox.js";
import { startBoardWatcher } from "./board.js";
import { startRobertWake } from "./robert-wake.js";
import { startWakeQueue } from "./wake-queue.js";
import { startDeskWatch } from "./desk-watch.js";
import { startTerminalPrompts } from "./terminal-prompts.js";
import { startAutopick } from "./autopick.js";
import { startAnswerLanding } from "./answer-landing.js";
import { startRobertDrive } from "./robert-drive.js";
import { startInboxAutoDispatch } from "./inbox-autodispatch.js";
import { startDraftSentTell } from "./draft-sent-tell.js";
import { startRobertSweep } from "./robert-sweep.js";
import { startDraftNotify } from "./draft-notify.js";
import { alertsOwnPush, startStuckAlerts } from "./stuck-alerts.js";
import { resetTalker, warmTalker } from "./talker.js";
import { onSettingChange, settingOn } from "./settings.js";
import { wipeClips } from "./voice-clips.js";
import { startTerminalFailover } from "./terminal-failover.js";
import { startWorklog } from "./worklog.js";
import { startCloudReconcile } from "./cloud-reconcile.js";
import { searchIndex, sessions } from "./store.js";
import { installSessionSearchHooks } from "./session-search.js";
import { brainLink, startHostLink } from "./hostlink/brain-link.js";
import { startHostStatusPush } from "./host-status-push.js";
import { bus, type BusEvent } from "./bus.js";
import { LOCAL_HOST_ID } from "./store/hosts.js";
import { dropInheritedClaudeHome, prepareClaudeHome } from "./parity-env.js";
import { sweepPromptFiles } from "./prompt-file.js";

// Defense-in-depth: every route handler and background async path is expected to catch its own
// errors (see api.ts) — this is the backstop for whatever still slips through. Without it, Node's
// default is to crash the whole daemon (every live terminal, WS client, scheduled job) on a single
// unhandled rejection from anywhere in the process.
process.on("unhandledRejection", (reason) => {
  console.error("[chronos] unhandled rejection (daemon stays up):", reason);
});
process.on("uncaughtException", (err) => {
  // @xterm/headless occasionally throws from its async parse timer when a buffer line is missing
  // (`Cannot set … isWrapped`). The ScreenMirror write path is best-effort; don't treat this as a
  // daemon fault — the existing listener already keeps us up, this just stops the err-log spam.
  if (err instanceof TypeError && /setting 'isWrapped'/.test(String(err.message))) {
    console.warn("[term-screen] xterm parse glitch (ignored):", err.message);
    return;
  }
  console.error("[chronos] uncaught exception (daemon stays up):", err);
});

console.log(`[chronos] starting — db=${CONFIG.dbPath}`);
// Project dirs have no portable default (checkout locations differ per machine), so an
// unconfigured Mac silently runs guard-mode jobs with NO sibling-project isolation. Say so.
if (CONFIG.sandbox.defaultMode !== "off" && CONFIG.sandbox.projectDirs.length === 0) {
  console.warn(
    "[sandbox] CHRONOS_PROTECTED_DIRS_EXTRA is unset — guard/strict jobs can read sibling " +
      "project dirs. Set it in .secrets (see .secrets.example) to your checkout root.",
  );
}
// Same tools as the person's own Claude Code (parity-env.ts): the default profile's agents switch to
// their MCP servers, plugins and login whenever that loses nothing — before anything spawns, so no
// agent starts half-switched. Each profile picks its own config dir, so an inherited one is dropped.
{
  const inherited = dropInheritedClaudeHome();
  if (inherited) console.warn(`[parity] ignoring CLAUDE_CONFIG_DIR=${inherited} from the daemon's environment — each profile picks its own`);
  try {
    console.log(`[parity] ${prepareClaudeHome().detail}`);
  } catch (e) {
    console.warn("[parity] default profile left as it was:", (e as Error)?.message ?? e);
  }
}
searchIndex.backfill();
// Agents' system-prompt files a crash left behind (prompt-file.ts) — before anything spawns.
{
  const swept = sweepPromptFiles();
  if (swept) console.log(`[prompts] removed ${swept} leftover system-prompt file(s)`);
}
installSessionSearchHooks();
startActivity();
startMachineGovernor();
startProcReaper();
startBrowserPool();
startVpn();
// Services (SERVICES.md): every enabled always-on process starts again — after the reaper, so the
// ledger is sampling before the first one spawns.
startServices();
reloadSchedules();
startServer();
// Hosts (HOSTS.md): the LAN listener for `chronos host` links — a no-op unless CHRONOS_HOST_LISTEN is set.
void startHostLink(CONFIG.hostListen);
void startEgress();
startTelegram();
startRelay();
startNotify();
startPush({ activity: sessionActivity, prompt: sessionPrompt, phase: (id) => statusOf(id)?.phase ?? null, owned: alertsOwnPush });
startTermStatus();
// The request ledger follows the session/ask/turn events from here on (src/ledger.ts, LEDGER.md).
startLedger();
startVerifier();
// An approval nobody used died with the process that was about to run it: void it, never run it late.
startExecutor();
startDraftOutbox();
startMergeGate();
startSelfDeploy();
startAgentLifecycleBridge();
startDeskTitles();
startWorklog();
startUsageTicker();
startCacheKeeper();
startLimitPostmortem();
startBoardWatcher();
startRobertWake();
// Durable wake queue: every decision event is a row before it is a turn, replayed on boot.
startWakeQueue();
// A terminal that stops on a question wakes him too, not just an API ask.
startTerminalPrompts();
// A question with a recommended option, where the operator allows it: Robert picks it after the window (autopick.ts).
startAutopick();
startAnswerLanding();
startRobertDrive();
// While terminals work, a look over each busy workspace every few minutes (CHRONOS_ROBERT_SWEEP_MIN).
startRobertSweep();
// Every draft an agent leaves (it never sends) is announced on the operator's Telegram (draft-notify.ts).
startDraftNotify();
// Stuck work reaches the operator once, at once: his voice call → his phone → Telegram (stuck-alerts.ts).
startStuckAlerts();
// The voice front's warm process (src/talker.ts), when it is on: his first sentence must not pay for a boot.
setTimeout(() => warmTalker(), 20_000).unref?.();
for (const k of ["voice.talker", "voice.talker_engine", "voice.talker_cli_model"]) onSettingChange(k, () => { resetTalker(); warmTalker(); });
// Call clips kept for diagnosis exist only while their setting is on: off (now, or found off at
// start) deletes them.
const dropClipsWhenOff = () => { if (!settingOn("voice.keep_clips")) wipeClips(); };
onSettingChange("voice.keep_clips", dropClipsWhenOff);
dropClipsWhenOff();
startTerminalFailover();
// Standing watches on single terminals + the deadlines that stop a question sitting with Robert forever.
startDeskWatch();
startCalendar();
startReminders();
void startTerminals();
// Terminals on other computers (HOSTS.md phase 3): re-attached when their host says hello, never
// reaped or revived at boot like local ones — they did not die with this daemon.
startRemoteTerminals();
// …and each of those computers hears what its own terminals are doing (protocol 1.8), for its screen.
startHostStatusPush({
  hostOf: (id) => sessions.get(id)?.host_id ?? null,
  liveOn: (h) => sessions.list({ status: "live" }).filter((s) => s.host_id === h).map((s) => s.id),
  statusOf: (id) => statusOf(id),
  isOnline: (h) => brainLink().isOnline(h),
  send: (h, f) => brainLink().sendControl(h, f),
  onStatus: (cb) => {
    const on = (e: BusEvent) => { if (e.topic === "session.status") cb(e.session_id, e.status); };
    bus.on("event", on);
    return () => { bus.off("event", on); };
  },
  onHostOnline: (cb) => brainLink().onHostOnline((info) => cb(info.host_id)),
  localHostId: LOCAL_HOST_ID,
});
// …and when one of those computers stays gone past the grace, its terminals move to one that is here.
startHostFailover();
// Headless runs on other computers (phase 5): egress records from host proxies, and a removed host's
// runs marked interrupted. The per-hello reconcile rides the terminals' subscription above.
startRemoteRuns();
startConnectorSync();
startRepoScan();
startMonitor();
startBurnGuard();
// A cloud run's process lives on the provider's VM, not here — this is the other half of
// "launch, sleep, reconcile" (runner.ts executeCloud/finalizeCloudRun): pick back up whatever was
// still 'running' when this daemon last stopped.
startCloudReconcile();
startAutoPlan();
startIdeas();
startWriteback();
startIntake();
startAwake();
startWatches();
startFollowUps();
startContinuations();
startNetNudge();
// Workspace triggers (`mc trigger`): standing "when X happens here, open the right work" rules.
startWorkspaceTriggers();
startDayHeartbeat();
startStandup();
installAllSlackMcp();
ensureAllCleanupJobs();
ensureAllCheckJobs();
// Cron fires the daemon was down for (Mac off, reboot, deploy) run once — a minute in, once hosts and
// terminals are back. A Mac that only slept needs none: croner fires the overdue slot on wake.
setTimeout(() => { try { catchUpMissedCron(); } catch (e) { console.error("[scheduler] catch-up failed", e); } }, 60_000);
startNoteWorkerHook();
startInboxAutoDispatch();
startDraftSentTell();
installRtkRewriteScript();
installAllFffMcp();

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
