/**
 * A cheap environment check at terminal start, so an agent is TOLD what is missing instead of
 * spending turns finding out (254 Desk transcripts, 2026-11-14…24: the workspace's agent Chrome down,
 * `openpyxl` / `pandas` not importable, a wall the workspace never had).
 *
 * Only what is missing reaches the prompt, as one line; a healthy machine adds nothing. Everything is
 * local and bounded — a loopback TCP connect, a `find_spec` in python, a stat — and the whole check is
 * capped (PREFLIGHT_BUDGET_MS) so a slow probe costs a missing line, never a slow spawn.
 *
 * Every per-workspace fact (the agent Chrome's port and launchd label) comes from that workspace's
 * own settings; nothing here knows a port, a label or a workspace. Values that reach the prompt are
 * validated shapes (a port number, a label of [A-Za-z0-9._-], python module names) — never a var or
 * secret value.
 *
 * The agent Chrome is NOT started by default: an eager start opened a browser for every new Desk
 * terminal once (2026-09-17), which is why the profiles' chrome MCP starts it lazily on its first tool
 * call. When it is down the line names the one command that starts it; a workspace that wants it up
 * at every spawn turns on `desk.agent_chrome_autostart`.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { defineSetting, setting } from "./settings.js";
import { parseCapabilities } from "./tickets.js";
import { installMcCli } from "./agent-prep.js";

defineSetting({
  key: "desk.preflight", group: "Workspace", level: "both", type: "bool", env: "CHRONOS_DESK_PREFLIGHT",
  label: "Environment check at terminal start",
  help: "Before a terminal opens, check the agent Chrome, the python modules below and `mc`, and tell the agent in one line what is missing (nothing when all is well).",
  default: () => process.env.CHRONOS_DESK_PREFLIGHT !== "0",
});
defineSetting({
  key: "desk.preflight_python", group: "Workspace", level: "both", type: "list", env: "CHRONOS_DESK_PREFLIGHT_PYTHON",
  label: "Python modules to check",
  help: "Import names the check looks for in `python3`. `import=pip-name` when they differ (`fitz=pymupdf`).",
  default: () => (process.env.CHRONOS_DESK_PREFLIGHT_PYTHON ?? "openpyxl,pandas").split(",").map((s) => s.trim()).filter(Boolean),
  check: (v) => {
    const bad = (v as string[]).filter((s) => !parseModuleSpec(s));
    if (bad.length) throw new Error(`not a module name: ${bad.join(", ")}`);
    return v;
  },
});
defineSetting({
  key: "desk.agent_chrome_port", group: "Workspace", level: "ws", type: "int", nullable: true, min: 1, max: 65535,
  label: "Agent Chrome debug port",
  help: "The loopback CDP port of this workspace's logged-in agent Chrome. Empty = this workspace has none and nothing is checked.",
  default: () => null,
});
defineSetting({
  key: "desk.agent_chrome_label", group: "Workspace", level: "ws", type: "string", nullable: true,
  label: "Agent Chrome launchd label",
  help: "The launchd job that starts that Chrome (`launchctl kickstart gui/<uid>/<label>`).",
  default: () => null,
  check: (v) => {
    if (v && !LABEL_RE.test(String(v))) throw new Error("letters, digits, dots, dashes and underscores only");
    return v || null;
  },
});
defineSetting({
  key: "desk.agent_chrome_autostart", group: "Workspace", level: "ws", type: "bool",
  label: "Start the agent Chrome with each terminal",
  help: "Off (default): a down agent Chrome is only named in the agent's first prompt, with the command that starts it. On: Chronos starts it when a terminal opens.",
  default: () => false,
});

const LABEL_RE = /^[A-Za-z0-9._-]{1,200}$/;
const MODULE_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const PIP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The whole check's budget: past it, whatever has not answered is left out of the line. */
export const PREFLIGHT_BUDGET_MS = 700;
const CHROME_TTL_MS = 10_000;
const PYTHON_TTL_MS = 10 * 60_000;

export type ModuleSpec = { mod: string; pip: string };

/** `openpyxl` or `fitz=pymupdf` → import name + pip name, or null for anything else. */
export function parseModuleSpec(s: string): ModuleSpec | null {
  const [mod, pip = mod, extra] = s.trim().split("=").map((x) => x.trim());
  if (extra !== undefined || !mod || !MODULE_RE.test(mod) || !PIP_RE.test(pip)) return null;
  return { mod, pip };
}

/** The workspace's agent Chrome, when it declared one with a usable port (and maybe a label). */
export function chromeTarget(port: unknown, label: unknown): { port: number; label: string | null } | null {
  const p = typeof port === "number" ? port : Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  const l = typeof label === "string" && LABEL_RE.test(label) ? label : null;
  return { port: p, label: l };
}

/** `bin` on a PATH string, the way a shell would find it; null when it is not there. */
export function whichOn(bin: string, PATH: string): string | null {
  for (const d of PATH.split(path.delimiter)) {
    if (!d) continue;
    const p = path.join(d, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

export type PreflightFacts = {
  /** null = no agent Chrome declared, or the probe did not answer in time. */
  chrome?: { port: number; label: string | null; up: boolean; started?: boolean } | null;
  /** Modules that did not resolve; null = not checked or no answer. */
  pythonMissing?: ModuleSpec[] | null;
  /** Is `uv` on the agent's PATH (the fix offered for a missing module)? */
  uv?: boolean;
  /** Is `mc` on the agent's PATH? */
  mc?: boolean;
  /** What the workspace declared it does NOT have (workspaces.capabilities). */
  walls?: Array<{ name: string; note?: string }>;
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The one line the agent gets, or "" when nothing is missing. Each part says what is missing and what
 * to do instead, so it costs no turn to act on.
 */
export function preflightLine(f: PreflightFacts): string {
  const parts: string[] = [];
  if (f.mc === false) parts.push("`mc` (not on PATH) — say so in your first reply; the Desk cannot follow your work without it");
  const c = f.chrome;
  if (c && !c.up && !c.started) {
    parts.push(
      c.label
        ? `the agent Chrome (127.0.0.1:${c.port}) is down — before a chrome tool or a helper that reads it, run \`launchctl kickstart gui/$(id -u)/${c.label}\` and wait for \`curl -s 127.0.0.1:${c.port}/json/version\``
        : `the agent Chrome (127.0.0.1:${c.port}) is down — ask the operator to start it before a browser step`,
    );
  }
  const miss = f.pythonMissing ?? [];
  if (miss.length) {
    const names = miss.map((m) => m.mod).join(", ");
    const fix = f.uv
      ? `run python as \`uv run --no-project ${miss.map((m) => `--with ${m.pip}`).join(" ")} python3 …\``
      : `\`python3 -m pip install --user ${miss.map((m) => m.pip).join(" ")}\` (then drop \`-I\`)`;
    parts.push(`python3 cannot import ${names} — ${fix}`);
  }
  for (const w of f.walls ?? []) parts.push(clip(`${w.name}${w.note ? ` (${w.note})` : ""} — absent by design, do not plan around it`, 200));
  if (!parts.length) return "";
  return `Environment at terminal start — not available now: ${parts.join("; ")}.`;
}

/** Is something listening on 127.0.0.1:port? A refused connect answers at once; nothing waits past timeoutMs. */
export function probePort(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    const done = (up: boolean) => { s.destroy(); resolve(up); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

const PY_PROBE = "import importlib.util,sys\nfor m in sys.argv[1:]:\n  try:\n    if importlib.util.find_spec(m) is None: print(m)\n  except Exception: print(m)";

/** The modules `python` cannot resolve (find_spec, no import — fast), or null when python did not answer. */
export function missingModules(python: string, mods: string[], timeoutMs = 1500): Promise<string[] | null> {
  if (!mods.length) return Promise.resolve([]);
  return new Promise((resolve) => {
    // -I like the agents run it (isolated: no user site, no cwd on sys.path).
    execFile(python, ["-I", "-c", PY_PROBE, ...mods], { timeout: timeoutMs, encoding: "utf8" }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout.split("\n").map((s) => s.trim()).filter((s) => mods.includes(s)));
    });
  });
}

/** Fire-and-forget `launchctl kickstart`; never awaited by a spawn. */
export function kickstart(label: string): void {
  if (!LABEL_RE.test(label) || typeof process.getuid !== "function") return;
  execFile("launchctl", ["kickstart", `gui/${process.getuid()}/${label}`], { timeout: 5000 }, (err) => {
    if (err) console.warn(`[preflight] kickstart ${label} failed: ${err.message}`);
    else console.log(`[preflight] started ${label}`);
  });
}

export type PreflightInput = {
  PATH: string;
  chrome: { port: number; label: string | null } | null;
  autostart: boolean;
  modules: ModuleSpec[];
  capabilities?: string | null;
};

export type PreflightDeps = {
  probe: (port: number) => Promise<boolean>;
  which: (bin: string, PATH: string) => string | null;
  pyMissing: (python: string, mods: string[]) => Promise<string[] | null>;
  start: (label: string) => void;
  now: () => number;
  budgetMs: number;
  /** Put `mc` back on the PATH (installMcCli) when it is missing; the check then looks again. */
  fixMc?: () => void;
};

const realDeps: PreflightDeps = { probe: probePort, which: whichOn, pyMissing: missingModules, start: kickstart, now: Date.now, budgetMs: PREFLIGHT_BUDGET_MS, fixMc: () => installMcCli() };

type Cached<T> = { at: number; value: Promise<T> };
const chromeCache = new Map<number, Cached<boolean>>();
const pyCache = new Map<string, Cached<string[] | null>>();

/** Test seam. */
export function _resetPreflightCache(): void {
  chromeCache.clear();
  pyCache.clear();
}

function cached<K, T>(map: Map<K, Cached<T>>, key: K, ttl: number, now: number, make: () => Promise<T>): Promise<T> {
  const hit = map.get(key);
  if (hit && now - hit.at < ttl) return hit.value;
  const value = make();
  map.set(key, { at: now, value });
  return value;
}

const within = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([p, new Promise<T>((r) => setTimeout(r, ms, fallback).unref?.())]);

/**
 * Gather the facts for one spawn. Chrome state is cached briefly (it changes when the reaper stops it),
 * python's answer for ten minutes (it changes when someone installs a module); both keyed by what they
 * probe (a port, an interpreter + module list), never by workspace, so nothing about one workspace is
 * kept for another. A probe that misses the budget is simply absent from the facts.
 */
export async function gatherPreflight(input: PreflightInput, deps: PreflightDeps = realDeps): Promise<PreflightFacts> {
  const now = deps.now();
  let mc = !!deps.which("mc", input.PATH);
  if (!mc && deps.fixMc) {
    deps.fixMc();
    mc = !!deps.which("mc", input.PATH);
  }
  const facts: PreflightFacts = { mc };
  const caps = parseCapabilities(input.capabilities).filter((c) => !c.available);
  if (caps.length) facts.walls = caps.map((c) => ({ name: c.name, ...(c.note ? { note: c.note } : {}) }));

  const chromeP = input.chrome
    ? cached(chromeCache, input.chrome.port, CHROME_TTL_MS, now, () => deps.probe(input.chrome!.port)).then((up) => {
        const c = input.chrome!;
        let started = false;
        if (!up && input.autostart && c.label) {
          deps.start(c.label);
          started = true;
          chromeCache.delete(c.port); // the next spawn probes again rather than trusting "down"
        }
        return { port: c.port, label: c.label, up, started };
      })
    : Promise.resolve(null);

  const python = input.modules.length ? deps.which("python3", input.PATH) : null;
  const mods = input.modules.map((m) => m.mod);
  const pyP = python
    ? cached(pyCache, `${python}\0${mods.join(",")}`, PYTHON_TTL_MS, now, () => deps.pyMissing(python, mods)).then((missing) => {
        if (missing === null) pyCache.delete(`${python}\0${mods.join(",")}`); // no answer is not an answer to keep
        return missing === null ? null : input.modules.filter((m) => missing.includes(m.mod));
      })
    : Promise.resolve(null);

  const [chrome, pythonMissing] = await Promise.all([
    within(chromeP, deps.budgetMs, null),
    within(pyP, deps.budgetMs, null),
  ]);
  facts.chrome = chrome;
  facts.pythonMissing = pythonMissing;
  if (pythonMissing?.length) facts.uv = !!deps.which("uv", input.PATH);
  return facts;
}

/** The PATH a local Desk terminal gets (mcEnv in terminal.ts): ~/.mc/bin ahead of the daemon's own. */
export function agentPath(home = os.homedir(), daemonPath = process.env.PATH ?? ""): string {
  return `${path.join(home, ".mc", "bin")}:${daemonPath}`;
}

/**
 * The preflight line for a local terminal of this workspace, or "" (check off, or nothing missing).
 * Reads only this workspace's settings and capabilities. Never throws into a spawn.
 */
export async function terminalPreflight(
  ws: { id: string; capabilities?: string | null } | null | undefined,
  opts: { PATH?: string; deps?: PreflightDeps } = {},
): Promise<string> {
  try {
    const wsId = ws?.id ?? null;
    if (!setting<boolean>("desk.preflight", wsId)) return "";
    const chrome = wsId ? chromeTarget(setting("desk.agent_chrome_port", wsId), setting("desk.agent_chrome_label", wsId)) : null;
    const modules = (setting<string[]>("desk.preflight_python", wsId) ?? []).map(parseModuleSpec).filter((m): m is ModuleSpec => !!m);
    const facts = await gatherPreflight(
      {
        PATH: opts.PATH ?? agentPath(),
        chrome,
        autostart: !!wsId && setting<boolean>("desk.agent_chrome_autostart", wsId) === true,
        modules,
        capabilities: ws?.capabilities ?? null,
      },
      opts.deps,
    );
    return preflightLine(facts);
  } catch (e) {
    console.error("[preflight]", e);
    return "";
  }
}
