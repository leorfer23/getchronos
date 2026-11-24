/**
 * One card per login.
 *
 * When the agent Chrome (or another tool) needs the operator to sign in somewhere, every terminal that
 * hits that wall asks him on its own. One week in November he typed "ok, logged in" thirteen times in one
 * burst — once per terminal, for the same sign-in. The asks stay separate rows (each terminal waits on
 * its own answer; each of Robert's questions rides its own terminal), but:
 *
 *  - the Desk's "? N" list draws ONE card for all of them (static/ask-card.js groups on `login_group`);
 *  - only the first one sends a phone card — the rest join it quietly;
 *  - a terminal's login question that would go to Robert first goes straight onto that card when the same
 *    login is already on it: Robert cannot sign in for him, and triage would only add a turn and a wait;
 *  - his answer to any one of them answers every open one in the group (asks.ts answerAsk), so every
 *    terminal waiting on that login is told at once.
 *
 * A login is never auto-picked (autopick.ts never-list). Grouping is within one workspace only.
 *
 * What counts as a login question is deliberately narrow: a request to SIGN IN (log in to, sign into,
 * logged in, inicia sesión, loguearte…) that also says where — a browser, a profile, an account, a site.
 * "Should the login page redirect to /home?" is a design question, not a sign-in, and must never be
 * answered by somebody else's "logged in".
 */
import { asks, type Ask } from "./store.js";

/** robert-asks.ts isOperatorsAsk, restated so robert-asks.ts can import this module without a cycle. */
const isOperatorsAsk = (a: Pick<Ask, "status" | "route" | "escalated_at">): boolean =>
  a.status === "open" && (a.route === "operator" || !!a.escalated_at);

/** A request to sign in, in the words agents (and Robert) use, English or Spanish. Verbs, not the noun "login". */
const SIGN_IN = new RegExp(
  [
    String.raw`\b(?:re-?)?(?:log|sign)\s?-?in\s+(?:to|on|at|again|en)\b`,
    String.raw`\b(?:re-?)?(?:log|sign)\s?-?into\b`,
    String.raw`\b(?:logged|signed)\s+(?:back\s+)?in\b`,
    String.raw`\b(?:please|pls|can you|could you|needs?(?: you)? to|have to|must)\s+(?:re-?)?(?:log|sign)\s?-?in\b`,
    String.raw`\b(?:log|sign)\s?-?in\s+(?:is\s+)?(?:required|needed|expired)\b`,
    String.raw`\bsession\s+(?:has\s+)?(?:expired|timed out)\b`,
    String.raw`\binici(?:a|á|ar|e|es|ás|aste)\s+(?:la\s+|tu\s+)?sesi[oó]n\b`,
    String.raw`\bsesi[oó]n\s+(?:iniciada|expirada|vencida|cerrada)\b`,
    String.raw`\blogue(?:a|á|ar|ate|arte|ado|ada|o)\b`,
    String.raw`\blogge(?:a|á|ar|ate|arte|ado|ada|o)\b`,
  ].join("|"),
  "i",
);
/** …and where: without one of these it is a question ABOUT logging in, not a request to do it. */
const WHERE = /\b(?:chrome|browser|navegador|profile|perfil|account|cuenta|session|sesi[oó]n|site|sitio|portal|dashboard|console|consola|admin|app|cli)\b|https?:\/\//i;
/** Words that say how or why, not where — skipped before the name, and the end of it after. */
const FILLER = new Set([
  "the", "a", "an", "your", "my", "our", "his", "to", "into", "on", "at", "in", "with", "via", "using", "again", "back",
  "so", "for", "and", "then", "when", "once", "because", "it", "me", "tell", "let", "know", "please", "now",
  "el", "la", "los", "las", "tu", "su", "un", "una", "en", "con", "de", "del", "al", "otra", "vez", "y", "para", "que",
  "así", "asi", "cuando", "porque", "por", "favor", "ahora",
  "agent", "agent's", "chrome", "browser", "navegador", "profile", "perfil", "account", "cuenta", "session", "sesión", "sesion",
]);

/** The registrable part of a host: app.shopify.com → shopify.com, mi.tienda.com.ar → tienda.com.ar. */
function siteOf(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const sld = parts[parts.length - 2];
  const tld = parts[parts.length - 1];
  const keep = tld.length === 2 && /^(com|co|org|net|gob|gov|edu|ac)$/.test(sld) ? 3 : 2;
  return parts.slice(-keep).join(".");
}

const NAMED = [
  /\b(?:log|sign)(?:ged|ed)?\s?-?in(?:to)?\s+(?:to|on|at|en)?\s*((?:[\p{L}\p{N}&'.-]+[\s,;:!?)]*){1,6})/iu,
  /\bsesi[oó]n\s+(?:en|de)\s+((?:[\p{L}\p{N}&'.-]+[\s,;:!?)]*){1,6})/iu,
  /\blogue(?:a|á|ar|ate|arte)\s+(?:en|a)\s+((?:[\p{L}\p{N}&'.-]+[\s,;:!?)]*){1,6})/iu,
];

/**
 * The login a question asks for, as a grouping key: the site it links, else the name after "sign in to"
 * / "log into" / "sesión en", else "" (a sign-in that names no place). Null = not a sign-in request.
 */
export function loginKey(text: string | null | undefined): string | null {
  const t = String(text ?? "");
  if (!SIGN_IN.test(t) || !WHERE.test(t)) return null;
  const url = /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/i.exec(t);
  if (url) return siteOf(url[1]);
  const bare = /\b((?:[a-z0-9-]+\.)+(?:com|io|ai|net|org|app|dev|co|so|cloud|ar|es|mx)(?:\.[a-z]{2})?)\b/i.exec(t);
  if (bare) return siteOf(bare[1]);
  for (const re of NAMED) {
    const m = re.exec(t);
    if (!m) continue;
    const words: string[] = [];
    for (const raw of m[1].split(/\s+/)) {
      const w = raw.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      if (!w) continue;
      if (FILLER.has(w)) { if (words.length) break; continue; }
      words.push(w);
      // A name is a word or two; punctuation right after one ends it ("Shopify, then…").
      if (words.length === 2 || /[,;:!?)]$/.test(raw)) break;
    }
    if (words.length) return words.join(" ");
  }
  return "";
}

/** The Desk's grouping key for a login question: `<workspace>:<login>`. Null = not one, or no workspace. */
export function loginGroupKey(a: Pick<Ask, "workspace_id" | "question">): string | null {
  if (!a.workspace_id) return null;
  const k = loginKey(a.question);
  return k === null ? null : `${a.workspace_id}:${k}`;
}

/**
 * The OTHER open questions in this ask's workspace that wait on the same login, oldest first: the ones
 * already the operator's to answer (routed to him, escalated, or Robert's own) — the card — or, with
 * `anyRoute`, every one, still with Robert or a Lead included: his "I'm logged in" is true for all of them.
 */
export function loginPeers(a: Pick<Ask, "id" | "workspace_id" | "question">, opts: { anyRoute?: boolean } = {}): Ask[] {
  const key = loginGroupKey(a);
  if (!key) return [];
  return asks
    .openInWorkspace(a.workspace_id!)
    .filter((o) => o.id !== a.id && (opts.anyRoute || isOperatorsAsk(o)) && loginGroupKey(o) === key);
}

/**
 * Is this ask the one card its login shows — the oldest open one of the operator's in its group — or not a
 * login question at all? The rest of the group rides on that card (its answer is handed on to them).
 */
export function isLoginCardHead(a: Pick<Ask, "id" | "workspace_id" | "question">): boolean {
  const key = loginGroupKey(a);
  if (!key) return true;
  const head = asks.openInWorkspace(a.workspace_id!).find((o) => isOperatorsAsk(o) && loginGroupKey(o) === key);
  return !head || head.id === a.id;
}

/** Would a new question with these words join a login card already up in this workspace? */
export function loginJoinsCard(workspaceId: string | null | undefined, question: string): boolean {
  if (!workspaceId) return false;
  return loginPeers({ id: "", workspace_id: workspaceId, question }).length > 0;
}
