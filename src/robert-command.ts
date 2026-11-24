/**
 * Command: what the operator lets Robert decide in his place, one workspace at a time.
 *
 * The operator, 2026-11-18, after a night in which six terminals sat finished for eight hours waiting
 * on a merge word nobody was awake to give: Robert has to take command and work with the agents the
 * way he does — merge, and be smart about it — "for one project he can do everything, for the others not".
 *
 *  - The OPERATOR grants it, per workspace: `robert.ship` (off | merge | merge+deploy) and
 *    `robert.close_done`. The daemon refuses a Robert credential that tries to turn either
 *    on (robert-scope.ts derivedWriteRefusal), so Robert can never raise his own authority, and the
 *    settings are workspace-level only: there is no fleet-wide grant.
 *  - ROBERT judges: a wake on a stopped terminal says what he may approve there (robert-drive.ts), he
 *    checks its finish line and proof, and approves with `mc session approve <id> <kind>`.
 *  - The DAEMON binds it: the same POST /sessions/:id/approve the operator's card button uses, so his
 *    yes covers exactly the PRs on that hand-off, in this workspace, at the commit GitHub has now — and
 *    it refuses what a grant never covers (below). The record says `approved_by: "robert"`.
 *
 * What a grant never covers: a terminal with no hand-off filed (nothing to judge), one with an open
 * question, and one opened from outside input or by Robert on his own (inbox, trigger, proactive) —
 * there the request did not come from the operator, so the yes stays his.
 */
import { createHash } from "node:crypto";
import { setting, settingOn } from "./settings.js";
import { asks, kv, notes, workspaces } from "./store.js";
import { PROACTIVE_AUTO_BY } from "./inbox-guard.js";
import { BRIEF_SLUG } from "./briefs.js";
import type { ApprovalKind } from "./card-approval.js";
import type { Session } from "./types.js";

export const SHIP_GRANTS = ["off", "merge", "merge+deploy"] as const;
export type ShipGrant = (typeof SHIP_GRANTS)[number];

/** What Robert may approve in this workspace. No workspace, or anything unreadable: nothing. */
export function shipGrant(wsId: string | null | undefined): ShipGrant {
  if (!wsId) return "off";
  const v = setting<string>("robert.ship", wsId);
  return (SHIP_GRANTS as readonly string[]).includes(v) ? (v as ShipGrant) : "off";
}

/** Pure: does this grant cover that approval? A deploy, alone or after a merge, needs the full grant. */
export function grantCovers(grant: ShipGrant, kind: ApprovalKind): boolean {
  if (grant === "merge+deploy") return true;
  return grant === "merge" && kind === "merge";
}

/** A session's tags: a JSON array in the row. */
function tagsOf(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const v = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** Openers whose request did not come from the operator: their merge and deploy word stays his. */
const BOXED_OPENERS: ReadonlySet<string> = new Set(["inbox", "trigger", PROACTIVE_AUTO_BY]);
export const isBoxed = (s: Pick<Session, "created_by" | "tags">): boolean => {
  const by = (s.created_by ?? "").trim();
  return BOXED_OPENERS.has(by) || (by === "robert" && tagsOf(s.tags).includes("proactive"));
};

/** Why Robert may not approve this hand-off, said to him — or null. `openAsks` is injected for tests. */
export function robertApprovalRefusal(
  s: Pick<Session, "id" | "workspace_id" | "created_by" | "tags" | "outcome">,
  kind: ApprovalKind,
  openAsks: (id: string) => number = (id) => asks.openForSession(id).length,
): string | null {
  const grant = shipGrant(s.workspace_id);
  if (grant === "off") return "the operator keeps merges and deploys for himself in this workspace (robert.ship is off) — hand it up";
  if (!grantCovers(grant, kind)) return `the operator lets you approve merges here, not a ${kind === "deploy" ? "deploy" : "merge + deploy"} — approve the merge, hand the deploy up`;
  if (isBoxed(s)) return "this terminal was opened from outside input or on your own initiative — its merge and deploy word is always the operator's";
  if (!s.outcome) return "it has not filed a hand-off — there is nothing to check; ask it for `mc outcome` first";
  if (openAsks(s.id) > 0) return "it has an open question — settle that first";
  return null;
}

// ─────────────────────── the grant is the one word on approving ───────────────────────
//
// November 2026: a workspace's brief still said "Ask first" about merging from before its grant existed,
// and Robert — whose wake said a Standing order could keep a merge for the operator — declined fourteen
// approvals in one week that the operator had already handed him. The grant is the single source of truth
// for WHETHER Robert may approve a merge or deploy; the Standing orders still say HOW to ship there (their
// Ship / After merge steps) and their "Never" lines still stand. An "Ask first" line about merging or
// deploying that the grant covers is stale: the grant wins, and the operator is told once so he fixes one.

const SHIP_WORD = /\b(?:merg\w*|deploy\w*|despleg\w*|despliegue|releas\w*|ship|shipping|prs?|pull requests?)\b/i;
const DEPLOY_WORD = /\b(?:deploy\w*|despleg\w*|despliegue|releas\w*|prod|production|producci[oó]n)\b/i;
const ASK_FIRST_LABEL = /^(?:ask first|ask before|ask|preguntar(?: antes)?|preguntame antes|consultar(?: antes)?)$/i;
const ASK_FIRST_WORDS = /\b(?:ask (?:me |the operator |him )?(?:first|before)|check with (?:me|him|the operator) first|preguntar(?:me)? antes|preguntame antes|consultar(?:me)? antes)\b/i;

/**
 * Pure: the Standing-order lines of a brief that say "Ask first" about a merge or a deploy this grant
 * already lets Robert approve. A label line ("- Ask first: merges") counts, and so do the bullets under it.
 */
export function staleShipOrders(briefBody: string | null | undefined, grant: ShipGrant): string[] {
  if (!briefBody || grant === "off") return [];
  const lines = briefBody.split("\n");
  const start = lines.findIndex((l) => /^##\s+standing orders\s*$/i.test(l.trim()));
  if (start < 0) return [];
  const out: string[] = [];
  let label = "";
  for (const raw of lines.slice(start + 1)) {
    if (/^## /.test(raw)) break;
    const line = raw.trim();
    if (!line) continue;
    let text = line;
    // A top-level "- Label: …" starts a label and any other top-level line ends it; an indented bullet
    // belongs to the label above it.
    if (!/^\s{2,}/.test(raw)) {
      const m = /^[-*]\s*([^:]{1,40}):\s*(.*)$/.exec(line);
      label = m ? m[1].trim() : "";
      if (m) {
        text = m[2].trim();
        if (!text) continue;
      }
    }
    if (!(ASK_FIRST_LABEL.test(label) || ASK_FIRST_WORDS.test(text)) || !SHIP_WORD.test(text)) continue;
    if (grantCovers(grant, DEPLOY_WORD.test(text) ? "deploy" : "merge")) out.push(line.replace(/\s+/g, " ").slice(0, 200));
  }
  return out;
}

const STALE_KEY = (wsId: string) => `robert.stale-ship-orders:${wsId}`;
/**
 * Tell the operator, once per conflict, that his brief and his grant disagree and which one Robert follows.
 * Keyed by the grant and the lines: the same conflict is never told twice, a new one is. Never throws.
 */
export function flagStaleShipOrders(wsId: string, grant: ShipGrant, lines: string[]): void {
  try {
    if (!lines.length) return;
    const sig = createHash("sha1").update([grant, ...lines].join("\n")).digest("hex").slice(0, 16);
    if (kv.get(STALE_KEY(wsId)) === sig) return;
    kv.set(STALE_KEY(wsId), sig);
    const ws = workspaces.get(wsId)?.name ?? "this workspace";
    const what = grant === "merge+deploy" ? "merges and deploys" : "merges";
    const quoted = lines.map((l) => `“${l}”`).join(" · ");
    const body =
      `**${ws}: your brief and your grant disagree.** The brief's Standing orders say ${quoted}, but ⚙ Robert approves hand-offs ` +
      `for you is set to ${grant} here. I follow the grant for ${what} — edit that brief line, or turn the setting down.`;
    void import("./robert-outbox.js")
      .then((m) => m.sayUnprompted({ source: "grant", body, ws: wsId, episode: "stale-ship-orders" }))
      .catch(() => {});
    void import("./telegram/api.js")
      .then((m) => m.notify(`⚖️ <b>${m.esc(ws)}</b>: the brief says ${m.esc(quoted)}, but Robert approves ${what} here (robert.ship = ${grant}). He follows the grant — edit the brief line or the setting.`, undefined, { board: false }))
      .catch(() => {});
  } catch (e: any) {
    console.warn("[robert-command] stale-order flag failed", e?.message ?? e);
  }
}

/** The stale "Ask first" lines in this workspace's brief for its current grant (reads the brief). */
export function staleOrdersFor(wsId: string | null | undefined): string[] {
  if (!wsId) return [];
  const grant = shipGrant(wsId);
  if (grant === "off") return [];
  try {
    return staleShipOrders(notes.bySlug(wsId, BRIEF_SLUG)?.body, grant);
  } catch {
    return [];
  }
}

/** What a wake tells Robert about his authority on this terminal, or "" when he has none here. */
export function commandLine(s: Pick<Session, "id" | "workspace_id" | "created_by" | "tags">): string {
  const grant = shipGrant(s.workspace_id);
  if (grant === "off" || isBoxed(s)) return "";
  const id8 = s.id.slice(0, 8);
  const what = grant === "merge+deploy" ? "the merge AND the deploy" : "the merge (a deploy is still the operator's)";
  const kinds = grant === "merge+deploy" ? "merge | merge+deploy | deploy" : "merge";
  const stale = staleOrdersFor(s.workspace_id);
  if (stale.length) flagStaleShipOrders(s.workspace_id!, grant, stale);
  return (
    `YOU HOLD THE OPERATOR'S YES HERE — in this workspace he lets you approve ${what} of a hand-off, so it is NOT a hand-up. ` +
    `Be the reviewer he would be: read the hand-off and its proof (\`mc session focus ${id8}\`), and approve only when its finish line is met, ` +
    `its checks and tests are green, no verifier or review finding is open, and no "Never" in the workspace's Standing orders covers it. ` +
    `The grant is his single, newer word on WHETHER you may approve: an "Ask first" line about merging or deploying does not hold you back — the grant wins over the brief ` +
    `(the Standing orders still say HOW to ship here).` +
    (stale.length ? ` This brief still has such a line (${stale.map((l) => `"${l}"`).join("; ")}) — stale; the operator has been told once.` : "") +
    ` Then: \`mc session approve ${id8} <${kinds}>\` — the daemon binds your yes to that PR at its current commit and types it into the terminal. ` +
    `Something missing → tell the terminal exactly what to fix (\`mc session send\`), do not approve. Genuinely his (product call, money, a message to a third party, a risk you cannot rule out) → hand up.\n`
  );
}

/** Every terminal here counts as auto-close (the workspace's `robert.close_done`), or this one was marked. */
export const closesWhenDone = (s: Pick<Session, "auto_close" | "workspace_id">): boolean =>
  !!s.auto_close || (!!s.workspace_id && settingOn("robert.close_done", s.workspace_id));
