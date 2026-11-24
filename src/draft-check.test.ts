/**
 * The draft check (draft-check.ts): a draft he would send back is refused once with what to fix; a
 * short plain one goes straight through; the same words sent again always go through.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDraftOnce, clearDraftChecks, draftCheckReason, draftProblems } from "./draft-check.js";
import { SLACK_CHECKLIST } from "./prose.js";

const has = (problems: string[], re: RegExp) => problems.some((p) => re.test(p));

test("the Slack checklist's own examples: the right one passes, the one that says too much does not", () => {
  const [tooMuch, right] = SLACK_CHECKLIST.split("Too much:\n")[1].split("Right:\n");
  const unquote = (s: string) => s.split("\n").map((l) => l.replace(/^> ?/, "")).join("\n").trim();
  assert.deepEqual(draftProblems({ text: unquote(right) }), []);
  const p = draftProblems({ text: unquote(tooMuch) });
  assert.ok(has(p, /filler or model words/), p.join(" | "));
  assert.ok(has(p, /bold labels/), p.join(" | "));
  assert.ok(has(p, /em dashes/), p.join(" | "));
  assert.ok(has(p, /internal id/), p.join(" | "));
});

test("a long, number-heavy update is refused for its length and its numbers; the two-line rewrite is not", () => {
  // The shape of a draft the operator sent back with "redraft less verbose" (names and numbers made up).
  const long = [
    "Almost! one fix, dont add the second column, its already inside the 27,574",
    "- Group A 27,574 = 27,006 from the sign-up form + 568 from the profile page. Those two columns just split the group, both are typed by the user, the profile one is less reliable because people fill it later",
    "- The 456 in the last column is the only one not in the group count, you add that one on top of the rest",
    "- So for 2026-10 everywhere: 27,574 + 456 = 28,030 open accounts in total at the end of the month",
    "That 28,030 is at Oct 31, the list shows 28,009 because 21 closed since then",
  ].join("\n");
  const p = draftProblems({ text: long });
  assert.ok(has(p, /words, cap 90/), p.join(" | "));
  assert.ok(has(p, /numbers: keep only/), p.join(" | "));
  assert.ok(has(p, /over 30 words/), p.join(" | "));
  const short = "Almost! the 27,574 already includes the profile ones, that column is just a breakdown so dont add it\nOnly add the 456, so its 27,574 + 456 = 28,030 open accounts in Oct";
  assert.deepEqual(draftProblems({ text: short }), []);
  const oneLine = "On the gap, the data was collected, it just never made it into our copy. I asked the other team if they still have it, and if so I rerun the tabs and the unknown count drops a lot";
  assert.deepEqual(draftProblems({ text: oneLine }), [], "one long line in a short message is still short");
});

test("format the operator corrected before: arrow bullets, typed bullets, headers", () => {
  assert.ok(has(draftProblems({ text: "Update\n--> one thing\n--> another" }), /starts with an arrow/));
  assert.deepEqual(draftProblems({ text: "Revenue went $120K --> $95K this month" }), [], "an arrow inside a line is fine");
  assert.ok(has(draftProblems({ text: "Done\n• the report\n• the page" }), /typed bullet/));
  assert.ok(has(draftProblems({ text: "## Status\nall good" }), /report scaffolding/));
  assert.ok(has(draftProblems({ text: "All good\nNext steps: send it" }), /report scaffolding/));
});

test("jargon: two or more table, field or code names are flagged; one is left alone", () => {
  const p = draftProblems({ text: "Source is `events_raw` (`ad_impression` vs `ad_view`), let me check" });
  assert.ok(has(p, /jargon/), p.join(" | "));
  assert.ok(has(draftProblems({ text: "the gap is in analytics.signup_events and user_profiles" }), /jargon/));
  assert.deepEqual(draftProblems({ text: "Closures now show up as `Moderation`, can we split them?" }), []);
  assert.deepEqual(draftProblems({ text: "Mail me at first_last@example.com about it" }), [], "an email address is not code");
});

test("links count as their words, not their URL; a local path is refused unless the draft is to the operator himself", () => {
  const url = "https://example.com/" + "a/".repeat(200);
  assert.deepEqual(draftProblems({ text: `The report is live: [the sheet](${url}) and ${url}` }), []);
  const path = "The CSV is at /Users/someone/Downloads/report.csv";
  assert.ok(has(draftProblems({ text: path }), /local file path/));
  assert.deepEqual(draftProblems({ text: path, self: true }), [], "his self-DM may carry paths");
});

test("an email gets more room than a Slack message, but not a report", () => {
  const para = "We moved the refund report to the warehouse and it matches the old one for October.";
  assert.deepEqual(draftProblems({ kind: "email", text: `Hi Ana,\n\n${para}\n${para}\n${para}\n\nThanks` }), []);
  assert.ok(has(draftProblems({ kind: "slack", text: Array(9).fill("a short line here").join("\n") }), /9 lines, cap 7/));
  const long = Array(20).fill(para).join("\n");
  const p = draftProblems({ kind: "email", text: long });
  assert.ok(has(p, /20 lines, cap 15/) && has(p, /words, cap 180/), p.join(" | "));
});

test("refused once, then the same words go through; other words or another terminal are checked afresh", () => {
  clearDraftChecks();
  const bad = "Hey!\n--> leverage the new robust pipeline";
  const first = checkDraftOnce("s1", { text: bad });
  assert.equal(first.refuse, true);
  assert.match(first.reason!, /^Chronos draft check: not saved yet/);
  assert.match(first.reason!, /save the same text again unchanged and it goes through/);
  assert.equal(checkDraftOnce("s1", { text: bad }).refuse, false, "the agent kept its words: its call");
  assert.equal(checkDraftOnce("s2", { text: bad }).refuse, true, "per terminal");
  assert.equal(checkDraftOnce("s1", { text: bad + " now" }).refuse, true, "new words, new check");
  const fine = checkDraftOnce("s1", { text: "The report is live, October matches to the cent" });
  assert.deepEqual(fine, { refuse: false, problems: [] });
  // After the memory window the same words are checked again.
  assert.equal(checkDraftOnce("s3", { text: bad }, 0).refuse, true);
  assert.equal(checkDraftOnce("s3", { text: bad }, 7 * 3600_000).refuse, true);
});

test("the refusal lists every problem as its own line", () => {
  const r = draftCheckReason(["one.", "two."]);
  assert.match(r, /\n- one\.\n- two\.\n/);
});

test("his own self-DM has no length or number caps, but the word and format checks still apply", () => {
  const long = Array.from({ length: 12 }, (_, i) => `- item ${i + 1}: 1${i}0 rows checked in the report for line ${i}`).join("\n");
  assert.ok(draftProblems({ text: long }).length > 0, "a long draft to someone else is refused");
  assert.deepEqual(draftProblems({ text: long, self: true }), [], "the same text to his self-DM passes");
  assert.ok(draftProblems({ text: "Done — all good", self: true }).some((p) => p.startsWith("em dashes")), "format still checked");
});
