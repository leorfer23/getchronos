/**
 * `/api/outbox` — the drafts agents left, for the operator to read, edit and send (src/draft-outbox.ts,
 * LEDGER.md → Executing → Sending).
 *
 *   GET   /outbox              drafts, newest first. ?state=live (default: open, sending, failed) | all |
 *                              a comma list of open,sending,sent,failed,discarded · ?workspace=<id|slug>
 *                              (operator only) · ?limit. → {drafts: [...], sending: {enabled, why}}
 *   PATCH /outbox/:id          {text} — his words instead of the agent's. The hash changes with them.
 *   POST  /outbox/:id/discard  he does not want it sent.
 *   POST  /outbox/:id/send     {target_hash, words?, by?, surface?, how?} — the yes. 409 with the current
 *                              hash when it does not name the draft as it is now. With sending on, it is
 *                              sent now — once — and the response says `sent: true|false` and what happened.
 *   POST  /outbox/gate         {gate, hash, layer} — asked by `mc hook send-gate --exact` from inside the one
 *                              process a send spawns: may this exact call go? Passes once per hook layer,
 *                              only for the approval in flight that process was spawned for.
 *
 * The wall (CLAUDE.md gotcha #4): reading follows the ledger's (ledger-routes.ts ledgerScope) — the
 * operator, and the fleet-wide Robert's read, see every workspace; a workspace token or a project Robert
 * sees only its own workspace's drafts, a foreign id is the same 404 as a missing one, and a draft with no
 * workspace is the operator's alone. Every write is the operator's hand only (operatorHand): no Robert,
 * Lead, session, job or workspace credential edits, discards or sends a draft.
 */
import type express from "express";
import { z } from "zod";
import { callerScope } from "./authz.js";
import { discardDraft, editDraft, gatePass, sendApproved, sendingStatus, settleSentElsewhere, viewOf } from "./draft-outbox.js";
import { ledgerScope, operatorHand } from "./ledger-routes.js";
import { workspaces } from "./store.js";
import { drafts, DRAFT_STATES, LIVE_DRAFT_STATES, type DraftState } from "./store/drafts.js";
import { APPROVAL_HOWS } from "./store/executor.js";
import { validate } from "./validation.js";

const EditSchema = z.object({ text: z.string().min(1).max(20000) });
const SendSchema = z.object({
  target_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  words: z.string().max(4000).nullish(),
  by: z.string().trim().max(40).nullish(),
  surface: z.enum(["desk", "phone", "bar", "voice", "web"]).nullish(),
  how: z.enum(APPROVAL_HOWS).nullish(),
});
const SentElsewhereSchema = z.object({ evidence: z.string().trim().min(3).max(200) });
const GateSchema = z.object({ gate: z.string().max(200), hash: z.string().max(100), layer: z.enum(["flag", "profile"]) });

/** `?state=` → the states to list; null when it names one that does not exist. */
export function parseDraftStates(v: unknown): DraftState[] | undefined | null {
  const raw = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!raw || raw === "live") return [...LIVE_DRAFT_STATES];
  if (raw === "all") return undefined;
  const out = raw.split(",").map((s) => s.trim()) as DraftState[];
  return out.every((s) => (DRAFT_STATES as readonly string[]).includes(s)) ? out : null;
}

export function mountDraftOutboxRoutes(api: express.Router): void {
  api.get("/outbox", (req, res) => {
    const scope = ledgerScope(req, res);
    if (!scope) return;
    const states = parseDraftStates(req.query.state);
    if (states === null) return res.status(400).json({ error: `state: ${DRAFT_STATES.join(", ")} (comma list), live or all` });
    // A workspace's own token is its workspace — whatever it names. Only the operator picks one.
    let ws: string | undefined = scope.operator ? undefined : scope.ws!;
    if (scope.operator && typeof req.query.workspace === "string" && req.query.workspace) {
      const w = workspaces.get(req.query.workspace) ?? workspaces.getBySlug(req.query.workspace);
      if (!w) return res.status(404).json({ error: "workspace not found" });
      ws = w.id;
    }
    const rows = drafts.list({ workspace_id: ws, states, limit: Number(req.query.limit) || 200 });
    // Belt and braces: whatever the query said, a scoped caller leaves with its own workspace's drafts only.
    const seen = new Map<string, string | null>();
    res.json({
      drafts: rows.filter((d) => scope.operator || (d.workspace_id !== null && d.workspace_id === scope.ws)).map((d) => viewOf(d, seen)),
      sending: sendingStatus(ws ?? null),
    });
  });

  // Before /outbox/:id/…: asked by the gate's hook, as the workspace the send process runs for.
  api.post("/outbox/gate", validate(GateSchema), (req, res) => {
    const scope = callerScope(req);
    const b = req.body as z.infer<typeof GateSchema>;
    // Never the operator's or a Robert's token, never a tokenless caller: only the workspace's own token,
    // which the send process carries, together with the approval's secret.
    const ws = scope && !scope.robert && req.get("x-mc-workspace-token") ? scope.ws : null;
    res.json(gatePass(b.gate, b.hash, b.layer, ws));
  });

  api.patch("/outbox/:id", validate(EditSchema), (req, res) => {
    if (!operatorHand(req, res)) return;
    const out = editDraft(String(req.params.id), (req.body as z.infer<typeof EditSchema>).text);
    if (!out.ok) { const { ok: _ok, status, ...body } = out; return res.status(status).json(body); }
    res.json(out);
  });

  api.post("/outbox/:id/discard", (req, res) => {
    if (!operatorHand(req, res)) return;
    const out = discardDraft(String(req.params.id));
    if (!out.ok) { const { ok: _ok, status, ...body } = out; return res.status(status).json(body); }
    res.json(out);
  });

  // The one write that is not his hand: the workspace's own Slack triage closing a draft he already
  // sent himself. It sends nothing and reaches only its own workspace's waiting Slack drafts.
  api.post("/outbox/:id/sent-elsewhere", validate(SentElsewhereSchema), (req, res) => {
    // The workspace's own token (never a Robert's), else his hand.
    const scope = callerScope(req);
    const ws = scope && !scope.robert && req.get("x-mc-workspace-token") ? scope.ws : null;
    if (!ws && !operatorHand(req, res)) return;
    const out = settleSentElsewhere(String(req.params.id), ws, (req.body as z.infer<typeof SentElsewhereSchema>).evidence);
    if (!out.ok) { const { ok: _ok, status, ...body } = out; return res.status(status).json(body); }
    res.json(out);
  });

  api.post("/outbox/:id/send", validate(SendSchema), async (req, res) => {
    if (!operatorHand(req, res)) return;
    const b = req.body as z.infer<typeof SendSchema>;
    try {
      const out = await sendApproved(String(req.params.id), b.target_hash, { words: b.words ?? null, by: b.by ?? "operator", surface: b.surface ?? null, how: b.how ?? null });
      if (!out.ok) { const { ok: _ok, status, ...body } = out; return res.status(status).json(body); }
      res.json(out);
    } catch (e: any) {
      console.warn("[outbox]", e?.message ?? e);
      // Not "nothing was sent": the error may have come after the call went out. The log and the draft say.
      res.status(500).json({ error: `the send hit an error (${String(e?.message ?? e).slice(0, 200)}) — check the draft's state and \`mc executor log\` before sending it again`, code: "error" });
    }
  });
}
