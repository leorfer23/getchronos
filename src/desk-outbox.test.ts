/**
 * The draft outbox on the Desk (static/desk-outbox.js), run in a vm the way src/run-asks.test.ts runs
 * the run-ask card: what a draft's card says and when Send can be pressed. The routes behind it are
 * src/draft-outbox.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ctx: any = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), "static/desk-outbox.js"), "utf8"), ctx);
const O = ctx.window.Outbox;
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

const ON = { enabled: true, why: null };
const draft = (o: Record<string, unknown> = {}) => ({
  id: "d1", state: "open", kind: "slack", workspace: { id: "w1", slug: "acme", name: "Acme" }, origin: "answer Ana about the dashboard",
  destination: { channel: "C0123ABCD", channel_id: "C0123ABCD", thread_ts: null, to: null, subject: null, hint: null },
  text: "On it, back by 3pm.", original_text: "On it, back by 3pm.", edited: false, hash: "sha256:" + "a".repeat(64),
  sendable: true, unsendable_why: null, sent: null, error: null, maybe_sent: false, created_at: "2026-11-24T12:00:00Z", ...o,
});

test("the destination always shows the id the send goes to; the inbox hint adds who and what", () => {
  assert.deepEqual(plain(O.destOf(draft())), { main: "a channel", sub: "", id: "C0123ABCD", thread: false, url: "" });
  assert.equal(O.destOf(draft({ destination: { channel_id: "D0123ABCD" } })).main, "a DM");
  const hinted = draft({ destination: { channel_id: "D0123ABCD", thread_ts: "1794200000.000100", hint: { title: "Can you check the dashboard?", actor: "Ana", kind: "dm", url: "https://acme.slack.com/archives/D0123ABCD/p1794200000000100" } } });
  assert.deepEqual(plain(O.destOf(hinted)), { main: "DM · Ana", sub: "Can you check the dashboard?", id: "D0123ABCD", thread: true, url: "https://acme.slack.com/archives/D0123ABCD/p1794200000000100" });
  const html = O.cardHtml(hinted, ON, { ws: "Acme" });
  assert.match(html, /<b>Acme<\/b> → DM · Ana · in thread <code[^>]*>D0123ABCD<\/code>/);
  assert.match(html, /Can you check the dashboard\? ↗/);
});

test("Send is on only for a sendable draft with words while sending is switched on — and says why when it is not", () => {
  assert.deepEqual(plain(O.sendState(draft(), ON, "hi")), { on: true, why: "" });
  assert.equal(O.sendState(draft(), ON, "   ").on, false);
  assert.match(O.sendState(draft(), { enabled: false, why: "the executor is off" }, "hi").why, /executor is off/);
  assert.match(O.sendState(draft({ sendable: false, unsendable_why: "its Slack is shared" }), ON, "hi").why, /shared/);
  assert.equal(O.sendState(draft({ state: "sending" }), ON, "hi").on, false);
  const off = O.cardHtml(draft(), { enabled: false, why: "the executor is off" }, {});
  assert.match(off, /data-oba="send" disabled title="the executor is off"/);
  assert.doesNotMatch(off, /Cannot be sent from here/, "his own switch is said once above the list, not on every card");
  assert.match(O.cardHtml(draft({ sendable: false, unsendable_why: "its Slack is shared" }), ON, {}), /Cannot be sent from here: its Slack is shared/);
  assert.doesNotMatch(O.cardHtml(draft(), ON, {}), /data-oba="send" disabled/);
});

test("the box holds his words; the button says when it sends his edit, and when it waits for the second press", () => {
  const edited = O.cardHtml(draft(), ON, { text: "On it — tomorrow." });
  assert.match(edited, />On it — tomorrow\.<\/textarea>/);
  assert.match(edited, />Send my edit<\/button>/);
  assert.match(O.cardHtml(draft(), ON, { armed: true }), />Send — sure\?<\/button>/);
  assert.match(O.cardHtml(draft(), ON, {}), />Send<\/button>/);
});

test("a send that may have gone out, a failure and an error each stay on the card", () => {
  const html = O.cardHtml(draft({ state: "failed", error: "Slack refused it: channel_not_found", maybe_sent: true }), ON, { err: "it moved" });
  assert.match(html, /never confirmed\. Check Slack before sending it again/);
  assert.match(html, /Not sent: Slack refused it: channel_not_found/);
  assert.match(html, /it moved/);
});

test("an agent's words and names never become markup", () => {
  const html = O.cardHtml(draft({ text: "</textarea><script>x</script>", origin: '"><img src=x>', workspace: { id: "w", slug: "a", name: "<b>A</b>" } }), ON, {});
  assert.doesNotMatch(html, /<script>|<img|<b>A<\/b>/);
  assert.match(html, /&lt;\/textarea&gt;&lt;script&gt;/);
});

test("only drafts he can still act on are listed", () => {
  const ids = O.actionable([draft({ id: "a" }), draft({ id: "b", state: "sent" }), draft({ id: "c", state: "failed" }), draft({ id: "d", state: "discarded" }), draft({ id: "e", state: "sending" })]).map((d: any) => d.id);
  assert.deepEqual(plain(ids), ["a", "c", "e"]);
});
