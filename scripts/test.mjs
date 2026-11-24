#!/usr/bin/env node
// The one way to run the tests, so every run gets the same preload (scripts/test-setup.mjs: env,
// no real CLIs, no network).
//
//   npm test                       fast suite: src unit tests + scripts/mc tests + evals
//   npm run test:all               + the slow suite (real ptys, multi-host links, swiftc, a real
//                                  browser, audio) — what CI runs
//   npm test -- src/foo.test.ts    just those files (fast and slow alike)
//
// A slow test is either a whole file (SLOW_FILES) or a single test that opts out with
// `{ skip: !process.env.CHRONOS_TEST_SLOW && "slow suite: npm run test:all" }`.
//
// One Mac, many agents: every worktree runs this suite, and four of them at once (each with a worker
// per core) took load to 158 on 12 cores. So a full run is a good neighbour by default:
//   · a machine-wide slot — CHRONOS_TEST_SLOTS full suites at once (default 1, 0 = no slot); the
//     rest wait their turn. A run of named files skips the slot.
//   · capped workers — min(4, cores/3), 2 while load1 is above the core count; --test-concurrency
//     is clamped to that too. CHRONOS_TEST_CONCURRENCY=<n> is taken as given (CI, a quiet machine).
//   · its own process group, reaped on exit and on SIGINT/SIGTERM/SIGHUP, so a killed shell leaves
//     no workers behind.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SLOW_FILES = /\.(pty|integration)\.test\.ts$/;

/** Workers for this run: the cap, unless the caller named fewer; an env override wins outright. */
export function pickConcurrency({ requested, cores, load1, env }) {
  const forced = Number(env.CHRONOS_TEST_CONCURRENCY);
  if (env.CHRONOS_TEST_CONCURRENCY && Number.isInteger(forced) && forced > 0) return forced;
  let cap = Math.max(1, Math.min(4, Math.floor(cores / 3)));
  if (load1 > cores) cap = Math.min(cap, 2);
  // 0, junk or nothing → the cap; a smaller explicit number is respected.
  return Number.isInteger(requested) && requested > 0 ? Math.min(requested, cap) : cap;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// /tmp, not ~/.mc: a guard-sandboxed Desk terminal may write /tmp but not ~/.mc, and every run on the
// Mac must see the same slot — sandboxed or not. Per uid, so two accounts never share one.
function slotDir(env) {
  const uid = typeof process.getuid === "function" ? process.getuid() : "u";
  const want = env.CHRONOS_TEST_SLOT_DIR || path.join("/tmp", `chronos-test-slots-${uid}`);
  for (const d of [want, path.join(os.tmpdir(), `chronos-test-slots-${uid}`)]) {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch {}
  }
  return null;
}

/**
 * Take one of `slots` lock files: created exclusively, holding {pid, cwd, at}. A holder whose pid is
 * dead — or a file nobody finished writing a minute ago — is stale and taken over. Returns the file,
 * or null when every slot is held by a live run.
 */
export function tryTakeSlot(dir, slots, me = { pid: process.pid, cwd: root }, nowMs = Date.now()) {
  for (let i = 0; i < slots; i++) {
    const f = path.join(dir, `slot-${i}.json`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(f, JSON.stringify({ pid: me.pid, cwd: me.cwd, at: new Date(nowMs).toISOString() }), { flag: "wx" });
        return f;
      } catch (e) {
        if (e.code !== "EEXIST") return null;
      }
      let holder = null;
      try { holder = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
      let age = 0;
      try { age = nowMs - fs.statSync(f).mtimeMs; } catch { continue; } // gone meanwhile: try again
      const stale = holder ? !pidAlive(holder.pid) : age > 60_000;
      if (!stale) break;
      try { fs.unlinkSync(f); } catch {}
    }
  }
  return null;
}

export function slotHolders(dir, slots) {
  const out = [];
  for (let i = 0; i < slots; i++) {
    try { out.push(JSON.parse(fs.readFileSync(path.join(dir, `slot-${i}.json`), "utf8"))); } catch {}
  }
  return out;
}

function releaseSlot(f) {
  if (!f) return;
  try {
    const h = JSON.parse(fs.readFileSync(f, "utf8"));
    if (h.pid === process.pid) fs.unlinkSync(f);
  } catch {}
}

async function waitForSlot(dir, slots) {
  let said = false;
  for (;;) {
    const f = tryTakeSlot(dir, slots);
    if (f) return f;
    if (!said) {
      const who = slotHolders(dir, slots).map((h) => `${path.basename(h.cwd ?? "?")} (pid ${h.pid})`).join(", ") || "another run";
      console.error(`[test] waiting for the test slot — ${who} holds it (CHRONOS_TEST_SLOTS=${slots})`);
      said = true;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function main() {
  const args = process.argv.slice(2);
  const all = args.includes("--all");
  let files = args.filter((a) => !a.startsWith("--"));
  const named = files.length > 0;
  const reqFlag = args.find((a) => a.startsWith("--test-concurrency="));
  const flags = args.filter((a) => a.startsWith("--") && a !== "--all" && a !== reqFlag);

  if (!named) {
    const walk = (dir) => fs.readdirSync(path.join(root, dir), { recursive: true }).map((f) => path.join(dir, String(f)));
    files = [
      ...walk("src").filter((f) => f.endsWith(".test.ts") && (all || !SLOW_FILES.test(f))),
      ...walk("scripts").filter((f) => /^scripts\/mc-[^/]+\.test\.mjs$/.test(f)),
      ...walk("evals").filter((f) => f.endsWith(".eval.ts")),
    ];
    // Longest first, so a long file is not the last one to start: the slow files, then by size (a
    // rough stand-in for how long a file runs).
    const size = (f) => fs.statSync(path.join(root, f)).size;
    files.sort((a, b) => Number(SLOW_FILES.test(b)) - Number(SLOW_FILES.test(a)) || size(b) - size(a));
  }

  const env = { ...process.env, ...(all || named ? { CHRONOS_TEST_SLOW: "1" } : {}) };
  const slots = process.env.CHRONOS_TEST_SLOTS === undefined ? 1 : Number(process.env.CHRONOS_TEST_SLOTS);
  let slot = null;
  if (!named && Number.isInteger(slots) && slots > 0) {
    const dir = slotDir(process.env);
    if (dir) slot = await waitForSlot(dir, slots);
  }

  // Load is read after the wait: the machine we start on is the one that matters.
  const cores = os.availableParallelism?.() ?? os.cpus().length;
  const concurrency = pickConcurrency({
    requested: reqFlag ? Number(reqFlag.split("=")[1]) : undefined,
    cores,
    load1: os.loadavg()[0],
    env: process.env,
  });

  // detached = its own process group, so the whole tree (runner + one worker per file + esbuild) can be
  // signalled at once — and so a terminal's Ctrl-C reaches it only through the handler below.
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--import", "./scripts/test-setup.mjs", "--test", `--test-concurrency=${concurrency}`, ...flags, ...files],
    { cwd: root, env, stdio: "inherit", detached: true },
  );
  const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch {} };
  let stopping = null;
  const stop = (sig) => {
    if (stopping) return;
    stopping = sig;
    killGroup("SIGTERM");
    setTimeout(() => { killGroup("SIGKILL"); releaseSlot(slot); process.exit(sig === "SIGINT" ? 130 : 143); }, 3000).unref();
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => stop(sig));
  process.on("exit", () => { killGroup("SIGKILL"); releaseSlot(slot); });

  child.on("exit", (code, signal) => {
    // Whatever a test left running in the group goes with the run.
    killGroup("SIGKILL");
    releaseSlot(slot);
    process.exit(stopping ? (stopping === "SIGINT" ? 130 : 143) : code ?? (signal ? 1 : 0));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
