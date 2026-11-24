#!/usr/bin/env node
/**
 * `chronos host` — a Mac that runs agents for a brain elsewhere (HOSTS.md).
 *
 *   npm run host -- join <brain-url> <code>   exchange a join code for a credential + LaunchAgent
 *   npm run host -- run                       connect and stay connected (what the LaunchAgent runs)
 *   npm run host -- status                    this host's credential and live link state
 *   npm run host -- doctor                    the setup checklist, locally
 *   npm run host -- update                    update this host now (the Desk's Update does the same)
 *   npm run host -- menubar install|uninstall|status   the menu bar item (menubar.ts)
 *
 * `npm run host` and `npx getchronos host` both enter through bin/getchronos.mjs, which runs the
 * dependency-free preflight before this file (and its imports) are loaded at all.
 *
 * Phase 2: the link, hello/vitals/capabilities, and the loopback `mc` forwarder. Phase 3: terminals
 * (terminals.ts) — PTYs spawned from a SpawnSpec, kept alive across link drops. Phase 5: headless runs
 * and the ship pipeline's commands (procs.ts), and the workspaces' egress proxies (egress.ts).
 */
import "./env.js"; // FIRST: loads ~/.chronos-host/.secrets before config.ts evaluates
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { HOST_HOME, HOST_SECRETS } from "./env.js";
import { HOST_LABEL, join } from "./join.js";
import { HostLink } from "./link.js";
import { startForwarder } from "./forwarder.js";
import { buildHello, checklist, collectInventory, formatChecklist, ghAuth, ghDirsToProbe, hostRoots, probeClis, profilesWithAuth, sampleHostVitals, scanCheckouts } from "./inventory.js";
import { InventoryPusher, type GhDirs } from "./inventory-push.js";
import { HeavyPool, VITALS_EVERY_MS, heavySlotsForCpus } from "../machine.js";
import { Outbox } from "./outbox.js";
import { SpillDir } from "./spill.js";
import { refreshProfiles } from "../config.js";
import { REPO_ROOT } from "../repo-root.js";
import { HostTerminals } from "./terminals.js";
import { HostProcs } from "./procs.js";
import { HostEgress } from "./egress.js";
import { listHostWorktrees, removeHostWorktree, sameDir, type HostWorktreeDeps } from "./worktrees.js";
import { hostBackends } from "./backends.js";
import { hostDeny, hostBuild, chronosVersion } from "./inventory.js";
import { spawn } from "node:child_process";
import { decodeJoinCode } from "../hostlink/join.js";
import { checkGit, checkDeps, shellPath } from "../../bin/host-core.mjs";
import { defaultRunner, detectInstall, installForJoin, kickstart, launchdPid, npmCliFor, runUpdate } from "./update.js";
import { writeHostPlist } from "./join.js";
import { installMenubar, menubarPaths, menubarState, refreshMenubar, uninstallMenubar, type MenubarDeps } from "./menubar.js";
import { TermLooks, buildStatus, isHostStatus, mcPortCandidates as portCandidates } from "./status.js";
import type { UpdateFrame, UpdateStatus, UpdateTarget } from "../hostlink/wire.js";
import type { HostSelf } from "./resolve.js";
import { startCaffeinate } from "../caffeinate.js";
import { FENCE_TICK_MS, fenceReason } from "./fence.js";
import { Reaper, reaperConfigFromEnv, systemReaperDeps } from "../resources/reaper.js";
import { ChromeEngine, browserConfigFromEnv, handleBrowserRpc } from "../resources/browser-engine.js";
import { LEASE_STALE_MS } from "../resources/browser-pool.js";
import { sweepPromptFiles } from "../prompt-file.js";

// Same backstop as the brain's (src/index.ts): a stray rejection must not take down the process
// that every PTY on this Mac is a child of.
process.on("unhandledRejection", (reason) => {
  console.error("[host] unhandled rejection (host stays up):", reason);
});

const env = (k: string) => (process.env[k] ?? "").trim();
const off = (k: string) => /^(off|0|false|no)$/i.test(env(k));
const brains = () => env("CHRONOS_HOST_BRAINS").split(",").map((s) => s.trim()).filter(Boolean);
const mcPort = () => Number(env("CHRONOS_HOST_MC_PORT") || 7777);
/**
 * Ports the forwarder tries, in order. An explicit CHRONOS_HOST_MC_PORT is the only one. Otherwise
 * 7777 first (what `mc` defaults to), then a small fixed range: a Mac that also runs its own Chronos
 * daemon already owns 7777, and an agent's MC_API pointing at THAT daemon talks to the wrong brain
 * (first contact, 2026-09-24: `mc state done` → 404 from a months-old local install). Fixed, not
 * random, so `status` can find the process again.
 */
const mcPortCandidates = () => portCandidates(env("CHRONOS_HOST_MC_PORT"));
const plistPath = () => path.join(process.env.HOME ?? "", "Library", "LaunchAgents", `${HOST_LABEL}.plist`);
const NAME_FILE = path.join(HOST_HOME, "name");
const secretsMode = () => { try { return fs.statSync(HOST_SECRETS).mode; } catch { return null; } };

async function cmdJoin(args: string[]): Promise<number> {
  const noLaunchd = args.includes("--no-launchd");
  const withMenubar = args.includes("--menubar");
  const [url, code] = args.filter((a) => !a.startsWith("--"));
  if (!url || !code) {
    console.error("usage: npm run host -- join <brain-url> <code> [--no-launchd] [--menubar]");
    return 2;
  }
  // `npx getchronos host join` runs from npm's cache, which npm prunes at will: install this same
  // version into ~/.chronos-host/app first and hand the join to that copy, so the LaunchAgent points
  // at a path that stays (HOSTS.md → Setup; update.ts installForJoin).
  const inst = detectInstall(REPO_ROOT, HOST_HOME);
  if (inst.kind === "ephemeral") {
    if (!decodeJoinCode(code)) { console.error("✗ join failed: that is not a Chronos join code (expected CHR1-…)"); return 1; }
    console.log(`installing getchronos ${chronosVersion()} into ${HOST_HOME}/app (npx's copy is temporary)…`);
    let entry: string;
    try {
      entry = await installForJoin(chronosVersion(), { hostHome: HOST_HOME, log: (s) => console.log(s) });
    } catch (e: any) {
      console.error(`✗ install failed: ${e?.message ?? e}`);
      return 1;
    }
    return await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, [entry, "host", "join", ...args], { stdio: "inherit" });
      child.on("exit", (c) => resolve(c ?? 1));
      child.on("error", (e) => { console.error(`✗ ${e.message}`); resolve(1); });
    });
  }
  try {
    const r = await join({ url, code, hostHome: HOST_HOME, noLaunchd });
    // The token itself is never printed: it is in the 600 file and nowhere else.
    console.log(`✓ joined as ${r.host_id}`);
    console.log(`  credential → ${r.secretsFile} (mode 600)`);
    console.log(`  brains     → ${r.brains.join(", ")}`);
    console.log(r.plistFile ? `  LaunchAgent → ${r.plistFile} (loaded; starts at login)` : `  LaunchAgent skipped — run it yourself: node ${shellPath(path.join(REPO_ROOT, "bin", "getchronos.mjs"))} host run`);
    // The menu bar item is offered, never installed unasked: it compiles Swift and adds a login item.
    if (withMenubar) return (await cmdMenubar(["install"])) === 0 ? 0 : 1;
    console.log(`  menu bar    → see this Mac's agents at a glance: node ${shellPath(path.join(REPO_ROOT, "bin", "getchronos.mjs"))} host menubar install`);
    return 0;
  } catch (e: any) {
    console.error(`✗ join failed: ${e?.message ?? e}`);
    return 1;
  }
}

async function cmdRun(): Promise<number> {
  const id = env("CHRONOS_HOST_ID"), token = env("CHRONOS_HOST_TOKEN");
  if (!id || !token || !brains().length) {
    console.error(`[host] not joined — ${HOST_SECRETS} has no CHRONOS_HOST_ID/TOKEN/BRAINS. Run: npm run host -- join <brain-url> <code>`);
    return 1;
  }
  const mode = secretsMode();
  if (mode != null && mode & 0o077) console.warn(`[host] ${HOST_SECRETS} is readable by others (mode ${(mode & 0o777).toString(8)}) — chmod 600 it`);
  let knownName: string | null = null;
  try { knownName = fs.readFileSync(NAME_FILE, "utf8").trim() || null; } catch {}
  let buildCommit: string | null = null;
  void hostBuild().then((b) => { buildCommit = b.commit; }).catch(() => {});
  // Agents' system-prompt files a crash left behind (prompt-file.ts) — before anything spawns here.
  {
    const swept = sweepPromptFiles();
    if (swept) console.log(`[host] removed ${swept} leftover system-prompt file(s)`);
  }
  // PTYs and runs live in this process, not in the link: a dropped link must not take either with it.
  const egress = new HostEgress();
  // While the brain is away (HOSTS.md → Reconnect and restarts): output past the ring goes to disk,
  // status writes wait in the outbox, and `mc heavy` is granted here, by the brain's own rule for
  // this machine (ncpu/6).
  const spill = new SpillDir(path.join(HOST_HOME, "spill"));
  const spillFor = (ch: number) => spill.forChannel(ch);
  const outbox = new Outbox(path.join(HOST_HOME, "outbox"));
  const heavy = new HeavyPool("this-host", () => heavySlotsForCpus(os.cpus().length));
  // This Mac's shared headless browser (RESOURCES.md → Shared headless browser pool). The brain keeps
  // the leases (caps, fairness, heartbeats) and drives it over the `browser` rpc; the process, its
  // CDP proxy and the TTL that cleans up after a brain that went away for good live here. Sized by
  // THIS machine's RAM and CHRONOS_BROWSER_* in ~/.chronos-host/.secrets. Nothing starts until a lease.
  const browser = new ChromeEngine({
    cfg: browserConfigFromEnv(process.env),
    dataDir: path.join(HOST_HOME, "browser-pool"),
    ttlMs: 2 * LEASE_STALE_MS,
    log: (l) => console.log(`[host] browser: ${l}`),
    // The workspace's egress proxy on THIS host (the brain sends its policy with every open), as for
    // its agents: an egress-locked workspace does not get the open internet through the browser.
    proxyFor: async (o) => {
      if (!o.workspace_id || !o.egress) return null;
      const port = await egress.ensure(o.workspace_id, o.egress as Parameters<HostEgress["ensure"]>[1]);
      return port ? `http://127.0.0.1:${port}` : null;
    },
  });
  // Who this host is, for MC_HOST_* on every agent and for the menu bar. Read when called: the link
  // (and the brain's name for this computer) is created below and only answers once it is online.
  const self = (): HostSelf => ({ id, name: link.brainName ?? knownName ?? os.hostname().replace(/\.local$/, "") });
  const terminals = new HostTerminals({
    egress,
    root: REPO_ROOT,
    profiles: () => refreshProfiles(),
    checkouts: () => scanCheckouts(),
    deny: () => hostDeny(),
    autoClone: env("CHRONOS_HOST_AUTO_CLONE") === "1",
    cloneRoot: () => hostRoots()[0] ?? null,
    backends: hostBackends(),
    mcPort: mcPort(),
    spill: spillFor,
    self,
  });
  let boundMcPort = mcPort();
  const procs = new HostProcs({
    root: REPO_ROOT,
    profiles: () => refreshProfiles(),
    checkouts: () => scanCheckouts(),
    autoClone: env("CHRONOS_HOST_AUTO_CLONE") === "1",
    cloneRoot: () => hostRoots()[0] ?? null,
    backends: hostBackends(),
    mcPort: () => boundMcPort,
    veto: (ws) => terminals.vetoFor(ws),
    allocCh: () => terminals.allocCh(),
    egress,
    spill: spillFor,
    self,
  });
  terminals.shareChannels((ch) => procs.owns(ch));
  // The inventory between hellos (HOSTS.md → Inventory stays true): pushed when it changes.
  let sendInventory: (f: Parameters<HostLink["sendControl"]>[0]) => boolean = () => false;
  const inventory = new InventoryPusher({
    collect: (gh) => collectInventory(gh),
    send: (f) => sendInventory(f),
    watch: { home: os.homedir(), roots: hostRoots() },
    log: (s) => console.warn(s),
  });
  // `mc worktree list|rm`, the end-of-terminal cleanup and the reaper, for this host's own trees
  // (worktrees.ts). Busy = a terminal or run here is working in it right now.
  const worktreeDeps: HostWorktreeDeps = {
    checkouts: () => scanCheckouts(),
    busy: (dir, ignore) => [...terminals.work(), ...procs.work()].some((w) => w.id !== ignore && sameDir(w.cwd, dir)),
  };
  const cf = env("CF_ACCESS_CLIENT_ID") && env("CF_ACCESS_CLIENT_SECRET") ? { id: env("CF_ACCESS_CLIENT_ID"), secret: env("CF_ACCESS_CLIENT_SECRET") } : null;
  const link = new HostLink({
    brains: brains(),
    hostId: id,
    token,
    fp: env("CHRONOS_HOST_CERT_FP") || null,
    cfAccess: cf,
    hello: async () => {
      const h = await buildHello(id);
      inventory.baseline(h);
      // `at` last, as it is sent: the brain measures this Mac's clock offset from it.
      return { ...h, live: [...terminals.live(), ...procs.live()], at: Date.now() };
    },
    terminals,
    procs,
    egress,
    vitals: sampleHostVitals,
    vitalsMs: VITALS_EVERY_MS,
    rpc: {
      // Desk → Refresh: a fresh look (profiles re-discovered, logins probed), returned for the brain to apply.
      inventory: () => inventory.snapshot(),
      doctor: () => runDoctor(inventory.gh),
      drop: (a) => terminals.drop(a as Parameters<HostTerminals["drop"]>[0]),
      worktree: (a) => terminals.claimWorktree(a as Parameters<HostTerminals["claimWorktree"]>[0]),
      // Phase 5: the ship pipeline where the worktree is (gates, git, gh), the verifier, run worktrees.
      exec: (a) => procs.exec(a),
      oneshot: (a) => procs.oneshot(a),
      worktree_ensure: (a) => procs.worktreeEnsure(a),
      // A terminal moved elsewhere while this host was away: save its unpushed work, then stop it.
      salvage: (a) => terminals.salvage(a as Parameters<HostTerminals["salvage"]>[0]),
      worktree_list: (a) => listHostWorktrees(worktreeDeps, a),
      worktree_remove: (a) => removeHostWorktree(worktreeDeps, a),
      // `mc browser` on this host: open / close / touch / status on this Mac's own browser.
      browser: (a) => handleBrowserRpc(browser, a),
    },
  });
  sendInventory = (f) => link.sendControl(f);
  inventory.start();
  // Awake while there is work (HOSTS.md → Reconnect and restarts): an idle-sleeping host looks gone to
  // the brain, which moves its terminals after the grace. On battery too (the work is why this Mac is a
  // host), down to CHRONOS_HOST_AWAKE_MIN_BATTERY %; CHRONOS_HOST_AWAKE_ON_BATTERY=off releases on
  // battery like the brain does. Frozen work does not count. A closed lid still sleeps.
  if (!off("CHRONOS_HOST_AWAKE")) {
    const minPct = Number(env("CHRONOS_HOST_AWAKE_MIN_BATTERY") || 20);
    startCaffeinate({
      tag: "[host]",
      busy: () => [...terminals.work(), ...procs.work()].some((w) => !w.frozen),
      policy: { onBattery: !off("CHRONOS_HOST_AWAKE_ON_BATTERY"), minBatteryPct: Number.isFinite(minPct) ? minPct : 20 },
    });
  }
  // The fence (fence.ts): a little before the brain would move this host's terminals elsewhere — or as
  // soon as it refuses this host — every terminal and run here is frozen until it says whose they are.
  const fenceOff = off("CHRONOS_HOST_FENCE");
  let fence: { since: number; reason: string } | null = null;
  const fenceTick = () => {
    const reason = fenceReason({
      online: link.state === "online", lastContact: link.lastContact, graceMs: link.graceMs,
      rejected: link.rejected, disabled: fenceOff, now: Date.now(),
    });
    if (!reason) {
      if (fence && !terminals.frozenCount() && !procs.frozenCount()) fence = null;
      return;
    }
    const n = terminals.freezeAll() + procs.freezeAll();
    if (n || !fence) fence = { since: fence?.since ?? Date.now(), reason };
    if (n) console.warn(`[host] fence: froze ${n} terminal${n === 1 ? "" : "s"}/run${n === 1 ? "" : "s"} — ${reason}. They run again when the brain takes them back, or are stopped if it moved them.`);
  };
  setInterval(fenceTick, FENCE_TICK_MS).unref();
  link.on("rejected", () => fenceTick());
  // The leak reaper (RESOURCES.md): the brain's ledger + rules over THIS host's own terminals and
  // runs, judged on this machine. Roots are the channels still running here (not exited); a channel
  // that exits — or is stopped because the brain moved it — leaves its leftovers to rule 1. Logged
  // here only: the brain's `GET /machine` rollup is the brain's own processes (a wire frame is PR 2).
  const reaperCfg = reaperConfigFromEnv(process.env);
  if (reaperCfg.mode !== "off") {
    const reaper = new Reaper(reaperCfg, {
      ...systemReaperDeps(),
      roots: () =>
        [...terminals.live(), ...procs.live()]
          .filter((l) => !l.exit && l.pid)
          .map((l) => ({ kind: l.kind === "pty" ? ("session" as const) : ("run" as const), id: l.session_id, pid: l.pid!, startedAt: null, workspaceId: null })),
      log: (l) => console.warn(`[host] reaper: ${l}`),
    });
    setInterval(() => void reaper.tick(), reaperCfg.tickMs).unref();
  }
  const replay = () => { if (link.state === "online" && outbox.size) void outbox.drain((q) => link.api(q)); };
  // A drain stops at the first 5xx; try again on a slow tick rather than hammer a struggling brain.
  setInterval(replay, 30_000).unref();
  link.on("online", (f: { proto?: string }) => {
    inventory.online(f?.proto);
    console.log(`[host] ${id} online via ${link.url}`);
    if (outbox.size) console.log(`[host] replaying ${outbox.size} mc write${outbox.size === 1 ? "" : "s"} queued while the brain was away`);
    replay();
    // Remember the operator's name for this computer, so the menu bar says "m2" even after a
    // restart while the brain is away (not a secret: it is the name on the Desk's Computers list).
    if (link.brainName && link.brainName !== knownName) {
      knownName = link.brainName;
      try { fs.writeFileSync(NAME_FILE, knownName + "\n", { mode: 0o600 }); } catch {}
    }
  });
  // What the brain says each of our terminals is doing (protocol 1.8) — read by the status endpoint
  // below, for the menu bar's wallpaper. Kept only while the terminal runs here (pruned per read).
  const looks = new TermLooks();
  link.on("term_status", (f: unknown) => { looks.set(f); });
  // The brain's policy for this host: an extra veto next to CHRONOS_HOST_DENY, never a loosening.
  link.on("policy", (f: { deny?: unknown; gh_dirs?: unknown }) => {
    terminals.setPolicy(f?.deny);
    inventory.setGhDirs(f?.gh_dirs);
  });
  link.on("offline", (why: string) => {
    inventory.offline();
    console.log(`[host] link down (${why}) — reconnecting`);
  });
  // Phase 6: the brain asks for an update (Desk → Computers → Update). Only when launchd runs this
  // process: a restart is how the new code starts, and a host run by hand cannot restart itself.
  link.on("update", (f: UpdateFrame) => {
    const report = (s: Omit<UpdateStatus, "t" | "id">) => {
      if (s.state !== "running") console.log(`[host] update ${f.id}: ${s.state}${s.error ? ` — ${s.error}` : ""}`);
      link.sendControl({ t: "update_status", id: f.id, ...s });
    };
    void (async () => {
      if ((await launchdPid().catch(() => null)) !== process.pid) {
        return report({ state: "failed", error: `this host was started by hand, not by its LaunchAgent — update it there: npm run host -- update` });
      }
      await updateTo(f.target, report, () => kickstart());
    })().catch((e) => report({ state: "failed", error: String(e?.message ?? e) }));
  });
  let fwd: Awaited<ReturnType<typeof startForwarder>> | null = null;
  for (const port of mcPortCandidates()) {
    try {
      fwd = await startForwarder(link, {
        port,
        outbox,
        heavy,
        // An allowlist of fields (status.ts): loopback-only and unauthenticated, so never a token, an
        // env var, a workspace or a title — what the menu bar item and `host status` read.
        status: () => {
          const terms = terminals.work();
          looks.prune(terms.map((w) => w.id));
          return buildStatus({
            hostId: id,
            name: self().name,
            link: { state: link.state, since: link.since, url: link.url, lastError: link.lastError },
            version: chronosVersion(),
            commit: buildCommit,
            work: [...terms.map((w) => ({ ...w, look: looks.get(w.id) })), ...procs.work()],
            home: os.homedir(),
            fence,
          });
        },
      });
      // Agents opened from now on point MC_API at the port that actually bound.
      terminals.setMcPort(port);
      boundMcPort = port;
      console.log(`[host] mc forwarder on 127.0.0.1:${port}${port !== 7777 && !env("CHRONOS_HOST_MC_PORT") ? " (7777 is taken on this Mac)" : ""}`);
      break;
    } catch (e: any) {
      console.warn(`[host] mc forwarder could not bind 127.0.0.1:${port} (${e?.message ?? e})`);
    }
  }
  if (!fwd) console.warn("[host] no mc forwarder — agents on this host cannot reach the brain; set CHRONOS_HOST_MC_PORT to a free port");
  link.start();
  const stop = async () => {
    // A host that stops takes its agents with it (they are its children); the brain revives them
    // with --resume on this host when it comes back (HOSTS.md → Reconnect and restarts).
    inventory.stop();
    terminals.killAll();
    procs.killAll();
    egress.closeAll();
    await browser.stop("host stopping");
    await link.stop();
    fwd?.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return new Promise<number>(() => {}); // run forever
}

/** Update this install to `target` and restart through `restart` (update.ts has the sequence). */
async function updateTo(target: UpdateTarget, report: (s: Omit<UpdateStatus, "t" | "id">) => void, restart: () => Promise<void>) {
  const inst = detectInstall(REPO_ROOT, HOST_HOME);
  const build = await hostBuild();
  return runUpdate(target, {
    run: defaultRunner,
    report,
    install: inst,
    current: { version: chronosVersion(), commit: build.commit },
    restart,
    rewritePlist: (appDir) => {
      if (fs.existsSync(plistPath())) writeHostPlist({ hostHome: HOST_HOME, pkgRoot: inst.kind === "npm" ? path.join(appDir, "node_modules", "getchronos") : appDir });
    },
    // The menu bar item is compiled from the app's own source: rebuild it from the new code, when installed.
    afterSwap: async (appDir) => {
      const pkgRoot = inst.kind === "npm" ? path.join(appDir, "node_modules", "getchronos") : appDir;
      console.log(`[host] update: menu bar — ${await refreshMenubar({ run: defaultRunner, hostHome: HOST_HOME, pkgRoot })}`);
    },
  });
}

/**
 * `host update` by hand: to the tip of the clone's upstream branch, or npm's latest version. What
 * the Desk's button does, minus the brain — for a host whose brain is away, or to try it first.
 */
async function cmdUpdate(): Promise<number> {
  const inst = detectInstall(REPO_ROOT, HOST_HOME);
  let target: UpdateTarget;
  if (inst.kind === "git") {
    const f = await defaultRunner("git", ["-C", inst.appDir, "fetch", "--quiet", "origin"], { timeoutMs: 300_000 });
    if (f.code !== 0) { console.error(`✗ git fetch failed: ${f.stderr.trim()}`); return 1; }
    const up = await defaultRunner("git", ["-C", inst.appDir, "rev-parse", "origin/HEAD"]);
    const sha = up.code === 0 ? up.stdout.trim() : (await defaultRunner("git", ["-C", inst.appDir, "rev-parse", "origin/main"])).stdout.trim();
    target = { version: chronosVersion(), commit: sha || null };
  } else if (inst.kind === "npm") {
    const npm = npmCliFor();
    const v = npm ? await defaultRunner(process.execPath, [npm, "view", "getchronos", "version"]) : null;
    if (!v || v.code !== 0) { console.error(`✗ could not ask npm for the latest getchronos: ${v?.stderr.trim() || "no npm next to this node"}`); return 1; }
    target = { version: v.stdout.trim(), commit: null };
  } else {
    console.error(`✗ this copy runs from ${inst.pkgRoot} (${inst.kind}) — only ~/.chronos-host/app updates itself`);
    return 1;
  }
  const loaded = (await launchdPid().catch(() => null)) != null;
  const r = await updateTo(target, (s) => console.log(s.state === "running" ? `  · ${s.step}` : `${s.state === "failed" ? "✗" : "✓"} ${s.state}${s.error ? ` — ${s.error}` : ""}`), async () => {
    if (loaded) await kickstart();
    else console.log(`  the LaunchAgent is not loaded — start the host with: node ${shellPath(path.join(inst.appDir, "bin", "getchronos.mjs"))} host run`);
  });
  return r === "failed" ? 1 : 0;
}

const menubarDeps = (): MenubarDeps => ({ run: defaultRunner, hostHome: HOST_HOME, pkgRoot: REPO_ROOT });

/** `host menubar install|uninstall|status` (HOSTS.md → Menu bar). */
async function cmdMenubar(args: string[]): Promise<number> {
  const [sub] = args;
  const d = menubarDeps();
  if (sub === "install") {
    const r = await installMenubar(d, (s) => console.log(s));
    if (!r.ok) {
      console.error(`✗ menu bar: ${r.error}${r.fix ? `\n  fix: ${r.fix}` : ""}`);
      return 1;
    }
    console.log(`✓ menu bar item installed — ${menubarPaths(d).bin}, starts at login (${menubarPaths(d).plist})`);
    return 0;
  }
  if (sub === "uninstall") {
    for (const l of await uninstallMenubar(d)) console.log(`✓ ${l}`);
    return 0;
  }
  if (sub === "status") {
    const s = await menubarState(d);
    console.log(!s.installed ? "menu bar  not installed" : s.pid ? `menu bar  running (pid ${s.pid})` : "menu bar  installed, not running");
    return 0;
  }
  console.log("usage: npm run host -- menubar <install | uninstall | status>");
  return sub ? 2 : 0;
}

async function runDoctor(ghDirs: GhDirs | null = null): Promise<{ ok: boolean; text: string }> {
  const [clis, profs, checkouts, gh] = await Promise.all([probeClis(), profilesWithAuth(), scanCheckouts(), ghAuth(ghDirsToProbe(ghDirs))]);
  // The preflight's own checks first (bin/host-core.mjs): a broken git or a half-installed tree is
  // what actually stopped the first hosts, and the brain's `doctor` rpc sees the same lines.
  const inst = detectInstall(REPO_ROOT, HOST_HOME);
  const pre = [...checkDeps(inst.pkgRoot, { appDir: inst.appDir }), checkGit()].map((c) => ({ ok: c.ok, label: c.label, detail: c.detail, hint: c.fix }));
  const build = await hostBuild();
  // A developer's own checkout runs fine; it is only never updated from the Desk.
  const installed = { ok: true, label: "installed", detail: `${build.install}${build.install === "dev" ? " (updates by hand)" : ""} — chronos ${chronosVersion()}${build.commit ? ` @ ${build.commit.slice(0, 12)}` : ""} (${inst.pkgRoot})` };
  // Optional, so never a ✗: whether this Mac shows its agents in the menu bar.
  const mb = await menubarState(menubarDeps()).catch(() => ({ installed: false, pid: null }));
  const menubar = {
    ok: true,
    label: "menu bar item",
    detail: !mb.installed ? `not installed (optional: node ${shellPath(path.join(REPO_ROOT, "bin", "getchronos.mjs"))} host menubar install)` : mb.pid ? `running (pid ${mb.pid})` : "installed, not running (it was quit; starts again at login)",
  };
  const checks = [installed, ...pre, menubar, ...checklist({
    node: process.version,
    clis,
    profiles: profs,
    checkouts,
    gh,
    roots: hostRoots(),
    secretsMode: secretsMode(),
    joined: { id: env("CHRONOS_HOST_ID") || null, brains: brains(), fp: env("CHRONOS_HOST_CERT_FP") || null },
    plistInstalled: fs.existsSync(plistPath()),
  })];
  return { ok: checks.every((c) => c.ok), text: formatChecklist(checks) };
}

function statusOn(port: number): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/__host/status", timeout: 2000 }, (res) => {
      let s = "";
      res.on("data", (c) => (s += c));
      res.on("end", () => { try { resolve(JSON.parse(s)); } catch { resolve(null); } });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

/** The first candidate port that answers as a host forwarder (a Chronos daemon on 7777 does not). */
async function localStatus(): Promise<Record<string, unknown> | null> {
  for (const port of mcPortCandidates()) {
    const s = await statusOn(port);
    if (isHostStatus(s)) return s;
  }
  return null;
}

async function cmdStatus(): Promise<number> {
  const id = env("CHRONOS_HOST_ID");
  console.log(`host id   ${id || "(not joined)"}`);
  const b = await hostBuild();
  console.log(`version   chronos ${chronosVersion()}${b.commit ? ` @ ${b.commit.slice(0, 12)}` : ""} (${b.install} install)`);
  console.log(`brains    ${brains().join(", ") || "(none)"}`);
  const fp = env("CHRONOS_HOST_CERT_FP");
  console.log(`cert pin  ${fp ? fp.slice(0, 16) + "…" : "(none — tunnel only)"}`);
  console.log(`deny      ${env("CHRONOS_HOST_DENY") || "(none)"}`);
  console.log(`agent     ${fs.existsSync(plistPath()) ? plistPath() : "(no LaunchAgent)"}`);
  const s = await localStatus();
  if (!s) console.log(`link      host process not running (no forwarder on 127.0.0.1:${mcPortCandidates().join("/")})`);
  else {
    console.log(`link      ${s.state}${s.url ? ` via ${s.url}` : ""} since ${new Date(Number(s.since)).toLocaleString()}${s.last_error ? ` — last error: ${s.last_error}` : ""}`);
    const work = Array.isArray(s.work) ? (s.work as Array<{ active?: boolean }>) : null;
    if (work) console.log(`work      ${work.length ? `${work.filter((w) => w.active).length} working, ${work.length} running` : "nothing running"}`);
    const fenced = s.fenced as { since?: number; reason?: string; frozen?: number } | null | undefined;
    if (fenced) console.log(`fence     ${fenced.frozen} frozen since ${new Date(Number(fenced.since)).toLocaleString()} — ${fenced.reason}`);
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "join": return cmdJoin(rest);
    case "run": return cmdRun();
    case "status": return cmdStatus();
    case "update": return cmdUpdate();
    case "menubar": return cmdMenubar(rest);
    case "doctor": {
      const r = await runDoctor();
      console.log(r.text);
      return r.ok ? 0 : 1;
    }
    default:
      console.log("usage: npm run host -- <join <brain-url> <code> | run | status | doctor | update | menubar>  (uninstall: bin/getchronos.mjs host uninstall)");
      return cmd ? 2 : 0;
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code));
