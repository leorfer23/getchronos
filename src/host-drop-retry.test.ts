/**
 * A host that drops while a terminal is spawning on it (2026-11: a closed-lid laptop woke for a few
 * seconds, linked up with an idle machine's vitals — the most headroom — and slept again before the
 * spawn returned; every such open ended as "spawn failed on host"). openSession now places the open
 * again without that host when placement chose it on its own, and fails as before when someone tied
 * the terminal to that computer (a pin, a reopen).
 *
 * Two stub hosts, no socket, no local pty: the retry lands on the second host, whose spawn reply is
 * canned. Every module is imported after CHRONOS_CLAUDE_BIN points at `true` (CLAUDE.md gotcha 2).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.CHRONOS_CLAUDE_BIN = "/usr/bin/true";
const { hosts, sessions, workspaces } = await import("./store.js");
const { registerHost } = await import("./hosts/index.js");
const { RemoteHost } = await import("./hosts/remote.js");
const { openSession, killSession, HOST_GONE } = await import("./terminal.js");
const { setLoadProbe } = await import("./machine.js");
const { CONFIG } = await import("./config.js");
const { PROTOCOL_VERSION } = await import("./hostlink/wire.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "host-drop-"));
const ws = workspaces.create({ slug: "drop", name: "Drop", config_dir: path.join(tmp, ".claude-drop"), sandbox_mode: "off" } as any);

// The brain: busy, so either host beats it. m5 is idle (the sleepy laptop), m2 a little busier.
setLoadProbe(() => ({ load1: 24, ncpu: 12, loadPerCore: 2.0, swapUsedMb: 1000, swapTotalMb: 4000, pressureLevel: 1 }));
const reserveWas = CONFIG.placement.brainReserve;
CONFIG.placement.brainReserve = 25;
after(() => { setLoadProbe(null); CONFIG.placement.brainReserve = reserveWas; });

const spawns: Array<{ host: string; session_id: string }> = [];
let ch = 40;
function stubHost(id: string, name: string, loadPerCore: number, spawn: (spec: any) => Promise<unknown>) {
  hosts.create({ id, name, token_hash: id.padEnd(64, "x"), status: "online" });
  const port = {
    isOnline: () => true,
    sendControl: () => true,
    request: async (_h: string, op: string, spec: any) => {
      if (op !== "spawn_pty") throw new Error(`unexpected ${op}`);
      spawns.push({ host: id, session_id: spec.session_id });
      return spawn(spec);
    },
  };
  const h = new RemoteHost(id, port);
  registerHost(h);
  h.setOnline({
    proto: PROTOCOL_VERSION, version: "0.1.0", host_id: id, name, platform: "darwin", arch: "arm64",
    capabilities: { clis: [], node: process.version, sandbox: true },
    profiles: [{ name: "claude-drop", dir: `/Users/x/.claude-drop`, exists: true }], checkouts: [], deny: [], live: [],
  } as any);
  h.setVitals({ at: Date.now(), cpu: 5, ram: 30, gpu: 0, loadPerCore, pressure: 1, swapPct: 10, ncpu: 12, load1: loadPerCore * 12, swapUsedMb: 400, swapTotalMb: 4000 });
  return h;
}
// m5 says hello, then its lid's sleep takes the link down under the pending spawn.
stubHost("h_m5", "m5", 0.1, async () => { throw new Error("host h_m5 link down"); });
stubHost("h_m2", "m2", 0.8, async (spec) => ({ ch: ch++, pid: 4242, cols: spec.cols, rows: spec.rows, cwd: "/Users/x/landing" }));

test("HOST_GONE matches the link's own words for a vanished host, not a host-side refusal", () => {
  for (const m of ["host h_m5 link down", "host m5 is offline", "host h_m5: link not writable"]) assert.match(m, HOST_GONE);
  for (const m of ["veto: workspace not allowed", "host h_m5: spawn_pty timed out after 90000ms", "profile claude-x not found"]) assert.doesNotMatch(m, HOST_GONE);
});

test("auto placement: m5 drops mid-spawn → the same open lands on the next computer, not a dead card", async () => {
  spawns.length = 0;
  const s = await openSession({ workspace_id: ws.id, backend: "mock", goal: "long background job", created_by: "robert" } as any);
  assert.deepEqual(spawns.map((x) => x.host), ["h_m5", "h_m2"], "tried m5 first (most headroom), then m2");
  assert.equal(s.host_id, "h_m2");
  assert.equal(s.status, "live");
  assert.doesNotMatch(s.placement ?? "", /\bm5\b/, "m5 sat the retry out");
  const first = sessions.get(spawns[0].session_id)!;
  assert.equal(first.status, "ended");
  assert.equal(first.end_reason, "spawn failed on host h_m5", "the attempt on m5 is recorded as it always was");
  killSession(s.id);
});

test("pinned to m5: no silent move — the open fails as before", async () => {
  spawns.length = 0;
  await assert.rejects(
    openSession({ workspace_id: ws.id, backend: "mock", goal: "on m5 please", host_id: "h_m5" } as any),
    /host h_m5: host h_m5 link down/,
  );
  assert.deepEqual(spawns.map((x) => x.host), ["h_m5"], "never retried elsewhere");
});
