import type Database from "better-sqlite3";

export const now = (): string => new Date().toISOString();

/**
 * Keep the newest `cap` rows of an append-only table keyed by `id INTEGER PRIMARY KEY`; returns how
 * many rows went. Same rows as `DELETE … WHERE id NOT IN (SELECT id … ORDER BY id DESC LIMIT cap)`,
 * without its cost: that form reads every row of the table on every call, even when nothing is over
 * the cap (5 s of blocked event loop per sweep on a 630 MB run_events). Counting walks the smallest
 * index, and the delete walks only the overflow, from the old end.
 *
 * `table` is always a literal from a store module, never input.
 */
export function capNewest(db: Database.Database, table: string, cap: number): number {
  if (!Number.isFinite(cap) || cap < 0) return 0;
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  if (n <= cap) return 0;
  return db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} ORDER BY id ASC LIMIT ?)`).run(n - cap).changes;
}
