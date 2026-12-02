import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db } from "./store/db.js";
import { jobs, workspaces } from "./store.js";
import { reloadSchedules } from "./scheduler.js";
import { CONFIG } from "./config.js";
import { cleanFollow, ensureTriageJob, fastGoal, fastJobName, followList, triageGoal, FOLLOW_MAX, FOLLOW_NAME_MAX } from "./slack.js";
import { NewInboxItemSchema, SlackConfigSchema } from "./validation.js";

// The fast Slack pass: every few minutes, only what is new, plus the conversations he follows.

afterEach(() => { db.exec("DELETE FROM jobs; DELETE FROM workspaces;"); reloadSchedules(); });

const mkWs = (slack: any = { enabled: true, triage: true }) => workspaces.create({
  slug: "sw-" + randomUUID().slice(0, 8), name: "Acme", config_dir: `/tmp/mc-test/${randomUUID()}`, slack_config: slack,
} as any);
const named = (n: string) => jobs.list().find((j) => j.name === n);

test("follow list: trimmed, deduped, capped, and nothing that could break out of the prompt", () => {
  assert.deepEqual(cleanFollow([" #data-eng ", "#data-eng", 7, "", "C0123ABC"]), ["#data-eng", "C0123ABC"]);
  assert.deepEqual(cleanFollow(["a`b\"c\nd"]), ["a b c d"]);
  assert.equal(cleanFollow(["x".repeat(500)])[0].length, FOLLOW_NAME_MAX);
  assert.equal(cleanFollow(Array.from({ length: 50 }, (_, i) => "c" + i)).length, FOLLOW_MAX);
  assert.deepEqual(cleanFollow("nope"), []);
  assert.deepEqual(followList({ slack_config: "{not json" }), []);
  assert.deepEqual(followList({ slack_config: JSON.stringify({ enabled: true, follow: ["#ops"] }) }), ["#ops"]);
});

test("fast pass: new items only, still read-only, shares the triage cursor", () => {
  const g = fastGoal({ name: "Acme", slack_config: null } as any);
  assert.doesNotMatch(g, /RE-CHECK|mc inbox resolve/);
  assert.match(g, /never post to Slack/);
  assert.match(g, /mc memo get slack-triage-state/);
  assert.match(g, /mc inbox add --source slack --kind <dm\|mention\|self_note>/);
  assert.doesNotMatch(g, /followed|FOLLOW/, "nothing followed → the goal does not mention it");
});

test("followed conversations reach both passes, as their own kind and never urgent", () => {
  const ws = { name: "Acme", slack_config: JSON.stringify({ enabled: true, triage: true, follow: ["#data-eng", "team-dm"] }) } as any;
  for (const g of [fastGoal(ws), triageGoal(ws)]) {
    assert.match(g, /conversations I FOLLOW.*"#data-eng", "team-dm"/);
    assert.match(g, /--kind <dm\|mention\|self_note\|followed>/);
    assert.match(g, /followed = a message in a conversation I follow/);
    assert.match(g, /never --urgent/);
  }
  assert.equal(NewInboxItemSchema.safeParse({ kind: "followed", key: "C1:1794200000.000100", title: "deploy talk" }).success, true);
});

test("one workspace → the half-hourly triage and the fast pass; turning triage off removes both", () => {
  const ws = mkWs();
  ensureTriageJob(ws);
  const full = named("slack-triage:" + ws.slug)!, fast = named(fastJobName(ws.slug))!;
  assert.equal(full.cron_expr, CONFIG.slackTriageCron);
  assert.equal(fast.cron_expr, CONFIG.slackWatchCron);
  assert.equal(fast.workspace_id, ws.id);
  assert.match(fast.goal, /SLACK WATCH/);
  assert.match(fast.disallowed_tools ?? "", /Edit/);
  ensureTriageJob(ws); // a re-sync makes no second copy
  assert.equal(jobs.list().filter((j) => j.name.startsWith("slack-triage:" + ws.slug)).length, 2);

  const off = workspaces.update(ws.id, { slack_config: { enabled: true, triage: false } } as any)!;
  ensureTriageJob(off);
  assert.equal(named("slack-triage:" + ws.slug), undefined);
  assert.equal(named(fastJobName(ws.slug)), undefined);
});

test("a fast job he turned off stays off across a re-sync; an empty cron means no fast pass", () => {
  const ws = mkWs();
  ensureTriageJob(ws);
  jobs.update(named(fastJobName(ws.slug))!.id, { enabled: false } as any);
  ensureTriageJob(ws);
  assert.ok(!named(fastJobName(ws.slug))!.enabled);

  const saved = CONFIG.slackWatchCron;
  (CONFIG as any).slackWatchCron = "";
  try {
    ensureTriageJob(ws);
    assert.equal(named(fastJobName(ws.slug)), undefined);
    assert.ok(named("slack-triage:" + ws.slug), "the full triage is untouched");
  } finally { (CONFIG as any).slackWatchCron = saved; }
});

test("a workspace whose triage he turned off does not get a live fast pass", () => {
  const ws = mkWs();
  ensureTriageJob(ws);
  jobs.remove(named(fastJobName(ws.slug))!.id); // as on the first boot after this ships
  jobs.update(named("slack-triage:" + ws.slug)!.id, { enabled: false } as any);
  ensureTriageJob(ws);
  assert.ok(!named(fastJobName(ws.slug))!.enabled);
});

test("default hours: both passes run 09:00–21:00 on weekdays", () => {
  assert.match(CONFIG.slackTriageCron, /^\*\/30 9-20 /);
  assert.match(CONFIG.slackWatchCron, /^\*\/3 9-20 /);
});

test("the Slack config route accepts a follow list and refuses an oversized one", () => {
  assert.equal(SlackConfigSchema.safeParse({ follow: ["#data-eng"] }).success, true);
  assert.equal(SlackConfigSchema.safeParse({ follow: Array.from({ length: 21 }, (_, i) => "c" + i) }).success, false);
  assert.equal(SlackConfigSchema.safeParse({ follow: [""] }).success, false);
});

test("both passes close drafts he already sent himself: the full one all of them, the fast one only fresh ones", async () => {
  const { triageGoal, fastGoal } = await import("./slack.js");
  const ws: any = { id: "w1", name: "Acme", slug: "acme", slack_config: null };
  assert.match(triageGoal(ws), /mc outbox list --json/);
  assert.match(triageGoal(ws), /mc outbox sent <id>/);
  assert.match(triageGoal(ws), /kind "email"/);
  assert.match(fastGoal(ws), /mc outbox list --since 3h --json/);
  assert.match(fastGoal(ws), /mc outbox sent <id>/);
  assert.doesNotMatch(fastGoal(ws), /mc inbox resolve/);
  for (const g of [triageGoal(ws), fastGoal(ws)]) assert.match(g, /If I already answered it there, do not file it/);
});
