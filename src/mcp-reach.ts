/**
 * Which MCP servers a Claude profile can actually use on this computer. Placement compares the brain's
 * answer with each host's (HOSTS.md → Placement, "the brain's tools"): a host that lacks a server the
 * brain has working for that workspace — not set up there, or set up but never logged in — takes that
 * workspace's new terminals only when no computer with the full set has room. Run by the brain for
 * its own profiles (hosts/mcp-reference.ts) and by every host for its inventory (hostd/inventory.ts).
 *
 * Cheap on purpose, because hosts run it with every inventory look: only the profile's own servers
 * (`mcpServers` in `<dir>/.claude.json`, user scope), and only the HTTP/SSE ones are asked — `claude mcp
 * get <name>` checks that one server and never starts the others. A stdio server counts as set up when
 * it is configured: starting one to check it can launch whatever it wraps (an agent Chrome). claude.ai
 * connectors are left out on both sides: which of them a terminal loads is the account's business.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpServerReach } from "./hostlink/wire.js";
import { defaultRunner, type Runner } from "./hostd/update.js";

export type { McpServerReach };

/** Chronos's own servers, registered in every profile it manages: tooling, not an access a task needs. */
export const MCP_PLACEMENT_IGNORED: ReadonlySet<string> = new Set(["fff"]);

/** Credentials a check on this profile must not borrow from the daemon's env (inventory.ts AUTH_ENV_DROP). */
const ENV_DROP = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/** The servers a profile carries itself, by name and transport. A missing or broken file: none. */
export function configuredServers(dir: string): Array<{ name: string; transport: "stdio" | "http" }> {
  let j: any;
  try {
    j = JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf8"));
  } catch {
    return [];
  }
  const ms = j?.mcpServers;
  if (!ms || typeof ms !== "object" || Array.isArray(ms)) return [];
  const out: Array<{ name: string; transport: "stdio" | "http" }> = [];
  for (const [name, v] of Object.entries(ms as Record<string, any>)) {
    if (!v || typeof v !== "object") continue;
    const type = String(v.type ?? (v.url ? "http" : "stdio"));
    out.push({ name, transport: type === "stdio" ? "stdio" : "http" });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** `claude mcp get <name>` → its Status line, in placement's words. Anything unreadable is "unknown". */
export function statusFromGet(out: string): McpServerReach["status"] {
  const line = /Status:\s*(.+)/.exec(out.replace(/\x1b\[[0-9;]*m/g, ""))?.[1] ?? "";
  if (/needs auth/i.test(line)) return "needs_auth";
  if (/fail/i.test(line)) return "failed";
  if (/\bconnected\b/i.test(line)) return "connected";
  return "unknown";
}

/**
 * What a profile can use here: every server it carries, each `ok` or not with the reason. null = no
 * answer (no such dir, no claude to ask) — placement then cannot compare and treats it as unknown.
 */
export async function mcpReach(
  dir: string,
  o: { run?: Runner; claudeBin?: string | null; timeoutMs?: number } = {},
): Promise<McpServerReach[] | null> {
  if (!dir || !fs.existsSync(dir) || !o.claudeBin) return null;
  const run = o.run ?? defaultRunner;
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: dir };
  for (const k of ENV_DROP) delete env[k];
  const servers = configuredServers(dir);
  return Promise.all(servers.map(async (s): Promise<McpServerReach> => {
    if (s.transport === "stdio") return { name: s.name, ok: true, status: "configured" };
    // cwd = home: a project-scoped server of the same name somewhere else must not answer for this one.
    const r = await run(o.claudeBin!, ["mcp", "get", s.name], { env, cwd: os.homedir(), timeoutMs: o.timeoutMs ?? 20_000 }).catch(() => null);
    const status = r ? statusFromGet(`${r.stdout}\n${r.stderr}`) : "unknown";
    return { name: s.name, ok: status === "connected", status };
  }));
}

/**
 * The servers a host must also have working to take this workspace's terminals: the ones working on
 * the brain, less Chronos's own and the ones the workspace keeps out of its terminals anyway
 * (`desk.mcp_deny`). null = the brain has no answer yet: nothing to compare against.
 */
export function mcpNeeds(brain: McpServerReach[] | null, deny: string[] = []): string[] | null {
  if (!brain) return null;
  const out = brain.filter((s) => s.ok && !MCP_PLACEMENT_IGNORED.has(s.name) && !deny.includes(s.name)).map((s) => s.name);
  return [...new Set(out)].sort();
}
