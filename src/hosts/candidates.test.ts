/**
 * The impure half of placement (src/hosts/candidates.ts): where a terminal's work already lives
 * (stickyFor), and what the brain knows about each computer (placementCandidates) — against the
 * in-memory store and a stub link, no socket.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.CHRONOS_CLAUDE_BIN = "/usr/bin/true";
const { hosts, repos, sessions, workspaces } = await import("../store.js");
const { createTicket, ticketBranch } = await import("../tickets.js");
const { registerHost } = await import("./index.js");
const { RemoteHost, VITALS_STALE_MS } = await import("./remote.js");
const { brainPower, hostProfiles, placementCandidates, placeRequest, setBrainPowerProbe, settlingMs, stickyFor } = await import("./candidates.js");
const { CONFIG } = await import("../config.js");
const { worktreeRootFor } = await import("../worktree-core.js");
const { PROTOCOL_VERSION } = await import("../hostlink/wire.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "placement-cand-"));
const ws = workspaces.create({ slug: "cand", name: "Cand", config_dir: path.join(tmp, ".claude-cand"), sandbox_mode: "off" } as any);
const repoPath = path.join(tmp, "web");
fs.mkdirSync(repoPath);
const repo = repos.create({ workspace_id: ws.id, name: "web", path: repoPath, default_branch: "main", git_remote: "git@github.com:acme/web.git" } as any);

let online = true;
const port = { isOnline: () => online, sendControl: () => true, request: async () => { throw new Error("no requests"); } };
hosts.create({ id: "h_m2", name: "m2", token_hash: "x".repeat(64), status: "online" });
const m2 = new RemoteHost("h_m2", port);
registerHost(m2);
m2.setOnline({
  proto: PROTOCOL_VERSION, version: "0.1.0", host_id: "h_m2", name: "m2-hostname", platform: "darwin", arch: "arm64",
  capabilities: { clis: [{ name: "claude", path: "/opt/homebrew/bin/claude", version: null }, { name: "grok", path: null, version: null }], node: process.version, sandbox: true, auto_clone: true },
  profiles: [{ name: "claude-cand", dir: "/Users/x/.claude-cand", exists: true }], checkouts: [], deny: ["globex"], live: [],
} as any);
// Joined but never connected this boot: a candidate that can only ever say "offline".
hosts.create({ id: "h_m5", name: "m5", token_hash: "y".repeat(64), status: "offline" });
// Revoked: no token, not a computer any more.
hosts.create({ id: "h_old", name: "old", token_hash: null, status: "disabled" });

/** The candidates with a calm brain: this machine's real load (a busy Mac, a CI runner) must not decide where a test lands. */
const calm = (t: number) => placementCandidates(t).map((h) =>
  h.is_brain ? { ...h, load: { load1: 1, ncpu: 12, loadPerCore: 0.1, swapUsedMb: 0, swapTotalMb: 4000, pressureLevel: 1 } } : h);

test("candidates: the brain first, then every joined host — reported capabilities, veto, and fresh vitals only", () => {
  const now = Date.now();
  m2.setVitals({ at: 0, cpu: 3, ram: 41, gpu: 0, loadPerCore: 0.3, pressure: 1, swapPct: 12, ncpu: 12, load1: 3.6, swapUsedMb: 480, swapTotalMb: 4000 }, now);
  const c = placementCandidates(now);
  assert.deepEqual(c.map((h) => h.id), ["local", "h_m2", "h_m5"], "revoked hosts are not candidates");
  const [brain, h2, h5] = c;
  assert.equal(brain.is_brain, true);
  assert.equal(h2.name, "m2", "the operator's name for it, as the Desk shows");
  assert.equal(h2.online, true);
  assert.deepEqual(h2.clis, ["claude"], "only CLIs it actually found");
  assert.deepEqual(h2.veto, ["globex"]);
  assert.equal(h2.auto_clone, true);
  assert.deepEqual(h2.load, { load1: 3.6, ncpu: 12, loadPerCore: 0.3, swapUsedMb: 480, swapTotalMb: 4000, pressureLevel: 1 });
  assert.equal(h2.ram_pct, 41);
  assert.equal(h5.online, false);
  assert.equal(h5.load, null);
  // Vitals the brain received too long ago are not a reading.
  assert.equal(placementCandidates(now + VITALS_STALE_MS + 1)[1].load, null);
});

test("sticky: a reopen stays on its row's host; a stand-in on the walled terminal's", () => {
  const row = sessions.create({ workspace_id: ws.id, backend: "claude-code", cwd: "/Users/x/web", host_id: "h_m2" } as any);
  assert.deepEqual(stickyFor({ resumeId: row.id }), { host_id: "h_m2", why: "its CLI transcript is on that computer", fresh: false });
  assert.deepEqual(stickyFor({ replaces: row.id, host_id: "h_m2" }), { host_id: "h_m2", why: "it stands in for a terminal whose files are there", fresh: false });
  assert.equal(stickyFor({ agentSessionId: "never-seen", resumeAgent: true })!.host_id, "local", "a headless run's transcript is on the brain");
});

test("sticky: a ticket goes where its worktree is — the brain's if it exists here, else the host that last worked it", () => {
  const t = createTicket({ workspace_id: ws.id, repo_id: repo.id, title: "fix the thing" } as any);
  assert.equal(stickyFor({ ticket_id: t.id, workspace_id: ws.id }), null, "no worktree anywhere yet: free to place");

  const worked = sessions.create({ workspace_id: ws.id, ticket_id: t.id, backend: "claude-code", cwd: "/Users/x/wt", host_id: "h_m2" } as any);
  assert.deepEqual(stickyFor({ ticket_id: t.id }), { host_id: "h_m2", why: `${t.key}'s worktree is on that computer`, fresh: true });

  // A worktree for it on the brain's own disk wins: that is a directory we can see.
  const wt = path.join(worktreeRootFor(repoPath), ticketBranch(t.key).replace(/\//g, "-"));
  fs.mkdirSync(wt, { recursive: true });
  assert.equal(stickyFor({ ticket_id: t.id })!.host_id, "local");
  fs.rmSync(wt, { recursive: true, force: true });

  // A host that was removed took the worktree with it.
  sessions.end(worked.id);
  const gone = createTicket({ workspace_id: ws.id, repo_id: repo.id, title: "other" } as any);
  sessions.create({ workspace_id: ws.id, ticket_id: gone.id, backend: "claude-code", cwd: "/x", host_id: "h_old" } as any);
  assert.equal(stickyFor({ ticket_id: gone.id }), null);
});

test("sticky: a brain directory keeps it local — unless it was pinned, which wins as it did in phase 3", () => {
  assert.deepEqual(stickyFor({ cwd: "/tmp" }), { host_id: "local", why: "it was asked to start in a directory on the brain", fresh: true });
  assert.equal(stickyFor({ cwd: "/tmp", host_id: "h_m2" }), null);
});

test("the request: profile by name, repo by remote, operator vs agent, stand-ins exempt", () => {
  const r = placeRequest({ workspace_id: ws.id, repo_id: repo.id, backend: "claude-code" }, "robert");
  assert.deepEqual(r.workspace, { id: ws.id, slug: "cand" });
  assert.equal(r.profile, "claude-cand");
  assert.deepEqual(r.repo, { id: repo.id, name: "web", git_remote: "git@github.com:acme/web.git" });
  assert.equal(r.opened_by, "agent");
  assert.equal(r.fresh, true);
  assert.equal(placeRequest({ workspace_id: ws.id }, "operator").opened_by, "operator");
  assert.equal(placeRequest({ workspace_id: ws.id }, "").opened_by, "operator");
  assert.equal(placeRequest({ workspace_id: ws.id, replaces: "x" }, "failover").exempt_admission, true);
});

test("a remote host's governor is real: its own numbers, its own core count, its own heavy slots", () => {
  m2.setVitals({ at: 0, cpu: 99, ram: 92, gpu: 0, loadPerCore: 3.1, pressure: 2, swapPct: 95, ncpu: 12, load1: 37.2, swapUsedMb: 3800, swapTotalMb: 4000 });
  const v = m2.vitals();
  assert.equal(v.load.ncpu, 12);
  assert.equal(v.admission.ok, false);
  assert.match((v.admission as any).reason, /^load 37\.2 on 12 cores, memory pressure warning \(swap 95% used\)/);
  assert.equal(m2.slots.size(), 2, "ncpu/6 of THAT machine");
  online = false;
  assert.match((m2.vitals().admission as any).reason, /offline/);
  online = true;
});

test("hostProfiles: a connected host's hello, else what it last reported; nothing heard = none", () => {
  assert.deepEqual(hostProfiles("h_m2"), [{ name: "claude-cand", exists: true }]);
  hosts.create({ id: "h_m7", name: "m7", token_hash: "z".repeat(64), status: "offline" });
  hosts.update("h_m7", { capabilities_json: JSON.stringify({ profiles: [{ name: "claude", dir: "/Users/y/.claude", exists: true }, { name: "claude-b", dir: "/Users/y/.claude-b", exists: false }] }) });
  assert.deepEqual(hostProfiles("h_m7"), [{ name: "claude", exists: true }, { name: "claude-b", exists: false }], "offline: its last report");
  assert.deepEqual(hostProfiles("h_m5"), [], "joined but never reported");
  assert.deepEqual(hostProfiles("local"), [], "the brain routes by its own disk, not by a report");
});

test("sticky: a terminal whose spawn failed on a host made no worktree there — the ticket stays free to place", () => {
  const t = createTicket({ workspace_id: ws.id, repo_id: repo.id, title: "spawned onto a sleeping laptop" } as any);
  const failed = sessions.create({ workspace_id: ws.id, ticket_id: t.id, backend: "claude-code", cwd: "", host_id: "h_m2" } as any);
  sessions.end(failed.id, "spawn failed on host h_m2");
  assert.equal(stickyFor({ ticket_id: t.id }), null, "not sticky to the host it never started on");
  const refused = sessions.create({ workspace_id: ws.id, ticket_id: t.id, backend: "claude-code", cwd: "", host_id: "h_m2" } as any);
  sessions.end(refused.id, "spawn refused: brain path in remote spec");
  assert.equal(stickyFor({ ticket_id: t.id }), null);
  // One that did run there still pins it, as before.
  const ran = sessions.create({ workspace_id: ws.id, ticket_id: t.id, backend: "claude-code", cwd: "/Users/x/wt", host_id: "h_m2" } as any);
  sessions.end(ran.id, "closed");
  assert.equal(stickyFor({ ticket_id: t.id })!.host_id, "h_m2");
});

test("settling: a host whose link came up moments ago sits out auto placement until the window passes", () => {
  const now = 1_000_000;
  assert.equal(settlingMs({ online: true, onlineSince: now - 10_000 }, now, 120_000), 110_000);
  assert.equal(settlingMs({ online: true, onlineSince: now - 120_000 }, now, 120_000), 0);
  assert.equal(settlingMs({ online: true, onlineSince: now - 10_000 }, now, 0), 0, "0 switches it off");
  assert.equal(settlingMs({ online: false, onlineSince: null }, now, 120_000), 0, "offline is ineligible anyway");
  assert.equal(settlingMs(null, now, 120_000), 0);
  // Wired into the candidates (the test env runs with CHRONOS_HOST_SETTLE_MS=0, so m2 reads settled).
  assert.equal(placementCandidates().find((h) => h.id === "h_m2")!.settling_ms, 0);
});

test("the request: hosts that dropped this open are carried as `avoid`", () => {
  assert.deepEqual(placeRequest({ workspace_id: ws.id, avoidHosts: ["h_m2"] }, "operator").avoid, ["h_m2"]);
  assert.equal(placeRequest({ workspace_id: ws.id }, "operator").avoid, undefined);
});

test("power: a host's vitals carry it into the candidate; the brain's is probed (once a minute) only when the preference is on", () => {
  m2.setVitals({ at: Date.now(), cpu: 5, ram: 30, gpu: 0, loadPerCore: 0.1, pressure: 1, swapPct: 10, ncpu: 12, load1: 1.2, swapUsedMb: 400, swapTotalMb: 4000, power: { ac: false, battery: 55 } });
  assert.deepEqual(placementCandidates().find((h) => h.id === "h_m2")!.power, { ac: false, battery: 55 });

  let probes = 0;
  setBrainPowerProbe(() => { probes++; return { ac: true, battery: 80 }; });
  const was = CONFIG.placement.preferPower;
  try {
    CONFIG.placement.preferPower = false;
    assert.equal(placementCandidates()[0].power, null, "off: the brain's power is not read at all");
    assert.equal(probes, 0);
    CONFIG.placement.preferPower = true;
    assert.deepEqual(placementCandidates()[0].power, { ac: true, battery: 80 });
    placementCandidates();
    assert.equal(probes, 1, "cached");
    brainPower(Date.now() + 61_000);
    assert.equal(probes, 2, "re-read after a minute");
  } finally {
    CONFIG.placement.preferPower = was;
    setBrainPowerProbe(null);
  }
});

test("the request: an agent's terminal is background work; the operator's is not", () => {
  assert.equal(placeRequest({ workspace_id: ws.id }, "robert").background, true);
  assert.equal(placeRequest({ workspace_id: ws.id }, "lead:1234abcd").background, true);
  assert.equal(placeRequest({ workspace_id: ws.id }, "operator").background, false);
  assert.equal(placeRequest({ workspace_id: ws.id }, "").background, false);
});

test("clock: the brain measures each host's offset from its hello and vitals timestamps; placement and the reason follow", async () => {
  const { place, ineligible } = await import("./placement.js");
  const now = Date.now();
  // The real case: a host 18 days behind — its vitals' `at` 1,554,713 s before the brain's now.
  m2.setVitals({ at: now - 1_554_713_000, cpu: 3, ram: 41, gpu: 0, loadPerCore: 0.3, pressure: 1, swapPct: 12, ncpu: 12, load1: 3.6, swapUsedMb: 480, swapTotalMb: 4000 }, now);
  const h2 = placementCandidates(now).find((h) => h.id === "h_m2")!;
  assert.equal(h2.clock_skew_ms, 1_554_713_000);
  const r = placeRequest({ workspace_id: ws.id, backend: "claude-code" }, "robert");
  assert.equal(ineligible(h2, r)?.reason, "clock off by 18d (behind) — set the date & time automatically");
  const p = place({ req: r, hosts: calm(now), cfg: CONFIG.machine, reserve: 0, mode: "auto" });
  assert.equal(p.ok && p.host_id, "local");
  // Fixed (set automatically): the next frame says so, and it is a candidate again.
  m2.setVitals({ at: now + 1500, cpu: 3, ram: 41, gpu: 0, loadPerCore: 0.3, pressure: 1, swapPct: 12, ncpu: 12, load1: 3.6, swapUsedMb: 480, swapTotalMb: 4000 }, now + 2000);
  assert.equal(placementCandidates(now + 2000).find((h) => h.id === "h_m2")!.clock_skew_ms, 500);
  // A hello carries `at` too (measured before the first vitals frame); one without it measures nothing.
  const fresh = new RemoteHost("h_tmp", port);
  fresh.setOnline({ ...m2.hello!, host_id: "h_tmp", at: now - 10 * 60_000 } as any, now);
  assert.equal(fresh.clockSkewMs, 10 * 60_000);
  fresh.setOnline({ ...m2.hello!, host_id: "h_tmp" } as any, now);
  assert.equal(fresh.clockSkewMs, null);
});

test("login feedback: a claude run that fails on its login on a host marks host + profile; placement skips it until a NEW login is reported", async () => {
  const { place } = await import("./placement.js");
  const { noteRunLogin } = await import("./auth-feedback.js");
  const { resetHostLoginDead, hostLoginDead } = await import("../login-dead.js");
  const { bus } = await import("../bus.js");
  resetHostLoginDead();
  const now = Date.now();
  m2.setVitals({ at: now, cpu: 3, ram: 41, gpu: 0, loadPerCore: 0.3, pressure: 1, swapPct: 12, ncpu: 12, load1: 3.6, swapUsedMb: 480, swapTotalMb: 4000 }, now);
  // The host's own check says logged in, until early December.
  m2.setInventory({ profiles: [{ name: "claude-cand", dir: "/Users/x/.claude-cand", exists: true, auth: "yes", expires_at: "2026-12-08T17:04:20.918Z" }] as any });
  const r = placeRequest({ workspace_id: ws.id, backend: "claude-code" }, "robert");
  const where = (t: number) => { const p = place({ req: r, hosts: calm(t), cfg: CONFIG.machine, reserve: 100, mode: "auto" }); return p.ok ? p.host_id : p.message; };
  assert.equal(where(now), "h_m2", "the brain's reserve sends it to the host");

  const told: any[] = [];
  const on = (e: any) => { if (e.topic === "host.login_dead") told.push(e); };
  bus.on("event", on);
  try {
    const run = { id: "run-1", host_id: "h_m2", started_at: new Date(now - 60_000).toISOString() };
    // Not a login: nothing marked. Another backend: nothing marked.
    assert.equal(noteRunLogin(run, { workspace_id: ws.id, backend: "claude-code" }, "failed", "tests failed", now), null);
    assert.equal(noteRunLogin(run, { workspace_id: ws.id, backend: "grok" }, "failed", "Login expired · Please run /login", now), null);
    // A wrong clock is not a login: the fix is the date (placement reads the measured offset).
    assert.equal(noteRunLogin(run, { workspace_id: ws.id, backend: "claude-code" }, "failed", "API error: unable to connect to API: SSL certificate is not yet valid. Login expired · Please run /login", now), null);
    assert.equal(noteRunLogin(run, { workspace_id: ws.id, backend: "claude-code" }, "failed", "Login expired · Please run /login", now), "host");
    assert.equal(noteRunLogin({ ...run, id: "run-2" }, { workspace_id: ws.id, backend: "claude-code" }, "failed", "OAuth session expired and could not be refreshed", now + 1), "host");
  } finally {
    bus.off("event", on);
  }
  assert.equal(told.length, 1, "the operator hears once per host + profile");
  assert.deepEqual({ ...told[0] }, { topic: "host.login_dead", host_id: "h_m2", profile: "claude-cand", reason: "Login expired" });
  assert.equal(hostLoginDead("h_m2", "claude-cand", now)!.reason, "OAuth session expired and could not be refreshed");

  const h2 = placementCandidates(now + 2).find((h) => h.id === "h_m2")!;
  assert.deepEqual(h2.profiles.find((p) => p.name === "claude-cand")!.auth, "no");
  assert.match(String(where(now + 2)), /^local$/, "the brain takes it (no other computer can)");

  // The host reports the same login again (its check cannot see the dead refresh token): still marked.
  m2.setInventory({ profiles: [{ name: "claude-cand", dir: "/Users/x/.claude-cand", exists: true, auth: "yes", expires_at: "2026-12-08T17:04:20.918Z" }] as any });
  assert.equal(where(now + 3), "local");
  // Someone ran /login there: a new login end date. Placement goes back.
  m2.setInventory({ profiles: [{ name: "claude-cand", dir: "/Users/x/.claude-cand", exists: true, auth: "yes", expires_at: "2027-01-02T00:00:00.000Z" }] as any });
  assert.equal(where(now + 4), "h_m2");
  assert.equal(hostLoginDead("h_m2", "claude-cand", now + 4), null);

  // A login end date already past is logged out, judged on the BRAIN's clock whatever the host says.
  m2.setInventory({ profiles: [{ name: "claude-cand", dir: "/Users/x/.claude-cand", exists: true, auth: "yes", expires_at: "2001-01-01T00:00:00.000Z" }] as any });
  const exp = placementCandidates(now + 5).find((h) => h.id === "h_m2")!.profiles.find((p) => p.name === "claude-cand")!;
  assert.deepEqual([exp.auth, exp.why], ["no", "login expired 2001-01-01"]);
  m2.setInventory({ profiles: [{ name: "claude-cand", dir: "/Users/x/.claude-cand", exists: true }] as any });
});

test("login feedback: a success on the host + profile, started after the failure, clears it; one started before does not", async () => {
  const { noteRunLogin } = await import("./auth-feedback.js");
  const { resetHostLoginDead, hostLoginDead } = await import("../login-dead.js");
  resetHostLoginDead();
  const now = Date.now();
  noteRunLogin({ id: "r1", host_id: "h_m2", started_at: new Date(now - 1000).toISOString() }, { workspace_id: ws.id, backend: "claude-code" }, "failed", "Not logged in · Please run /login", now);
  noteRunLogin({ id: "r0", host_id: "h_m2", started_at: new Date(now - 5000).toISOString() }, { workspace_id: ws.id, backend: "claude-code" }, "success", null, now + 10);
  assert.ok(hostLoginDead("h_m2", "claude-cand", now + 10), "rode a token from before the failure");
  noteRunLogin({ id: "r2", host_id: "h_m2", started_at: new Date(now + 100).toISOString() }, { workspace_id: ws.id, backend: "claude-code" }, "success", null, now + 200);
  assert.equal(hostLoginDead("h_m2", "claude-cand", now + 200), null);
});

test("login feedback on the brain: a failed run marks the workspace's profile (login-dead.ts); movable work prefers a host; other workspaces untouched", async () => {
  const { noteRunLogin } = await import("./auth-feedback.js");
  const { resetLoginDead } = await import("../login-dead.js");
  resetLoginDead();
  const other = workspaces.create({ slug: "cand-b", name: "CandB", config_dir: path.join(tmp, ".claude-candb"), sandbox_mode: "off" } as any);
  const now = Date.now();
  assert.equal(noteRunLogin({ id: "rb", host_id: "local", started_at: new Date(now - 1000).toISOString() }, { workspace_id: ws.id, backend: "claude-code" }, "failed", "Login reached its time limit · Please run /login", now), "brain");
  assert.equal(placeRequest({ workspace_id: ws.id, backend: "claude-code" }, "robert").brain_login_dead, "Login reached its time limit");
  assert.equal(placeRequest({ workspace_id: other.id, backend: "claude-code" }, "robert").brain_login_dead, null, "another workspace never reads it");
  // A later success there proves it again.
  noteRunLogin({ id: "rc", host_id: null, started_at: new Date(now + 100).toISOString() }, { workspace_id: ws.id, backend: "claude-code" }, "success", null, now + 200);
  assert.equal(placeRequest({ workspace_id: ws.id, backend: "claude-code" }, "robert").brain_login_dead, null);
});
