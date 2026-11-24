/**
 * The draft outbox's pure half (src/draft-outbox.ts): what a send is bound to.
 *
 * `outboxHash` = `sha256:` + sha256 of `JSON.stringify(["outbox-v1", kind, destination, thread, subject, text])`
 * — destination trimmed (a Slack conversation id as the send tool takes it; an email's recipients
 * lower-cased), thread the Slack thread ts or `""`, subject trimmed (`""` for Slack), text verbatim. It is
 * what the operator's yes names, what the approval carries, and what `mc hook send-gate --exact` recomputes
 * from the send call itself (scripts/mc outboxHash — two implementations of one formula, kept in step by
 * src/draft-outbox-gate.test.ts). Unlike ledger-model.ts draftHash it covers the thread, and the
 * destination is the id a send goes to, not the name an agent typed.
 */
import { createHash } from "node:crypto";

export function outboxHash(d: { kind: "slack" | "email"; dest: string; thread_ts?: string | null; subject?: string | null; text: string }): string {
  const dest = d.kind === "email" ? d.dest.trim().toLowerCase() : d.dest.trim();
  const canon = JSON.stringify(["outbox-v1", d.kind, dest, d.thread_ts ?? "", (d.subject ?? "").trim(), d.text]);
  return "sha256:" + createHash("sha256").update(canon).digest("hex");
}

/** A Slack conversation or user id — the only destination a send takes (a name is never resolved here). */
export const SLACK_DEST_ID = /^[CGDUW][A-Z0-9]{6,}$/;
/** A Slack message ts, as a thread root is named. */
export const SLACK_TS = /^\d{9,12}\.\d{1,8}$/;

/** The first of a draft tool's destination fields that is an id (channel_id, channel, user_id — in that order). */
export function slackDestId(input: { channel_id?: unknown; channel?: unknown; user_id?: unknown } | null | undefined): string | null {
  for (const v of [input?.channel_id, input?.channel, input?.user_id]) {
    if (typeof v === "string" && SLACK_DEST_ID.test(v.trim())) return v.trim();
  }
  return null;
}
