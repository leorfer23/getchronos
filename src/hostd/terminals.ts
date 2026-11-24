/**
 * The host's terminals (HOSTS.md phase 3): the other half of `RemoteHost`.
 *
 * A `spawn_pty` frame carries a SpawnSpec — intent, not paths. Everything path-shaped is worked out
 * HERE, on this Mac, with the same modules the brain uses for a local terminal: the checkout is found
 * by git remote among this host's own scanned clones, a ticket worktree is created under this host's
 * `.chronos-worktrees` (worktree-core.ts), the profile NAME is mapped to this host's directory, the
 * Seatbelt profile is built from this host's home (sandbox.ts), and the profile is prepared (trust,
 * card hooks, skill, `mc`, AGENTS.md) on this disk (agent-prep.ts, claude-trust.ts, term-hooks.ts).
 *
 * The local veto (CHRONOS_HOST_DENY) is checked FIRST, before anything is resolved or forked. It is
 * the host's own lock on workspace isolation: a bug in the brain's placement cannot get past it.
 *
 * PTYs outlive the link. Output goes into a 256 KB `Ring` per channel with a seq; while the link is
 * down nothing is sent and nothing is blocked, and what the ring must evict unacked spills to disk. When the brain re-attaches it names the last seq it
 * has, and only what follows is resent — then live streaming resumes. An exit that happens while the
 * brain is away is held until the brain `release`s the channel.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import pty, { type IPty } from "node-pty";
import { Ring, chunk, type CheckoutInfo, type HostToBrain, type LiveInfo, type RingSpill } from "../hostlink/wire.js";
import { expandHomeRelative, isSpawnSpec, type SpawnSpec } from "../hosts/spawn-spec.js";
import type { SpawnReply } from "../hosts/remote.js";
import { ensureBranchWorktree, tryBranchWorktree, worktreeRootFor } from "../worktree-core.js";
import { installMcCli, installMcSkill, syncAgentsMd } from "../agent-prep.js";
import { claudeTrustTargets, ensureBypassAccepted, ensureTrustedDirs } from "../claude-trust.js";
import { ensureGrokTrustedCwd } from "../grok-trust.js";
import { installClaudeHooks, installCursorHooks, installGrokHooks } from "../term-hooks.js";
import { installClaudeSendGate, mergeDeny } from "../no-send.js";
import { sandboxAvailable, sandboxWrap, workspaceSandboxAllow } from "../sandbox.js";
import { appendPromptToFile } from "../prompt-file.js";
import { niceWrap } from "../machine.js";
import { ensureDropDir, saveDrop } from "../drops.js";
import { ModeTracker } from "../term-modes.js";
import { ttyCooked, typeSeed } from "../term-seed.js";
import { locateTranscript, transcriptIsJsonl, type FocusCtx } from "../focus.js";
import type { AgentBackend } from "../backends/types.js";
import { ensureRoot, hostBaseEnv, hostSelfEnv, isDir, mainCheckouts, remoteKey, resolveRepos, safeRef, signalName, vetoReason, type HostSelf } from "./resolve.js";
import { egressForSpawn, type HostEgress } from "./egress.js";
import { ensureLandingDir } from "./landing.js";
import type { WorkSource } from "./status.js";
import { signalGroup } from "./fence.js";
import { salvageWorktree, type SalvageResult } from "./salvage.js";

export { remoteKey };

/** Transcript poll cadence (focus.ts polls its own tails at 700ms). */
const TRANSCRIPT_MS = 700;
const TRANSCRIPT_MAX_READ = 1 << 20;
/** An exited channel the brain never releases (it is gone for good) is forgotten after this. */
const EXITED_KEEP_MS = 30 * 60_000;

export class VetoError extends Error {
  readonly code = "veto";
}

/** How a host talks back to its brain. HostLink implements it; tests can stub it. */
export interface TerminalsLink {
  online(): boolean;
  send(f: HostToBrain): boolean;
  sendData(ch: number, seq: number, bytes: Buffer): boolean;
}

/** A CLI the host may run, resolved by the canonical backend name the spec carries. */
export type HostBackend = Pick<AgentBackend, "name" | "bin" | "interactiveArgs" | "env">;

export type HostTerminalsOptions = {
  /** This host's home. Tests point it at a temp dir so nothing touches the operator's real profiles. */
  home?: string;
  /** Where `skills/` and `scripts/mc` live — this checkout. */
  root: string;
  /** Profile name → dir (the host's CONFIG.profiles). */
  profiles: () => Record<string, string>;
  /** This host's scanned checkouts (inventory.scanCheckouts). */
  checkouts: () => Promise<CheckoutInfo[]>;
  /** The local veto (CHRONOS_HOST_DENY). */
  deny: () => string[];
  /** Where cloned repos go when auto-clone is on: the first host root. */
  cloneRoot?: () => string | null;
  autoClone?: boolean;
  backends: Record<string, HostBackend>;
  /** The loopback `mc` forwarder's port — what MC_API points at. */
  mcPort: number;
  /** Prepare the profile (trust, hooks, skill, mc, AGENTS.md). Off in tests that must not write. */
  prepare?: boolean;
  /** The workspace egress proxies this host runs (phase 5); absent = an egress-policed spawn is refused. */
  egress?: HostEgress;
  /** Where a channel's ring puts output it must evict before the brain acked it (spill.ts). Absent = lost, reported as a gap. */
  spill?: (ch: number) => RingSpill;
  /** Where repo-less terminals' landing dirs are built (landing.ts). Default `<home>/.chronos-landing`. */
  landingRoot?: string;
  /** Who this host is — stamped on every agent as MC_HOST_ID / MC_HOST_NAME (read per spawn: the name can arrive late). */
  self?: () => HostSelf;
};

type Chan = {
  ch: number;
  sessionId: string;
  pty: IPty;
  ring: Ring;
  /** Live data frames go out only while true: after a reconnect, not until the brain re-attaches. */
  streaming: boolean;
  exit: { code: number | null; signal: string | null } | null;
  exitSent: boolean;
  lastOut: number;
  /** DEC modes the CLI has set — its seed waits for bracketed paste (term-seed.ts). */
  modes: ModeTracker;
  forgetT?: NodeJS.Timeout;
  tail: TranscriptTail | null;
  workspace: { id: string; slug: string } | null;
  backend: string;
  cwd: string;
  startedAt: number;
  /** SIGSTOPped by the fence (fence.ts) since this time; null while running. */
  frozen: number | null;
};


/**
 * How long a terminal may run without its CLI transcript appearing before the host says so. Until it
 * appears nothing reaches the brain's mirror, and a failover then reopens the terminal with a brief
 * instead of resuming the conversation — worth one line in the host log, never a silent fallback.
 */
const TRANSCRIPT_MISSING_WARN_MS = 2 * 60_000;

/** Incremental tail of one CLI transcript: whole lines only, by byte offset. */
export class TranscriptTail {
  file: string | null = null;
  offset = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly startedAt = Date.now();
  private warned = new Set<string>();
  constructor(
    private readonly ctx: FocusCtx,
    private readonly emit: (delta: string, offset: number, reset: boolean) => boolean,
    private readonly log: (line: string) => void = (l) => console.warn(l),
    private readonly missingWarnMs = TRANSCRIPT_MISSING_WARN_MS,
  ) {}
  /** Once per distinct reason per terminal: the poll runs every 700ms. */
  private warnOnce(key: string, line: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.log(`[host] transcript ${this.ctx.sessionId.slice(0, 8)} (${this.ctx.backend}): ${line}`);
  }
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), TRANSCRIPT_MS);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  /** Read what was appended and send it. Returns false when the send failed (offset not advanced). */
  poll(): void {
    let file: string | null = null;
    try {
      file = locateTranscript(this.ctx);
    } catch (e: any) {
      this.warnOnce(`err:${e?.message ?? e}`, `could not look for it — ${e?.message ?? e}`);
    }
    if (!file) {
      if (Date.now() - this.startedAt >= this.missingWarnMs)
        this.warnOnce("missing", `none found under ${this.ctx.configDir ?? "its profile"} for ${this.ctx.cwd} — the brain's mirror stays empty, so a failover would reopen it with a brief instead of resuming`);
      return;
    }
    let reset = false;
    if (file !== this.file) {
      reset = this.file !== null; // a different file than the one we were streaming
      this.file = file;
      if (reset) this.offset = 0;
    }
    let size: number;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size < this.offset) { this.offset = 0; reset = true; }
    if (size <= this.offset && !reset) return;
    const want = Math.min(size - this.offset, TRANSCRIPT_MAX_READ);
    let buf = Buffer.alloc(0);
    if (want > 0) {
      try {
        const fd = fs.openSync(file, "r");
        try {
          buf = Buffer.allocUnsafe(want);
          const n = fs.readSync(fd, buf, 0, want, this.offset);
          buf = buf.subarray(0, n);
        } finally { fs.closeSync(fd); }
      } catch { return; }
    }
    // Whole lines only: a JSONL record cut mid-write would be unparseable on the brain, and a cut
    // mid-character would corrupt the UTF-8 in transit.
    const nl = buf.lastIndexOf(0x0a);
    const whole = nl >= 0 ? buf.subarray(0, nl + 1) : Buffer.alloc(0);
    if (!whole.length && !reset) return;
    if (this.emit(whole.toString("utf8"), this.offset, reset)) this.offset += whole.length;
  }
}

export class HostTerminals {
  private chans = new Map<number, Chan>();
  // Random base: a restarted host must not hand out a channel number the brain still holds for a
  // terminal that died with the previous process.
  private nextCh = (crypto.randomBytes(4).readUInt32BE(0) % 0x3fffffff) + 1;
  private link: TerminalsLink | null = null;
  readonly home: string;
  private readonly landingRoot: string;

  constructor(private readonly o: HostTerminalsOptions) {
    this.home = o.home ?? os.homedir();
    this.landingRoot = o.landingRoot ?? path.join(this.home, ".chronos-landing");
    ensurePtyHelper();
  }

  /** The port the `mc` forwarder actually bound (see mcPortCandidates in index.ts). */
  setMcPort(port: number): void { this.o.mcPort = port; }

  attachLink(link: TerminalsLink): void { this.link = link; }

  /**
   * The brain's own deny list for this host (its `policy` frame). Applied as an EXTRA veto next to
   * CHRONOS_HOST_DENY: the brain already refuses these, and this is belt-and-braces against a bug in
   * its placement. It can only add refusals — the local veto is never loosened by anything the brain says.
   */
  private brainDeny: string[] = [];
  setPolicy(deny: unknown): void {
    this.brainDeny = Array.isArray(deny) ? deny.filter((d): d is string => typeof d === "string" && !!d) : [];
  }

  /** Lock #2 for anything this host does for a workspace — terminals here, runs and exec in procs.ts. */
  vetoFor(ws: { id: string; slug: string } | null): string | null {
    return vetoReason(this.o.deny(), this.brainDeny, ws);
  }

  private denied(ws: { id: string; slug: string } | null): string | null {
    return this.vetoFor(ws);
  }

  /**
   * Another owner of channel numbers on this host (the headless runs, procs.ts): terminals and runs
   * share the one number space the link multiplexes, so neither may hand out one the other holds.
   */
  private otherChannels: (ch: number) => boolean = () => false;
  shareChannels(taken: (ch: number) => boolean): void { this.otherChannels = taken; }

  /** hello.live[]: every channel the brain should know about, exited-but-unreleased ones included. */
  live(): LiveInfo[] {
    return [...this.chans.values()].map((c) => ({
      ch: c.ch, session_id: c.sessionId, kind: "pty" as const, pid: c.pty.pid ?? null, last_seq: c.ring.lastSeq,
      exit: c.exit, transcript_offset: c.tail?.offset ?? 0, ...(c.frozen ? { frozen: true } : {}),
    }));
  }

  /**
   * What the menu bar lists (status.ts): every terminal still running. Internal shape — status.ts
   * shortens the id and reduces the cwd to a repo folder; the workspace is never handed out.
   */
  work(): WorkSource[] {
    return [...this.chans.values()].filter((c) => !c.exit).map((c) => ({
      kind: "terminal" as const, id: c.sessionId, cwd: c.cwd, backend: c.backend, startedAt: c.startedAt, lastOut: c.lastOut, frozen: !!c.frozen,
    }));
  }

  /**
   * The fence (fence.ts): stop every running terminal where it stands — the CLI and whatever it is
   * running, by process group. Output and transcripts simply stop; nothing is lost. Returns how many
   * were frozen now.
   */
  freezeAll(now = Date.now()): number {
    let n = 0;
    for (const c of this.chans.values()) {
      if (c.exit || c.frozen) continue;
      if (signalGroup(c.pty.pid, "SIGSTOP", true)) { c.frozen = now; n++; }
    }
    return n;
  }

  /** Terminals frozen right now. */
  frozenCount(): number {
    return [...this.chans.values()].filter((c) => c.frozen && !c.exit).length;
  }

  private thaw(c: Chan): void {
    if (!c.frozen) return;
    c.frozen = null;
    signalGroup(c.pty.pid, "SIGCONT", true);
  }

  /** The link dropped: stop streaming. PTYs keep running and their output keeps landing in the ring. */
  linkDown(): void {
    for (const c of this.chans.values()) { c.streaming = false; if (c.exit) c.exitSent = false; }
  }

  // ───────────── spawn ─────────────

  async spawn(raw: unknown): Promise<SpawnReply> {
    if (!isSpawnSpec(raw)) throw new Error("spawn_pty needs a SpawnSpec");
    const spec = raw;
    // Lock #2 (HOSTS.md → Security): the local veto, before anything is resolved, prepared or forked.
    const veto = this.denied(spec.workspace);
    if (veto) throw new VetoError(veto);
    for (const c of this.chans.values()) {
      if (c.sessionId === spec.session_id && !c.exit) throw new Error(`session ${spec.session_id.slice(0, 8)} is already running here`);
    }
    const backend = this.o.backends[spec.backend];
    if (!backend) throw new Error(`backend ${spec.backend} is not available on this host`);
    const profileDir = this.o.profiles()[spec.profile];
    if (!profileDir) throw new Error(`profile ${spec.profile} is not on this host — log it in here first (CLAUDE_CONFIG_DIR=$HOME/.${spec.profile} claude, then /login)`);
    if (spec.sandbox.mode !== "off" && !sandboxAvailable()) throw new Error(`sandbox ${spec.sandbox.mode} requested but this host has no sandbox-exec`);
    // The workspace's egress proxy runs HERE, next to the agent (HOSTS.md phase 5). A locked workspace
    // is network-locked to it by the Seatbelt profile, so no proxy = no spawn: never strand an agent.
    const egress = await egressForSpawn(this.o.egress, spec.workspace, spec.egress ?? null, spec.sandbox.egress_locked);

    const { checkouts, repoPath, wsRepoPaths, denyDirs } = await resolveRepos(this.o, spec.repo, spec.repos);

    let cwd = this.home;
    if (spec.resume_cwd && isDir(spec.resume_cwd)) cwd = spec.resume_cwd;
    else if (repoPath && spec.worktree && safeRef(spec.worktree.branch) && safeRef(spec.worktree.base)) cwd = (await ensureBranchWorktree(repoPath, spec.worktree.base, spec.worktree.branch)) ?? repoPath;
    else if (repoPath) cwd = repoPath;
    // No repo: the workspace's landing dir, built here from this host's own checkouts (landing.ts) —
    // the brain's `default_dir` is a path on the brain. One checkout here = land in it, as the brain does.
    else if (spec.cwd_hint === "landing" && spec.workspace && wsRepoPaths.length > 1) cwd = ensureLandingDir(this.landingRoot, spec.workspace.slug, wsRepoPaths) ?? wsRepoPaths[0];
    else if (wsRepoPaths[0]) cwd = wsRepoPaths[0];

    // Every workspace repo + its worktree root (a strict profile must allow a later `mc worktree`),
    // and this terminal's drop dir — the same set terminal.ts grants a local terminal.
    const addDirs = [
      ...wsRepoPaths.flatMap((p) => [p, ensureRoot(p)].filter((x): x is string => !!x)).filter((p) => p !== cwd),
      ensureDropDir(spec.session_id, path.join(this.home, ".mc", "drops")),
    ];
    // Isolation on a host: every checkout here that is NOT this workspace's is denied (resolveRepos).
    // Stricter than the brain's list (other workspaces' registered repos) because the host cannot know
    // which workspace an unregistered clone belongs to — and it never has to be told another client's repos.
    void checkouts;
    const shared = mainCheckouts(wsRepoPaths);
    const allowSecrets = workspaceSandboxAllow(JSON.stringify(spec.sandbox.allow));

    if (this.o.prepare !== false) await this.prepare(spec, backend.name, profileDir, cwd, addDirs);

    const iArgs = backend.interactiveArgs ? backend.interactiveArgs(spec.model, spec.system, addDirs, spec.cli_session, spec.resume) : [];
    // The brain's extra denies for this workspace (a Slack that is not its own, slack-wall.ts): into the one flag.
    if (backend.name === "claude-code" && Array.isArray(spec.deny)) mergeDeny(iArgs, spec.deny.filter((r) => typeof r === "string").join(","));
    // The brief as a file only this terminal may read, never in its command line (prompt-file.ts).
    const prompt = appendPromptToFile(iArgs, { scope: spec.workspace?.id ?? null });
    const wrapped = sandboxWrap(spec.sandbox.mode, cwd, addDirs, profileDir, denyDirs, backend.bin(), prompt.args, egress.locked, shared, allowSecrets);
    const { cmd, cmdArgs } = niceWrap(wrapped.cmd, wrapped.cmdArgs, spec.nice);

    const base = hostBaseEnv(this.home);
    const env: Record<string, string> = {
      ...base,
      ...expandHomeRelative(spec.env, spec.env_home_relative, this.home),
      ...backend.env({} as any, profileDir),
      ...egress.env,
      MC_API: `http://localhost:${this.o.mcPort}/api`,
      PATH: `${this.home}/.mc/bin:${base.PATH ?? ""}`,
      MC_SESSION: spec.session_id,
      ...hostSelfEnv(this.o.self?.()),
    };

    let term: ReturnType<typeof pty.spawn>;
    try {
      term = pty.spawn(cmd, cmdArgs, { name: "xterm-color", cols: spec.cols, rows: spec.rows, cwd, env });
    } catch (e) {
      prompt.cleanup();
      throw e;
    }
    term.onExit(prompt.cleanup);
    const ch = this.allocCh();
    const c: Chan = { ch, sessionId: spec.session_id, pty: term, ring: new Ring(undefined, ch, this.o.spill?.(ch) ?? null), streaming: !!this.link?.online(), exit: null, exitSent: false, lastOut: Date.now(), modes: new ModeTracker(), tail: null, workspace: spec.workspace, backend: backend.name, cwd, startedAt: Date.now(), frozen: null };
    this.chans.set(ch, c);
    term.onData((d) => {
      c.lastOut = Date.now();
      c.modes.feed(d);
      for (const part of chunk(Buffer.from(d, "utf8"))) {
        const f = c.ring.append(part);
        if (c.streaming) this.link?.sendData(ch, f.seq, f.bytes);
      }
    });
    term.onExit(({ exitCode, signal }) => {
      c.tail?.poll(); // the agent's closing lines, before the brain snapshots its ledger on exit
      c.tail?.stop();
      c.exit = { code: exitCode ?? null, signal: signal ? signalName(signal) : null };
      this.sendExit(c);
      c.forgetT = setTimeout(() => this.forget(ch), EXITED_KEEP_MS);
      c.forgetT.unref?.();
    });

    if (transcriptIsJsonl(backend.name)) {
      c.tail = new TranscriptTail(
        { sessionId: spec.cli_session || spec.session_id, backend: backend.name, cwd, configDir: profileDir, sinceMs: Date.now(), cursorConfigDir: env.CURSOR_CONFIG_DIR },
        (delta, offset, reset) => (c.streaming ? !!this.link?.send({ t: "transcript", ch, delta, offset, ...(reset ? { reset } : {}) }) : false),
      );
      c.tail.start();
    }
    // Type-then-Enter next to the pty (HOSTS.md: "no jitter"): the same negotiation as a local seed.
    if (spec.seed) typeSeed({ write: (d) => c.pty.write(d), lastOut: () => c.lastOut, modes: c.modes, gone: () => !!c.exit, cooked: () => ttyCooked(c.pty) }, spec.seed.text, backend.name, { enterMs: spec.seed.enter_after_ms });
    return { ch, pid: term.pid, cols: spec.cols, rows: spec.rows, cwd };
  }

  /** A channel number no terminal or run on this host holds. */
  allocCh(): number {
    let ch = this.nextCh;
    while (this.chans.has(ch) || this.otherChannels(ch)) ch = (ch % 0xfffffffe) + 1;
    this.nextCh = (ch % 0xfffffffe) + 1;
    return ch;
  }

  /** Does a terminal hold this channel? (The link routes channel frames to its owner.) */
  owns(ch: number): boolean { return this.chans.has(ch); }


  /** HOSTS.md `prepare()`: what terminal.ts does to the brain's own profile before a local spawn. */
  private async prepare(spec: SpawnSpec, backend: string, profileDir: string, cwd: string, addDirs: string[] = []): Promise<void> {
    installMcSkill(profileDir, this.o.root);
    installMcCli(this.o.root, this.home);
    // Hooks rewrite the CLI's USER config; tests spawn with real-looking profiles and must never.
    if (!process.env.CHRONOS_TEST) {
      try {
        if (backend === "claude-code") {
          installClaudeHooks(profileDir);
          installClaudeSendGate(profileDir); // no-send.ts: the operator's own sessions in this profile too
        } else if (backend === "cursor-agent") installCursorHooks(path.join(this.home, ".cursor"));
        else if (backend === "grok") installGrokHooks(path.join(this.home, ".grok"));
      } catch (e: any) {
        console.warn(`[host] ${backend} card hooks install failed: ${e?.message ?? e}`);
      }
    }
    // cwd and every --add-dir: claude 2.1.326 asks about each added folder at startup (claude-trust.ts).
    if (backend === "claude-code" && ensureTrustedDirs(profileDir, claudeTrustTargets(cwd, addDirs, path.join(this.home, ".mc", "drops"))) === "added")
      console.log(`[host] pre-trusted ${cwd} (+${addDirs.length} added) in ${path.basename(profileDir)}`);
    if (backend === "claude-code" && ensureBypassAccepted(profileDir) === "added") console.log(`[host] pre-accepted bypass-permissions mode in ${path.basename(profileDir)}`);
    if (backend === "grok" && ensureGrokTrustedCwd(cwd, path.join(this.home, ".grok")) === "added") console.log(`[host] pre-trusted ${cwd} for grok`);
    await syncAgentsMd(cwd, this.o.root, this.home);
    void spec;
  }

  // ───────────── frames from the brain ─────────────

  write(ch: number, data: string): void {
    const c = this.chans.get(ch);
    if (!c || c.exit) return;
    try { c.pty.write(String(data ?? "")); } catch {}
  }

  resize(ch: number, cols: number, rows: number): void {
    const c = this.chans.get(ch);
    if (!c || c.exit) return;
    const w = Math.max(2, cols | 0), h = Math.max(2, rows | 0);
    try { c.pty.resize(w, h); } catch {}
  }

  kill(ch: number, signal?: string): void {
    const c = this.chans.get(ch);
    if (!c || c.exit) return;
    try { c.pty.kill(signal); } catch {}
    // A stopped process holds every signal but SIGKILL until it runs again: let it take this one.
    if (c.frozen) this.thaw(c);
  }

  ack(ch: number, seq: number): void {
    this.chans.get(ch)?.ring.ack(seq);
  }

  /**
   * The brain (re)adopts a channel: resend what it lacks, in order — output after `seq`, then the
   * transcript after `transcript_offset`, then the exit if it already happened — and stream from here.
   */
  attach(ch: number, seq: number, transcriptOffset: number, sessionId?: string): void {
    const c = this.chans.get(ch);
    if (!c || (sessionId && c.sessionId !== sessionId)) {
      // Not ours (any more): tell the brain it is gone rather than leave a card waiting on it.
      this.link?.send({ t: "exit", ch, code: null, signal: "SIGLOST" });
      return;
    }
    // Re-adopted = still this host's (the brain did not move it): a fenced terminal carries on.
    if (c.frozen) {
      console.log(`[host] terminal ${c.sessionId.slice(0, 8)} thawed — the brain took it back`);
      this.thaw(c);
    }
    c.ring.ack(seq);
    const { frames } = c.ring.since(seq);
    for (const f of frames) this.link?.sendData(ch, f.seq, f.bytes);
    c.streaming = true;
    if (c.tail) {
      if (transcriptOffset <= (c.tail.offset ?? 0)) c.tail.offset = Math.max(0, transcriptOffset);
      c.tail.poll();
    }
    if (c.exit) this.sendExit(c);
  }

  release(ch: number): void {
    const c = this.chans.get(ch);
    if (!c || !c.exit) return;
    if (c.forgetT) clearTimeout(c.forgetT);
    this.forget(ch);
  }

  private forget(ch: number): void {
    this.chans.get(ch)?.ring.dispose();
    this.chans.delete(ch);
  }

  private sendExit(c: Chan): void {
    if (!c.exit || !c.streaming || c.exitSent) return;
    if (this.link?.send({ t: "exit", ch: c.ch, code: c.exit.code, signal: c.exit.signal })) c.exitSent = true;
  }

  /** A file dropped on this terminal on the Desk: written into THIS host's drop dir; the path is typed. */
  drop(args: { session_id: string; filename: string; mime?: string; b64: string }): { path: string; name: string; size: number; mime: string } {
    const known = [...this.chans.values()].some((c) => c.sessionId === args.session_id && !c.exit);
    if (!known) throw new Error("no live terminal for that session on this host");
    return saveDrop({
      sessionId: args.session_id,
      buffer: Buffer.from(String(args.b64 ?? ""), "base64"),
      filename: String(args.filename || "drop"),
      mime: args.mime,
      root: path.join(this.home, ".mc", "drops"),
    });
  }

  /**
   * `mc worktree` from one of this host's terminals: the brain chose the branch; the worktree is made
   * here, under this host's checkout of the repo, with the same code the brain uses for its own.
   */
  async claimWorktree(a: { session_id: string; git_remote: string; branch: string; base: string }): Promise<{ path: string }> {
    const c = [...this.chans.values()].find((x) => x.sessionId === a.session_id && !x.exit);
    if (!c) throw new Error("no live terminal for that session on this host");
    // It becomes a git argument: a name only, never something git could read as an option.
    if (!/^[\w][\w./-]{0,200}$/.test(String(a.branch)) || String(a.branch).includes("..")) throw new Error("bad branch name");
    if (!/^[\w][\w./-]{0,200}$/.test(String(a.base || "main"))) throw new Error("bad base branch name");
    const veto = this.denied(c.workspace);
    if (veto) throw new VetoError(veto);
    const want = remoteKey(a.git_remote);
    const repoPath = want ? (await this.o.checkouts()).find((x) => remoteKey(x.remote_url) === want)?.path : undefined;
    if (!repoPath) throw new Error(`repo ${a.git_remote} is not checked out on this host`);
    const r = await tryBranchWorktree(repoPath, String(a.base || "main"), String(a.branch));
    if ("error" in r) throw new Error(`could not create a worktree for ${a.branch}: ${r.error}`);
    return { path: r.path };
  }

  /**
   * A terminal the brain moved to another computer while this host was away (host-failover.ts): save
   * what only this disk has to origin (`wip/<id8>`, salvage.ts), then stop it for good. It is frozen
   * first, so nothing changes under the commit. `dir` is the worktree the brain recorded for it (an
   * `mc worktree` claimed after the spawn); it is used only when it lies under one of this host's own
   * worktree roots, else the terminal's own cwd.
   */
  async salvage(a: { ch: number; session_id: string; dir?: string | null }): Promise<SalvageResult> {
    const c = this.chans.get(Number(a?.ch));
    if (!c || c.sessionId !== a.session_id) throw new Error("no such terminal on this host");
    if (!c.exit && !c.frozen && signalGroup(c.pty.pid, "SIGSTOP", true)) c.frozen = Date.now();
    let dir = c.cwd;
    if (a.dir && typeof a.dir === "string" && path.isAbsolute(a.dir)) {
      const roots = (await this.o.checkouts()).map((x) => worktreeRootFor(x.path));
      const want = path.resolve(a.dir);
      if (roots.some((r) => want.startsWith(r + path.sep))) dir = want;
    }
    let r: SalvageResult;
    try {
      r = await salvageWorktree(dir, c.sessionId);
    } catch (e: any) {
      r = { status: "failed", detail: String(e?.message ?? e), dir };
    }
    console.log(`[host] salvage ${c.sessionId.slice(0, 8)}: ${r.status}${r.branch && r.status === "saved" ? ` → ${r.branch}` : ""}${r.detail ? ` (${r.detail})` : ""}`);
    if (!c.exit) {
      try { c.pty.kill(); } catch {}
      this.thaw(c);
    }
    return r;
  }

  /** Stop every terminal (host shutdown). */
  killAll(): void {
    for (const c of this.chans.values()) if (!c.exit) { try { c.pty.kill(); } catch {} this.thaw(c); }
  }
}


/**
 * node-pty's prebuilt `spawn-helper` comes out of `npm ci` without its exec bit on some installs, and
 * then every spawn fails with a bare "posix_spawnp failed" (first contact, 2026-09-24). The brain
 * re-grants it at boot (terminal.ts ensurePtyHelper); a host needs the same, resolved from node-pty's
 * own location rather than the process cwd, since a LaunchAgent's cwd is not the checkout.
 */
export function ensurePtyHelper(): void {
  try {
    const dir = path.dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
    const p = path.join(dir, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
    if (fs.existsSync(p) && !(fs.statSync(p).mode & 0o111)) fs.chmodSync(p, 0o755);
  } catch {}
}
