import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
// @ts-expect-error — plain .mjs script, no types
import { pickConcurrency, tryTakeSlot, slotHolders } from "../scripts/test.mjs";

const env = {} as Record<string, string>;

test("workers: min(4, cores/3), 2 when load1 is above the core count", () => {
  assert.equal(pickConcurrency({ cores: 12, load1: 3, env }), 4);
  assert.equal(pickConcurrency({ cores: 12, load1: 158, env }), 2);
  assert.equal(pickConcurrency({ cores: 6, load1: 1, env }), 2);
  assert.equal(pickConcurrency({ cores: 2, load1: 0, env }), 1);
  assert.equal(pickConcurrency({ cores: 32, load1: 0, env }), 4);
});

test("workers: --test-concurrency is clamped — 0 and junk get the cap, a smaller number is kept", () => {
  assert.equal(pickConcurrency({ requested: 0, cores: 12, load1: 1, env }), 4);
  assert.equal(pickConcurrency({ requested: 16, cores: 12, load1: 1, env }), 4);
  assert.equal(pickConcurrency({ requested: Number.NaN, cores: 12, load1: 1, env }), 4);
  assert.equal(pickConcurrency({ requested: 1, cores: 12, load1: 1, env }), 1);
  assert.equal(pickConcurrency({ requested: 4, cores: 12, load1: 40, env }), 2);
});

test("workers: CHRONOS_TEST_CONCURRENCY is taken as given; junk in it is ignored", () => {
  assert.equal(pickConcurrency({ requested: 2, cores: 12, load1: 99, env: { CHRONOS_TEST_CONCURRENCY: "8" } }), 8);
  assert.equal(pickConcurrency({ cores: 12, load1: 1, env: { CHRONOS_TEST_CONCURRENCY: "lots" } }), 4);
});

test("slot: one holder at a time; a live holder blocks, a dead one is taken over", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slot-"));
  // A live process that is not us holds it.
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  try {
    const f = tryTakeSlot(dir, 1, { pid: live.pid, cwd: "/w/one" });
    assert.ok(f, "free slot is taken");
    assert.equal(tryTakeSlot(dir, 1, { pid: process.pid, cwd: "/w/two" }), null, "held by a live pid");
    assert.deepEqual(slotHolders(dir, 1).map((h: any) => h.cwd), ["/w/one"]);
    // Two slots: the second run gets the other one.
    assert.ok(tryTakeSlot(dir, 2, { pid: process.pid, cwd: "/w/two" })?.endsWith("slot-1.json"));
  } finally {
    live.kill("SIGKILL");
  }
  await new Promise((r) => live.once("exit", r));
  fs.rmSync(path.join(dir, "slot-1.json"));
  const again = tryTakeSlot(dir, 1, { pid: process.pid, cwd: "/w/three" });
  assert.ok(again, "a dead holder's slot is free");
  assert.equal(JSON.parse(fs.readFileSync(again, "utf8")).cwd, "/w/three");
  fs.rmSync(dir, { recursive: true });
});

test("slot: a half-written lock is stale only after a minute", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slot-"));
  fs.writeFileSync(path.join(dir, "slot-0.json"), "");
  assert.equal(tryTakeSlot(dir, 1, { pid: process.pid, cwd: "/w" }), null, "fresh empty file: someone is writing it");
  assert.ok(tryTakeSlot(dir, 1, { pid: process.pid, cwd: "/w" }, Date.now() + 61_000), "a minute later it is abandoned");
  fs.rmSync(dir, { recursive: true });
});
