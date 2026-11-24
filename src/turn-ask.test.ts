/**
 * The daemon's reading of what a turn's closing "## 80/20" block asks of the operator (src/term-status.ts
 * turnAskOf → status.turn_ask). The Desk's rail row and header read it; its Focus board reads the terminal's own
 * events with static/desk.html block8020 — so the two parsers must agree, or the row and the board say different
 * things again (2026-11-24: "WORKING" on the row and in the header over a status block saying "Needs you").
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { turnAskOf, plain } from "./term-status.js";

const VPN = "✅ **Result:** **PR #318 merged** — promote to prod left.\n👉 **Next:**\n1. **Connect the VPN** and tell me “listo”\n🔀 **Git:** `feat/x` → https://github.com/o/r/pull/318 · merged";
const DECIDE = "✅ **Result:** Two ways.\n👉 **Next:** **Read** the comparison\n❓ **Decide:** **Dual-write** or **cut over**? I'd dual-write.\n⚠️ **Watch out:** two flows read v1";
const MANY = "✅ **Result:** Half done.\n👉 **Next:**\n1. **Log in**\n2. **Approve** the key\n3. **Paste** the token";

test("a 👉 Next is what he must do: its first line, plain, and how many more", () => {
  assert.deepEqual(turnAskOf(VPN), { kind: "next", text: "Connect the VPN and tell me “listo”", more: 0 });
  assert.deepEqual(turnAskOf(MANY), { kind: "next", text: "Log in", more: 2 });
  assert.deepEqual(turnAskOf("👉 Next: **Turn on** the VPN"), { kind: "next", text: "Turn on the VPN", more: 0 }, "on the label's own line");
});

test("a ❓ Decide is his call, and it leads over a Next", () => {
  assert.deepEqual(turnAskOf(DECIDE), { kind: "decide", text: "Dual-write or cut over? I'd dual-write.", more: 0 });
});

test("a block that asks nothing, an older Summary reply, or nothing at all: no ask", () => {
  assert.equal(turnAskOf("✅ **Result:** Tests green.\n🔀 **Git:** `fix/x` → https://github.com/o/r/pull/1 · open"), null);
  assert.equal(turnAskOf("**Summary:** PR opened. Next: wait for CI."), null);
  assert.equal(turnAskOf(null), null);
  assert.equal(turnAskOf(""), null);
});

test("the daemon and the Desk read the same block the same way", () => {
  const html = fs.readFileSync(path.join(process.cwd(), "static/desk.html"), "utf8");
  const pick = (re: RegExp) => { const m = re.exec(html); assert.ok(m, String(re)); return m[0]; };
  const ctx: any = {};
  vm.runInNewContext(pick(/const NEXT_RE = [^\n]*\nconst DECIDE_RE = [^\n]*\nconst BLOCK_LINE_RE = [^\n]*\n/) + pick(/function block8020\(text\) \{[\s\S]*?\n\}\n/)
    + "\nglobalThis.block8020 = block8020;", ctx);
  for (const block of [VPN, DECIDE, MANY, "❓ Decide: which day?", "✅ Result: done."]) {
    const desk = ctx.block8020(block);
    const list = desk.decide.length ? desk.decide : desk.next;
    const ours = turnAskOf(block);
    assert.equal(ours ? ours.text : null, list.length ? plain(list[0]).replace(/\s+/g, " ").trim() : null, block.slice(0, 40));
    if (ours) assert.equal(ours.kind, desk.decide.length ? "decide" : "next");
  }
});
