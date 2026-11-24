import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import { db, hosts, repoCheckouts, repos, workspaces, sessions, LOCAL_HOST_ID } from "../store.js";
import { HostRegistry, normalizeGitRemote, parsePolicy } from "./registry.js";
import { BrainLink, hostInstallMode, hostJoinCommand, hostRepoUrl, hostRoutes, DEFAULT_HOST_REPO_URL, NODE_CHECK } from "./brain-link.js";
import { spawnSync } from "node:child_process";
import { JoinCodes, hashToken, mintHostCredential } from "./join.js";
import { PROTOCOL_VERSION, type Hello } from "./wire.js";
import { MANUAL_GIT_UPDATE, UPDATE_STALE_MS, brainBuild, profileNameOf, remoteAdmission, updateVerdict } from "./view.js";

beforeEach(() => {
  db.exec("DELETE FROM sessions; DELETE FROM repos; DELETE FROM workspaces;");
  db.exec("DELETE FROM hosts WHERE id != 'local'; UPDATE hosts SET policy_json = NULL, name = 'local' WHERE id = 'local';");
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hostlink-reg-"));
// mintJoin makes the brain cert on first use: keep it out of the checkout.
process.env.CHRONOS_HOSTLINK_DIR = tmp();
const hello = (id: string, over: Partial<Hello> = {}): Hello => ({
  t: "hello", proto: PROTOCOL_VERSION, version: "0.2.0", host_id: id, name: "Alices-MacBook", platform: "darwin", arch: "arm64",
  capabilities: { clis: [{ name: "claude", path: "/opt/homebrew/bin/claude", version: "2.0.0" }, { name: "gh", path: null, version: null }], node: "v22.1.0", sandbox: true },
  profiles: [{ name: "claude-acme", dir: "/Users/a/.claude-acme", exists: true }],
  checkouts: [], deny: ["globex"], live: [], ...over,
});

function joinOne(reg: HostRegistry, name = "m2") {
  const c = mintHostCredential();
  reg.add({ host_id: c.host_id, name, token_hash: hashToken(c.token), cert_fp: "ab".repeat(32) });
  return c;
}

// ───────────────────────────── git remotes ─────────────────────────────

test("git remotes: ssh, scp, https, trailing .git and slashes all name one repo", () => {
  const same = [
    "git@github.com:Acme/Widgets.git",
    "git@github.com:acme/widgets",
    "https://github.com/acme/widgets",
    "https://github.com/acme/widgets.git",
    "https://github.com/acme/widgets/",
    "https://user:tok@github.com/acme/widgets.git",
    "ssh://git@github.com/acme/widgets.git",
    "ssh://git@github.com:22/acme/widgets",
    "git+https://github.com/acme/widgets.git",
    "  https://GitHub.com/acme/widgets.git  ",
  ];
  for (const u of same) assert.equal(normalizeGitRemote(u), "github.com/acme/widgets", u);
  assert.equal(normalizeGitRemote("git@git.corp.example:Team/Repo.git"), "git.corp.example/Team/Repo", "self-hosted keeps path case");
  assert.equal(normalizeGitRemote("https://gitlab.com/group/sub/repo.git"), "gitlab.com/group/sub/repo", "subgroups keep every segment");
  assert.notEqual(normalizeGitRemote("git@github.com:acme/widgets"), normalizeGitRemote("git@github.com:acme/widgets-2"));
  for (const bad of [null, undefined, "", "/Users/a/src/widgets", "not a url", "https://github.com/"]) assert.equal(normalizeGitRemote(bad as any), null, String(bad));
});

// ───────────────────────────── registry ─────────────────────────────

test("join stores only a hash; verify is by id + token; a disabled or revoked host is refused", () => {
  const reg = new HostRegistry();
  const c = joinOne(reg);
  const row = hosts.get(c.host_id)!;
  assert.equal(row.status, "offline");
  assert.equal(row.platform, "unknown");
  assert.ok(!JSON.stringify(row).includes(c.token));
  assert.equal(reg.verify(c.host_id, c.token)?.id, c.host_id);
  assert.equal(reg.verify(c.host_id, "wrong"), null);
  assert.equal(reg.verify("h_nobody", c.token), null);
  assert.equal(reg.verify(LOCAL_HOST_ID, c.token), null, "nobody logs in as the brain");
  hosts.update(c.host_id, { status: "disabled" });
  assert.equal(reg.verify(c.host_id, c.token), null, "paused from the Desk");
  hosts.update(c.host_id, { status: "offline" });
  assert.equal(reg.revoke(c.host_id), true);
  assert.equal(reg.verify(c.host_id, c.token), null);
  assert.deepEqual([hosts.get(c.host_id)!.status, hosts.get(c.host_id)!.token_hash], ["disabled", null]);
  assert.equal(reg.revoke(c.host_id), false, "already revoked");
  assert.equal(reg.revoke(LOCAL_HOST_ID), false);
});

test("hello records capabilities and goes online; link down goes offline; draining survives both", () => {
  const reg = new HostRegistry();
  const c = joinOne(reg);
  reg.hello(c.host_id, hello(c.host_id));
  let row = hosts.get(c.host_id)!;
  assert.equal(row.status, "online");
  assert.equal(row.name, "m2", "hello never renames: the operator's name stands");
  assert.equal(row.platform, "darwin");
  assert.ok(row.last_seen_at);
  const caps = JSON.parse(row.capabilities_json!);
  assert.equal(caps.hostname, "Alices-MacBook");
  assert.deepEqual(caps.veto, ["globex"]);
  assert.equal(caps.version, "0.2.0");
  assert.equal(caps.clis.length, 2);
  assert.equal(caps.profiles[0].name, "claude-acme");

  reg.offline(c.host_id);
  assert.equal(hosts.get(c.host_id)!.status, "offline");

  hosts.update(c.host_id, { status: "draining" });
  reg.hello(c.host_id, hello(c.host_id));
  assert.equal(hosts.get(c.host_id)!.status, "draining", "the operator's drain outlives a reconnect");
  reg.offline(c.host_id);
  row = hosts.get(c.host_id)!;
  assert.equal(row.status, "draining", "…and a disconnect");
});

test("boot: no remote host is online before its link says hello", () => {
  const reg = new HostRegistry();
  const a = joinOne(reg, "a"), b = joinOne(reg, "b");
  reg.hello(a.host_id, hello(a.host_id));
  hosts.update(b.host_id, { status: "draining" });
  reg.bootReconcile();
  assert.equal(hosts.get(a.host_id)!.status, "offline");
  assert.equal(hosts.get(b.host_id)!.status, "draining");
  assert.equal(hosts.get(LOCAL_HOST_ID)!.status, "online");
});

test("hello's checkouts become repo_checkouts, matched by normalized remote across workspaces", () => {
  const reg = new HostRegistry();
  const c = joinOne(reg);
  const w1 = workspaces.create({ slug: "acme", name: "Acme", config_dir: "/tmp/.claude-acme" });
  const w2 = workspaces.create({ slug: "side", name: "Side", config_dir: "/tmp/.claude" });
  const r1 = repos.create({ workspace_id: w1.id, name: "widgets", path: "/brain/widgets", git_remote: "git@github.com:acme/widgets.git" });
  const r2 = repos.create({ workspace_id: w2.id, name: "widgets", path: "/brain/widgets", git_remote: "https://github.com/acme/widgets" });
  const r3 = repos.create({ workspace_id: w1.id, name: "api", path: "/brain/api", git_remote: "https://github.com/acme/api.git" });
  reg.hello(c.host_id, hello(c.host_id, {
    checkouts: [
      { path: "/Users/a/src/widgets", remote_url: "https://github.com/Acme/widgets.git" },
      { path: "/Users/a/src/widgets-copy", remote_url: "git@github.com:acme/widgets" },
      { path: "/Users/a/src/other", remote_url: "https://github.com/else/other" },
      { path: "/Users/a/src/noremote", remote_url: null },
    ],
  }));
  const mine = repoCheckouts.forHost(c.host_id).map((x) => [x.repo_id, x.path]).sort();
  assert.deepEqual(mine, [[r1.id, "/Users/a/src/widgets"], [r2.id, "/Users/a/src/widgets"]].sort());
  assert.ok(repoCheckouts.get(r1.id, c.host_id)!.scanned_at);
  assert.equal(repoCheckouts.get(r1.id, LOCAL_HOST_ID)!.path, "/brain/widgets", "the brain's own checkout is untouched");
  assert.equal(repoCheckouts.get(r3.id, c.host_id), undefined);

  // The next hello is the whole list: a checkout the host stopped reporting is gone.
  reg.hello(c.host_id, hello(c.host_id, { checkouts: [{ path: "/Users/a/src/api", remote_url: "git@github.com:acme/api.git" }] }));
  assert.deepEqual(repoCheckouts.forHost(c.host_id).map((x) => x.repo_id), [r3.id]);
  assert.throws(() => repoCheckouts.replaceForHost(LOCAL_HOST_ID, []), /mirror repos\.path/);
});

test("Phase 2's hosts.json moves into the table once, revoked stays revoked, and the file stays", () => {
  const dir = tmp();
  const file = path.join(dir, "hosts.json");
  const a = mintHostCredential(), b = mintHostCredential();
  fs.writeFileSync(file, JSON.stringify([
    { host_id: a.host_id, name: "m2", token_hash: hashToken(a.token), created_at: Date.parse("2026-09-20T10:00:00Z") },
    { host_id: b.host_id, name: "old", token_hash: hashToken(b.token), created_at: 1, revoked_at: 2 },
    { host_id: "local", name: "evil", token_hash: hashToken("x"), created_at: 1 },
    { nonsense: true },
  ]));
  const reg = new HostRegistry();
  assert.equal(reg.importLegacy(file), 2);
  assert.equal(reg.verify(a.host_id, a.token)?.name, "m2", "an imported host keeps working with its old token");
  assert.equal(hosts.get(a.host_id)!.created_at, "2026-09-20T10:00:00.000Z");
  assert.deepEqual([hosts.get(b.host_id)!.status, hosts.get(b.host_id)!.token_hash], ["disabled", null]);
  assert.equal(hosts.get(LOCAL_HOST_ID)!.token_hash, null, "a file can never give the brain a token");
  assert.equal(reg.importLegacy(file), 0, "second boot imports nothing");
  assert.ok(fs.existsSync(file));
  assert.equal(reg.importLegacy(path.join(dir, "missing.json")), 0);
  fs.writeFileSync(path.join(dir, "bad.json"), "{nope");
  assert.equal(reg.importLegacy(path.join(dir, "bad.json")), 0);
});

test("small readers: policy JSON, profile names, remote admission", () => {
  assert.deepEqual(parsePolicy(null), { deny: [] });
  assert.deepEqual(parsePolicy("{bad"), { deny: [] });
  assert.deepEqual(parsePolicy('{"deny":["a",3,"b"]}'), { deny: ["a", "b"] });
  assert.equal(profileNameOf("/Users/a/.claude-acme"), "claude-acme");
  assert.equal(profileNameOf(null), null);
  const v = { at: 1, cpu: 10, ram: 50, gpu: null, loadPerCore: 0.2, pressure: 1 as const, swapPct: 5 };
  assert.deepEqual(remoteAdmission(v, { enabled: true, maxLoadPerCore: 1.5, maxSwapUsedPct: 70 } as any), { ok: true });
  assert.equal(remoteAdmission({ ...v, pressure: 4 }, { enabled: true, maxLoadPerCore: 1.5, maxSwapUsedPct: 70 } as any).ok, false);
  assert.equal(remoteAdmission(null, { enabled: true, maxLoadPerCore: 1.5, maxSwapUsedPct: 70 } as any).ok, false);
});

// ───────────────────────────── the join command ─────────────────────────────

test("the join command checks node first, then clones (or resets) the repo into \"$HOME/…\", installs, and joins", () => {
  const cmd = hostJoinCommand("wss://192.168.1.20:7779/host", "CHR1-abc_DEF-1", "https://github.com/leorfer23/getchronos", "git");
  assert.equal(
    cmd,
    `${NODE_CHECK} && D="$HOME/.chronos-host/app" && { [ -d "$D/.git" ] && git -C "$D" fetch -q origin main && git -C "$D" reset -q --hard FETCH_HEAD || git clone -q https://github.com/leorfer23/getchronos "$D"; } && cd "$D" && npm ci --no-audit --no-fund && npm run host -- join wss://192.168.1.20:7779/host CHR1-abc_DEF-1`,
  );
  assert.ok(cmd.startsWith("node -e "), "node is checked before anything is downloaded");
  // No bare ~ anywhere after the node check: a pasted ~ inside quotes is not expanded.
  assert.doesNotMatch(cmd.slice(NODE_CHECK.length), /~/);
  assert.match(hostJoinCommand("wss://x/host", "a'b;rm -rf ~", "r", "git"), /join wss:\/\/x\/host 'a'\\''b;rm -rf ~'$/, "anything odd is single-quoted");
  // `npm run host` enters through the dependency-free preflight, then tsx.
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
  assert.equal(pkg.scripts.host, "node bin/getchronos.mjs host");
  assert.ok(pkg.devDependencies.tsx, "npm ci installs tsx (a devDependency) by default");
  assert.equal(hostRepoUrl({ CHRONOS_HOST_REPO_URL: "https://git.example/me/fork" } as any), "https://git.example/me/fork");
  assert.equal(hostRepoUrl({} as any), DEFAULT_HOST_REPO_URL, "package.json's repository, normalized");
});

test("the join command, npm flavour: npx the brain's own version; CHRONOS_HOST_INSTALL picks, git by default", () => {
  assert.equal(
    hostJoinCommand("wss://desk.example.com/host", "CHR1-x", "r", "npm", "0.3.1"),
    `${NODE_CHECK} && npx -y getchronos@0.3.1 host join wss://desk.example.com/host CHR1-x`,
  );
  assert.equal(hostInstallMode({} as any), "git");
  assert.equal(hostInstallMode({ CHRONOS_HOST_INSTALL: "npm" } as any), "npm");
  assert.equal(hostInstallMode({ CHRONOS_HOST_INSTALL: "brew" } as any), "git");
});

test("mintJoin: Anywhere command carries CF_ACCESS from the brain env; Same network does not", () => {
  const prev = { id: process.env.CF_ACCESS_CLIENT_ID, secret: process.env.CF_ACCESS_CLIENT_SECRET };
  process.env.CF_ACCESS_CLIENT_ID = "brain-cid.access";
  process.env.CF_ACCESS_CLIENT_SECRET = "brain-secret";
  try {
    const tun = new BrainLink({ creds: new HostRegistry(), codes: new JoinCodes(), publicUrls: () => ["wss://desk.example.com/host"] });
    const m = tun.mintJoin({ name: "m5" });
    assert.match(m.commands.tunnel!, /^CF_ACCESS_CLIENT_ID=brain-cid\.access CF_ACCESS_CLIENT_SECRET=brain-secret /);
    assert.match(m.commands.tunnel!, /join wss:\/\/desk\.example\.com\/host CHR1-/);
    assert.equal(m.commands.lan, null);
  } finally {
    if (prev.id === undefined) delete process.env.CF_ACCESS_CLIENT_ID; else process.env.CF_ACCESS_CLIENT_ID = prev.id;
    if (prev.secret === undefined) delete process.env.CF_ACCESS_CLIENT_SECRET; else process.env.CF_ACCESS_CLIENT_SECRET = prev.secret;
  }
});

test("the node check: exits 0 on this node, 1 with the fix on one outside 22–26", () => {
  const script = /node -e '(.*)'$/.exec(NODE_CHECK)![1];
  assert.equal(spawnSync(process.execPath, ["-e", script]).status, 0);
  const fake = script.replace("process.versions.node", '"20.11.1"');
  const r = spawnSync(process.execPath, ["-e", fake], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Chronos needs Node 22-26, this is 20\.11\.1\. Fix: brew install node@24/);
});

test("a join code's commands: LAN only with the listener up, tunnel only with a public URL", () => {
  const prev = { id: process.env.CF_ACCESS_CLIENT_ID, secret: process.env.CF_ACCESS_CLIENT_SECRET };
  delete process.env.CF_ACCESS_CLIENT_ID;
  delete process.env.CF_ACCESS_CLIENT_SECRET;
  try {
    const none = new BrainLink({ creds: new HostRegistry(), codes: new JoinCodes(), publicUrls: () => [] });
    const m0 = none.mintJoin();
    assert.deepEqual(m0.commands, { lan: null, tunnel: null });
    const tun = new BrainLink({ creds: new HostRegistry(), codes: new JoinCodes(), publicUrls: () => ["wss://desk.example.com/host"] });
    const m1 = tun.mintJoin({ name: "m5" });
    assert.equal(m1.commands.lan, null);
    assert.match(m1.commands.tunnel!, /npm run host -- join wss:\/\/desk\.example\.com\/host CHR1-/);
    assert.doesNotMatch(m1.commands.tunnel!, /CF_ACCESS/);
    assert.equal(m1.command, m1.commands.tunnel);
  } finally {
    if (prev.id === undefined) delete process.env.CF_ACCESS_CLIENT_ID; else process.env.CF_ACCESS_CLIENT_ID = prev.id;
    if (prev.secret === undefined) delete process.env.CF_ACCESS_CLIENT_SECRET; else process.env.CF_ACCESS_CLIENT_SECRET = prev.secret;
  }
});

// ───────────────────────────── the admin API ─────────────────────────────

async function serve(link: BrainLink) {
  const app = express();
  app.use(express.json());
  app.use("/api", hostRoutes((req, res, next) => (req.get("x-mc-admin") === "adm" ? next() : res.status(403).end()), () => link));
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as any).port;
  const call = async (method: string, p: string, body?: unknown, admin = "adm") => {
    const r = await fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { "x-mc-admin": admin, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: r.status === 403 ? null : await r.json() };
  };
  return { call, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

test("GET /api/hosts: every computer, the brain first, no token hash anywhere, checklist per workspace", async () => {
  const reg = new HostRegistry();
  const link = new BrainLink({ creds: reg, codes: new JoinCodes(), publicUrls: () => [] });
  const c = joinOne(reg);
  const gone = joinOne(reg, "gone");
  reg.revoke(gone.host_id);
  const w = workspaces.create({ slug: "acme", name: "Acme", config_dir: "/Users/a/.claude-acme" });
  const g = workspaces.create({ slug: "globex", name: "Globex", config_dir: "/Users/a/.claude-globex" });
  const r = repos.create({ workspace_id: w.id, name: "widgets", path: "/brain/widgets", git_remote: "git@github.com:acme/widgets.git" });
  reg.hello(c.host_id, hello(c.host_id, { checkouts: [{ path: "/Users/a/src/widgets", remote_url: "https://github.com/acme/widgets" }] }));
  hosts.update(c.host_id, { policy_json: JSON.stringify({ deny: [] }) });
  const s = sessions.create({ workspace_id: w.id, cwd: "/tmp" } as any);
  db.prepare("UPDATE sessions SET host_id = ?, status = 'live' WHERE id = ?").run(c.host_id, s.id);

  const api = await serve(link);
  try {
    assert.equal((await api.call("GET", "/hosts", undefined, "nope")).status, 403);
    const { status, body } = await api.call("GET", "/hosts");
    assert.equal(status, 200);
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes("token_hash") && !raw.includes(hosts.get(c.host_id)!.token_hash!), "no token hash, by key or by value");
    assert.ok(!raw.includes("cert_fp"));
    assert.deepEqual(body.hosts.map((h: any) => h.id), [LOCAL_HOST_ID, c.host_id], "revoked hosts are not computers any more");
    const [local, m2] = body.hosts;
    assert.equal(local.is_brain, true);
    assert.equal(local.connected, true);
    assert.ok(Array.isArray(local.vitals.history));
    assert.equal(m2.connected, false, "no live link in this test");
    assert.equal(m2.status, "online", "the column; `connected` is the link");
    assert.equal(m2.version, "0.2.0");
    assert.equal(m2.live_sessions, 1);
    assert.deepEqual(m2.admission, { ok: false, reason: "offline" });
    assert.deepEqual(m2.checklist.clis, [{ name: "claude", ok: true, version: "2.0.0" }, { name: "gh", ok: false, version: null }]);
    assert.deepEqual(m2.checklist.veto, ["globex"]);
    const acme = m2.checklist.workspaces.find((x: any) => x.id === w.id);
    assert.deepEqual(acme, { id: w.id, slug: "acme", name: "Acme", allowed: true, denied_by: null, profile: { name: "claude-acme", ok: true }, repos: [{ id: r.id, name: "widgets", path: "/Users/a/src/widgets" }] });
    const globex = m2.checklist.workspaces.find((x: any) => x.id === g.id);
    assert.equal(globex.allowed, false);
    assert.equal(globex.denied_by, "veto");
    assert.deepEqual(globex.profile, { name: "claude-globex", ok: false });
  } finally {
    await api.close();
  }
});

test("PATCH /api/hosts/:id: validated; policy, name, drain, enable, disable; the brain can't be drained", async () => {
  const reg = new HostRegistry();
  const link = new BrainLink({ creds: reg, codes: new JoinCodes(), publicUrls: () => [] });
  const c = joinOne(reg);
  const w = workspaces.create({ slug: "acme", name: "Acme", config_dir: "/tmp/a" });
  const api = await serve(link);
  const id = c.host_id;
  try {
    for (const bad of [{}, { status: "offline" }, { status: "banana" }, { name: "" }, { name: "x;rm" }, { policy: { deny: "acme" } }, { policy: { deny: [], extra: 1 } }, { token_hash: "x" }, { reserve: { cpu: -1 } }]) {
      const r = await api.call("PATCH", `/hosts/${id}`, bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.match(r.body.error, /invalid request body/);
    }
    assert.equal((await api.call("PATCH", `/hosts/${id}`, { policy: { deny: ["nope"] } })).status, 400, "unknown workspace");
    assert.equal((await api.call("PATCH", "/hosts/h_nobody", { name: "x" })).status, 404);
    assert.equal((await api.call("PATCH", `/hosts/${id}`, { name: "x" }, "wrong")).status, 403);

    let r = await api.call("PATCH", `/hosts/${id}`, { name: "Studio M2", policy: { deny: [w.id, "acme", w.id] }, reserve: { ram_gb: 4 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.name, "Studio M2");
    assert.deepEqual(r.body.policy, { deny: [w.id, "acme"] });
    assert.deepEqual(JSON.parse(hosts.get(id)!.policy_json!), { deny: [w.id, "acme"] }, "the contract shape: {deny:[…]}");
    assert.deepEqual(r.body.reserve, { ram_gb: 4 });
    assert.equal(r.body.checklist.workspaces[0].denied_by, "policy");

    r = await api.call("PATCH", `/hosts/${id}`, { status: "draining" });
    assert.equal(r.body.status, "draining");
    r = await api.call("PATCH", `/hosts/${id}`, { status: "online" });
    assert.equal(r.body.status, "offline", "enabled, but the column waits for the link");
    r = await api.call("PATCH", `/hosts/${id}`, { status: "disabled" });
    assert.equal(r.body.status, "disabled");
    assert.equal(reg.verify(id, c.token), null, "disabled refuses the token");
    await api.call("PATCH", `/hosts/${id}`, { status: "online" });
    assert.equal(reg.verify(id, c.token)?.id, id, "…and enabling takes it back, unlike a revoke");

    assert.equal((await api.call("PATCH", `/hosts/${LOCAL_HOST_ID}`, { status: "draining" })).status, 400);
    r = await api.call("PATCH", `/hosts/${LOCAL_HOST_ID}`, { name: "M3 Pro" });
    assert.equal(r.body.name, "M3 Pro");
    assert.equal(r.body.is_brain, true);

    assert.equal((await api.call("DELETE", `/hosts/${LOCAL_HOST_ID}`)).status, 400);
    assert.deepEqual((await api.call("DELETE", `/hosts/${id}`)).body, { revoked: true });
    assert.equal((await api.call("PATCH", `/hosts/${id}`, { status: "online" })).status, 404, "a revoked host is gone for good");
  } finally {
    await api.close();
  }
});

// ───────────────────────────── phase 6: update available ─────────────────────────────

test("updateVerdict: git hosts compare commits, npm hosts versions, pre-phase-6 hosts are behind by construction", () => {
  const brain = { version: "0.2.0", commit: "b".repeat(40) };
  const host = (over: Partial<{ version: string | null; commit: string | null; install: any; connected: boolean }>) => ({ version: "0.2.0", commit: "b".repeat(40), install: "git" as const, connected: true, ...over });
  assert.deepEqual(updateVerdict(brain, host({})), { available: false, supported: true, target: brain, manual: null, status: null });
  assert.equal(updateVerdict(brain, host({ commit: "a".repeat(40) })).available, true);
  assert.equal(updateVerdict(brain, host({ commit: "a".repeat(40), connected: false })).supported, false, "an offline host cannot be asked");
  assert.equal(updateVerdict({ ...brain, commit: null }, host({})).supported, false, "a brain without a commit cannot lead a git host");
  assert.equal(updateVerdict(brain, host({ install: "npm", version: "0.1.0", commit: null })).available, true);
  assert.equal(updateVerdict(brain, host({ install: "npm", commit: null })).available, false);
  const dev = updateVerdict(brain, host({ install: "dev", commit: "a".repeat(40) }));
  assert.deepEqual([dev.available, dev.supported, dev.manual], [true, false, null]);
  const old = updateVerdict(brain, host({ install: null, commit: null }));
  assert.deepEqual([old.available, old.supported, old.manual], [true, false, MANUAL_GIT_UPDATE]);
  assert.equal(updateVerdict(brain, host({ version: null, install: null })).available, false, "never reported: nothing to compare");
  // An update nobody has heard of for 20 minutes is shown as failed, with where to look.
  const rec = { id: "u1", target: brain, state: "running" as const, step: "npm ci", at: 0 };
  const stale = updateVerdict(brain, host({ commit: "a".repeat(40) }), rec, UPDATE_STALE_MS + 1);
  assert.equal(stale.status?.state, "failed");
  assert.match(stale.status!.error!, /host\.err\.log/);
  assert.equal(updateVerdict(brain, host({}), rec, 1000).status?.state, "running");
});

test("POST /api/hosts/:id/update and /hosts/update-all: admin only; the brain, an offline host and an unknown one are refused", async () => {
  const reg = new HostRegistry();
  const link = new BrainLink({ creds: reg, codes: new JoinCodes(), publicUrls: () => [] });
  const c = joinOne(reg);
  reg.hello(c.host_id, hello(c.host_id));
  const api = await serve(link);
  try {
    assert.equal((await api.call("POST", `/hosts/${c.host_id}/update`, {}, "nope")).status, 403);
    const brainRow = await api.call("POST", "/hosts/local/update", {});
    assert.equal(brainRow.status, 400);
    assert.match(brainRow.body.error, /npm run deploy/);
    const off = await api.call("POST", `/hosts/${c.host_id}/update`, {});
    assert.equal(off.status, 409);
    assert.match(off.body.error, /not connected/);
    assert.equal((await api.call("POST", "/hosts/h_nope/update", {})).status, 409);
    const all = await api.call("POST", "/hosts/update-all", {});
    assert.deepEqual(all.body, { started: [], skipped: [] }, "only connected computers are asked");
    const view = (await api.call("GET", "/hosts")).body.hosts.find((h: any) => h.id === c.host_id);
    assert.equal(view.install, null, "the fixture hello predates phase 6");
    assert.equal(view.update.available, true);
    assert.equal(view.update.supported, false);
    const local = (await api.call("GET", "/hosts")).body.hosts.find((h: any) => h.is_brain);
    assert.equal(local.update, null);
    assert.equal(local.version, brainBuild().version);
  } finally {
    await api.close();
  }
});

// ───────────────────────────── protocol 1.5: inventory between hellos ─────────────────────────────

import { inventoryDiff } from "./inventory-diff.js";
import { ghDirsFrom } from "./gh-dirs.js";
import { checklistFor } from "./view.js";

test("inventory: replaces what drifts, re-matches checkouts, keeps the rest; a later hello keeps gh", () => {
  const reg = new HostRegistry();
  const c = joinOne(reg);
  reg.hello(c.host_id, hello(c.host_id));
  const w = workspaces.create({ slug: "acme", name: "Acme", config_dir: "/tmp/.claude-acme" });
  const r = repos.create({ workspace_id: w.id, name: "widgets", path: "/brain/widgets", git_remote: "git@github.com:acme/widgets.git" });
  const res = reg.inventory(c.host_id, {
    profiles: [{ name: "claude-acme", dir: "/Users/a/.claude-acme", exists: true, auth: "no" }],
    checkouts: [{ path: "/Users/a/GitHub/widgets", remote_url: "https://github.com/acme/widgets" }],
    gh: [{ dir: "~/.config/gh-acme", workspaces: ["acme"], auth: "yes", account: "acme-bot" }],
  })!;
  assert.equal(res.before?.profiles[0].auth, undefined);
  assert.equal(res.after.profiles[0].auth, "no");
  assert.equal(res.after.clis[0].name, "claude", "clis not in the push: kept");
  assert.equal(res.after.version, "0.2.0");
  assert.deepEqual(repoCheckouts.forHost(c.host_id).map((x) => x.repo_id), [r.id]);
  const ck = checklistFor(hosts.get(c.host_id)!, JSON.parse(hosts.get(c.host_id)!.capabilities_json!));
  assert.deepEqual(ck.profiles, [{ name: "claude-acme", ok: false, auth: "no" }], "a logged-out profile is not ok");
  assert.equal(ck.workspaces.find((x) => x.slug === "acme")!.profile!.ok, false);
  assert.deepEqual(ck.gh, [{ dir: "~/.config/gh-acme", workspaces: ["acme"], auth: "yes", account: "acme-bot" }]);
  // Reconnect: hello rewrites capabilities but has no gh — the last report stays until the next push.
  reg.hello(c.host_id, hello(c.host_id));
  assert.equal(JSON.parse(hosts.get(c.host_id)!.capabilities_json!).gh[0].account, "acme-bot");
  assert.equal(reg.inventory(LOCAL_HOST_ID, { clis: [] }), undefined);
});

test("checklist: a login failure seen on that host, or a login end date already past, shows the profile logged out — and why", async () => {
  const { markHostLoginDead, resetHostLoginDead } = await import("../login-dead.js");
  resetHostLoginDead();
  const reg = new HostRegistry();
  const c = joinOne(reg);
  reg.hello(c.host_id, hello(c.host_id));
  reg.inventory(c.host_id, {
    profiles: [
      { name: "claude-a", dir: "/Users/a/.claude-a", exists: true, auth: "yes", expires_at: "2099-01-01T00:00:00.000Z" },
      { name: "claude-b", dir: "/Users/a/.claude-b", exists: true, auth: "yes", expires_at: "2001-01-01T00:00:00.000Z" },
    ],
  });
  const ck = () => checklistFor(hosts.get(c.host_id)!, JSON.parse(hosts.get(c.host_id)!.capabilities_json!));
  assert.deepEqual(ck().profiles, [
    { name: "claude-a", ok: true, auth: "yes", expires_at: "2099-01-01T00:00:00.000Z" },
    { name: "claude-b", ok: false, auth: "no", why: "login expired 2001-01-01", expires_at: "2001-01-01T00:00:00.000Z" },
  ]);
  markHostLoginDead(c.host_id, "claude-a", "Login expired", { expires_at: "2099-01-01T00:00:00.000Z" });
  assert.deepEqual(ck().profiles[0], { name: "claude-a", ok: false, auth: "no", why: "Login expired", expires_at: "2099-01-01T00:00:00.000Z" });
  // A mark is per host: the same profile name on the brain or another host is untouched.
  const other = joinOne(reg);
  reg.hello(other.host_id, hello(other.host_id));
  reg.inventory(other.host_id, { profiles: [{ name: "claude-a", dir: "/Users/b/.claude-a", exists: true, auth: "yes" }] });
  assert.equal(checklistFor(hosts.get(other.host_id)!, JSON.parse(hosts.get(other.host_id)!.capabilities_json!)).profiles[0].ok, true);
  resetHostLoginDead();
});

test("inventory diff: the same profile logged in with a new end date is a fresh login (someone ran /login)", () => {
  const p = (expires_at?: string) => ({ profiles: [{ name: "claude", dir: "/u/.claude", exists: true, auth: "yes" as const, ...(expires_at ? { expires_at } : {}) }] });
  assert.deepEqual(inventoryDiff(p("2026-12-01T00:00:00.000Z"), p("2026-12-24T00:00:00.000Z")), ["profile claude logged in again"]);
  assert.deepEqual(inventoryDiff(p("2026-12-01T00:00:00.000Z"), p("2026-12-01T00:00:00.000Z")), []);
  assert.deepEqual(inventoryDiff(p(), p("2026-12-01T00:00:00.000Z")), [], "a first report of the date is not a change");
});

test("inventory diff names what changed — profiles, logins, CLIs, clones, gh — and nothing when nothing did", () => {
  const before = {
    clis: [{ name: "claude", path: "/b/claude", version: "2.0" }, { name: "grok", path: "/b/grok", version: "1", auth: "no" as const }],
    profiles: [{ name: "claude", dir: "/u/.claude", exists: true, auth: "yes" as const }, { name: "claude-old", dir: "/u/.claude-old", exists: true }],
    checkouts: [{ path: "/u/GitHub/web", remote_url: null }],
    gh: [{ dir: "default", workspaces: [], auth: "no" as const }],
  };
  assert.deepEqual(inventoryDiff(before, before), []);
  const after = {
    clis: [{ name: "claude", path: "/b/claude", version: "2.1" }, { name: "grok", path: "/b/grok", version: "1", auth: "yes" as const }, { name: "gh", path: "/b/gh", version: "2" }],
    profiles: [{ name: "claude", dir: "/u/.claude", exists: true, auth: "yes" as const }, { name: "claude-acme", dir: "/u/.claude-acme", exists: true, auth: "unknown" as const }],
    checkouts: [{ path: "/u/GitHub/api", remote_url: null }],
    gh: [{ dir: "default", workspaces: [], auth: "yes" as const }],
  };
  assert.deepEqual(inventoryDiff(before, after), [
    "profile claude-acme appeared (login unknown)",
    "profile claude-old is gone",
    "claude updated",
    "grok logged in",
    "gh installed",
    "checked out api",
    "no longer has web",
    "gh default logged in",
  ]);
  assert.deepEqual(inventoryDiff({ ...before, gh: undefined }, before), [], "gh's first report is not a change");
});

test("gh dirs for a host: one per distinct GH_CONFIG_DIR, home-relative, brain-policy-denied workspaces left out", () => {
  const env: Record<string, NodeJS.ProcessEnv> = {
    a: { GH_CONFIG_DIR: "/Users/op/.config/gh-acme" },
    b: { GH_CONFIG_DIR: "/Users/op/.config/gh-acme" },
    c: { GH_CONFIG_DIR: "/Users/op/.config/gh-cedar" },
    d: {},
    e: { GH_CONFIG_DIR: "/opt/shared/gh" },
  };
  const list = Object.keys(env).map((k) => ({ id: `id-${k}`, slug: k }));
  assert.deepEqual(ghDirsFrom(list, (w) => env[w.slug], ["c"], "/Users/op"), [
    { dir: "/opt/shared/gh", workspaces: ["e"] },
    { dir: "~/.config/gh-acme", workspaces: ["a", "b"] },
  ]);
  assert.deepEqual(ghDirsFrom(list, () => { throw new Error("unreadable"); }, [], "/Users/op"), []);
});
