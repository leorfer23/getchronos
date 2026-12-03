/**
 * A daemon restart ends every local terminal and clears its handle (sessions.reapAll), then revives the
 * resumable ones. A revived terminal gets its handle back (sessions.revive), unless another live
 * terminal took it meanwhile: the unique live-name index must never be broken.
 */
process.env.CHRONOS_DB = ":memory:";
process.env.CHRONOS_TEST = "1";
import { test } from "node:test";
import assert from "node:assert/strict";
import { sessions, workspaces } from "./store.js";

const ws = workspaces.create({ slug: "revive-name", name: "Revive", config_dir: "/tmp/revive-name" });
const open = (agent_name: string | null) =>
  sessions.create({ workspace_id: ws.id, backend: "claude-code", role: "lead", cwd: "/tmp", agent_name } as any);

test("a terminal revived after a restart keeps its name", () => {
  const s = open("outbound-lead");
  sessions.reapAll();
  assert.equal(sessions.get(s.id)?.agent_name, null, "the restart clears it");
  const back = sessions.revive(s.id, "outbound-lead");
  assert.equal(back?.status, "live");
  assert.equal(back?.agent_name, "outbound-lead");
  sessions.end(s.id);
});

test("a revive never takes a name another live terminal holds, and no name stays no name", () => {
  const old = open("taken-name");
  sessions.reapAll();
  const fresh = open("taken-name");
  const back = sessions.revive(old.id, "taken-name");
  assert.equal(back?.status, "live");
  assert.equal(back?.agent_name, null);
  assert.equal(sessions.get(fresh.id)?.agent_name, "taken-name");
  const plain = open(null);
  sessions.reapAll();
  assert.equal(sessions.revive(plain.id)?.agent_name, null);
});
