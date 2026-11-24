/**
 * host-status-push.ts — a terminal's status goes to the computer it runs on, and only there: never to
 * another host (a client's work stays off another client's Mac), never anywhere for the brain's own
 * terminals, never to a host that is offline. A host's hello repaints every terminal it runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { startHostStatusPush, termStatusFrame, type StatusPushDeps } from "./host-status-push.js";
import type { TermStatusFrame } from "./hostlink/wire.js";
import type { TermStatus } from "./term-status.js";

const st = (over: Partial<TermStatus> = {}): TermStatus => ({
  phase: "working", line: "running tests 3/5", word: "working", needs_you: false, since: 1000,
  on: null, eta_at: null, subagents: 0, progress: null, hooked: true, ...over,
});

function rig(hosts: Record<string, string>, online: string[]) {
  const sent: Array<{ host: string; f: TermStatusFrame }> = [];
  let status: ((id: string, s: unknown) => void) | null = null;
  let hello: ((h: string) => void) | null = null;
  const statuses: Record<string, TermStatus> = {};
  const d: StatusPushDeps = {
    hostOf: (id) => hosts[id] ?? null,
    liveOn: (h) => Object.keys(hosts).filter((id) => hosts[id] === h),
    statusOf: (id) => statuses[id] ?? null,
    isOnline: (h) => online.includes(h),
    send: (host, f) => { sent.push({ host, f }); return true; },
    onStatus: (cb) => { status = cb; return () => { status = null; }; },
    onHostOnline: (cb) => { hello = cb; return () => { hello = null; }; },
    localHostId: "local",
  };
  const stop = startHostStatusPush(d);
  return { sent, statuses, stop, status: (id: string, s: unknown) => status?.(id, s), hello: (h: string) => hello?.(h), live: () => !!status && !!hello };
}

test("a status goes to the host its terminal runs on — and to no other", () => {
  const r = rig({ s_m2: "h_m2", s_m5: "h_m5", s_here: "local" }, ["h_m2", "h_m5"]);
  r.status("s_m2", st());
  r.status("s_m5", st({ phase: "decide", word: "decide", line: "merge or wait?", needs_you: true }));
  assert.deepEqual(r.sent.map((x) => [x.host, x.f.session_id]), [["h_m2", "s_m2"], ["h_m5", "s_m5"]]);
  assert.equal(r.sent[1].f.needs_you, true);
});

test("nothing for the brain's own terminals, unknown sessions, offline hosts or non-status payloads", () => {
  const r = rig({ s_here: "local", s_m2: "h_m2" }, []);
  r.status("s_here", st());
  r.status("s_gone", st());
  r.status("s_m2", st()); // h_m2 offline
  const r2 = rig({ s_m2: "h_m2" }, ["h_m2"]);
  r2.status("s_m2", { nope: true });
  r2.status("s_m2", null);
  assert.equal(r.sent.length + r2.sent.length, 0);
});

test("a host's hello repaints every live terminal it runs, and only those", () => {
  const r = rig({ a: "h_m2", b: "h_m2", c: "h_m5" }, ["h_m2", "h_m5"]);
  r.statuses.a = st({ line: "a" });
  r.statuses.b = st({ phase: "your_turn", word: "your turn", line: "b" });
  r.statuses.c = st({ line: "c" });
  r.hello("h_m2");
  assert.deepEqual(r.sent.map((x) => [x.host, x.f.session_id, x.f.phase]), [["h_m2", "a", "working"], ["h_m2", "b", "your_turn"]]);
});

test("the frame carries only the allowlisted fields, the line clipped and on one line", () => {
  const f = termStatusFrame("s1", st({ line: "  a\n\tb  " + "x".repeat(400), permission: { tool: "Bash", input: "rm -rf /", about: null, question: null, options: null } } as any));
  assert.deepEqual(Object.keys(f).sort(), ["line", "needs_you", "phase", "session_id", "since", "t", "word"]);
  assert.equal(f.t, "term_status");
  assert.ok(f.line.startsWith("a b xxx"));
  assert.equal(f.line.length, 160);
  assert.ok(!JSON.stringify(f).includes("rm -rf"), "nothing beyond the allowlist");
});

test("stop unsubscribes", () => {
  const r = rig({}, []);
  assert.equal(r.live(), true);
  r.stop();
  assert.equal(r.live(), false);
});
