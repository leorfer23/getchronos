/**
 * Login failures feed back into placement (HOSTS.md → Placement, login-dead.ts).
 *
 * A host's profile check (`claude auth status`, hostd/inventory.ts) runs every few minutes and can be
 * wrong in between, or blind to a login the server stopped refreshing. The work that hits the wall is
 * the proof, so a claude run or terminal that fails on a login marks where it ran:
 *
 *  - on a HOST: that host + the workspace's profile (login-dead.ts markHostLoginDead). Placement then
 *    skips the host for every workspace on that profile, and host-drive tells the operator once, with
 *    the line to type there (a `host.login_dead` event wakes its sweep);
 *  - on the BRAIN: the workspace's profile, in the same memory a walled local terminal writes
 *    (markLoginDead) — new agent terminals reroute, and placement sends movable work to a host first.
 *
 * A success on the same computer + profile, started after the mark, clears it.
 */
import { CONFIG } from "../config.js";
import { bus } from "../bus.js";
import { workspaces, LOCAL_HOST_ID } from "../store.js";
import { getBackend } from "../backends/index.js";
import { authFailure, claudeDirFor, hostLoginWorks, loginDeadKnown, loginWorks, markHostLoginDead, markLoginDead, profileLoginHint } from "../login-dead.js";
import { hostProfiles } from "./candidates.js";
import { profileNameFor } from "./spawn-spec.js";

/** The claude profile NAME a workspace runs on — what hosts report and placement matches. */
export function workspaceProfile(wsId: string | null | undefined): string {
  const ws = wsId ? workspaces.get(wsId) : undefined;
  return profileNameFor(ws?.config_dir, CONFIG.profiles, CONFIG.defaultProfile);
}

const isRemote = (hostId: string | null | undefined): hostId is string => !!hostId && hostId !== LOCAL_HOST_ID;

/**
 * A claude login failed on a host. Marks host + profile; on the first failure since it last worked,
 * logs it and publishes `host.login_dead` so the operator hears once. Returns the profile marked.
 */
export function hostLoginFailed(hostId: string, wsId: string | null | undefined, reason: string, now = Date.now()): string | null {
  const profile = workspaceProfile(wsId);
  if (!profile) return null;
  const reported = hostProfiles(hostId).find((p) => p.name === profile) ?? null;
  if (markHostLoginDead(hostId, profile, reason, reported, now)) {
    console.warn(`[login-dead] host ${hostId} profile ${profile}: ${reason} — placement skips it for that profile until it works again (${profileLoginHint(profile)})`);
    bus.publish({ topic: "host.login_dead", host_id: hostId, profile, reason });
  }
  return profile;
}

/**
 * The end of a headless run. A claude run that failed on a login marks the computer it ran on; one that
 * succeeded proves the login there again. Returns where it marked, or null.
 */
export function noteRunLogin(
  run: { id: string; host_id?: string | null; started_at?: string | null },
  job: { workspace_id?: string | null; backend?: string | null },
  status: string,
  err: string | null | undefined,
  now = Date.now(),
): "host" | "brain" | null {
  if (getBackend(job.backend ?? undefined).name !== "claude-code") return null;
  const wsId = job.workspace_id ?? null;
  const started = run.started_at ? Date.parse(run.started_at) : NaN;
  if (status === "success") {
    if (!Number.isFinite(started)) return null;
    if (isRemote(run.host_id)) hostLoginWorks(run.host_id, workspaceProfile(wsId), started);
    else {
      const dir = claudeDirFor(wsId);
      if (dir && loginDeadKnown(wsId, dir) && loginWorks(wsId, dir, started)) console.log(`[login-dead] a run on this workspace's profile succeeded — it takes work again`);
    }
    return null;
  }
  if (status !== "failed") return null;
  const f = authFailure(err);
  if (!f || f.kind !== "login") return null;
  if (isRemote(run.host_id)) return hostLoginFailed(run.host_id, wsId, f.reason, now) ? "host" : null;
  const dir = claudeDirFor(wsId);
  if (!dir) return null;
  markLoginDead(wsId, dir, { line: f.reason, session_id: run.id }, now);
  return "brain";
}
