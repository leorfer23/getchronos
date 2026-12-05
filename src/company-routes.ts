/**
 * The company engine over HTTP (COMPANY.md → API), all under `/api/company/:ws` (`:ws` = id or slug).
 *
 * Every route resolves the actor first (src/company/actor.ts — from the credential, never the body),
 * then the workspace: another workspace's company is the same 404 as one that does not exist
 * (CLAUDE.md gotcha #4). Writes are zod-validated after that, so a caller that may not be here learns
 * nothing about what a valid body looks like. Every answer `mc` prints carries server-rendered `lines`
 * (src/company/lines.ts — one renderer).
 *
 * `/spend` and `/digest` read src/company/spend.ts and digest.ts; the budget gates themselves sit on
 * the session routes in api.ts. Not here yet (COMPANY.md → Rollout): delivery to Leads (PR 2), the
 * Desk panel (PR 4).
 */
import type express from "express";
import { z } from "zod";
import { bus } from "./bus.js";
import { validate } from "./validation.js";
import {
  ITEM_CAPS,
  ITEM_STATUSES,
  LOG_KINDS,
  OBJECTIVE_STATUSES,
  OPEN_STATUSES,
  PROPOSAL_KINDS,
  PROPOSAL_STATUSES,
  SEAT_NAME_RE,
  SEAT_STATUSES,
  companyAgents,
  companyItems,
  companyLog,
  companyObjectives,
  companyProposals,
  type ItemStatus,
  type LogKind,
  type ProposalStatus,
} from "./store.js";
import type { Workspace } from "./types.js";
import { companyActor, liveLeadOf, workspaceFor, writeRefusal, type CompanyActor } from "./company/actor.js";
import { VERBS, createItem, moveItem, type Verb } from "./company/items.js";
import { createProposal, recordReading, settleProposal, writeLog } from "./company/ops.js";
import { spendLine, spendReport } from "./company/spend.js";
import { buildDigest } from "./company/digest.js";
import { startCompanyApply } from "./company/apply.js";
import { itemDetailLines, itemLine, kpiLines, logLine, objectiveLine, proposalLine, seatLine, summaryLines } from "./company/lines.js";

type Ctx = { actor: CompanyActor; ws: Workspace };
const ctx = (res: express.Response): Ctx => res.locals.company as Ctx;

/** Actor, then workspace (404), then — for writes — may this actor write at all. */
function who(write: boolean): express.RequestHandler {
  return (req, res, next) => {
    const r = companyActor(req);
    if (!r.ok) { res.status(r.status).json({ error: r.error }); return; }
    const ws = workspaceFor(r.actor, String(req.params.ws));
    if (!ws) { res.status(404).json({ error: "not found" }); return; }
    if (write) {
      const why = writeRefusal(r.actor);
      if (why) { res.status(403).json({ error: why }); return; }
    }
    res.locals.company = { actor: r.actor, ws } satisfies Ctx;
    next();
  };
}
const execOnly = (res: express.Response): boolean => {
  const a = ctx(res).actor;
  if (a.actor === "operator" || a.actor === "robert") return true;
  res.status(403).json({ error: "only the operator or robert changes seats and objectives — propose it: mc propose" });
  return false;
};

const url = z.string().max(500).regex(/^https?:\/\/\S+$/i, "an http(s) URL");
const seatName = z.string().regex(SEAT_NAME_RE, "a seat name ([a-z][a-z0-9_-]{0,31})");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const line = (max: number) => z.string().trim().min(1).max(max).refine((s) => !/[\r\n]/.test(s), "one line");

const AgentSchema = z.object({
  name: seatName.refine((s) => s !== "robert" && s !== "operator", "robert and operator are reserved"),
  title: z.string().max(80).optional(),
  charter: z.string().max(2000).optional(),
  reports_to: z.string().max(32).optional(),
  may_request: z.array(z.string().max(32)).max(50).optional(),
  budget_month_usd: z.number().min(0).nullable().optional(),
  status: z.enum(SEAT_STATUSES).optional(),
});
const AgentPatchSchema = AgentSchema.omit({ name: true });
const ObjectiveSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  title: z.string().trim().min(1).max(120),
  metric: z.string().max(120).optional(),
  unit: z.string().max(16).optional(),
  direction: z.enum(["up", "down"]).optional(),
  baseline: z.number().finite().optional(),
  target: z.number().finite(),
  period_start: date,
  period_end: date,
  owner: z.string().min(1).max(41),
  status: z.enum(OBJECTIVE_STATUSES).optional(),
});
const ObjectivePatchSchema = ObjectiveSchema.omit({ slug: true }).partial();
const ReadingSchema = z.object({ value: z.number().finite(), source: z.string().max(500).optional(), note: z.string().max(300).optional() });
const ItemSchema = z.object({
  to: z.string().min(1).max(41),
  title: z.string().trim().min(1).max(ITEM_CAPS.title),
  body: z.string().max(ITEM_CAPS.body).optional(),
  objective: z.string().max(48).optional(),
  key: z.string().max(ITEM_CAPS.dedupe).optional(),
  due: date.optional(),
  ask: line(ITEM_CAPS.ask).optional(),
  options: z.array(z.string().trim().min(1).max(ITEM_CAPS.option)).max(ITEM_CAPS.optionsMax).optional(),
  recommended: z.string().max(ITEM_CAPS.option).optional(),
  close_on_answer: z.boolean().optional(),
});
const MoveSchema = z.object({
  text: z.string().max(ITEM_CAPS.result).optional(),
  to: z.string().max(41).optional(),
  evidence: z.array(url).max(5).optional(),
  option: z.string().max(ITEM_CAPS.option).optional(),
});
const strs = (n: number, max: number) => z.array(z.string().trim().min(1).max(max)).max(n);
const LogSchema = z.object({
  kind: z.enum(["handoff", "decision", "learning"]),
  summary: z.string().trim().min(1).max(600),
  next: strs(10, 240).optional(),
  blocked: strs(10, 240).optional(),
  decisions: strs(10, 600).optional(),
  learned: strs(10, 600).optional(),
  kpis: z.record(z.string().max(48), z.number().finite()).refine((o) => Object.keys(o).length <= 10, "at most 10 KPIs").optional(),
  refs: z.array(url).max(10).optional(),
  objective: z.string().max(48).optional(),
});
const ProposalSchema = z.object({
  kind: z.enum(PROPOSAL_KINDS),
  title: z.string().trim().min(1).max(200),
  summary: line(140),
  recommended: z.enum(["approve", "reject"]).optional(),
  why: z.string().max(2000).optional(),
  change: z.unknown().optional(),
  evidence: z.array(url).max(5).optional(),
  objective: z.string().max(48).optional(),
});
const DecideSchema = z.object({ decision: z.enum(["approve", "reject"]), note: z.string().max(500).optional() });
const WithdrawSchema = z.object({ note: z.string().max(500).optional() });

const limitOf = (v: unknown) => Math.min(200, Math.max(1, Number(v) || 50));
const beforeOf = (v: unknown) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
const send = (res: express.Response, out: { ok: boolean; status?: number; error?: string; [k: string]: unknown }, okStatus = 200) => {
  if (!out.ok) {
    const { ok: _ok, status, ...rest } = out;
    res.status(status ?? 400).json({ ...rest, ...(rest.item ? { item_line: itemLine(rest.item as never) } : {}) });
    return;
  }
  const { ok: _ok, ...rest } = out;
  res.status(okStatus).json(rest);
};

export function mountCompanyRoutes(api: express.Router): void {
  const R = "/company/:ws";
  // A closed "apply P-n" request marks P-n applied (src/company/apply.ts).
  startCompanyApply();

  // ── spend + digest ──
  api.get(`${R}/spend`, who(false), (_req, res) => {
    const { ws } = ctx(res);
    const out = spendReport(ws.id);
    res.json({ ...out, lines: [`spend ${out.month} (resets ${out.resets}): US$${out.total_usd}`, ...(out.seats.length ? out.seats.map(spendLine) : ["(no seats yet)"])] });
  });
  api.get(`${R}/digest`, who(false), (req, res) => {
    const { ws } = ctx(res);
    const days = String(req.query.days ?? "1");
    if (days !== "1" && days !== "7") return res.status(400).json({ error: "days is 1 or 7" });
    // "Para vos" here is THIS workspace's entries only (requests to the operator, proposals, budgets) —
    // the same rows /items and /proposals already show anyone in the workspace. Never another's.
    res.json(buildDigest(ws, Number(days)));
  });

  // ── summary ──
  api.get(`${R}/summary`, who(false), (_req, res) => {
    const { actor: a, ws } = ctx(res);
    const seats = companyAgents.list(ws.id).filter((s) => s.status !== "retired").map((seat) => ({ seat, live: !!liveLeadOf(ws.id, seat.name) }));
    const objectives = companyObjectives.list(ws.id).filter((o) => o.status === "active");
    const toMe = companyItems.list(ws.id, { to: a.actor, status: OPEN_STATUSES, limit: 200 });
    const fromMe = companyItems.list(ws.id, { from: a.actor, status: OPEN_STATUSES, limit: 50 });
    const open = companyItems.list(ws.id, { status: OPEN_STATUSES, limit: 200 }).length;
    const proposals = companyProposals.list(ws.id, { status: "proposed", limit: 20 });
    const lastHandoff = companyLog.lastHandoff(ws.id, a.actor) ?? null;
    const recent = companyLog.list(ws.id, { limit: 5 });
    const seat = companyAgents.get(ws.id, a.actor) ?? null;
    const view = { me: a.actor, seat, seats, objectives, toMe, fromMe, open, lastHandoff, proposals, recent };
    res.json({ me: a.actor, kind: a.kind, seat, seats, objectives, to_me: toMe, from_me: fromMe, open, proposals, last_handoff: lastHandoff, recent, lines: summaryLines(view) });
  });

  // ── seats ──
  api.get(`${R}/agents`, who(false), (_req, res) => {
    const { ws } = ctx(res);
    const rows = companyAgents.list(ws.id).map((s) => ({ ...s, live: !!liveLeadOf(ws.id, s.name) }));
    res.json({ agents: rows, lines: rows.length ? rows.map((r) => seatLine(r, r.live)) : ["(no seats yet — the operator or robert adds them)"] });
  });
  api.post(`${R}/agents`, who(true), validate(AgentSchema), (req, res) => {
    if (!execOnly(res)) return;
    const { actor: a, ws } = ctx(res);
    if (companyAgents.get(ws.id, req.body.name)) return res.status(409).json({ error: `seat ${req.body.name} already exists` });
    try {
      const seat = companyAgents.create(ws.id, req.body);
      const log = companyLog.add({ workspace_id: ws.id, actor: a.actor, session_id: a.session_id, kind: "system", summary: `seat ${seat.name} created${seat.title ? ` — ${seat.title}` : ""}` });
      bus.publish({ topic: "company.agent", workspace_id: ws.id, name: seat.name, change: "created", actor: a.actor });
      bus.publish({ topic: "company.log", workspace_id: ws.id, log_id: log.id, kind: "system", actor: a.actor });
      res.status(201).json({ agent: seat, lines: [seatLine(seat, !!liveLeadOf(ws.id, seat.name))] });
    } catch (e) {
      res.status(400).json({ error: String((e as Error).message) });
    }
  });
  api.patch(`${R}/agents/:name`, who(true), validate(AgentPatchSchema), (req, res) => {
    if (!execOnly(res)) return;
    const { actor: a, ws } = ctx(res);
    try {
      const seat = companyAgents.patch(ws.id, req.params.name, req.body);
      if (!seat) return res.status(404).json({ error: `no such seat: ${req.params.name}` });
      const changed = Object.keys(req.body).join(", ") || "nothing";
      const log = companyLog.add({ workspace_id: ws.id, actor: a.actor, session_id: a.session_id, kind: req.body.budget_month_usd !== undefined ? "budget" : "system", summary: `seat ${seat.name} changed: ${changed}` });
      bus.publish({ topic: "company.agent", workspace_id: ws.id, name: seat.name, change: "updated", actor: a.actor });
      bus.publish({ topic: "company.log", workspace_id: ws.id, log_id: log.id, kind: log.kind, actor: a.actor });
      res.json({ agent: seat, lines: [seatLine(seat, !!liveLeadOf(ws.id, seat.name))] });
    } catch (e) {
      res.status(400).json({ error: String((e as Error).message) });
    }
  });

  // ── objectives + KPIs ──
  api.get(`${R}/objectives`, who(false), (req, res) => {
    const { ws } = ctx(res);
    const status = OBJECTIVE_STATUSES.find((s) => s === req.query.status);
    const rows = companyObjectives.list(ws.id, status ? { status } : {});
    const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const lines: string[] = [];
    const objectives = rows.map((o) => {
      const readings = companyObjectives.readings(o.id, 5);
      const base = companyObjectives.readingAtOrBefore(o.id, weekAgo);
      lines.push(...kpiLines(o, readings, base));
      return { ...o, readings, week_ago: base?.value ?? null };
    });
    res.json({ objectives, lines: lines.length ? lines : ["(no objectives yet)"] });
  });
  api.post(`${R}/objectives`, who(true), validate(ObjectiveSchema), (req, res) => {
    if (!execOnly(res)) return;
    const { actor: a, ws } = ctx(res);
    if (companyObjectives.get(ws.id, req.body.slug)) return res.status(409).json({ error: `objective ${req.body.slug} already exists` });
    try {
      const o = companyObjectives.create(ws.id, req.body);
      const log = companyLog.add({ workspace_id: ws.id, actor: a.actor, session_id: a.session_id, kind: "objective", objective_id: o.id, summary: `objective ${o.slug} created: ${o.title} (target ${o.target}${o.unit ? " " + o.unit : ""} by ${o.period_end}, owner ${o.owner})`.slice(0, 600) });
      bus.publish({ topic: "company.log", workspace_id: ws.id, log_id: log.id, kind: "objective", actor: a.actor });
      res.status(201).json({ objective: o, lines: [objectiveLine(o)] });
    } catch (e) {
      res.status(400).json({ error: String((e as Error).message) });
    }
  });
  api.patch(`${R}/objectives/:slug`, who(true), validate(ObjectivePatchSchema), (req, res) => {
    if (!execOnly(res)) return;
    const { actor: a, ws } = ctx(res);
    try {
      const o = companyObjectives.patch(ws.id, req.params.slug, req.body);
      if (!o) return res.status(404).json({ error: `no such objective: ${req.params.slug}` });
      const log = companyLog.add({ workspace_id: ws.id, actor: a.actor, session_id: a.session_id, kind: "objective", objective_id: o.id, summary: `objective ${o.slug} changed: ${Object.keys(req.body).join(", ") || "nothing"}` });
      bus.publish({ topic: "company.log", workspace_id: ws.id, log_id: log.id, kind: "objective", actor: a.actor });
      res.json({ objective: o, lines: [objectiveLine(o)] });
    } catch (e) {
      res.status(400).json({ error: String((e as Error).message) });
    }
  });
  api.post(`${R}/objectives/:slug/readings`, who(true), validate(ReadingSchema), (req, res) => {
    const { actor: a, ws } = ctx(res);
    const o = companyObjectives.get(ws.id, req.params.slug);
    if (!o) return res.status(404).json({ error: `no such objective: ${req.params.slug}` });
    const out = recordReading(a, o, req.body.value, req.body.source, req.body.note);
    if (!out.ok) return send(res, out);
    const fresh = companyObjectives.byId(o.id)!;
    res.status(201).json({ reading: out.reading, objective: fresh, lines: kpiLines(fresh, companyObjectives.readings(o.id, 5)) });
  });

  // ── requests ──
  api.get(`${R}/items`, who(false), (req, res) => {
    const { actor: a, ws } = ctx(res);
    const q = req.query;
    const statusWord = String(q.status ?? "").trim();
    let status: readonly ItemStatus[] | undefined;
    if (!statusWord || statusWord === "open") status = OPEN_STATUSES;
    else if (statusWord === "all") status = undefined;
    else {
      const parts = statusWord.split(",").map((s) => s.trim());
      if (parts.some((p) => !(ITEM_STATUSES as readonly string[]).includes(p))) return res.status(400).json({ error: `status is open|all|${ITEM_STATUSES.join("|")}` });
      status = parts as ItemStatus[];
    }
    const mine = q.mine === "1";
    const items = companyItems.list(ws.id, {
      to: typeof q.to === "string" && q.to ? q.to : undefined,
      from: typeof q.from === "string" && q.from ? q.from : undefined,
      involving: mine ? a.actor : undefined,
      status,
      limit: limitOf(q.limit),
      before: beforeOf(q.before),
    });
    res.json({ items, next_before: items.length ? items[items.length - 1].n : null, lines: items.length ? items.map(itemLine) : ["(no requests match)"] });
  });
  api.post(`${R}/items`, who(true), validate(ItemSchema), (req, res) => {
    const { actor: a, ws } = ctx(res);
    const out = createItem(a, ws.id, req.body);
    if (!out.ok) return send(res, out);
    res.status(201).json({ item: out.item, lines: [itemLine(out.item)] });
  });
  api.get(`${R}/items/:n`, who(false), (req, res) => {
    const { ws } = ctx(res);
    const item = companyItems.get(ws.id, Number(req.params.n));
    if (!item) return res.status(404).json({ error: `no R-${req.params.n} in this workspace` });
    const notes = companyItems.notes(item.id);
    const objective = item.objective_id ? companyObjectives.byId(item.objective_id) : null;
    res.json({ item, notes, objective, lines: itemDetailLines(item, notes, objective) });
  });
  api.post(`${R}/items/:n/:verb`, who(true), validate(MoveSchema), (req, res) => {
    const verb = req.params.verb as Verb;
    if (!(VERBS as readonly string[]).includes(verb)) return res.status(404).json({ error: `no such verb: ${verb} (${VERBS.join("|")})` });
    const { actor: a, ws } = ctx(res);
    const out = moveItem(a, ws.id, Number(req.params.n), verb, req.body);
    if (!out.ok) return send(res, out);
    res.json({ item: out.item, lines: [itemLine(out.item)] });
  });

  // ── the log ──
  api.get(`${R}/log`, who(false), (req, res) => {
    const { ws } = ctx(res);
    const q = req.query;
    const kind = LOG_KINDS.find((k) => k === q.kind) as LogKind | undefined;
    if (q.kind && !kind) return res.status(400).json({ error: `kind is ${LOG_KINDS.join("|")}` });
    let objective_id: number | undefined;
    if (typeof q.objective === "string" && q.objective) {
      const o = companyObjectives.get(ws.id, q.objective);
      if (!o) return res.status(404).json({ error: `no such objective: ${q.objective}` });
      objective_id = o.id;
    }
    const rows = companyLog.list(ws.id, { actor: typeof q.actor === "string" && q.actor ? q.actor : undefined, kind, objective_id, limit: limitOf(q.limit), before: beforeOf(q.before) });
    res.json({ log: rows, next_before: rows.length ? rows[rows.length - 1].id : null, lines: rows.length ? rows.map(logLine) : ["(nothing logged)"] });
  });
  api.post(`${R}/log`, who(true), validate(LogSchema), (req, res) => {
    const { actor: a, ws } = ctx(res);
    const out = writeLog(a, ws.id, req.body);
    if (!out.ok) return send(res, out);
    const d = out.derived;
    const tail = [d.decisions && `${d.decisions} decision(s)`, d.kpis && `${d.kpis} KPI reading(s)`, d.learnings && `${d.learnings} learning(s)`].filter(Boolean).join(", ");
    res.status(201).json({ log: out.log, derived: d, lines: [logLine(out.log), ...(tail ? [`  + ${tail}`] : [])] });
  });

  // ── proposals ──
  api.get(`${R}/proposals`, who(false), (req, res) => {
    const { ws } = ctx(res);
    const word = String(req.query.status ?? "proposed");
    const status = word === "all" ? undefined : (PROPOSAL_STATUSES.find((s) => s === word) as ProposalStatus | undefined);
    if (word !== "all" && !status) return res.status(400).json({ error: `status is all|${PROPOSAL_STATUSES.join("|")}` });
    const rows = companyProposals.list(ws.id, { status, by: typeof req.query.by === "string" && req.query.by ? req.query.by : undefined, limit: limitOf(req.query.limit), before: beforeOf(req.query.before) });
    res.json({ proposals: rows, next_before: rows.length ? rows[rows.length - 1].n : null, lines: rows.length ? rows.map(proposalLine) : ["(no proposals)"] });
  });
  api.post(`${R}/proposals`, who(true), validate(ProposalSchema), (req, res) => {
    const { actor: a, ws } = ctx(res);
    const out = createProposal(a, ws.id, req.body);
    if (!out.ok) return send(res, out);
    res.status(201).json({ proposal: out.proposal, lines: [proposalLine(out.proposal)] });
  });
  api.post(`${R}/proposals/:n/decide`, who(true), validate(DecideSchema), (req, res) => {
    const { actor: a, ws } = ctx(res);
    const out = settleProposal(a, ws.id, Number(req.params.n), req.body.decision === "approve" ? "approved" : "rejected", req.body.note);
    if (!out.ok) return send(res, out);
    const ap = out.applied;
    const tail = !ap ? [] : ap.mode === "daemon" ? [`  applied by the daemon${ap.already ? " (already)" : ""}`] : ap.mode === "request" ? [`  apply request: R-${ap.item_n}`] : ap.reason ? [`  not applied: ${ap.reason}`] : [];
    res.json({ proposal: out.proposal, already: !!out.already, applied: ap ?? null, lines: [proposalLine(out.proposal), ...tail] });
  });
  api.post(`${R}/proposals/:n/withdraw`, who(true), validate(WithdrawSchema), (req, res) => {
    const { actor: a, ws } = ctx(res);
    const out = settleProposal(a, ws.id, Number(req.params.n), "withdrawn", req.body.note);
    if (!out.ok) return send(res, out);
    res.json({ proposal: out.proposal, already: !!out.already, lines: [proposalLine(out.proposal)] });
  });
}
