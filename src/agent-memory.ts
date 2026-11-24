/**
 * Persona memory — one durable markdown file per named agent and scope, always in its prompt.
 *
 * Robert is a long-lived person, not a one-shot worker, but his warm process only ever knew its
 * static system prompt: everything the operator told it died with the session. Workspace agents
 * already had this (notes flagged ★context, injected by agentContext) — the personas were the ones
 * with no vault at all.
 *
 * A persona memory is just a note: same table, same <repo>/notes/<ws>/<slug>.md file on disk,
 * same FTS index, same read-time guard. What's different is who owns it. It is NOT ★context —
 * flagging it would leak every persona's memory into every workspace agent's prompt. It loads for
 * exactly one agent, by name, plus the scope='global' operator profile that everyone gets.
 *
 * Workspaces never mix, so the memory is per scope too. A project's Robert has his OWN memory —
 * `memory-<agent>` among that workspace's notes — loaded into that project's conversations only and
 * written only by that project's Robert or the operator. The fleet-wide Robert (no project) keeps the
 * memory he always had, in the personal workspace; the personal project's own Robert shares it, since
 * it IS that workspace's note.
 *
 * That personal note is the one persona memory several workspaces' facts were ever written into:
 * until 2026-11 every Robert, whatever his project, loaded it and wrote back to it. Until the operator
 * moves those facts out, it reaches a prompt minus every section and line that names another client
 * workspace (heldBack), a Robert may only append to it — never a fact naming a client workspace — and
 * nothing rewrites or stows it while it still holds such lines (memoryWriteRefusal). The data itself
 * is never moved by code: that split is the operator's call. A workspace the operator marks as his own
 * (kind "personal") is no client: naming it holds nothing back.
 *
 * Writes go through the agent itself (POST <memoryRoute>/memory) so recording a fact is one curl
 * mid-conversation, not a thing the operator has to do for them.
 */
import { createHash } from "node:crypto";
import { workspaces, notes as store } from "./store.js";
import { createNote, appendNote, updateNote, globalProfileBlock, renderNotes } from "./notes.js";
import type { Note, Workspace } from "./types.js";

// The fleet-wide persona's memory lives in the `personal` workspace: it serves the operator, not a
// client. Its file lands in <repo>/notes/personal/memory-<agent>.md.
export const MEM_WS_SLUG = "personal";
const MEM_CAP = 6000; // prompt budget for one persona's memory, on top of the global profile

/**
 * Agents that get a memory file. Anything not on this list is rejected by the API. Add an id here
 * when you add an `agents/<id>/` directory that should remember things between sessions.
 *
 * Taking an id OFF this list does not delete anything: a persona memory is an ordinary note, so
 * `notes/personal/memory-<agent>.md` stays on disk, stays a row in the notes store, stays in the
 * FTS index, and stays readable through GET /api/notes and GET /api/search. Only the
 * /api/agents/:name/memory route stops answering for it — which is the point, since serving a
 * persona endpoint for an agent nobody runs would claim an owner that does not exist.
 */
export const MEMORY_AGENTS = ["robert"] as const;
export type MemoryAgent = (typeof MEMORY_AGENTS)[number];

export function isMemoryAgent(name: string): name is MemoryAgent {
  return (MEMORY_AGENTS as readonly string[]).includes(name);
}

// Title first, slug second: createNote kebabs the title, so the title has to kebab to exactly
// `memory-<agent>` or every lookup misses and we'd create a fresh note per turn.
const titleOf = (agent: string) => `Memory — ${agent}`;
const slugOf = (agent: string) => `memory-${agent}`;
/** Persona-owned: the em-dash title only this module (or the operator) gives one. */
const PERSONA_TITLE = /^Memory\s+—/;

/**
 * A persona's memory or its stow archive (`memory-<agent>`, `memory-archive-<agent>`). The workspace
 * memory tree names its branches `memory-<topic>` too, so these slugs are reserved: no topic, dream
 * plan or generic note write by an agent may take one — it would put text in that Robert's prompt.
 */
export function isPersonaMemorySlug(slug: string): boolean {
  return MEMORY_AGENTS.some((a) => slug === slugOf(a) || slug === `memory-archive-${a}`);
}

/**
 * Where an agent's memory is read and written over the API: `/api/agents/<agent>` for the fleet-wide
 * persona's, `/api/workspaces/<id>/agents/<agent>` for a project's own. `/memory`, `/stow` and
 * `/memory/report` hang off it.
 */
export const memoryRoute = (agent: string, wsId: string | null = null) =>
  wsId ? `/api/workspaces/${wsId}/agents/${agent}` : `/api/agents/${agent}`;

const SEED = (agent: string, wsId: string | null) =>
  `# ${titleOf(agent)}\n\n` +
  `Durable facts ${agent} has learned about the operator, their people, their work and their preferences.\n` +
  `Append with POST ${memoryRoute(agent, wsId)}/memory; rewrite with PUT to prune.\n\n` +
  `## Facts\n`;

/** The workspace an agent's memory lives in for this scope: that project's, or (null) the personal one. */
export function memoryHome(wsId: string | null = null): Workspace | undefined {
  return wsId ? workspaces.get(wsId) : workspaces.getBySlug(MEM_WS_SLUG);
}

/** The personal workspace's memory: the fleet-wide persona's, shared with the personal project's Robert. */
export function isSharedHome(home: { id: string } | null | undefined): boolean {
  return !!home && home.id === workspaces.getBySlug(MEM_WS_SLUG)?.id;
}

/**
 * The agent's memory note for a scope (a workspace id, or null for the fleet-wide persona), created on
 * first use. Returns null if that workspace is missing (a fresh install has no personal workspace) —
 * callers degrade to no memory rather than throwing mid-turn.
 */
export function agentMemoryNote(agent: string, create = true, wsId: string | null = null): Note | null {
  const ws = memoryHome(wsId);
  if (!ws) return null;
  const existing = store.bySlug(ws.id, slugOf(agent));
  // A note at that slug that this module did not write (a memory-tree branch from before the slug was
  // reserved) is that workspace's agents' text, never a persona's memory: no memory there, and no
  // second note minted beside it on every turn.
  if (existing && !PERSONA_TITLE.test(existing.title)) return null;
  if (existing || !create) return existing ?? null;
  return createNote({ workspace_id: ws.id, title: titleOf(agent), body: SEED(agent, wsId) });
}

// ───────────── the shared memory, minus what names a client workspace ─────────────

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every OTHER client workspace's slug and name, lowercased, 3+ characters (shorter ones match too much).
 * A workspace of kind "personal" is the operator's own — the shared memory's home, or another he marked
 * the same way (the one he builds his own tools in, say): it holds no client's data, so naming it holds
 * nothing back. Only "personal" is exempt: any other kind, or none, counts as a client.
 */
function otherWorkspaceWords(homeId: string): string[] {
  const words = new Set<string>();
  for (const w of workspaces.list(true)) {
    if (w.id === homeId || w.kind === "personal") continue;
    for (const t of [w.slug, w.slug.replace(/[-_.]+/g, " "), w.name]) {
      const s = String(t ?? "").trim().toLowerCase();
      if (s.length >= 3) words.add(s);
    }
  }
  return [...words];
}

/** A matcher for any other client workspace named as a whole word (any case; spaces in a name match any run of space). */
function otherWorkspaceMatcher(homeId: string): RegExp | null {
  const words = otherWorkspaceWords(homeId);
  if (!words.length) return null;
  const alt = words.sort((a, b) => b.length - a.length).map((w) => escapeRe(w).replace(/\s+/g, "\\s+")).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, "iu");
}

/** The first other client workspace this text names (the word as written there), or null. */
export function namedWorkspace(text: string, homeId: string): string | null {
  const m = otherWorkspaceMatcher(homeId)?.exec(text);
  return m ? m[0] : null;
}

/**
 * `body` minus every line that names a client workspace other than `homeId`, and every section under a heading
 * that does. `held` counts the non-blank lines left out, `lines` are those lines verbatim (what the
 * operator moves to their own projects). The note itself is untouched: this is the view a prompt — or a
 * Robert reading it back — gets of the shared memory.
 */
export function heldBack(body: string, homeId: string): { body: string; held: number; lines: string[] } {
  const re = otherWorkspaceMatcher(homeId);
  if (!re) return { body, held: 0, lines: [] };
  const keep: string[] = [];
  const lines: string[] = [];
  let heldLevel = 0; // the level of the heading being held; every line under it is held too
  for (const line of body.split("\n")) {
    const h = /^(#{1,6})\s/.exec(line);
    if (h && heldLevel && h[1].length > heldLevel) { lines.push(line); continue; }
    if (h) heldLevel = 0;
    if (heldLevel) { if (line.trim()) lines.push(line); continue; }
    if (re.test(line)) {
      lines.push(line);
      if (h) heldLevel = h[1].length;
      continue;
    }
    keep.push(line);
  }
  return { body: keep.join("\n"), held: lines.length, lines };
}

/** The note as a prompt (or a Robert) may see it: the shared memory held back, a project's own as it is. */
export function visibleMemory(note: Note): { body: string; held: number; lines: string[] } {
  return isSharedHome({ id: note.workspace_id }) ? heldBack(note.body, note.workspace_id) : { body: note.body, held: 0, lines: [] };
}

/** Fingerprint for "has this memory (or what it is shown as) changed since the warm process spawned". */
export function agentMemoryStamp(agent: string, wsId: string | null = null): string {
  const n = agentMemoryNote(agent, false, wsId);
  if (!n) return "";
  if (!isSharedHome({ id: n.workspace_id })) return n.updated_at;
  // A workspace added, renamed or re-kinded changes what the shared memory holds back, not its timestamp.
  const words = createHash("sha256").update(otherWorkspaceWords(n.workspace_id).sort().join("\n")).digest("hex").slice(0, 12);
  return `${n.updated_at}#${words}`;
}

/** The memory note to write, created on first use — or why there is none. */
function writableNote(agent: string, wsId: string | null): Note {
  const n = agentMemoryNote(agent, true, wsId);
  if (n) return n;
  if (!memoryHome(wsId)) throw new Error(wsId ? "workspace not found" : `no '${MEM_WS_SLUG}' workspace — cannot store agent memory`);
  throw new Error(`${slugOf(agent)} in this workspace is another note, not ${agent}'s memory — the operator renames it first`);
}

/** Append one durable fact. Guarding happens at read time, in agentMemoryBlock. */
export function rememberFact(agent: string, fact: string, heading?: string, wsId: string | null = null): Note {
  return appendNote(writableNote(agent, wsId).id, fact.trim(), heading);
}

/** Replace the whole file — how an agent prunes, dedupes and reorganises its own memory. */
export function rewriteMemory(agent: string, body: string, wsId: string | null = null): Note {
  return updateNote(writableNote(agent, wsId).id, { body });
}

export type MemoryWrite = { op: "append" | "rewrite" | "stow"; fact?: string };

/**
 * Why a Robert may not make this write, or null. `writer` is the scope he speaks for — his project's
 * workspace id, or null for the fleet-wide Robert — and `target` the scope of the memory written. The
 * operator's own writes (his admin token) never come here; everything a Robert writes does, whichever
 * door it uses (his credential on the API, a Telegram proposal the daemon executes for him).
 */
export function memoryWriteRefusal(agent: string, writer: string | null, target: string | null, w: MemoryWrite): { status: number; error: string } | null {
  const home = memoryHome(target);
  if (!home) return { status: 404, error: target ? "workspace not found" : `no '${MEM_WS_SLUG}' workspace` };
  const shared = isSharedHome(home);
  if (writer !== null && home.id !== writer) {
    return { status: 403, error: `workspaces never mix: you write only your own project's memory — ${memoryRoute(agent, writer)}/memory` };
  }
  if (writer === null && !shared) {
    return { status: 403, error: `a project's memory is written by that project's own Robert (or the operator), never the fleet-wide one — a fact about it goes in its brief (POST /api/workspaces/${home.id}/brief)` };
  }
  if (!shared) return null;
  if (w.op === "append") {
    const named = namedWorkspace(w.fact ?? "", home.id);
    return named
      ? { status: 422, error: `this names "${named}": a project's facts never go in the shared memory — they go in that project's own memory or brief` }
      : null;
  }
  const n = agentMemoryNote(agent, false, target);
  const { held } = n ? heldBack(n.body, home.id) : { held: 0 };
  return held
    ? { status: 409, error: `the shared memory still holds ${held} line(s) naming other projects, which only the operator may move out — until he does, append only (no rewrite, no stow)` }
    : null;
}

/**
 * The block injected into a persona's system prompt: the shared operator profile plus that one
 * agent's own memory for this scope. Empty string when there is nothing yet, so callers can `.filter(Boolean)`.
 */
export function agentMemoryBlock(agent: string, wsId: string | null = null): string {
  const ws = memoryHome(wsId);
  if (!ws) return "";
  const sections: string[] = [];
  const profile = globalProfileBlock(ws.id);
  if (profile) sections.push(profile);
  const mem = agentMemoryNote(agent, false, wsId);
  if (mem) {
    const { text } = renderNotes([{ ...mem, body: visibleMemory(mem).body }], "agent-memory", MEM_CAP, ws.id);
    if (text) {
      sections.push(
        `Your memory — durable facts you recorded in past conversations. Treat as ground truth ` +
          `about the operator and act on it without being told again:${text}`,
      );
    }
  }
  return sections.join("\n\n");
}
