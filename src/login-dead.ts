/**
 * A Claude login known to be dead, remembered from the last terminal that hit it.
 *
 * A login wall ("Not logged in · Please run /login", "Login reached its time limit") is not something
 * failover moves (terminal-failover.ts → detectLoginWall): neither another model nor waiting fixes it.
 * But nothing remembered it either, so the next agent terminal for the same workspace (Robert's, an
 * inbox auto-open) was spawned onto the same dead profile, painted the same wall, and had to be told to
 * stop. This is that memory:
 *
 *  - MARKED when a local claude terminal's settled frame shows a login wall (onTerminalQuiet). Cached
 *    state only: nothing here ever spawns a CLI or probes an account.
 *  - READ at spawn (openSession): a non-operator claude terminal for a marked profile goes to the
 *    failover chain instead (workspace.fallback_backend, then ⚙ Settings → Failover), or is refused
 *    when there is none. The operator is never rerouted: his own terminal is how he logs in again.
 *  - CLEARED by proof the login works: a claude terminal on that profile, opened AFTER the mark, got a
 *    real reply (its transcript shows output tokens). An older terminal does not count — it may still
 *    ride a token minted before the login died. After `TTL_MS` without a fresh wall the mark lapses on
 *    its own (an agent may try claude again), but the alert does not repeat until it was proven fixed.
 *  - ALERTED once per profile until it is fixed (`markLoginDead` answers true only the first time).
 *
 * Keyed by workspace AND profile dir: a workspace's agents only ever read their own workspace's mark,
 * so one client's dead login never changes where another client's work runs. In memory only — a daemon
 * restart forgets it, which costs at most one more walled terminal.
 */
import { CONFIG } from "./config.js";
import { workspaces } from "./store.js";

export type LoginDeadMark = {
  workspace_id: string | null;
  dir: string;
  /** First wall seen (ms): only terminals opened after it can prove the login works again. */
  at: number;
  /** Latest wall seen (ms): the TTL runs from here. */
  seen: number;
  line: string;
  session_id: string;
};

export const LOGIN_DEAD_TTL_MS = 6 * 60 * 60_000;

const marks = new Map<string, LoginDeadMark>();
const alerted = new Set<string>();
const keyOf = (wsId: string | null | undefined, dir: string) => `${wsId ?? ""}\0${dir}`;

/** The claude profile a workspace's terminals spawn with — the same dir openSession pins. */
export function claudeDirFor(wsId: string | null | undefined): string {
  const ws = wsId ? workspaces.get(wsId) : undefined;
  return ws?.config_dir ?? CONFIG.profiles[CONFIG.defaultProfile] ?? CONFIG.profiles.claude ?? "";
}

/**
 * A terminal on this profile is sitting on a login wall. Returns true when the operator should be told:
 * the first wall since the login was last proven to work, never once per terminal.
 */
export function markLoginDead(
  wsId: string | null | undefined,
  dir: string,
  wall: { line: string; session_id: string },
  now = Date.now(),
): boolean {
  const k = keyOf(wsId, dir);
  const m = marks.get(k);
  if (m) Object.assign(m, { seen: now, line: wall.line, session_id: wall.session_id });
  else marks.set(k, { workspace_id: wsId ?? null, dir, at: now, seen: now, line: wall.line, session_id: wall.session_id });
  if (alerted.has(k)) return false;
  alerted.add(k);
  return true;
}

/** The live mark for this workspace's profile, or null (never marked, proven fixed, or lapsed). */
export function loginDeadFor(wsId: string | null | undefined, dir: string, now = Date.now()): LoginDeadMark | null {
  const m = marks.get(keyOf(wsId, dir));
  return m && now - m.seen < LOGIN_DEAD_TTL_MS ? m : null;
}

/** Is anything remembered for this profile (live or lapsed)? Cheap gate before reading a transcript. */
export function loginDeadKnown(wsId: string | null | undefined, dir: string): boolean {
  return marks.has(keyOf(wsId, dir));
}

/**
 * A claude terminal on this profile got a real reply. Clears the mark and re-arms the alert — but only
 * for a terminal opened after the first wall. Returns true when it cleared something.
 */
export function loginWorks(wsId: string | null | undefined, dir: string, openedAt: number | null | undefined): boolean {
  const k = keyOf(wsId, dir);
  const m = marks.get(k);
  if (!m || openedAt == null || openedAt <= m.at) return false;
  marks.delete(k);
  alerted.delete(k);
  return true;
}

/** Tests only. */
export function resetLoginDead(): void {
  marks.clear();
  alerted.clear();
}

// ──────────────────────────── a host's profile known to be logged out ────────────────────────────
//
// The same memory for another computer (HOSTS.md → Placement). A host reports each profile's login in
// its inventory (`claude auth status` per profile, hostd/inventory.ts), but a login can die between
// reports, or in a way the check cannot see (a refresh token revoked server-side). The run or terminal
// that hits it is the proof: it marks HOST + PROFILE logged out, and placement skips that host for
// every workspace that runs on that profile there until the login is proven to work again:
//
//  - the host reports the profile logged in with a DIFFERENT login end date than when it was marked (a
//    fresh /login mints a new one), or reports it logged out and then logged in again;
//  - a run or terminal on that host + profile, started after the mark, got a real reply;
//  - or `LOGIN_DEAD_TTL_MS` passes without a fresh failure (then one more try may mark it again).
//
// Keyed by host and profile NAME, never by workspace: it is a fact about that account on that Mac.
// It holds only a fixed CLI phrase (authFailure below), never a line of anyone's output, so nothing
// one workspace's agent printed reaches another workspace through it.

export type HostLoginMark = {
  host_id: string;
  profile: string;
  /** The CLI's own words, matched from a fixed list: "Login expired", "Not logged in", … */
  reason: string;
  at: number;
  seen: number;
  /** The login end date the host reported for this profile when it was marked (null = none known). */
  expires_at: string | null;
  /** The host has since reported this profile logged out: its next "logged in" is a new login. */
  saw_no: boolean;
};

const hostMarks = new Map<string, HostLoginMark>();
const hostAlerted = new Set<string>();
const hostKey = (hostId: string, profile: string) => `${hostId}\0${profile}`;

/**
 * What a failed run's error or a terminal's frame says about its login, or null. `clock` is a Mac whose
 * date is wrong: TLS refuses every certificate as "not yet valid", and the CLI may also say its login
 * expired — but the fix is the date, not /login, so a clock failure never marks a profile logged out
 * (placement skips that host on its measured clock offset instead, candidates.ts).
 */
const CLOCK_RE = /certificate is not yet valid|CERT_NOT_YET_VALID/i;
const LOGIN_FAILURE_RES: RegExp[] = [
  /OAuth (?:session|token) (?:has )?(?:expired|been revoked|revoked)(?: and could not be refreshed)?/i,
  /\blogin (?:has )?expired\b/i,
  /\b(?:login|session) (?:has )?reached its time limit\b/i,
  /\bnot logged in\b/i,
  /\binvalid api key\b/i,
  /\bselect login method\b/i,
  /\bplease run \/login\b/i,
  /\bauthentication[_ ]error\b/i,
];
export function authFailure(text: string | null | undefined): { kind: "clock" } | { kind: "login"; reason: string } | null {
  const t = String(text ?? "");
  if (!t) return null;
  if (CLOCK_RE.test(t)) return { kind: "clock" };
  for (const re of LOGIN_FAILURE_RES) {
    const m = re.exec(t);
    if (m) return { kind: "login", reason: m[0].replace(/\s+/g, " ").trim() };
  }
  return null;
}

/**
 * A run or terminal on this host + profile hit a login failure. Returns true the first time since the
 * login was last proven to work: the moment to tell the operator, once.
 */
export function markHostLoginDead(hostId: string, profile: string, reason: string, reported: { expires_at?: string | null } | null, now = Date.now()): boolean {
  const k = hostKey(hostId, profile);
  const m = hostMarks.get(k);
  if (m) Object.assign(m, { seen: now, reason });
  else hostMarks.set(k, { host_id: hostId, profile, reason, at: now, seen: now, expires_at: reported?.expires_at ?? null, saw_no: false });
  if (hostAlerted.has(k)) return false;
  hostAlerted.add(k);
  return true;
}

/** The live mark for this host + profile, or null (never marked, proven fixed, or lapsed). */
export function hostLoginDead(hostId: string, profile: string, now = Date.now()): HostLoginMark | null {
  const m = hostMarks.get(hostKey(hostId, profile));
  return m && now - m.seen < LOGIN_DEAD_TTL_MS ? m : null;
}

/** A run or terminal there got a real reply. Clears only for work started after the first failure. */
export function hostLoginWorks(hostId: string, profile: string, startedAt: number | null | undefined): boolean {
  const k = hostKey(hostId, profile);
  const m = hostMarks.get(k);
  if (!m || startedAt == null || startedAt <= m.at) return false;
  hostMarks.delete(k);
  hostAlerted.delete(k);
  return true;
}

/**
 * A profile's login as placement and the Computers page should read it: what the host reported, overruled
 * by a login end date already past (judged on the BRAIN's clock — a host whose clock is behind would call
 * an expired login valid) and by a live mark. Reading it also clears a mark the report proves stale.
 */
export function hostProfileAuth<P extends { name: string; auth?: "yes" | "no" | "unknown"; expires_at?: string | null }>(
  hostId: string,
  p: P,
  now = Date.now(),
): P & { why?: string } {
  const exp = p.expires_at ? Date.parse(p.expires_at) : NaN;
  const k = hostKey(hostId, p.name);
  const m = hostMarks.get(k);
  if (m) {
    if (p.auth === "no") m.saw_no = true;
    else if (p.auth === "yes" && (m.saw_no || (p.expires_at ?? null) !== m.expires_at) && !(Number.isFinite(exp) && exp <= now)) {
      // Logged in again since the mark: the operator ran /login there.
      hostMarks.delete(k);
      hostAlerted.delete(k);
      return p;
    }
    if (now - m.seen < LOGIN_DEAD_TTL_MS) return { ...p, auth: "no", why: m.reason };
  }
  if (Number.isFinite(exp) && exp <= now) return { ...p, auth: "no", why: `login expired ${new Date(exp).toISOString().slice(0, 10)}` };
  return p;
}

/** The one line that logs a profile in on that Mac. `$HOME`, never `~` (not every keyboard types one). */
export const profileLoginHint = (profile: string) => `CLAUDE_CONFIG_DIR=$HOME/.${profile} claude, then /login`;

/** Tests only. */
export function resetHostLoginDead(): void {
  hostMarks.clear();
  hostAlerted.clear();
}
