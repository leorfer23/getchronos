/**
 * place()'s "brain's tools" rule (mcp-reach.ts → PlaceRequest.needs.mcp): a host short of an MCP
 * server the brain has working for the workspace is passed over while a computer with all of them has
 * room — and only then. Pure, like placement.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MachineLoad } from "../machine.js";
import { place, toolGap, type HostCandidate, type PlaceInput, type PlaceRequest } from "./placement.js";

const CFG = { enabled: true, maxLoadPerCore: 2.5, maxSwapUsedPct: 90 };
const load = (loadPerCore: number, over: Partial<MachineLoad> = {}): MachineLoad => ({
  load1: loadPerCore * 12, ncpu: 12, loadPerCore, swapUsedMb: 1000, swapTotalMb: 4000, pressureLevel: 1, ...over,
});
const IDLE = load(0.1);
const THRASHING = load(234 / 12, { pressureLevel: 2, swapUsedMb: 12400, swapTotalMb: 13312 });

const brain = (over: Partial<HostCandidate> = {}): HostCandidate => ({
  id: "local", name: "local", is_brain: true, online: true, status: "online", deny: [], veto: [], platform: "darwin", sandbox: true,
  clis: [], profiles: [], checkouts: [], auto_clone: false, load: IDLE, ram_pct: 40, ...over,
});
type Mcp = HostCandidate["profiles"][number]["mcp"];
const host = (id: string, mcp?: Mcp, over: Partial<HostCandidate> = {}): HostCandidate => ({
  id, name: id, is_brain: false, online: true, status: "online", deny: [], veto: [], platform: "darwin", sandbox: true,
  clis: ["claude", "cursor-agent", "git", "gh"], profiles: [{ name: "claude", exists: true }, { name: "claude-acme", exists: true, ...(mcp ? { mcp } : {}) }],
  checkouts: [], auto_clone: false, load: IDLE, ram_pct: 40, ...over,
});
const NEEDS = { sandbox: "guard", egress_locked: false, mcp: ["atlassian", "slack"] };
const req = (over: Partial<PlaceRequest> = {}): PlaceRequest => ({
  workspace: { id: "ws-acme", slug: "acme" }, backend: "claude-code", backend_kind: "local", profile: "claude-acme", repo: null,
  needs: NEEDS, pinned: null, sticky: null, opened_by: "operator", fresh: true, ...over,
});
const run = (r: PlaceRequest, hosts: HostCandidate[], over: Partial<PlaceInput> = {}) => place({ req: r, hosts, cfg: CFG, reserve: 0, mode: "auto", ...over });
const hostOf = (p: ReturnType<typeof place>) => (p.ok ? p.host_id : `refused: ${p.message}`);
const reasonOf = (p: ReturnType<typeof place>) => (p.ok ? p.reason : p.message);

const ALL: Mcp = [{ name: "atlassian", ok: true, status: "connected" }, { name: "slack", ok: true, status: "connected" }, { name: "extra", ok: false, status: "failed" }];

test("a host short of a server the brain has loses the work to the brain, and the reason names it", () => {
  const m2 = host("m2", [{ name: "atlassian", ok: false, status: "needs_auth" }, { name: "slack", ok: true, status: "connected" }]);
  const p = run(req(), [brain(), m2]);
  assert.equal(hostOf(p), "local");
  assert.match(reasonOf(p), /^the brain's tools — m2: missing atlassian \(not logged in\) that the brain has \(/);
});

test("a host with every server (extras failing do not matter) takes the work as before", () => {
  const p = run(req(), [brain(), host("m2", ALL)]);
  assert.equal(hostOf(p), "m2");
  assert.match(reasonOf(p), /^most headroom/);
});

test("a host that sent no MCP answer (older) is not preferred; a server it lacks is 'not set up'", () => {
  assert.match(reasonOf(run(req(), [brain(), host("m2")])), /m2: cannot tell which MCP servers work there \(update it\) — the brain has atlassian, slack/);
  assert.match(reasonOf(run(req(), [brain(), host("m2", [{ name: "slack", ok: true, status: "connected" }])])), /missing atlassian \(not set up\)/);
});

test("with two hosts, the one that has the tools wins over the one with more headroom that lacks them", () => {
  const roomy = host("m5", [], { load: load(0.01), ram_pct: 5 });
  const p = run(req(), [brain({ load: load(2.0) }), roomy, host("m2", ALL, { load: load(1.0) })]);
  assert.equal(hostOf(p), "m2");
});

test("when no computer with the tools has room, a host short of them still gets it — never refused for this", () => {
  const p = run(req({ opened_by: "agent" }), [brain({ load: THRASHING }), host("m2", [])]);
  assert.equal(hostOf(p), "m2");
  assert.match(reasonOf(p), /^no computer with the brain's tools has room — m2: missing atlassian \(not set up\), slack \(not set up\)/);
});

test("sticky and pinned opens are never moved for it; other backends and empty or absent needs are not checked", () => {
  const m2 = host("m2", []);
  assert.equal(hostOf(run(req({ pinned: "m2" }), [brain(), m2])), "m2");
  assert.equal(hostOf(run(req({ sticky: { host_id: "m2", why: "its CLI transcript is on that computer" } }), [brain(), m2])), "m2");
  assert.equal(hostOf(run(req({ backend: "cursor" }), [brain(), m2])), "m2");
  assert.equal(hostOf(run(req({ needs: { ...NEEDS, mcp: [] } }), [brain(), m2])), "m2");
  assert.equal(hostOf(run(req({ needs: { ...NEEDS, mcp: null } }), [brain(), m2])), "m2");
});

test("toolGap: the brain never has a gap; the profile that counts is the workspace's", () => {
  assert.equal(toolGap(brain(), req()), null);
  const other = host("m2", undefined, { profiles: [{ name: "claude", exists: true, mcp: ALL }, { name: "claude-acme", exists: true, mcp: [] }] });
  assert.match(toolGap(other, req()) ?? "", /missing atlassian/);
});
