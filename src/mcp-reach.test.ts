import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configuredServers, mcpNeeds, mcpReach, statusFromGet } from "./mcp-reach.js";
import { resetMcpCache, withMcp } from "./hostd/inventory.js";

const profile = (servers: Record<string, unknown>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-reach-"));
  // A project-scoped server must not count: placement compares the profile's own servers.
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ mcpServers: servers, projects: { "/x": { mcpServers: { other: { type: "http", url: "u" } } } } }));
  return dir;
};

test("statusFromGet reads the Status line of claude mcp get", () => {
  assert.equal(statusFromGet("atlassian:\n  Status: \x1b[32m✔ Connected\x1b[0m\n"), "connected");
  assert.equal(statusFromGet("  Status: ! Needs authentication"), "needs_auth");
  assert.equal(statusFromGet("  Status: ✘ Failed to connect"), "failed");
  assert.equal(statusFromGet("No MCP server found with name: x"), "unknown");
});

test("configuredServers: the profile's own servers only, by transport; a broken file is none", () => {
  const dir = profile({ slack: { type: "http", url: "https://mcp.slack.com/mcp" }, bq: { type: "stdio", command: "node" }, legacy: { command: "x" }, sse: { type: "sse", url: "u" } });
  assert.deepEqual(configuredServers(dir), [
    { name: "bq", transport: "stdio" }, { name: "legacy", transport: "stdio" }, { name: "slack", transport: "http" }, { name: "sse", transport: "http" },
  ]);
  fs.writeFileSync(path.join(dir, ".claude.json"), "{nope");
  assert.deepEqual(configuredServers(dir), []);
});

test("mcpReach asks only the HTTP servers, as that profile, with no borrowed credential", async () => {
  const dir = profile({ slack: { type: "http", url: "u" }, atlassian: { type: "http", url: "u" }, chrome: { type: "stdio", command: "/x.sh" } });
  const calls: Array<{ args: string[]; vars: Record<string, string | undefined> }> = [];
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "not-for-this-profile";
  const fake = async (_cmd: string, args: string[], o?: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ args, vars: { dir: o?.env?.CLAUDE_CONFIG_DIR, token: o?.env?.CLAUDE_CODE_OAUTH_TOKEN } });
    return { code: 0, stdout: args[2] === "slack" ? "Status: ✔ Connected" : "Status: ! Needs authentication", stderr: "" };
  };
  try {
    const r = await mcpReach(dir, { run: fake, claudeBin: "/bin/claude" });
    assert.deepEqual(r, [
      { name: "atlassian", ok: false, status: "needs_auth" },
      { name: "chrome", ok: true, status: "configured" },
      { name: "slack", ok: true, status: "connected" },
    ]);
    assert.deepEqual(calls.map((c) => c.args.join(" ")).sort(), ["mcp get atlassian", "mcp get slack"]);
    for (const c of calls) assert.deepEqual(c.vars, { dir, token: undefined });
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
  }
  assert.equal(await mcpReach(dir, { run: fake, claudeBin: null }), null);
  assert.equal(await mcpReach(path.join(dir, "missing"), { run: fake, claudeBin: "/bin/claude" }), null);
});

test("mcpNeeds: the brain's working servers, less Chronos's own and the workspace's denied ones", () => {
  const brain = [
    { name: "slack", ok: true, status: "connected" as const }, { name: "fff", ok: true, status: "configured" as const },
    { name: "metabase", ok: false, status: "needs_auth" as const }, { name: "mixpanel", ok: true, status: "connected" as const },
    { name: "atlassian", ok: true, status: "connected" as const },
  ];
  assert.deepEqual(mcpNeeds(brain, ["mixpanel"]), ["atlassian", "slack"]);
  assert.equal(mcpNeeds(null), null);
});

test("withMcp: one answer per profile per TTL; a missing profile or no claude goes without", async () => {
  resetMcpCache();
  const dir = profile({ slack: { type: "http", url: "u" } });
  let n = 0;
  const fake = async () => { n++; return { code: 0, stdout: "Status: ✔ Connected", stderr: "" }; };
  const list = [{ name: "claude-acme", dir, exists: true }, { name: "gone", dir: path.join(dir, "nope"), exists: false }];
  const a = await withMcp(list, { run: fake, claudeBin: "/bin/claude", now: 1000, ttlMs: 60_000 });
  assert.deepEqual(a[0].mcp, [{ name: "slack", ok: true, status: "connected" }]);
  assert.equal(a[1].mcp, undefined);
  await withMcp(list, { run: fake, claudeBin: "/bin/claude", now: 30_000, ttlMs: 60_000 });
  assert.equal(n, 1, "cached inside the TTL");
  await withMcp(list, { run: fake, claudeBin: "/bin/claude", now: 120_000, ttlMs: 60_000 });
  assert.equal(n, 2, "asked again after it");
  assert.equal((await withMcp(list, { run: fake, claudeBin: null }))[0].mcp, undefined);
  resetMcpCache();
});
