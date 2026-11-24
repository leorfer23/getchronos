/**
 * What a host says about itself on `GET /__host/status` (the loopback forwarder) — read by
 * `host status` and by the menu bar item (desktop/hostbar.swift, HOSTS.md → Menu bar).
 *
 * The endpoint is unauthenticated: it listens on 127.0.0.1 only and anything on this Mac that can
 * reach it can already read the host's own logs. That is exactly why it is built from an allowlist
 * of fields here instead of serialising internal objects: no token, no env, no workspace, no title —
 * some hosts belong to one employer and the operator does not want other clients' names on them,
 * even in a menu. A repo FOLDER name says which checkout; since protocol 1.8 a terminal also carries
 * what the brain says it is doing (phase + one line, TermLooks below) — sent only for terminals that
 * run on THIS host, so it describes work whose code is already here, never another computer's.
 *
 * The same module holds the port discovery the Swift item mirrors (mcPortCandidates, secretsPort),
 * so the one rule is tested in TypeScript and the Swift copy stays a few trivially-checked lines.
 */
import path from "node:path";
import type { LinkState } from "./link.js";

/**
 * Output within this window = the agent is working. Longer than the brain's QUIET_MS (6s, terminal.ts:
 * when the Desk paints a card orange) on purpose: a menu bar that flickers between 1 and 0 while a
 * model thinks between tool calls is noise, and a headless run can go 10–15s between stdout lines.
 */
export const ACTIVE_MS = 20_000;

/** One live PTY or headless run, before it is shaped for the outside. Internal: holds the full id and cwd. */
export type WorkSource = {
  kind: "terminal" | "run";
  id: string;
  cwd: string;
  backend: string;
  startedAt: number;
  lastOut: number;
  /** Stopped by the fence (fence.ts) until the brain takes it back. */
  frozen?: boolean;
  /** What the brain says this terminal is doing (protocol 1.8); absent for runs and older brains. */
  look?: TermLook | null;
};

/** One terminal as the brain resolved it (term-status.ts), as far as this host keeps it. */
export type TermLook = { phase: string; word: string; line: string; needs_you: boolean; since: number };

const LINE_MAX = 160;
const clean = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

/**
 * The brain's `term_status` frames (wire.ts TermStatusFrame), by session id. Bounded and validated:
 * the frame comes over an authenticated link, but this text ends up on the screen and in a loopback
 * endpoint, so only the allowlisted fields are kept, control characters go and the line is clipped.
 * Phase "ended" forgets the terminal; prune() drops looks whose terminal is no longer running here.
 */
export class TermLooks {
  private readonly m = new Map<string, TermLook>();
  /** When each look arrived: a frame can beat its terminal's spawn here, so prune() spares a fresh one. */
  private readonly at = new Map<string, number>();
  constructor(private readonly max = 200, private readonly graceMs = 60_000) {}

  set(f: unknown, now = Date.now()): boolean {
    if (!f || typeof f !== "object") return false;
    const o = f as Record<string, unknown>;
    const id = typeof o.session_id === "string" ? o.session_id : "";
    const phase = typeof o.phase === "string" && /^[a-z_]{1,20}$/.test(o.phase) ? o.phase : "";
    if (!id || id.length > 100 || !phase) return false;
    this.m.delete(id);
    this.at.delete(id);
    if (phase === "ended") return true;
    this.m.set(id, {
      phase,
      word: clean(o.word, 24) || phase.replace(/_/g, " "),
      line: clean(o.line, LINE_MAX),
      needs_you: o.needs_you === true,
      since: typeof o.since === "number" && Number.isFinite(o.since) ? o.since : now,
    });
    this.at.set(id, now);
    while (this.m.size > this.max) this.forget(this.m.keys().next().value as string);
    return true;
  }

  get(id: string): TermLook | null { return this.m.get(id) ?? null; }

  /** Drop the looks of terminals no longer running here — once past the grace, see `at`. */
  prune(live: Iterable<string>, now = Date.now()): void {
    const keep = new Set(live);
    for (const id of [...this.m.keys()]) if (!keep.has(id) && now - (this.at.get(id) ?? 0) > this.graceMs) this.forget(id);
  }

  private forget(id: string): void { this.m.delete(id); this.at.delete(id); }

  get size(): number { return this.m.size; }
}

export type WorkItem = {
  kind: "terminal" | "run";
  /** The session or run id, shortened: enough to match a Desk card, useless as a handle. */
  id: string;
  /** The checkout's folder name (a worktree reports its repo, not its branch); null outside any repo. */
  repo: string | null;
  backend: string;
  started_at: number;
  last_output_at: number;
  active: boolean;
  /** Stopped by the fence: the brain has not been heard for too long (or refused this host). */
  frozen: boolean;
  /** The brain's phase for this terminal (term-status.ts: working, waiting, decide, …); null = not known here. */
  phase: string | null;
  /** The phase as the Desk's chip says it ("your turn"); null with phase. */
  word: string | null;
  /** The one line under the Desk card's title — what it is doing or asking; null with phase. */
  line: string | null;
  /** It waits on the operator (blocked / decide, or its last turn asked something). */
  needs_you: boolean;
};

export type LinkView = "online" | "reconnecting" | "offline";

export type HostStatus = {
  host_id: string;
  /** The operator's name for this computer (from the brain's welcome), else its hostname. */
  name: string;
  link: LinkView;
  /** Why the link is not online, one line; null while it is. */
  reason: string | null;
  since: number;
  version: string;
  commit: string | null;
  work: WorkItem[];
  active: number;
  /** The fence is up: work here is frozen until the brain says whether it is still this host's. */
  fenced: { since: number; reason: string; frozen: number } | null;
  at: number;
  // Kept for `host status` and older readers: the raw link state, the brain URL, the last error.
  state: LinkState;
  url: string | null;
  last_error: string | null;
};

/**
 * The link's internal states, as three a person reads. `connecting` and `offline` (a retry is
 * scheduled) are both "reconnecting" — the host is still trying. `rejected` (the brain refused the
 * credential, identity or version; retried every 10 minutes), `stopped` and `idle` (never started)
 * are "offline": nothing will change on its own.
 */
export function linkView(s: LinkState): LinkView {
  if (s === "online") return "online";
  if (s === "connecting" || s === "offline") return "reconnecting";
  return "offline";
}

/**
 * A URL or error text without credentials: userinfo and the query string go (a brain URL is never
 * supposed to carry either, but a pasted one could, and this text ends up in a tooltip).
 */
export function redact(s: string | null | undefined): string | null {
  if (!s) return null;
  return String(s)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, "$1")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#][^\s]*/gi, "$1")
    .slice(0, 300);
}

/**
 * The repo a cwd belongs to, as a folder name. A worktree lives at
 * `<parent>/.chronos-worktrees/<repo>/<branch…>` (worktree-core.ts worktreeRootFor), and its branch
 * name is a ticket key — which carries a workspace prefix — so the repo segment is used, never the leaf.
 */
export function repoFolder(cwd: string | null | undefined, home?: string): string | null {
  if (!cwd) return null;
  const norm = path.resolve(cwd);
  if (home && norm === path.resolve(home)) return null;
  const parts = norm.split(path.sep);
  const i = parts.lastIndexOf(".chronos-worktrees");
  if (i >= 0) return parts[i + 1] || null;
  return path.basename(norm) || null;
}

export function workItem(w: WorkSource, now = Date.now(), home?: string, activeMs = ACTIVE_MS): WorkItem {
  return {
    kind: w.kind,
    id: String(w.id).slice(0, 8),
    repo: repoFolder(w.cwd, home),
    backend: w.backend,
    started_at: w.startedAt,
    last_output_at: w.lastOut,
    active: !w.frozen && now - w.lastOut < activeMs,
    frozen: !!w.frozen,
    phase: w.look?.phase ?? null,
    word: w.look?.word ?? null,
    line: w.look ? w.look.line || null : null,
    needs_you: !!w.look?.needs_you,
  };
}

export function buildStatus(src: {
  hostId: string;
  name: string;
  link: { state: LinkState; since: number; url: string | null; lastError: string | null };
  version: string;
  commit: string | null;
  work: WorkSource[];
  home?: string;
  fence?: { since: number; reason: string } | null;
}, now = Date.now()): HostStatus {
  const link = linkView(src.link.state);
  const lastError = redact(src.link.lastError);
  // What needs the operator first, then active (what they are looking for), then oldest first — a
  // stable order, so rows do not jump around between two opens of the menu.
  const work = src.work
    .map((w) => workItem(w, now, src.home))
    .sort((a, b) => Number(b.needs_you) - Number(a.needs_you) || Number(b.active) - Number(a.active) || a.started_at - b.started_at);
  return {
    host_id: src.hostId,
    name: src.name,
    link,
    reason: link === "online" ? null : lastError ?? (src.link.state === "idle" ? "not connected yet" : src.link.state),
    since: src.link.since,
    version: src.version,
    commit: src.commit ? src.commit.slice(0, 12) : null,
    work,
    active: work.filter((w) => w.active).length,
    fenced: src.fence && work.some((w) => w.frozen) ? { since: src.fence.since, reason: src.fence.reason, frozen: work.filter((w) => w.frozen).length } : null,
    at: now,
    state: src.link.state,
    url: redact(src.link.url),
    last_error: lastError,
  };
}

// ───────────── port discovery (mirrored by desktop/hostbar.swift) ─────────────

export const DEFAULT_MC_PORT = 7777;
/** 7777 is taken on a Mac that also runs its own Chronos daemon (#48); the forwarder falls back here. */
export const FALLBACK_MC_PORTS = Array.from({ length: 10 }, (_, i) => 7787 + i);

const validPort = (n: number) => Number.isInteger(n) && n > 0 && n < 65536;

/**
 * Ports the forwarder binds / a reader probes, in order. An explicit CHRONOS_HOST_MC_PORT is the only
 * one; otherwise 7777 then 7787–7796. Fixed, not random, so every reader can find the process again.
 */
export function mcPortCandidates(explicit: string | null | undefined): number[] {
  const n = Number(String(explicit ?? "").trim());
  if (String(explicit ?? "").trim() && validPort(n)) return [n];
  return [DEFAULT_MC_PORT, ...FALLBACK_MC_PORTS];
}

/** CHRONOS_HOST_MC_PORT from `.secrets` text — the one key the menu bar item reads from that file. */
export function secretsPort(text: string): string | null {
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?CHRONOS_HOST_MC_PORT\s*=\s*["']?([0-9]+)["']?\s*$/.exec(line);
    if (m) return m[1];
  }
  return null;
}

/** A status reply counts only if it names a host: a Chronos daemon on 7777 answers too, with no host_id. */
export function isHostStatus(v: unknown): v is { host_id: string } {
  return !!v && typeof v === "object" && typeof (v as any).host_id === "string" && !!(v as any).host_id;
}
