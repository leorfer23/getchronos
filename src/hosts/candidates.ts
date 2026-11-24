/**
 * The impure half of placement: gathers what `place()` (src/hosts/placement.ts) decides on — every
 * computer's reported capabilities, policy, veto, checkouts and live vitals, and what the terminal
 * being opened needs and where its work already lives — then turns the answer into a host id or a
 * thrown PlacementError. openSession calls `placeTerminal()` once, before any row is written.
 */
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "../config.js";
import { bus } from "../bus.js";
import { db, hosts, repoCheckouts, repos, runs, sessions, tickets, workspaces, LOCAL_HOST_ID } from "../store.js";
import { getBackend } from "../backends/index.js";
import { egressBrokered, egressEnforced } from "../egress.js";
import { currentLoad, loadFromVitals, vitalsSnapshot } from "../machine.js";
import { parseCapabilities, parsePolicy } from "../hostlink/registry.js";
import { worktreeRootFor } from "../worktree-core.js";
import { childEnv } from "../child-env.js";
import { readPowerReport, type PowerReport } from "../caffeinate.js";
import type { Workspace } from "../types.js";
import { ticketBranch } from "../tickets.js";
import { findHost, remoteHosts } from "./index.js";
import { RemoteHost } from "./remote.js";
import { profileNameFor } from "./spawn-spec.js";
import { claudeDirFor, hostProfileAuth, loginDeadFor } from "../login-dead.js";
import { place, type HostCandidate, type Placed, type PlacementMode, type PlaceRequest, type Refused } from "./placement.js";
import { workspaceMcpNeeds } from "./mcp-reference.js";
import { deskMcpDeny } from "../lean-prompt.js";
import type { McpServerReach } from "../hostlink/wire.js";

/** A refusal from placement, with the HTTP status the API answers it with. */
export class PlacementError extends Error {
  readonly status: number;
  constructor(readonly refusal: Refused) {
    super(refusal.message);
    // policy: the caller asked for a computer this workspace may not use. unavailable: that computer
    // cannot take it right now. full: 400, exactly what a saturated brain has always answered.
    this.status = refusal.kind === "policy" ? 403 : refusal.kind === "unavailable" ? 409 : 400;
  }
}

/**
 * Every computer placement may consider: the brain, then each host this brain knows — joined and not
 * revoked, or connected right now. An offline host is still a candidate: it is how a refusal can say
 * "m5: offline" instead of leaving it out.
 */
export function placementCandidates(now = Date.now()): HostCandidate[] {
  const brainRow = hosts.get(LOCAL_HOST_ID);
  const history = vitalsSnapshot().history;
  const out: HostCandidate[] = [{
    id: LOCAL_HOST_ID, name: brainRow?.name || LOCAL_HOST_ID, is_brain: true, online: true, status: "online",
    deny: [], veto: [], platform: process.platform, sandbox: true, clis: [], profiles: [], checkouts: [], auto_clone: false,
    load: currentLoad(),
    ram_pct: history.length ? history[history.length - 1].ram : null,
    power: CONFIG.placement.preferPower ? brainPower(now) : null,
  }];
  const ids = new Set<string>();
  for (const r of hosts.list()) if (r.id !== LOCAL_HOST_ID && r.token_hash) ids.add(r.id);
  for (const h of remoteHosts()) ids.add(h.id);
  for (const id of [...ids].sort()) {
    const row = hosts.get(id);
    const live = findHost(id);
    const rh = live instanceof RemoteHost ? live : null;
    const hello = rh?.hello ?? null;
    const caps = parseCapabilities(row?.capabilities_json);
    const v = rh?.latestVitals(now) ?? null;
    out.push({
      id,
      // The operator's name for it (what the Desk shows), else what the Mac calls itself.
      name: row?.name || hello?.name || id,
      is_brain: false,
      online: !!rh?.online,
      status: row?.status ?? "online",
      deny: parsePolicy(row?.policy_json).deny,
      veto: hello?.deny ?? caps?.veto ?? [],
      platform: hello?.platform ?? caps?.platform ?? row?.platform ?? "",
      sandbox: !!(hello?.capabilities?.sandbox ?? caps?.sandbox),
      clis: (hello?.capabilities?.clis ?? caps?.clis ?? []).filter((c) => !!c.path).map((c) => c.name),
      unauthed: (hello?.capabilities?.clis ?? caps?.clis ?? []).filter((c) => !!c.path && c.auth === "no").map((c) => c.name),
      // What the host's own check said, overruled by a login end date already past and by a run or
      // terminal there that failed on the login (login-dead.ts).
      profiles: profilesOf(hello?.profiles ?? caps?.profiles).map((p) => hostProfileAuth(id, p, now)),
      checkouts: repoCheckouts.forHost(id).map((c) => c.repo_id),
      auto_clone: !!(hello?.capabilities?.auto_clone ?? caps?.auto_clone),
      procs: !!(hello?.capabilities?.procs ?? (caps as any)?.procs),
      egress: !!(hello?.capabilities?.egress ?? (caps as any)?.egress),
      load: v ? loadFromVitals(v) : null,
      ram_pct: v?.ram ?? null,
      settling_ms: settlingMs(rh, now),
      power: v?.power ?? null,
      clock_skew_ms: rh?.online ? rh.clockSkewMs : null,
    });
  }
  return out;
}

/**
 * How long a host whose link just came up still sits out auto placement (CHRONOS_HOST_SETTLE_MS). A
 * closed-lid laptop wakes for seconds at a time (dark wake), says hello with an idle machine's vitals,
 * and sleeps again: work placed there in that window dies as "spawn failed on host". 0 = settled.
 */
export function settlingMs(rh: Pick<RemoteHost, "online" | "onlineSince"> | null, now = Date.now(), settleMs = CONFIG.placement.hostSettleMs): number {
  if (!rh?.online || rh.onlineSince == null || settleMs <= 0) return 0;
  return Math.max(0, settleMs - (now - rh.onlineSince));
}

/** The brain's own power, read at most once a minute (pmset is a process spawn). A test seam. */
let brainPowerProbe: () => PowerReport | null = readPowerReport;
let brainPowerCache: { at: number; p: PowerReport | null } | null = null;
const BRAIN_POWER_TTL_MS = 60_000;
export function brainPower(now = Date.now()): PowerReport | null {
  if (!brainPowerCache || now - brainPowerCache.at > BRAIN_POWER_TTL_MS) brainPowerCache = { at: now, p: brainPowerProbe() };
  return brainPowerCache.p;
}
export function setBrainPowerProbe(fn: (() => PowerReport | null) | null): void {
  brainPowerProbe = fn ?? readPowerReport;
  brainPowerCache = null;
}

type ReportedProfile = { name: string; exists: boolean; auth?: "yes" | "no" | "unknown"; expires_at?: string | null; mcp?: McpServerReach[] };
const profilesOf = (list: Array<{ name: string; exists?: boolean; auth?: "yes" | "no" | "unknown"; expires_at?: string | null; mcp?: unknown }> | null | undefined): ReportedProfile[] =>
  (list ?? []).map((p) => ({
    name: p.name, exists: !!p.exists, ...(p.auth ? { auth: p.auth } : {}), ...(typeof p.expires_at === "string" ? { expires_at: p.expires_at } : {}),
    ...(Array.isArray(p.mcp) ? { mcp: p.mcp.filter((m): m is McpServerReach => !!m && typeof (m as any).name === "string").map((m) => ({ name: m.name, ok: m.ok === true, status: m.status })) } : {}),
  }));

/**
 * The profiles a host reported, by name: its live hello when connected, else the last one stored.
 * Nothing heard = no profiles, so nothing is assumed set up there. The brain has none to report.
 */
export function hostProfiles(hostId: string): ReportedProfile[] {
  if (hostId === LOCAL_HOST_ID) return [];
  const live = findHost(hostId);
  const hello = live instanceof RemoteHost ? live.hello : null;
  return profilesOf(hello?.profiles ?? parseCapabilities(hosts.get(hostId)?.capabilities_json)?.profiles);
}

/** What openSession knows about the terminal it is about to open — the fields placement reads. */
export type OpenIntent = {
  workspace_id?: string | null;
  repo_id?: string | null;
  ticket_id?: string | null;
  backend?: string | null;
  cwd?: string | null;
  host_id?: string | null;
  resumeId?: string | null;
  agentSessionId?: string | null;
  resumeAgent?: boolean;
  replaces?: string | null;
  /** Host failover (src/host-failover.ts): takes over a terminal on an offline computer. Admission-
   *  exempt like `replaces`, but never sticky to that computer. */
  movedFrom?: string | null;
  /** Hosts that dropped while this same open was spawning there (openSession's retry): skipped. */
  avoidHosts?: string[] | null;
};

/**
 * Where this work already lives, if anywhere (HOSTS.md Placement step 2). Order matters: a reopen of
 * a row beats everything, then a stand-in for a walled terminal, then a ticket whose worktree is on
 * one computer, then a directory the caller named on the brain.
 */
export function stickyFor(o: OpenIntent): { host_id: string; why: string; fresh: boolean } | null {
  // A host-failover stand-in goes where host-failover.ts chose (its pin): where the work lived is the
  // very computer it cannot run on, and its ticket's last terminal is the one being replaced.
  if (o.movedFrom) return null;
  if (o.resumeId) {
    const r = sessions.get(o.resumeId);
    return { host_id: r?.host_id || LOCAL_HOST_ID, why: "its CLI transcript is on that computer", fresh: false };
  }
  if (o.agentSessionId && o.resumeAgent) {
    const r = sessions.get(o.agentSessionId);
    if (r) return { host_id: r.host_id || LOCAL_HOST_ID, why: "its CLI transcript is on that computer", fresh: false };
    // A headless run's transcript is where the run ran (phase 5: possibly a host).
    const run = runs.bySession(o.agentSessionId);
    const h = run?.host_id || LOCAL_HOST_ID;
    return { host_id: h, why: h === LOCAL_HOST_ID ? "it continues a headless run on the brain" : "it continues a headless run whose transcript is on that computer", fresh: false };
  }
  if (o.replaces) {
    const r = sessions.get(o.replaces);
    if (r) return { host_id: r.host_id || LOCAL_HOST_ID, why: "it stands in for a terminal whose files are there", fresh: false };
  }
  const t = o.ticket_id ? tickets.get(o.ticket_id) : undefined;
  const repo = o.repo_id ? repos.get(o.repo_id) : t?.repo_id ? repos.get(t.repo_id) : undefined;
  if (t && repo) {
    // The ticket's worktree holds its uncommitted work. On the brain it is a directory we can see;
    // on a host, the last terminal that worked the ticket there is the record of it.
    const h = ticketWorktreeHost(t, repo);
    if (h) return { host_id: h, why: `${t.key}'s worktree is on that computer`, fresh: true };
  }
  // A directory the caller named (a launch's cwd, a job's, the dialog's) is a path on the brain's disk.
  // A pin wins over it, as it did in phase 3: a remote terminal ignores a brain cwd.
  if (o.cwd && !o.host_id) return { host_id: LOCAL_HOST_ID, why: "it was asked to start in a directory on the brain", fresh: true };
  return null;
}

/**
 * Which computer holds a ticket's worktree, if any: the brain when the directory exists there; else the
 * host a build job was pinned to (phase 5: tickets.ts creates the worktree on the host it places the
 * build on), else the host of the last terminal that worked it. A host that was removed took its
 * worktree with it: nothing to be sticky to any more. A terminal that was moved OFF its host (host
 * failover) is not where the ticket's work is any more — its stand-in is, so the newest terminal
 * that was not moved decides, and only when it ran on a host.
 */
const NEVER_SPAWNED = /^spawn (failed|refused)\b/;

export function ticketWorktreeHost(t: { id: string; key: string }, repo: { path: string | null } | undefined): string | null {
  const wt = repo?.path ? path.join(worktreeRootFor(repo.path), ticketBranch(t.key).replace(/\//g, "-")) : null;
  if (wt && fs.existsSync(wt)) return LOCAL_HOST_ID;
  const joined = (id: string | null | undefined) => !!id && id !== LOCAL_HOST_ID && !!hosts.get(id)?.token_hash;
  const job = db.prepare("SELECT host_id FROM jobs WHERE ticket_id = ? AND host_id IS NOT NULL AND host_id != 'local' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(t.id) as { host_id: string } | undefined;
  if (joined(job?.host_id)) return job!.host_id;
  // A terminal that never started there (its spawn failed or was refused) made no worktree to follow.
  const prev = sessions.list({ ticket_id: t.id }).find((s) => s.end_reason !== "host_failover" && !NEVER_SPAWNED.test(s.end_reason ?? ""));
  if (prev && joined(prev.host_id)) return prev.host_id!;
  return null;
}

/** The request `place()` decides on, from what the open carries. */
export function placeRequest(o: OpenIntent, openedBy: string): PlaceRequest {
  const ws = o.workspace_id ? workspaces.get(o.workspace_id) : undefined;
  const t = o.ticket_id ? tickets.get(o.ticket_id) : undefined;
  const repo = o.repo_id ? repos.get(o.repo_id) : t?.repo_id ? repos.get(t.repo_id) : undefined;
  const backend = getBackend(o.backend ?? undefined);
  const sticky = stickyFor(o);
  return {
    workspace: ws ? { id: ws.id, slug: ws.slug } : null,
    backend: backend.name,
    backend_kind: backend.kind === "cloud" ? "cloud" : "local",
    profile: profileNameFor(ws?.config_dir, CONFIG.profiles, CONFIG.defaultProfile),
    repo: repo ? { id: repo.id, name: repo.name, git_remote: repo.git_remote } : null,
    needs: {
      sandbox: String(ws?.sandbox_mode ?? CONFIG.sandbox.defaultMode),
      // A host locks to ITS proxy (phase 5): what matters there is the workspace's mode, not whether the
      // brain's own listener is up.
      egress_locked: egressEnforced(o.workspace_id),
      brokered: egressBrokered(o.workspace_id),
      cursor_key: carriesCursorKey(ws),
      claude_key: carriesClaudeKey(ws),
      // The MCP servers working on the brain for this workspace: a host must have them too (placement step 4).
      ...(backend.name === "claude-code" && ws ? { mcp: workspaceMcpNeeds(ws.id, claudeDirFor(ws.id), deskMcpDeny(ws.id)) } : {}),
    },
    pinned: o.host_id || null,
    sticky: sticky ? { host_id: sticky.host_id, why: sticky.why } : null,
    // Same rule the brain-only admission check always used: "operator" (or nothing) is the operator.
    opened_by: openedBy && openedBy !== "operator" ? "agent" : "operator",
    fresh: sticky ? sticky.fresh : true,
    exempt_admission: !!o.replaces || !!o.movedFrom,
    // An agent's terminal is background work (a Lead's worker, Robert's, an inbox or job-check one):
    // it prefers steady power. The operator's own terminal is placed on headroom, as before.
    background: !!openedBy && openedBy !== "operator",
    ...(o.avoidHosts?.length ? { avoid: [...o.avoidHosts] } : {}),
    brain_login_dead: brainLoginDead(o.workspace_id),
  };
}

/** The brain's claude login for this workspace, if known dead (login-dead.ts): the CLI's words, else null. */
export function brainLoginDead(wsId: string | null | undefined): string | null {
  const dir = claudeDirFor(wsId);
  return dir ? loginDeadFor(wsId, dir)?.line ?? null : null;
}

/**
 * Pick the computer for a terminal, or throw why not. A refusal of work somebody pointed at a
 * computer the workspace may not use (a pin, a sticky row) is also published as a policy violation:
 * it means something tried.
 */
export function placeTerminal(o: OpenIntent, openedBy: string, mode: PlacementMode = CONFIG.placement.mode): Placed & { movable: boolean } {
  const req = placeRequest(o, openedBy);
  const r = place({ req, hosts: placementCandidates(), cfg: CONFIG.machine, reserve: CONFIG.placement.brainReserve, mode, preferPower: CONFIG.placement.preferPower });
  // movable: nobody tied this open to that computer (no pin, nothing sticky) — placement chose it, so
  // when the computer drops mid-spawn the open may go elsewhere instead of failing.
  if (r.ok) return { ...r, movable: !req.pinned && !req.sticky };
  if (r.kind === "policy" && req.workspace) {
    const hid = req.sticky?.host_id ?? req.pinned ?? "";
    console.warn(`[placement] POLICY: refused to place ${req.workspace.slug} on ${hid} — ${r.message}`);
    bus.publish({ topic: "host.policy_violation", host_id: hid, workspace_id: req.workspace.id, session_id: o.resumeId ?? null, reason: r.message });
  }
  throw new PlacementError(r);
}

/** Will a spawn for this workspace carry its own claude credential? Then a host's keychain login is moot. */
export function carriesClaudeKey(ws: Workspace | null | undefined): boolean {
  try { const e = childEnv(ws); return !!(e.ANTHROPIC_API_KEY || e.CLAUDE_CODE_OAUTH_TOKEN); } catch { return false; }
}

/** Will a spawn for this workspace carry CURSOR_API_KEY? Same env the spawn itself is built from. */
export function carriesCursorKey(ws: Workspace | null | undefined): boolean {
  try { return !!childEnv(ws).CURSOR_API_KEY; } catch { return false; }
}
