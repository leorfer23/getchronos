import { db } from "./db.js";
import { now } from "./util.js";

// Durable trail of every bus event — the queryable decision log for a 24/7 autonomous system.
export const activity = {
  add(a: { topic: string; actor: string; workspace_id?: string | null; entity?: string | null; detail?: string | null }): void {
    db.prepare(`INSERT INTO activity (ts,topic,actor,workspace_id,entity,detail) VALUES (?,?,?,?,?,?)`)
      .run(now(), a.topic, a.actor, a.workspace_id ?? null, a.entity ?? null, a.detail ?? null);
  },
  list(f: { workspace_id?: string; topic?: string; actor?: string; entity?: string; limit?: number } = {}): any[] {
    const where: string[] = [];
    const p: any = {};
    if (f.workspace_id) { where.push("workspace_id = @workspace_id"); p.workspace_id = f.workspace_id; }
    if (f.topic) { where.push("topic = @topic"); p.topic = f.topic; }
    if (f.actor) { where.push("actor = @actor"); p.actor = f.actor; }
    if (f.entity) { where.push("entity = @entity"); p.entity = f.entity; }
    const lim = Math.min(Math.max(f.limit ?? 100, 1), 1000);
    return db
      .prepare(`SELECT * FROM activity ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ${lim}`)
      .all(p);
  },
  /**
   * Robert's moves (agent.step rows whose step changed something), newest first — the Desk's
   * supervision log reads them (src/robert-desk.ts). The trail keeps the event's own `ws` inside
   * `detail` (agent.step carries `ws`, not `workspace_id`), so the scope is filtered there.
   * `ws` undefined = every scope; null = the fleet-wide thread only.
   */
  robertActs(o: { ws?: string | null; limit?: number } = {}): Array<{ id: number; ts: string; detail: string }> {
    const where = ["topic = 'agent.step'", "json_extract(detail, '$.step.kind') = 'act'"];
    const p: unknown[] = [];
    if (o.ws === null) where.push("json_extract(detail, '$.ws') IS NULL");
    else if (o.ws !== undefined) { where.push("json_extract(detail, '$.ws') = ?"); p.push(o.ws); }
    p.push(Math.min(Math.max(Math.trunc(o.limit ?? 40), 1), 200));
    try {
      return db.prepare(`SELECT id, ts, detail FROM activity WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`).all(...p) as any[];
    } catch {
      return []; // a detail that is not JSON (capped mid-string) must not take the log down
    }
  },
  prune(cap: number): void {
    // ponytail: full DELETE…NOT IN on every insert — fine at this cap + event rate (run.event excluded).
    try {
      db.prepare(`DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT ?)`).run(cap);
    } catch {}
  },
};
