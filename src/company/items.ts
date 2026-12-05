/**
 * The request lifecycle (COMPANY.md → Request lifecycle): who may move an item, from where, to where,
 * and every cap and guard on the way. The store (src/store/company-items.ts) writes; this decides.
 *
 *   submitted ──claim──▶ working ──done(result)──▶ done ──reopen (requester, ≤reopensMax)──▶ working
 *       │                 │  ▲
 *       │                 │  └──answer (requester)── input_required ◀──need(q)── working
 *       │                 └─fail(why)──▶ failed
 *       └─forward(seat, why) (hops ≤ hopsMax; past it → robert) ──▶ submitted (new target)
 *   requester / operator / robert: cancel ─▶ cancelled (from any open state)
 *
 * Only the TARGET seat (the Lead or any of its workers) claims, works, needs, finishes, fails and
 * forwards. Only the REQUESTER answers, reopens and cancels. The operator may do anything; Robert may
 * forward and cancel anything (he is the escalation point). Every transition writes one item note, one
 * `company_log` row (kind item) and publishes `company.item`.
 *
 * Two-click rule: a request addressed to `operator` carries a one-line `ask`, 2–4 `options` and the
 * `recommended` one. He answers by picking an option: the pick is the note, and the item goes to
 * `done` — the pick is the answer, and it leaves his list.
 */
import { CONFIG } from "../config.js";
import { bus } from "../bus.js";
import {
  OPEN_STATUSES,
  choiceProblem,
  companyAgents,
  companyItems,
  companyObjectives,
  normalizeKey,
  type CompanyItem,
  type ItemPatch,
  type ItemStatus,
  type NoteKind,
} from "../store.js";
import { liveLeadOf, type CompanyActor } from "./actor.js";
import { deliverCompanyEvent } from "./deliver.js";

export type Fail = { ok: false; status: number; error: string; item?: CompanyItem };
export type Done<T> = ({ ok: true } & T) | Fail;
const fail = (status: number, error: string, item?: CompanyItem): Fail => ({ ok: false, status, error, ...(item ? { item } : {}) });

export const VERBS = ["claim", "working", "need", "done", "fail", "forward", "note", "answer", "reopen", "cancel"] as const;
export type Verb = (typeof VERBS)[number];

type Who = "target" | "requester" | "any";
/** The transitions table. `robert` lists the verbs Robert may use on any item; the operator may use all. */
export const TRANSITIONS: Record<Verb, { who: Who; from: readonly ItemStatus[]; to: ItemStatus | null; robert?: true; text?: string }> = {
  claim: { who: "target", from: ["submitted"], to: "working" },
  working: { who: "target", from: ["submitted", "input_required"], to: "working" },
  need: { who: "target", from: ["submitted", "working"], to: "input_required", text: "what you need" },
  done: { who: "target", from: OPEN_STATUSES, to: "done", text: "a result" },
  fail: { who: "target", from: OPEN_STATUSES, to: "failed", text: "why it failed" },
  forward: { who: "target", from: OPEN_STATUSES, to: "submitted", robert: true, text: "why" },
  note: { who: "any", from: ["submitted", "working", "input_required", "done", "failed", "cancelled"], to: null, text: "the note" },
  answer: { who: "requester", from: ["input_required"], to: "working" },
  reopen: { who: "requester", from: ["done"], to: "working", text: "why" },
  cancel: { who: "requester", from: OPEN_STATUSES, to: "cancelled", robert: true },
};

const IMPLICIT = new Set(["robert", "operator"]);
const isOpen = (s: ItemStatus) => (OPEN_STATUSES as readonly string[]).includes(s);

/** Is `to` something a request may be addressed to in `ws`? Null = yes, else the 404 text. */
export function targetProblem(ws: string, to: string): string | null {
  if (IMPLICIT.has(to)) return null;
  if (to.startsWith("lead:")) return liveLeadOf(ws, to) ? null : `no such seat: ${to} (a lead:<id8> is a target only while that Lead is live)`;
  const seat = companyAgents.get(ws, to);
  if (seat && seat.status === "active") return null;
  if (seat) return `no such seat: ${to} is ${seat.status}`;
  return `no such seat: ${to}`;
}

/** May `from` address `to`? robert/operator are always allowed targets and always allowed requesters. */
export function mayRequest(ws: string, from: string, to: string): boolean {
  if (IMPLICIT.has(from) || IMPLICIT.has(to)) return true;
  const seat = companyAgents.get(ws, from);
  if (!seat) return true; // lead:<id8> and session:* have no row and no list
  return seat.may_request.includes("*") || seat.may_request.includes(to);
}

const summaryOf = (i: CompanyItem, verb: string, a: CompanyActor, extra = "") =>
  `R-${i.n} ${verb} by ${a.actor}${extra}: ${i.title}`.slice(0, 600);

function publish(i: CompanyItem, verb: string, a: CompanyActor, prev?: CompanyItem): void {
  bus.publish({ topic: "company.item", workspace_id: i.workspace_id, item_id: i.id, item_n: i.n, verb, status: i.status, from: i.from_actor, to: i.to_actor, actor: a.actor });
  deliverCompanyEvent(i, verb, a, prev);
}

const isConstraint = (e: unknown) => /UNIQUE constraint failed/i.test(String((e as Error)?.message ?? e));

export interface CreateInput {
  to: string;
  title: string;
  body?: string;
  objective?: string | null;
  key?: string | null;
  due?: string | null;
  ask?: string | null;
  options?: string[] | null;
  recommended?: string | null;
  close_on_answer?: boolean;
}

/** Open a request from `a` to `input.to`, through every cap and guard. */
export function createItem(a: CompanyActor, ws: string, input: CreateInput, now = new Date()): Done<{ item: CompanyItem }> {
  const to = input.to.trim();
  if (to.startsWith("session:")) return fail(400, "a session:* terminal can never be the target of a request — address a seat, robert or operator");
  if (to === a.actor) return fail(400, "a request to yourself is a todo — note it in your hand-off instead");
  const why = targetProblem(ws, to);
  if (why) return fail(404, why);
  if (!mayRequest(ws, a.actor, to)) return fail(403, `${a.actor} may not request from ${to} (its may_request list) — ask robert, or propose a charter change`);
  // The two-click rule: the operator decides from a line and a button, so the asker pre-chews it.
  if (to === "operator") {
    if (!input.ask?.trim() || !input.options?.length || !input.recommended)
      return fail(400, "a request to the operator must be pre-chewed: --ask \"<one line>\" plus 2–4 --option labels and --recommended <one of them>, so he answers with one tap");
  }
  const choice = choiceProblem(input);
  if (choice) return fail(400, choice);
  let objective_id: number | null = null;
  if (input.objective) {
    const o = companyObjectives.get(ws, input.objective);
    if (!o) return fail(404, `no such objective: ${input.objective}`);
    objective_id = o.id;
  }
  const key = normalizeKey(input.key || input.title);
  if (!key) return fail(400, "the title needs letters or digits");
  const dup = companyItems.findOpen(ws, a.actor, to, key);
  if (dup) return fail(409, `R-${dup.n} is already open from ${a.actor} to ${to} with the same key — add to it (mc item ${dup.n} note) instead`, dup);
  const pong = companyItems.findOpen(ws, to, a.actor, key);
  if (pong) return fail(409, `R-${pong.n} from ${to} to you is open on the same thing — answer that one instead of asking back`, pong);
  if (a.actor !== "operator") {
    const since = new Date(now.getTime() - 86_400_000).toISOString();
    const made = companyItems.countCreatedSince(ws, a.actor, since);
    if (made >= CONFIG.company.itemsPerSeatDay)
      return fail(409, `${a.actor} has opened ${made} requests in the last 24 h (cap ${CONFIG.company.itemsPerSeatDay}) — batch them, or ask robert`);
  }
  const open = companyItems.countOpenTo(ws, to);
  if (open >= CONFIG.company.openPerTarget) return fail(409, `${to} already has ${open} open requests (cap ${CONFIG.company.openPerTarget}) — wait, or ask robert to triage`);
  try {
    const out = companyItems.create(
      {
        workspace_id: ws, title: input.title, body: input.body, from_actor: a.actor, to_actor: to, objective_id, dedupe_key: key,
        due_at: input.due ?? null, created_by_session: a.session_id, ask: input.ask ?? null, options: input.options ?? null,
        recommended: input.recommended ?? null, close_on_answer: !!input.close_on_answer,
      },
      (item) => ({
        note: { by: a.actor, session_id: a.session_id, kind: "status", text: `submitted to ${to}` },
        log: { actor: a.actor, session_id: a.session_id, summary: summaryOf(item, "opened", a, ` → ${to}`), objective_id },
      }),
    );
    publish(out.item, "create", a);
    return { ok: true, item: out.item };
  } catch (e) {
    if (isConstraint(e)) {
      const again = companyItems.findOpen(ws, a.actor, to, key);
      return fail(409, again ? `R-${again.n} is already open from ${a.actor} to ${to} with the same key` : "that request already exists", again);
    }
    return fail(400, String((e as Error).message ?? e));
  }
}

export interface MoveInput {
  text?: string | null;
  to?: string | null;
  evidence?: string[] | null;
  /** answer on a pre-chewed request: one of the item's options. */
  option?: string | null;
}

/** Who `a` is to this item, for the transitions table. */
function roleOf(a: CompanyActor, i: CompanyItem): { target: boolean; requester: boolean } {
  return { target: a.actor === i.to_actor, requester: a.actor === i.from_actor };
}

function allowed(a: CompanyActor, i: CompanyItem, verb: Verb): string | null {
  if (a.actor === "operator") return null;
  const t = TRANSITIONS[verb];
  const r = roleOf(a, i);
  if (t.robert && a.actor === "robert") return null;
  if (t.who === "any") return null;
  if (t.who === "target" && r.target) return null;
  if (t.who === "requester" && r.requester) return null;
  // The pick on a pre-chewed request is the target's (the operator's) — handled above.
  return t.who === "target" ? `only ${i.to_actor} (the target) may ${verb} R-${i.n}` : `only ${i.from_actor} (the requester) may ${verb} R-${i.n}`;
}

/** Move R-n by `verb`. */
export function moveItem(a: CompanyActor, ws: string, n: number, verb: Verb, input: MoveInput = {}): Done<{ item: CompanyItem; auto_forwarded?: boolean }> {
  const item = companyItems.get(ws, n);
  if (!item) return fail(404, `no R-${n} in this workspace`);
  const t = TRANSITIONS[verb];
  if (!t) return fail(400, `unknown verb ${verb}`);
  const text = String(input.text ?? "").trim();

  // The operator picking an option on a request addressed to him (two-click rule).
  if (verb === "answer" && item.to_actor === a.actor && a.actor === "operator" && item.options.length) return pick(a, item, input);

  const who = allowed(a, item, verb);
  if (who) return fail(403, who, item);
  if (!t.from.includes(item.status)) return fail(409, `R-${n} is ${item.status} — ${verb} needs ${t.from.join("|")}`, item);
  if (t.text && !text) return fail(400, verb === "done" ? `done needs a result: mc item ${n} done "<what was delivered>"` : `${verb} needs ${t.text}`);
  if (text.length > 2000 && verb !== "done") return fail(400, "text is over 2000 chars");
  if (verb === "done" && text.length > 4000) return fail(400, "result is over 4000 chars");

  let patch: ItemPatch = {};
  let kind: NoteKind = "status";
  let noteText = text;
  let extra = "";
  const nowIso = new Date().toISOString();

  switch (verb) {
    case "claim":
      patch = { status: "working", claimed_session: a.session_id };
      noteText = text || "claimed";
      break;
    case "working":
      patch = { status: "working", claimed_session: item.claimed_session ?? a.session_id };
      noteText = text || "working";
      break;
    case "need":
      patch = { status: "input_required" };
      extra = ` (needs: ${text.slice(0, 120)})`;
      break;
    case "done": {
      const ev = input.evidence ?? [];
      if (ev.length > 5) return fail(400, "at most 5 --evidence URLs");
      for (const u of ev) if (!/^https?:\/\/\S+$/i.test(u)) return fail(400, `evidence must be http(s) URLs: ${u.slice(0, 80)}`);
      patch = { status: "done", result: text, evidence: ev.length ? ev : item.evidence, closed_at: nowIso };
      break;
    }
    case "fail":
      patch = { status: "failed", result: text, closed_at: nowIso };
      break;
    case "note":
      kind = "comment";
      // The requester's comment on an input_required item IS the answer (COMPANY.md).
      if (item.status === "input_required" && (a.actor === item.from_actor || a.actor === "operator")) patch = { status: "working" };
      break;
    case "answer":
      if (item.options.length && input.option && !item.options.includes(input.option)) return fail(400, `pick one of: ${item.options.join(" | ")}`);
      if (!text && !input.option) return fail(400, "answer needs the answer");
      kind = "comment";
      noteText = input.option ? `picked: ${input.option}${text ? ` — ${text}` : ""}` : text;
      patch = { status: "working" };
      break;
    case "reopen":
      if (item.reopens >= CONFIG.company.reopensMax)
        return fail(409, `R-${n} has been reopened ${item.reopens} times (cap ${CONFIG.company.reopensMax}) — open a new request that says what is still missing`, item);
      kind = "reopen";
      patch = { status: "working", reopens: item.reopens + 1, closed_at: null };
      break;
    case "cancel":
      patch = { status: "cancelled", closed_at: nowIso };
      noteText = text || "cancelled";
      break;
    case "forward":
      return forward(a, item, String(input.to ?? "").trim(), text);
  }

  return commit(a, item, verb, patch, { kind, text: noteText }, extra);
}

function commit(
  a: CompanyActor,
  item: CompanyItem,
  verb: string,
  patch: ItemPatch,
  note: { kind: NoteKind; text: string },
  extra = "",
): Done<{ item: CompanyItem; auto_forwarded?: boolean }> {
  try {
    const out = companyItems.apply(item, patch, {
      note: { by: a.actor, session_id: a.session_id, kind: note.kind, text: note.text },
      log: { actor: a.actor, session_id: a.session_id, summary: summaryOf(item, verb, a, extra), objective_id: item.objective_id },
    });
    if (!out) {
      const cur = companyItems.byId(item.id)!;
      return fail(409, `R-${item.n} moved meanwhile (now ${cur.status}, with ${cur.to_actor}) — look again: mc item ${item.n}`, cur);
    }
    publish(out.item, verb, a, item);
    return { ok: true, item: out.item };
  } catch (e) {
    if (isConstraint(e)) return fail(409, `another open request from ${item.from_actor} to that seat has the same key — note on that one instead`, item);
    return fail(400, String((e as Error).message ?? e));
  }
}

function forward(a: CompanyActor, item: CompanyItem, to: string, why: string): Done<{ item: CompanyItem; auto_forwarded?: boolean }> {
  if (!to) return fail(400, "forward needs a seat: mc item <n> forward <seat> \"why\"");
  if (to === item.to_actor) return fail(400, `R-${item.n} is already with ${to}`);
  if (to.startsWith("session:")) return fail(400, "a session:* terminal can never be the target of a request");
  // Past the hop cap the request goes to robert — that forward does not count. The operator is not capped.
  if (a.actor !== "operator" && item.hops >= CONFIG.company.hopsMax) {
    const msg = `R-${item.n} has been forwarded ${item.hops} times — it goes to robert`;
    if (item.to_actor === "robert") return fail(409, `R-${item.n} has been forwarded ${item.hops} times — robert keeps it (or the operator forwards it)`, item);
    const out = commit(
      { ...a },
      item,
      "forward",
      { status: "submitted", to_actor: "robert", claimed_session: null },
      { kind: "forward", text: `→ robert (hop cap ${CONFIG.company.hopsMax}; asked for ${to}): ${why}` },
      ` → robert (hop cap)`,
    );
    if (!out.ok) return out;
    return { ok: false, status: 409, error: msg, item: out.item };
  }
  const tp = targetProblem(item.workspace_id, to);
  if (tp) return fail(404, tp);
  const last = companyItems.lastForward(item.id);
  if (last && last.by === to && a.actor === item.to_actor)
    return fail(409, `${to} forwarded R-${item.n} to you — sending it straight back is a ping-pong; do it, fail it with why, or forward it to robert`, item);
  if (!mayRequest(item.workspace_id, a.actor, to)) return fail(403, `${a.actor} may not hand requests to ${to} (its may_request list) — forward it to robert`);
  const clash = companyItems.findOpen(item.workspace_id, item.from_actor, to, item.dedupe_key);
  if (clash) return fail(409, `R-${clash.n} from ${item.from_actor} to ${to} is already open on the same thing — cancel or note one of them`, clash);
  return commit(a, item, "forward", { status: "submitted", to_actor: to, claimed_session: null, hops: item.hops + 1 }, { kind: "forward", text: `→ ${to}: ${why}` }, ` → ${to}`);
}

/** The operator picks an option on a request addressed to him. Already answered = a no-op the caller can tell. */
function pick(a: CompanyActor, item: CompanyItem, input: MoveInput): Done<{ item: CompanyItem; already?: boolean }> {
  const option = String(input.option ?? "").trim();
  if (!item.options.includes(option)) return fail(400, `pick one of: ${item.options.join(" | ")}`);
  // A second tap on an answered request is a no-op the caller can tell, never a second answer.
  if (/^picked: /.test(item.result ?? "") && (item.status === "done" || item.status === "working")) return { ok: true, item, already: true };
  if (!isOpen(item.status)) return fail(409, `R-${item.n} is ${item.status} — already answered`, item);
  const note = String(input.text ?? "").trim().slice(0, 1800);
  const text = `picked: ${option}${note ? ` — ${note}` : ""}`;
  // His pick IS the answer: the request is done and leaves his list. If the requester needs more, it opens a
  // new request (close_on_answer is kept on the row for older callers; a pick always closes).
  const patch: ItemPatch = { status: "done", result: text, closed_at: new Date().toISOString() };
  return commit(a, item, "answer", patch, { kind: "comment", text }, ` (picked ${option})`);
}
