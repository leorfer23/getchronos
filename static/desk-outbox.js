/* The draft outbox on the Desk — the drafts agents left, read, edited and sent from here (src/draft-outbox.ts).
 *
 * It sits at the top of the Inbox page, above what needs him: one card per draft — whose client, what it
 * answers, the words in an editable box, Send and Discard. Send is his yes: the Desk sends the hash of
 * exactly the words in the box, and the daemon sends that message once through the client's own Slack.
 *
 * Plain functions on window (no build step, like run-ask.js): desk.html owns the state, the requests
 * (PATCH /outbox/:id, POST /outbox/:id/send and …/discard, with x-mc-operator: 1) and the events; this
 * file owns what a card says. src/desk-outbox.test.ts runs it in a vm.
 */
(function (root) {
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  var KIND = { dm: "DM", mention: "mention", self_note: "note to self", followed: "followed" };

  /**
   * Where it goes, for a person: what it answers when the client's inbox names it, and always the id the
   * send really goes to — a name an agent typed is never shown as the destination on its own.
   */
  function destOf(d) {
    var x = d.destination || {};
    if (d.kind === "email") return { main: x.to || "no recipient", sub: x.subject || "", id: "" };
    var id = x.channel_id || x.channel || "";
    var h = x.hint;
    var self = /^[DU]/.test(id) ? "a DM" : "a channel";
    if (h) {
      var who = h.actor ? (h.kind === "dm" ? "DM · " + h.actor : h.actor) : KIND[h.kind] || "Slack";
      return { main: who, sub: h.title || "", id: id, thread: !!x.thread_ts, url: h.url || "" };
    }
    return { main: self, sub: "", id: id, thread: !!x.thread_ts, url: "" };
  }

  /** The drafts he can still act on, oldest first within a client: the order he would answer them in. */
  function actionable(drafts) {
    return (drafts || []).filter(function (d) { return d.state === "open" || d.state === "failed" || d.state === "sending"; });
  }

  /** Can Send be pressed, and if not, why. `text` = what is in the box now. */
  function sendState(d, sending, text) {
    if (d.state === "sending") return { on: false, why: "sending…" };
    if (!String(text == null ? "" : text).trim()) return { on: false, why: "it has no words" };
    if (!d.sendable) return { on: false, why: d.unsendable_why || "cannot be sent from here" };
    if (!sending || !sending.enabled) return { on: false, why: (sending && sending.why) || "sending is off" };
    return { on: true, why: "" };
  }

  /**
   * One draft's card. `o.text` = what is in the box now (null = untouched), `o.armed` = Send was pressed
   * once and waits for the second press, `o.err` = the last thing that went wrong here, `o.ws` = the
   * client's name, `o.color` = its colour, `o.age` = "5m".
   */
  function cardHtml(d, sending, o) {
    o = o || {};
    var text = o.text == null ? d.text : o.text;
    var dest = destOf(d);
    var st = sendState(d, sending, text);
    var id = esc(d.id);
    var rows = Math.max(2, Math.min(12, String(text).split("\n").length + 1));
    var notes = [];
    if (d.maybe_sent) notes.push('<div class="ob-warn">⚠ A send of this was let through and never confirmed. Check Slack before sending it again.</div>');
    if (d.state === "failed" && d.error) notes.push('<div class="ob-err">Not sent: ' + esc(d.error) + "</div>");
    if (o.err) notes.push('<div class="ob-err">' + esc(o.err) + "</div>");
    // His own switch being off is said once above the list (desk.html); a card says only what is wrong with IT.
    if (!d.sendable && d.state !== "sending") notes.push('<div class="ob-note">Cannot be sent from here: ' + esc(d.unsendable_why || "") + "</div>");
    var edited = (o.text != null && o.text !== d.text) || d.edited;
    return '<div class="ob-card' + (d.state === "sending" ? " busy" : "") + '" data-ob="' + id + '"' + (o.color ? ' style="--ws:' + esc(o.color) + '"' : "") + ">"
      + '<div class="ob-who"><b>' + esc(o.ws || (d.workspace && d.workspace.name) || "—") + "</b> → " + esc(dest.main)
      + (dest.thread ? " · in thread" : "")
      + (dest.id ? ' <code title="The Slack id this is sent to">' + esc(dest.id) + "</code>" : "")
      + (o.age ? ' <span class="ob-age">' + esc(o.age) + "</span>" : "") + "</div>"
      + (dest.sub ? '<div class="ob-sub">' + (dest.url ? '<a href="' + esc(dest.url) + '" target="_blank" rel="noopener noreferrer">' + esc(dest.sub) + " ↗</a>" : esc(dest.sub)) + "</div>" : "")
      + '<textarea class="ob-text" data-obtext="' + id + '" rows="' + rows + '" spellcheck="true"' + (d.state === "sending" ? " disabled" : "") + ">" + esc(text) + "</textarea>"
      + notes.join("")
      + '<div class="ob-acts">'
      + '<button class="btn primary" data-oba="send" ' + (st.on ? "" : "disabled ") + 'title="' + esc(st.on ? "Send exactly these words, once, from this client's own Slack" : st.why) + '">'
      + (d.state === "sending" ? "Sending…" : o.armed ? "Send — sure?" : edited ? "Send my edit" : "Send") + "</button>"
      + '<button class="btn" data-oba="copy" title="Copy the words">Copy</button>'
      + '<button class="btn" data-oba="discard" ' + (d.state === "sending" ? "disabled " : "") + 'title="Do not send it. Nothing is written to Slack.">Discard</button>'
      + (d.origin ? '<span class="ob-from" title="' + esc(d.origin) + '">from: ' + esc(d.origin) + "</span>" : "")
      + "</div></div>";
  }

  root.Outbox = { esc: esc, destOf: destOf, actionable: actionable, sendState: sendState, cardHtml: cardHtml };
})(typeof window !== "undefined" ? window : globalThis);
