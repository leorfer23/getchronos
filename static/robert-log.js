/* Robert's panel as a supervision log — what the Desk draws of him, and what it leaves out.
 *
 * He runs hundreds of turns a day that nobody typed (wakes, ask triage, watch checks). Every one used to
 * stream its steps into the panel as "is working · on his own · 1 step" / "👀 Looked at the terminal",
 * and with desk posts off the reply that would have closed the block never came, so the blocks piled up
 * and the operator's own conversation drowned. The panel now holds three things only:
 *   - the operator's own messages and Robert's replies to them;
 *   - one line per move Robert made on his own that changed something (GET /api/robert/log —
 *     src/robert-desk.ts decides which moves those are);
 *   - one status line, "watching 7 terminals · last check 09:41", in the header.
 * Reads and quiet runs never draw.
 *
 * Plain script on window (no build step), like desk-companion.js; src/robert-log.test.ts runs it in a vm.
 */
(function (root) {
  /**
   * Is this agent.step / agent.push from a turn the operator did NOT start? `known` = the page's map of
   * turns it drew a message for (its own, and the phone's via agent.asked); `awaiting` = the turn it is
   * waiting on. A push that carries the operator's words is always his; "front" is his voice.
   */
  function unprompted(e, known, awaiting) {
    if (!e) return false;
    if (e.you) return false;
    if (e.label === "front") return false;
    if (e.turn && (e.turn === awaiting || (known && typeof known.has === "function" && known.has(e.turn)))) return false;
    return true;
  }

  /** A turn's steps as the panel keeps them: the moves only. A look is never a line. */
  function moves(steps) {
    return (Array.isArray(steps) ? steps : []).filter(function (s) { return s && s.kind === "act"; });
  }

  function ms(iso) { var t = Date.parse(iso || ""); return isFinite(t) ? t : 0; }

  /**
   * One timeline, oldest first: chat rows the operator wrote (with the reply they got) and log lines
   * (`lines` arrive newest first from the route). A chat row with no words of his — something Robert
   * posted on his own — is not drawn: what he did is already a line, and his words ride it as its "why".
   */
  function timeline(messages, lines) {
    var out = [];
    (Array.isArray(messages) ? messages : []).forEach(function (m, i) {
      if (!m || m.source === "divider" || !m.you) return;
      out.push({ kind: "msg", at: ms(m.created_at), n: i, m: m });
    });
    (Array.isArray(lines) ? lines : []).forEach(function (l, i) {
      if (!l) return;
      out.push({ kind: "line", at: ms(l.at), n: 100000 - i, l: l });
    });
    out.sort(function (a, b) { return a.at - b.at || a.n - b.n; });
    return out;
  }

  /** Live terminals he can be woken for: not in a workspace where he is switched off. */
  function watching(sessions, off) {
    var no = Array.isArray(off) ? off : [];
    return (Array.isArray(sessions) ? sessions : []).filter(function (s) {
      return s && s.live && no.indexOf(s.workspace_id) < 0;
    }).length;
  }

  function hm(d) { return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); }
  /** 09:41 today; "Mon 09:41" inside a week; "Nov 22" before that. */
  function when(iso, now) {
    var t = ms(iso);
    if (!t) return "";
    var d = new Date(t), n = new Date(now == null ? Date.now() : now);
    if (d.toDateString() === n.toDateString()) return hm(d);
    if (n - d < 6 * 86400000) return d.toLocaleDateString("en-US", { weekday: "short" }) + " " + hm(d);
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }

  /** The header's one status line while he is not on a turn of yours. */
  function status(n, lastCheck, now) {
    var parts = [n > 0 ? "watching " + n + " terminal" + (n === 1 ? "" : "s") : "no terminals to watch"];
    var w = when(lastCheck, now);
    if (w) parts.push("last check " + w);
    return parts.join(" · ");
  }

  root.RobertLog = { unprompted: unprompted, moves: moves, timeline: timeline, watching: watching, when: when, status: status };
})(typeof window !== "undefined" ? window : this);
