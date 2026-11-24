/**
 * `evals/memory/` — can an agent find what it needs in a workspace's memory?
 *
 * The real eval sets are harvested per workspace from real use into the DB (src/memory-eval.ts) and never
 * leave it. This is the public stand-in for CI: a made-up workspace (fixture.json) seeded through the real
 * store, its questions scored by the real recall() through the real scorer. It guards two things: that the
 * scorer measures what it says (a hit is the expected piece in the top k, nothing else), and that recall
 * does not quietly get worse at finding standing knowledge — the floors below are today's numbers. A change
 * that ranks memos, skills and lessons better (PR 3+) raises them; one that lowers them has to say why.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { lessons, searchIndex, sessions, skills, workspaces } from "../../src/store.js";
import type { EvalItem, EvalRef, EvalSource } from "../../src/store.js";
import { createNote } from "../../src/notes.js";
import { scoreItems } from "../../src/memory-eval.js";
import type { Skill } from "../../src/types.js";

interface Fixture {
  notes: { slug: string; body: string; context?: boolean }[];
  skills: { name: string; description: string }[];
  lessons: { rule: string; topic: string }[];
  sessions: { title: string; summary: string }[];
  items: { source: EvalSource; query: string; expect: string[] }[];
}
const fx = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture.json"), "utf8")) as Fixture;

/** The floors: today's recall on this fixture. Raise them when retrieval gets better. */
const FLOOR = { hit3: 0.85, hit8: 0.92 };

function seed() {
  const ws = workspaces.create({ slug: `memory-eval-${randomUUID().slice(0, 6)}`, name: "memory eval", config_dir: `/tmp/memory-eval/${randomUUID()}` } as any);
  const refOf = new Map<string, EvalRef>();
  for (const n of fx.notes) {
    const note = createNote({ workspace_id: ws.id, slug: n.slug, title: n.slug, body: n.body, context: !!n.context });
    refOf.set(n.slug, { kind: "note", ref: note.id });
  }
  for (const s of fx.skills) {
    const ts = new Date().toISOString();
    const sk = skills.insert({
      id: randomUUID(), workspace_id: ws.id, slug: s.name, name: s.name, description: s.description, category: null, tags: null,
      status: "active", version: 1, usage_count: 0, last_used_at: null, file_path: `/tmp/memory-eval/${s.name}/SKILL.md`,
      source: "operator", created_at: ts, updated_at: ts,
    } as Skill);
    searchIndex.add({ kind: "skill", ref_id: sk.id, workspace: ws.id, title: sk.name, body: sk.description });
    refOf.set(`skill:${s.name}`, { kind: "skill", ref: sk.id });
  }
  fx.lessons.forEach((l, i) => {
    const row = lessons.create({ workspace_id: ws.id, rule: l.rule, topic: l.topic, source: "operator", state: "active" } as any);
    refOf.set(`lesson:${i}`, { kind: "lesson", ref: row.id });
  });
  // Past-session digests compete for the same words — the failure the audit measured (digests ranked first).
  for (const s of fx.sessions) {
    const row = sessions.create({ workspace_id: ws.id, cwd: "/tmp", goal: s.title, created_by: "operator", backend: "claude-code" } as any);
    sessions.setMeta(row.id, { summary: s.summary } as any);
    searchIndex.add({ kind: "session", ref_id: row.id, workspace: ws.id, title: s.title, body: s.summary });
  }
  const items: EvalItem[] = fx.items.map((it, i) => ({
    id: String(i), workspace_id: ws.id, source: it.source, query: it.query, key: String(i), seen: 1, session_id: null,
    first_seen: "", last_seen: "",
    expect: it.expect.map((e) => { const r = refOf.get(e); assert.ok(r, `fixture names an unknown piece: ${e}`); return r!; }),
  }));
  return { ws, items };
}

test("memory eval (synthetic workspace): the real recall finds the standing knowledge each question needs", () => {
  const { ws, items } = seed();
  const s = scoreItems(ws.id, items);
  const by = Object.entries(s.by_source).map(([k, v]) => `${k} ${v!.items} hit@3 ${Math.round(v!.hit3 * 100)}%`).join(" · ");
  console.log(`[memory eval] ${s.items} items · hit@1 ${Math.round(s.hit1! * 100)}% · hit@3 ${Math.round(s.hit3! * 100)}% · hit@8 ${Math.round(s.hit8! * 100)}% · MRR ${s.mrr} · ${by}`);
  assert.equal(s.items, fx.items.length);
  assert.ok(s.hit3! >= FLOOR.hit3, `hit@3 ${s.hit3} fell under its floor ${FLOOR.hit3}`);
  assert.ok(s.hit8! >= FLOOR.hit8, `hit@8 ${s.hit8} fell under its floor ${FLOOR.hit8}`);
});

test("memory eval: the scorer counts only the expected piece — a near-miss is a miss", () => {
  const { ws, items } = seed();
  // Point every item at a piece nobody would answer it with: the score must collapse, not stay flattering.
  const wrong = items.map((it) => ({ ...it, expect: [{ kind: "note" as const, ref: "no-such-note" }] }));
  assert.equal(scoreItems(ws.id, wrong).hit8, 0);
});
