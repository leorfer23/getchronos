/**
 * The hand-off gate (COMPANY.md → Hand-offs and learnings): a seated Lead may not tick its goal done
 * until THIS terminal has written a hand-off (`mc handoff`) in the last 3 hours. The next holder of
 * the seat starts from that hand-off; a Lead that closes without one leaves it nothing.
 *
 * Only in a workspace with `company.enabled`, only for a live Lead holding an active seat. The
 * operator's and Robert's own hands (admin) are not gated — that is checked by the caller.
 */
import { companyLog } from "../store.js";
import { settingOn } from "../settings.js";
import type { Session } from "../types.js";
import { holdsSeat, seatOf } from "./prompt.js";

export const HANDOFF_GATE_MS = 3 * 3_600_000;

/** Why this terminal may not tick its goal done yet, or null. */
export function handoffGateRefusal(s: Pick<Session, "id" | "role" | "workspace_id" | "agent_name">, nowMs = Date.now()): string | null {
  if (s.role !== "lead" || !s.workspace_id || !settingOn("company.enabled", s.workspace_id)) return null;
  const seat = seatOf(s);
  if (seat.startsWith("lead:") || !holdsSeat(s.workspace_id, seat)) return null;
  if (companyLog.handoffSince(s.id, new Date(nowMs - HANDOFF_GATE_MS).toISOString())) return null;
  return (
    `write \`mc handoff\` first — you hold the seat ${seat}, and whoever takes it next starts from your hand-off: ` +
    `mc handoff "<what you did and where it stands>" [--next "…"] [--blocked "…"] [--decision "…"] [--learned "…"] [--kpi slug=value]. ` +
    "Then `mc goal done` again."
  );
}
