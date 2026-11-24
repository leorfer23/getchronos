import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { backupOffThread } from "./backup.js";

function liveDb(dir: string, rows: number) {
  const src = path.join(dir, "live.db");
  const db = new Database(src);
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX t_v ON t(v)");
  const ins = db.prepare("INSERT INTO t (v) VALUES (?)");
  db.transaction(() => { for (let i = 0; i < rows; i++) ins.run("x".repeat(500) + i); })();
  return { src, db };
}

test("backupOffThread: a complete, consistent copy of a WAL DB the owner keeps writing to", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
  const { src, db } = liveDb(dir, 20_000);
  const dest = path.join(dir, "copy.db");
  // The daemon keeps writing while the copy runs: the copy is the snapshot it started from or later, never torn.
  const writer = setInterval(() => db.prepare("INSERT INTO t (v) VALUES ('late')").run(), 1);
  try {
    await backupOffThread(src, dest);
  } finally {
    clearInterval(writer);
  }
  const copy = new Database(dest, { readonly: true });
  assert.equal(copy.pragma("integrity_check", { simple: true }), "ok");
  const n = (copy.prepare("SELECT COUNT(*) n FROM t").get() as { n: number }).n;
  assert.ok(n >= 20_000 && n <= (db.prepare("SELECT COUNT(*) n FROM t").get() as { n: number }).n, `rows in copy: ${n}`);
  copy.close();
  db.close();
  assert.ok(!fs.existsSync(dest + ".tmp"), "the .tmp was renamed into place");
  fs.rmSync(dir, { recursive: true });
});

test("backupOffThread: overwrites an older copy at dest, and clears a dead attempt's .tmp first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
  const { src, db } = liveDb(dir, 10);
  const dest = path.join(dir, "copy.db");
  fs.writeFileSync(dest, "old");
  fs.writeFileSync(dest + ".tmp", "half");
  await backupOffThread(src, dest);
  const copy = new Database(dest, { readonly: true });
  assert.equal((copy.prepare("SELECT COUNT(*) n FROM t").get() as { n: number }).n, 10);
  copy.close();
  db.close();
  fs.rmSync(dir, { recursive: true });
});

test("backupOffThread: a failure rejects and leaves neither dest nor .tmp behind", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
  const dest = path.join(dir, "copy.db");
  await assert.rejects(backupOffThread(path.join(dir, "missing.db"), dest));
  assert.ok(!fs.existsSync(dest) && !fs.existsSync(dest + ".tmp"));
  fs.rmSync(dir, { recursive: true });
});
