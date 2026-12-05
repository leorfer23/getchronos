/* "Para vos" on the Desk — every company entry that is the operator's to do, across workspaces, with its
 * buttons inline (COMPANY.md → For the operator, the two-click rule).
 *
 * The daemon pre-chews each entry (src/company/for-operator.ts): a one-line title, ≤2 lines of context, an
 * age, and its actions with the recommended one first and `primary`. This file owns how a row reads, what a
 * key means on a row, and the optimistic act: the row disappears at once and the POST waits 5 s so
 * "Deshacer" can take it back — the act endpoint has no undo, so the undo is not sending it yet. Acting on
 * another row (or closing the panel, or leaving the page) sends the waiting one right away.
 *
 * Plain functions on window (no build step, like desk-outbox.js): desk.html owns the state, the requests
 * (GET /company/for-operator, POST /company/for-operator/act, with x-mc-operator: 1) and the events.
 * src/desk-foryou.test.ts runs it in a vm.
 */
(function (root) {
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  var KIND = { budget: "Presupuesto", request: "Pedido", stuck: "Trabado", proposal: "Propuesta", objective: "Objetivo" };
  var UNDO_MS = 5000;

  /** The bar's badge: "Para vos" and the count, `hot` when there is something. */
  function badge(counts) {
    var n = (counts && Number(counts.total)) || 0;
    return { n: n, text: n ? "Para vos · " + n : "Para vos", hot: n > 0 };
  }

  /** An action that cannot be done without words from him (answering a question in his own words). */
  function needsNote(action) {
    return !!action && action.id === "answer";
  }
  function primaryOf(e) {
    var a = (e && e.actions) || [];
    for (var i = 0; i < a.length; i++) if (a[i].primary) return a[i];
    return a[0] || null;
  }
  function actionById(e, id) {
    var a = (e && e.actions) || [];
    for (var i = 0; i < a.length; i++) if (a[i].id === id) return a[i];
    return null;
  }

  /**
   * What a key means in the panel, for the focused row `e` (may be null). Returns
   *   { t: "move", d: ±1 } · { t: "act", action } · { t: "undo" } · null (not ours).
   * Enter = the primary; Y / N = approve / reject only where the row has them; 1–4 = that button.
   * Esc is the dialog's own (it closes); the note box handles its own keys before this is asked.
   */
  function keyIntent(key, e, mods) {
    if (mods && (mods.meta || mods.ctrl || mods.alt)) return null;
    var k = String(key || "");
    if (k === "j" || k === "J" || k === "ArrowDown") return { t: "move", d: 1 };
    if (k === "k" || k === "K" || k === "ArrowUp") return { t: "move", d: -1 };
    if (k === "u" || k === "U") return { t: "undo" };
    if (!e) return null;
    if (k === "Enter") { var p = primaryOf(e); return p ? { t: "act", action: p } : null; }
    if (k === "y" || k === "Y") { var ap = actionById(e, "approve"); return ap ? { t: "act", action: ap } : null; }
    if (k === "n" || k === "N") { var rj = actionById(e, "reject"); return rj ? { t: "act", action: rj } : null; }
    if (/^[1-4]$/.test(k)) { var b = (e.actions || [])[Number(k) - 1]; return b ? { t: "act", action: b } : null; }
    return null;
  }

  /** Move the focus by d over n rows, clamped (no wrap: J at the bottom stays there). */
  function step(i, d, n) {
    if (!n) return -1;
    if (i < 0) return d > 0 ? 0 : n - 1;
    return Math.max(0, Math.min(n - 1, i + d));
  }

  /** The rows to draw: what the daemon sent minus the ones he just acted on (waiting or in flight). */
  function visible(items, hidden) {
    return (items || []).filter(function (e) { return !(hidden && hidden.has(e.ref)); });
  }
  /** Put a row back where it was (a failed act after a refetch already dropped it). Never twice. */
  function restore(items, entry, index) {
    var list = (items || []).slice();
    for (var i = 0; i < list.length; i++) if (list[i].ref === entry.ref) return list;
    list.splice(Math.max(0, Math.min(list.length, index == null ? 0 : index)), 0, entry);
    return list;
  }
  function without(items, ref) {
    return (items || []).filter(function (e) { return e.ref !== ref; });
  }

  /**
   * One row. `o.ws` = the workspace's name, `o.color` its colour, `o.on` = focused, `o.err` = why the last
   * act failed, `o.note` = the action id whose words box is open, `o.chip === false` hides the workspace
   * chip (inside one workspace's panel).
   */
  function rowHtml(e, o) {
    o = o || {};
    var ref = esc(e.ref);
    var ctx = (e.context || []).slice(0, 2);
    var acts = (e.actions || []).map(function (a, i) {
      return '<button class="btn' + (a.primary ? " primary" : "") + '" data-fya="' + esc(a.id) + '"' + (i < 4 ? ' title="' + (a.primary ? "⏎ o " : "") + (i + 1) + '"' : "") + ">" + esc(a.label) + "</button>";
    }).join("");
    var note = "";
    if (o.note) {
      var na = actionById(e, o.note);
      note = '<form class="fy-note" data-fynote="' + esc(o.note) + '"><input class="fy-note-in" placeholder="Tu respuesta · ⏎ manda · ⎋ cancela" maxlength="1800" autocomplete="off" spellcheck="true">'
        + '<button class="btn primary" type="submit">' + esc(na ? na.label : "Mandar") + "</button></form>";
    }
    return '<div class="fy-row' + (o.on ? " on" : "") + '" data-fy="' + ref + '" tabindex="-1"' + (o.color ? ' style="--ws:' + esc(o.color) + '"' : "") + ">"
      + '<div class="fy-top">'
      + (o.chip === false ? "" : '<span class="fy-ws">' + esc(o.ws || e.workspace || "—") + "</span>")
      + '<span class="fy-kind k-' + esc(e.kind) + '">' + esc(KIND[e.kind] || e.kind) + "</span>"
      + '<span class="fy-t">' + esc(e.title) + "</span>"
      + (e.age ? '<span class="fy-age">' + esc(e.age) + "</span>" : "")
      + "</div>"
      + (ctx.length ? '<div class="fy-ctx">' + ctx.map(esc).join("<br>") + "</div>" : "")
      + (o.err ? '<div class="fy-err">No se pudo: ' + esc(o.err) + "</div>" : "")
      + note
      + '<div class="fy-acts">' + acts + "</div>"
      + "</div>";
  }

  function listHtml(rows, o) {
    o = o || {};
    if (!rows.length) return '<div class="fy-empty">' + esc(o.empty || "Nada para vos 🎉") + "</div>";
    return rows.map(function (e, i) {
      return rowHtml(e, { ws: o.wsName ? o.wsName(e) : null, color: o.color ? o.color(e) : null, on: i === o.focus, err: o.errs && o.errs[e.ref], note: o.noteRef === e.ref ? o.noteAction : null, chip: o.chip });
    }).join("");
  }

  /** The "Deshacer" bar for the act waiting to be sent (null = nothing waits). */
  function undoHtml(p) {
    if (!p) return "";
    return '<span class="fy-undo-t">' + esc(p.action.label) + " · " + esc(p.entry.title) + '</span><button class="btn" data-fyundo="1" title="U">Deshacer</button>';
  }

  /**
   * The optimistic act. `o.post(ref, actionId, note)` → Promise of the daemon's answer; `o.onChange()`
   * after every move; `o.onDone(p, answer)` / `o.onFail(p, error)` once the POST settles. One act waits
   * at a time: a new one sends the waiting one first. Timers are injectable for the tests.
   */
  function makeActs(o) {
    var setT = o.setTimeout || setTimeout;
    var clearT = o.clearTimeout || clearTimeout;
    var delay = o.delay == null ? UNDO_MS : o.delay;
    var hidden = new Set();
    var pending = null;
    function change() { if (o.onChange) o.onChange(); }
    function commit(p) {
      clearT(p.timer);
      if (pending === p) pending = null;
      var out;
      try { out = Promise.resolve(o.post(p.entry.ref, p.action.id, p.note)); } catch (err) { out = Promise.reject(err); }
      change();
      return out.then(function (r) {
        hidden.delete(p.entry.ref);
        if (o.onDone) o.onDone(p, r);
        change();
        return r;
      }, function (err) {
        hidden.delete(p.entry.ref);
        if (o.onFail) o.onFail(p, err);
        change();
      });
    }
    return {
      hidden: hidden,
      pending: function () { return pending; },
      act: function (entry, index, action, note) {
        var sent = pending ? commit(pending) : null;
        hidden.add(entry.ref);
        var p = { entry: entry, index: index, action: action, note: note == null ? null : note, timer: 0 };
        pending = p;
        p.timer = setT(function () { if (pending === p) commit(p); }, delay);
        change();
        return sent;
      },
      undo: function () {
        var p = pending;
        if (!p) return null;
        clearT(p.timer);
        pending = null;
        hidden.delete(p.entry.ref);
        change();
        return p;
      },
      flush: function () { return pending ? commit(pending) : null; },
    };
  }

  root.ForYou = {
    esc: esc, KIND: KIND, UNDO_MS: UNDO_MS, badge: badge, needsNote: needsNote, primaryOf: primaryOf, actionById: actionById,
    keyIntent: keyIntent, step: step, visible: visible, restore: restore, without: without,
    rowHtml: rowHtml, listHtml: listHtml, undoHtml: undoHtml, makeActs: makeActs,
  };
})(typeof window !== "undefined" ? window : globalThis);
