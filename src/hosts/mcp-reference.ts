/**
 * The brain's own MCP answer per profile (src/mcp-reach.ts) — the reference placement holds every host
 * to: a workspace's new terminal goes to a host only if that host has working every server the brain
 * has working for the workspace, unless no computer with the full set has room (placement.ts step 4).
 *
 * Placement is synchronous, so this is a cache: a read returns what is known and, when that is older
 * than BRAIN_MCP_TTL_MS or missing, starts one refresh in the background. Until the first answer lands
 * there is nothing to compare against, and placement places as it did before this check.
 */
import { which } from "../hostd/inventory.js";
import { mcpNeeds, mcpReach, type McpServerReach } from "../mcp-reach.js";
import { defineSetting, setting } from "../settings.js";

defineSetting({
  key: "placement.same_tools", group: "Workspace", level: "both", type: "bool", env: "CHRONOS_PLACEMENT_SAME_TOOLS",
  label: "Hosts need the brain's tools",
  help: "A new terminal here goes to another computer only if every MCP server working on the brain for this workspace (Jira, Slack, BigQuery…) also works there; otherwise it opens on the brain. Off: placed on headroom alone.",
  default: () => process.env.CHRONOS_PLACEMENT_SAME_TOOLS !== "0",
});

export const BRAIN_MCP_TTL_MS = 15 * 60_000;

type Entry = { at: number; servers: McpServerReach[] | null };
const cache = new Map<string, Entry>();
const pending = new Map<string, Promise<void>>();

type Probe = (dir: string) => Promise<McpServerReach[] | null>;
const realProbe: Probe = (dir) => mcpReach(dir, { claudeBin: which("claude") });
// Tests never ask a real profile: the probe answers nothing until a test sets one.
let probe: Probe | null = process.env.CHRONOS_TEST ? null : realProbe;

/** Start one refresh for this dir unless one is already running. Resolves when it lands. */
export function refreshBrainMcp(dir: string): Promise<void> {
  const running = pending.get(dir);
  if (running) return running;
  if (!probe) return Promise.resolve();
  const p = probe(dir)
    .then((servers) => { cache.set(dir, { at: Date.now(), servers }); })
    .catch((e) => { console.warn(`[placement] MCP check of ${dir} failed: ${String(e?.message ?? e)}`); cache.set(dir, { at: Date.now(), servers: null }); })
    .finally(() => { pending.delete(dir); });
  pending.set(dir, p);
  return p;
}

/** What the brain's profile at `dir` can use, as last known (null = not known yet). Refreshes when stale. */
export function brainMcp(dir: string, now = Date.now()): McpServerReach[] | null {
  const c = cache.get(dir);
  if (!c || now - c.at > BRAIN_MCP_TTL_MS) void refreshBrainMcp(dir);
  return c?.servers ?? null;
}

/**
 * The servers a host must also have working to take a terminal of this workspace: the brain's working
 * ones less Chronos's own and the ones kept out of its terminals. null = no check (switched off, or the
 * brain has no answer yet).
 */
export function workspaceMcpNeeds(wsId: string | null | undefined, dir: string | null | undefined, deny: string[], now = Date.now()): string[] | null {
  if (!dir || !setting<boolean>("placement.same_tools", wsId ?? null)) return null;
  return mcpNeeds(brainMcp(dir, now), deny);
}

/** Tests: answer with this instead of asking claude (null = no answers), and forget what is cached. */
export function setBrainMcpProbe(fn: Probe | null): void {
  probe = fn;
  cache.clear();
  pending.clear();
}
