/**
 * The operator's one exception to DRAFT EVERYWHERE (outreach.ts): the Lead he names in a workspace may send
 * outreach within his rules. Nobody else gets it, nothing is open by default, and Robert may close it but
 * never open it.
 */
process.env.CHRONOS_DB = ":memory:";
process.env.CHRONOS_TEST = "1";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { outreachBlock } from "./outreach.js";
import { writeSetting } from "./settings.js";
import { workspaces } from "./store.js";
import { derivedWriteRefusal } from "./robert-scope.js";

const ws = workspaces.create({ name: "Outreach WS", slug: "outreach-ws", config_dir: "/tmp/outreach-ws" });
const other = workspaces.create({ name: "Other WS", slug: "other-ws", config_dir: "/tmp/other-ws" });
const lead = { role: "lead", agent_name: "outbound-lead" } as const;
const RULES = "LinkedIn: cold notes and DMs only. Before each send run `gate <id>`.";
after(() => { writeSetting("outreach.agent", null, ws.id); writeSetting("outreach.rules", null, ws.id); });

test("closed by default: no terminal gets the block until the operator names a Lead and writes rules", () => {
  assert.equal(outreachBlock(lead, ws.id), "");
  writeSetting("outreach.agent", "outbound-lead", ws.id);
  assert.equal(outreachBlock(lead, ws.id), "", "a Lead with no rules gets nothing");
  writeSetting("outreach.agent", null, ws.id);
  writeSetting("outreach.rules", RULES, ws.id);
  assert.equal(outreachBlock(lead, ws.id), "", "rules with no Lead open nothing");
});

test("the named Lead gets the operator's rules word for word, after which everything else stays a draft", () => {
  writeSetting("outreach.agent", "outbound-lead", ws.id);
  writeSetting("outreach.rules", RULES, ws.id);
  const b = outreachBlock(lead, ws.id);
  assert.match(b, /OUTREACH IS OPEN — for you only/);
  assert.ok(b.includes(RULES));
  assert.match(b, /workers never send/);
  assert.match(b, /stays under DRAFT EVERYWHERE/);
  assert.ok(!b.includes("<!--"), "editor notes are stripped");
});

test("nobody else: its workers, another Lead, an unnamed Lead, another workspace, no workspace", () => {
  writeSetting("outreach.agent", "outbound-lead", ws.id);
  writeSetting("outreach.rules", RULES, ws.id);
  assert.equal(outreachBlock({ role: "worker", agent_name: "outbound-lead" } as any, ws.id), "");
  assert.equal(outreachBlock({ role: "lead", agent_name: "seo-owner" } as any, ws.id), "");
  assert.equal(outreachBlock({ role: "lead", agent_name: null } as any, ws.id), "");
  assert.equal(outreachBlock(lead, other.id), "");
  assert.equal(outreachBlock(lead, null), "");
});

test("a Robert credential may close outreach but never open or widen it", () => {
  const put = (key: string, value: unknown) => derivedWriteRefusal({ method: "PUT", route: { path: "/settings" }, body: { key, value, workspace: "outreach-ws" } } as any);
  assert.match(put("outreach.agent", "outbound-lead") ?? "", /operator-only/);
  assert.match(put("outreach.rules", "send anything") ?? "", /operator-only/);
  assert.equal(put("outreach.agent", ""), null);
  assert.equal(put("outreach.rules", null), null);
});
