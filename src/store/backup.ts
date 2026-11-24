import fs from "node:fs";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

// The hourly and nightly DB copies, made on a worker thread.
//
// `db.backup()` (better-sqlite3) copies 100 pages per setImmediate step ON the daemon's event loop.
// On a ~900 MB DB that is ~2,300 synchronous I/O steps; on a Mac short of memory each one waits on
// the disk, and the copy stretched to 7–17 minutes during which /api answered in tens of seconds or
// not at all (the listen backlog filled and clients sat in SYN retries). Here a worker opens its own
// read-only connection and runs `VACUUM INTO` — one read transaction, so the copy is a consistent
// snapshot (WAL: the daemon keeps writing meanwhile) — and the event loop only waits on a message.
//
// The copy lands as `<dest>.tmp` and is renamed into place only once complete: a half-written file
// never sits under a backup's name for pruneBackups or a restore to pick up.

const require = createRequire(import.meta.url);
const SQLITE = require.resolve("better-sqlite3");

// Plain CommonJS so it runs the same under tsx (tests) and from dist/ (launchd) — no TS loader in the worker.
const WORKER = `
const { workerData, parentPort } = require("node:worker_threads");
const Database = require(workerData.sqlite);
const db = new Database(workerData.src, { readonly: true, fileMustExist: true });
try {
  db.pragma("busy_timeout = 30000");
  db.prepare("VACUUM INTO ?").run(workerData.tmp);
  parentPort.postMessage({ ok: true });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e && e.message || e) });
} finally {
  db.close();
}
`;

/** Copy the SQLite DB at `src` to `dest` without blocking this thread. Rejects on any failure. */
export function backupOffThread(src: string, dest: string): Promise<void> {
  const tmp = `${dest}.tmp`;
  try { fs.unlinkSync(tmp); } catch {} // VACUUM INTO refuses an existing file; a leftover is a dead attempt
  return new Promise<void>((resolve, reject) => {
    const w = new Worker(WORKER, { eval: true, workerData: { sqlite: SQLITE, src, tmp } });
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) {
        try { fs.unlinkSync(tmp); } catch {}
        return reject(err);
      }
      try {
        fs.renameSync(tmp, dest);
        resolve();
      } catch (e: any) {
        try { fs.unlinkSync(tmp); } catch {}
        reject(e);
      }
    };
    w.once("message", (m: { ok: boolean; error?: string }) => done(m.ok ? undefined : new Error(m.error ?? "backup failed")));
    w.once("error", (e: Error) => done(e));
    w.once("exit", (code) => done(code === 0 ? undefined : new Error(`backup worker exited ${code}`)));
  });
}
