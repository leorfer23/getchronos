/**
 * The closing "## 80/20" block (FOCUS_CONTRACT step 5, the Receipts output style).
 *
 * Every turn ends with a `---` line, a "## 80/20" heading and "✅ **Result:** <one line>", then only
 * the lines with content (👉 Next · ❓ Decide · ⚠️ Watch out · 🔀 Git). The Focus feed must still pin
 * that block as the turn's result, and the card's one line must be the Result line alone — not the
 * heading, not the emoji, not the Next line run into it. Older sessions close with "Summary:".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { phased, resultLine } from "./focus.js";
import { summaryFromResult } from "./desk-title.js";
import { plain } from "./term-status.js";

const REPLY = [
  "- ✅ 3,312 tests pass",
  "- ⏭️ e2e skipped — flaky on main too",
  "",
  "🔍 **Not verified:** phone layout — no device",
  "",
  "---",
  "## 80/20",
  "✅ **Result:** **Split fixed, CI green.**",
  "👉 **Next:**",
  "1. **Approve the merge**",
  "🔀 **Git:** `fix/split` → https://github.com/o/r/pull/214 · open",
].join("\n");

test("an 80/20 block splits off as the result, without its rule and heading", () => {
  const evs = phased(REPLY, 3000);
  assert.deepEqual(evs.map((e) => e.kind), ["say", "result"]);
  assert.equal(evs[0].text, "- ✅ 3,312 tests pass\n- ⏭️ e2e skipped — flaky on main too\n\n🔍 **Not verified:** phone layout — no device");
  assert.ok(evs[1].text.startsWith("✅ **Result:** **Split fixed, CI green.**\n👉 **Next:**"));
  assert.ok(evs[1].text.endsWith("pull/214 · open"));
  assert.equal(evs[1].seq, 3500);
});

test("a reply that is only the block is one result", () => {
  const evs = phased("---\n## 80/20\n✅ **Result:** Nothing to change.", 1000);
  assert.deepEqual(evs.map((e) => [e.kind, e.text]), [["result", "✅ **Result:** Nothing to change."]]);
  // No rule above the heading, a bold heading: still the block.
  const bold = phased("- checked\n\n## **80/20**\n✅ **Result:** ok", 1000);
  assert.deepEqual(bold.map((e) => e.kind), ["say", "result"]);
});

test("a ✅ Result line without the heading still closes the reply", () => {
  const evs = phased("- PR open\n\n✅ **Result:** shipped it", 2000);
  assert.deepEqual(evs.map((e) => [e.kind, e.text]), [["say", "- PR open"], ["result", "✅ **Result:** shipped it"]]);
  assert.equal(phased("✅ Result: done", 1)[0].kind, "result");
});

test("an Understanding opener ahead of the block stays an Understanding", () => {
  const evs = phased("Understanding: fix login\n\n---\n## 80/20\n✅ **Result:** fixed", 1000);
  assert.deepEqual(evs.map((e) => e.kind), ["understanding", "result"]);
});

test("older closers are untouched", () => {
  const evs = phased("- PR open\n\n**Next steps**\n- rebase\n\n**Summary:** shipped it", 3000);
  assert.deepEqual(evs.map((e) => [e.kind, e.text]), [["say", "- PR open\n\n**Next steps**\n- rebase"], ["result", "**Summary:** shipped it"]]);
  // "80/20" in passing is not a heading.
  assert.deepEqual(phased("the 80/20 rule applies here", 1).map((e) => e.kind), ["say"]);
});

test("the card's line is the Result line alone", () => {
  const result = phased(REPLY, 3000)[1].text;
  assert.equal(resultLine(result), "**Split fixed, CI green.**");
  assert.equal(plain(resultLine(result)), "Split fixed, CI green.");
  assert.equal(resultLine("**Summary:** Flyway PR is open and green."), "Flyway PR is open and green.");
  assert.equal(resultLine("Result: tests pass"), "tests pass");
  // A label alone on its line: the text under it is the line.
  assert.equal(resultLine("**Summary:**\nPR open"), "PR open");
});

test("the session summary leads with the Result and keeps the asks after it", () => {
  const result = phased(REPLY, 3000)[1].text;
  assert.equal(
    summaryFromResult(result),
    "Split fixed, CI green. 👉 Next: 1. Approve the merge 🔀 Git: `fix/split` → https://github.com/o/r/pull/214 · open",
  );
  assert.equal(summaryFromResult("**Summary:** PR opened; tests pass."), "PR opened; tests pass.");
  assert.equal(summaryFromResult("**Summary:**\nPR open"), "PR open");
});
