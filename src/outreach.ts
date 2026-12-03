/**
 * The operator's one exception to DRAFT EVERYWHERE, per workspace: a named Lead may send outreach as him
 * (messages, posts) within rules he writes himself. Two workspace-only settings, both empty by default,
 * so nothing is open until he opens it; a Robert credential may close it but never open it
 * (robert-scope.ts derivedWriteRefusal). The rules are the operator's text, kept in the setting and
 * not in a file, so no agent can widen its own exception by editing something it can write.
 */
import { agentBlock } from "./agent-defs.js";
import { defineSetting, setting } from "./settings.js";
import type { Session } from "./types.js";

defineSetting({
  key: "outreach.agent", group: "Safety", level: "ws", type: "string",
  label: "Outreach: the one Lead that sends",
  help: "The agent name of the one Lead here that may send outreach as you (messages, posts), within the rules below. Empty: none, every terminal drafts.",
  default: () => "",
});
defineSetting({
  key: "outreach.rules", group: "Safety", level: "ws", type: "string",
  label: "Outreach: what it may send",
  help: "Your rules for that Lead, word for word (up to 500 characters): which accounts and channels, caps, the check it runs before each send. Empty: nothing is open.",
  default: () => "",
});

/**
 * The block for the one Lead the operator named in this workspace, or "" for every other terminal: its
 * workers, other Leads, other workspaces, and any workspace where either setting is empty. Never throws
 * into a spawn, like leadWorkerBlock.
 */
export function outreachBlock(row: Pick<Session, "role" | "agent_name">, workspaceId: string | null | undefined): string {
  if (!workspaceId || row.role !== "lead" || !row.agent_name) return "";
  try {
    const agent = String(setting<string>("outreach.agent", workspaceId) ?? "").trim();
    const rules = String(setting<string>("outreach.rules", workspaceId) ?? "").trim();
    if (!agent || !rules || agent !== row.agent_name) return "";
    return agentBlock("outreach", { rules });
  } catch (e) {
    console.error("[outreach] block", e);
    return "";
  }
}
