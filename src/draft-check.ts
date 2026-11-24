/**
 * The draft check: a cheap look at a Slack or email draft BEFORE it is saved, so it lands right the
 * first time. The operator kept sending drafts back ("redraft less verbose", "nobody will read so much
 * text", "take away that jargon") and the house rule (prose.ts OUTGOING_RULE) only says how to write —
 * nothing looked at the words before they reached Slack. A saved draft cannot be edited either: each
 * redraft is one more draft for him to find and delete.
 *
 * A Desk terminal's PreToolUse hook on the draft tools (term-hooks.ts → `mc hook claude` → POST
 * /sessions/:id/hook {event:"draft_check"}) asks `checkDraftOnce`. Problems → the save is refused once,
 * with the list, and the agent rewrites. The same words sent again go through: the agent may know this
 * reader wants the table name or every number, and a check that loops is worse than none.
 *
 * Pure and deterministic: counts and patterns, no model call. Nothing here sends anything (no-send.ts),
 * and nothing is stored but a hash of refused text, in memory.
 */
import { createHash } from "node:crypto";

export type DraftKind = "slack" | "email";
export type DraftInput = {
  kind?: DraftKind;
  text: string;
  /** The operator's own self-DM: a note to him may carry local paths. */
  self?: boolean;
};

/** Slack: the point, at most five short bullets and the ask (prose.ts SLACK_CHECKLIST). */
export const SLACK_MAX_LINES = 7;
export const SLACK_MAX_WORDS = 90;
export const LINE_MAX_WORDS = 30;
/** Under this many words a Slack message is short whatever its line breaks. */
export const SHORT_WORDS = 60;
export const EMAIL_MAX_LINES = 15;
export const EMAIL_MAX_WORDS = 180;
/** More numbers than this and the ones that answer the question are lost among the rest. */
export const MAX_NUMBERS = 10;

const URL_RE = /<[^>\s]*https?:[^>\s]*>|\[[^\]\n]*\]\([^)\s]+\)|https?:\/\/\S+/g;
/** The words a model reaches for and a person typing fast does not (the same list as OUTGOING_RULE, and then some). */
const SLOP = [
  "leverage", "leveraging", "ensure", "ensures", "robust", "seamless", "seamlessly", "comprehensive", "utilize", "delve",
  "streamline", "empower", "game-changer", "just wanted to", "i wanted to", "happy to help", "hope this helps",
  "let me know if you have any questions", "feel free to", "quick summary", "here's a summary", "great question",
];
const SLOP_RE = new RegExp(`\\b(${SLOP.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "gi");

/** Links count as one word — the reader sees the link text, not the URL. */
const withoutUrls = (s: string) => s.replace(URL_RE, (m) => {
  const label = /^\[([^\]\n]*)\]/.exec(m)?.[1] ?? /\|([^>]*)>$/.exec(m)?.[1];
  return label ? label : "link";
});
const wordsIn = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/**
 * What a reader would send back, one plain line each — [] when the draft is fine. Ordered by what
 * matters most: length first, then the words, then format.
 */
export function draftProblems(input: DraftInput): string[] {
  const kind: DraftKind = input.kind === "email" ? "email" : "slack";
  const raw = String(input.text ?? "");
  const text = withoutUrls(raw);
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const out: string[] = [];
  if (!lines.length) return out;

  const words = wordsIn(text);
  const maxLines = kind === "slack" ? SLACK_MAX_LINES : EMAIL_MAX_LINES;
  const maxWords = kind === "slack" ? SLACK_MAX_WORDS : EMAIL_MAX_WORDS;
  // His own self-DM carries "all the details" he asked for (summary, paths, links): no length or number
  // caps there, only the word and format checks below.
  const caps = !input.self;
  if (caps && lines.length > maxLines)
    out.push(`${lines.length} lines, cap ${maxLines}: ${kind === "slack" ? "the point, then at most 5 short bullets and the ask" : "the point first, then only what they need to do"}.`);
  if (caps && words > maxWords) out.push(`${words} words, cap ${maxWords}: cut every line the reader would not miss.`);
  // A long line only matters in a long message: two plain sentences on one line are still short.
  if (caps && kind === "slack" && words > SHORT_WORDS) {
    const long = lines.map((l, i) => [i + 1, wordsIn(l)] as const).filter(([, n]) => n > LINE_MAX_WORDS);
    if (long.length) out.push(`line ${long.map(([i]) => i).join(", ")} over ${LINE_MAX_WORDS} words: one idea per line.`);
  }

  const nums = text.match(/(?<![\p{L}\d])[$€£]?\d[\d,.]*(?:%|[kKmMbB](?![\p{L}]))?/gu) ?? [];
  if (caps && nums.length > MAX_NUMBERS) out.push(`${nums.length} numbers: keep only the ones that answer the question, each with what it means.`);

  const slop = [...new Set((text.match(SLOP_RE) ?? []).map((w) => w.toLowerCase()))];
  if (slop.length) out.push(`filler or model words (${slop.slice(0, 4).map((w) => `"${w}"`).join(", ")}): say it plainly.`);

  // Code names a non-engineer cannot read: backticked spans, snake_case, dotted table names.
  const code = new Set<string>();
  for (const m of text.matchAll(/`([^`\n]+)`/g)) code.add(m[1]);
  for (const m of text.replace(/`[^`\n]+`/g, " ").matchAll(/(?<![\w@./-])[a-z][a-z0-9]*(?:[._][a-z0-9]+)*_[a-z0-9]+(?:[._][a-z0-9]+)*(?![\w@/-])/g)) code.add(m[0]);
  if (code.size >= 2) out.push(`jargon (${[...code].slice(0, 3).join(", ")}): name things the way the reader does, not by table, field or code name.`);

  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text) || /\b(run|terminal|session|commit)\s+(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,}\b/i.test(text))
    out.push("an internal id: the reader has no use for it.");
  if (!input.self && /(^|[\s(])(~\/|\/Users\/|\/private\/|\/tmp\/|\/home\/)\S/.test(text))
    out.push("a local file path the reader cannot open: attach the file (it is in Downloads) or link it.");

  if (/^#{1,6}\s/m.test(text) || /\*\*[^*\n]{1,40}:\*\*/.test(text) || /^(?:[-*•]\s*)?(summary|tl;dr|next steps|not verified|context|background)\s*:/im.test(text))
    out.push("report scaffolding (headers, bold labels, Summary/Next steps): write it as a message.");
  if (text.includes("—")) out.push("em dashes: use a comma or a new line.");
  if (kind === "slack") {
    if (/^\s*(-->|->|→|=>)/m.test(text)) out.push("a line starts with an arrow: use `- ` for a list.");
    if (/^\s*[•◦▪]\s/m.test(text)) out.push("a typed bullet (•): Slack's draft tool takes Markdown, so write `- `.");
  }
  return out;
}

/** The refusal Claude reads (PreToolUse permissionDecisionReason): what to fix, and the way out. */
export function draftCheckReason(problems: string[]): string {
  return (
    "Chronos draft check: not saved yet. A saved draft cannot be edited, and he sends long ones back. Fix these, then save it again:\n" +
    problems.map((p) => `- ${p}`).join("\n") +
    "\nAlso check every number against your source. Point first, plain words, 1-4 short lines or a few bullets. " +
    "If one of these is wrong for this reader, save the same text again unchanged and it goes through."
  );
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const refused = new Map<string, number>();
const REFUSED_KEEP = 500, REFUSED_TTL_MS = 6 * 3600_000;

/**
 * The gate's one decision. `refuse: false` when the draft is fine, or when these exact words were already
 * refused once in this terminal (the agent read the list and kept them: its call). Memory only.
 */
export function checkDraftOnce(sessionId: string, input: DraftInput, nowMs = Date.now()): { refuse: boolean; problems: string[]; reason?: string } {
  const problems = draftProblems(input);
  if (!problems.length) return { refuse: false, problems };
  const key = `${sessionId}|${hash(String(input.text ?? ""))}`;
  const seen = refused.get(key);
  if (seen != null && nowMs - seen < REFUSED_TTL_MS) return { refuse: false, problems };
  refused.set(key, nowMs);
  if (refused.size > REFUSED_KEEP) for (const [k, t] of refused) if (refused.size > REFUSED_KEEP || nowMs - t > REFUSED_TTL_MS) refused.delete(k);
  return { refuse: true, problems, reason: draftCheckReason(problems) };
}

/** Tests only. */
export function clearDraftChecks(): void { refused.clear(); }
