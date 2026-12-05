/* 🏢 Empresa on the Desk — one workspace's company (COMPANY.md → Visibility): Objetivos, Pedidos, Puestos,
 * Log, Propuestas. Read-only except Cancelar on a request and the proposals' own buttons (the same
 * optimistic act as "Para vos", static/desk-foryou.js).
 *
 * Plain functions on window (no build step): desk.html owns the dialog, the requests under
 * /company/:ws/… (x-mc-operator: 1) and the company.* events; this file owns the math and what a tab
 * reads like. src/desk-company.test.ts runs it in a vm.
 */
(function (root) {
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  var STATUS_ORDER = ["input_required", "submitted", "working", "done", "failed", "cancelled"];
  var OPEN = { submitted: 1, working: 1, input_required: 1 };
  var STATUS = { submitted: "Pendiente", working: "En curso", input_required: "Espera respuesta", done: "Hecho", failed: "Falló", cancelled: "Cancelado" };
  var LOG_KINDS = ["handoff", "decision", "kpi", "item", "learning", "proposal", "budget", "objective", "system"];
  var TABS = [["obj", "Objetivos"], ["req", "Pedidos"], ["seats", "Puestos"], ["log", "Log"], ["prop", "Propuestas"]];

  function num(v) {
    if (v == null || !isFinite(v)) return "—";
    var r = Math.round(v * 100) / 100;
    return String(r);
  }
  function ago(iso, now) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return "";
    var m = Math.max(0, Math.round(((now == null ? Date.now() : now) - t) / 60000));
    if (m < 60) return m + "m";
    if (m < 48 * 60) return Math.round(m / 60) + "h";
    return Math.round(m / 1440) + "d";
  }

  /** Progress from baseline to target, 0–100 (works for `down` objectives too). Null without a reading. */
  function pct(o) {
    if (!o || o.current == null) return null;
    var span = Number(o.target) - Number(o.baseline || 0);
    if (!span) return Number(o.current) === Number(o.target) ? 100 : 0;
    return Math.max(0, Math.min(100, Math.round(((Number(o.current) - Number(o.baseline || 0)) / span) * 100)));
  }

  /**
   * An SVG path for a sparkline through `values` (oldest first) in a w×h box, 1px inset so the stroke
   * is not clipped. Fewer than two points → "" (nothing to draw a line through). A flat series is the
   * middle line.
   */
  function sparkPath(values, w, h) {
    var v = (values || []).map(Number).filter(function (x) { return isFinite(x); });
    if (v.length < 2) return "";
    var min = Math.min.apply(null, v), max = Math.max.apply(null, v);
    var pad = 1, iw = w - pad * 2, ih = h - pad * 2;
    return v.map(function (x, i) {
      var px = pad + (iw * i) / (v.length - 1);
      var py = max === min ? h / 2 : pad + ih - ((x - min) / (max - min)) * ih;
      return (i ? "L" : "M") + (Math.round(px * 10) / 10) + " " + (Math.round(py * 10) / 10);
    }).join(" ");
  }
  function spark(values, w, h) {
    var d = sparkPath(values, w, h);
    return d ? '<svg class="co-spark" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + " " + h + '" aria-hidden="true"><path d="' + d + '"/></svg>' : '<span class="co-spark none"></span>';
  }
  function bar(p, cls) {
    var v = p == null ? 0 : Math.max(0, Math.min(100, p));
    return '<span class="co-bar ' + (cls || "") + '"><i style="width:' + v + '%"></i></span>';
  }

  function objectiveHtml(o) {
    var p = pct(o);
    var vals = (o.readings || []).slice().reverse().map(function (r) { return r.value; });
    var unit = o.unit ? " " + esc(o.unit) : "";
    return '<div class="co-obj">'
      + '<div class="co-obj-h"><b>' + esc(o.title) + '</b> <code>' + esc(o.slug) + "</code>"
      + (o.status && o.status !== "active" ? ' <span class="co-tag">' + esc(o.status) + "</span>" : "")
      + '<span class="co-sub">' + esc(o.owner) + " · " + esc(o.period_start) + " → " + esc(o.period_end) + "</span></div>"
      + '<div class="co-obj-b"><span class="co-num">' + num(o.current) + " / " + num(o.target) + unit + "</span>"
      + bar(p, o.direction === "down" ? "down" : "") + '<span class="co-pct">' + (p == null ? "sin lectura" : p + " %") + "</span>"
      + spark(vals, 96, 24) + "</div>"
      + (o.metric ? '<div class="co-sub">' + esc(o.metric) + "</div>" : "")
      + "</div>";
  }

  /** Requests grouped by target seat, then status (open first); seats with open work first, then by name. */
  function groupItems(items) {
    var by = {};
    (items || []).forEach(function (i) {
      var g = by[i.to_actor] || (by[i.to_actor] = { seat: i.to_actor, open: 0, statuses: {} });
      (g.statuses[i.status] || (g.statuses[i.status] = [])).push(i);
      if (OPEN[i.status]) g.open++;
    });
    return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) {
      return (b.open > 0) - (a.open > 0) || (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0);
    }).map(function (g) {
      return { seat: g.seat, open: g.open, statuses: STATUS_ORDER.filter(function (s) { return g.statuses[s]; }).map(function (s) { return { status: s, items: g.statuses[s] }; }) };
    });
  }

  function itemRow(i, now) {
    return '<button class="co-item" data-con="' + esc(i.n) + '"><span class="co-n">R-' + esc(i.n) + "</span>"
      + '<span class="co-it">' + esc(i.title) + "</span>"
      + '<span class="co-sub">' + esc(i.from_actor) + " · " + ago(i.updated_at || i.created_at, now) + "</span></button>";
  }
  function boardHtml(items, now) {
    var gs = groupItems(items);
    if (!gs.length) return '<div class="co-none">Ningún pedido todavía.</div>';
    return gs.map(function (g) {
      return '<section class="co-seat"><h4>' + esc(g.seat) + (g.open ? ' <span class="co-cnt">' + g.open + " abiertos</span>" : "") + "</h4>"
        + g.statuses.map(function (s) {
          var rows = s.items.map(function (i) { return itemRow(i, now); }).join("");
          var head = '<span class="co-st st-' + esc(s.status) + '">' + esc(STATUS[s.status] || s.status) + " · " + s.items.length + "</span>";
          return OPEN[s.status] ? '<div class="co-grp">' + head + rows + "</div>" : '<details class="co-grp"><summary>' + head + "</summary>" + rows + "</details>";
        }).join("")
        + "</section>";
    }).join("");
  }

  function itemDetailHtml(item, notes, now) {
    var open = !!OPEN[item.status];
    var ev = (item.evidence || []).filter(function (u) { return /^https?:\/\//i.test(u); });
    return '<div class="co-detail">'
      + '<div class="co-dh"><button class="btn ghost" data-coback="1">← Pedidos</button><b>R-' + esc(item.n) + " · " + esc(item.title) + "</b>"
      + '<span class="co-st st-' + esc(item.status) + '">' + esc(STATUS[item.status] || item.status) + "</span>"
      + (open ? '<button class="btn" data-cocancel="' + esc(item.n) + '">Cancelar</button>' : "") + "</div>"
      + '<div class="co-sub">' + esc(item.from_actor) + " → " + esc(item.to_actor) + (item.due_at ? " · vence " + esc(String(item.due_at).slice(0, 10)) : "") + " · hace " + ago(item.created_at, now) + "</div>"
      + (item.ask ? '<div class="co-ask">' + esc(item.ask) + (item.options && item.options.length ? " — " + item.options.map(esc).join(" / ") : "") + "</div>" : "")
      + (item.body ? '<div class="co-ibody">' + esc(item.body) + "</div>" : "")
      + (item.result ? '<div class="co-result"><b>Resultado:</b> ' + esc(item.result) + "</div>" : "")
      + (ev.length ? '<div class="co-ev">' + ev.map(function (u) { return '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(u) + "</a>"; }).join("") + "</div>" : "")
      + '<div class="co-notes">' + (notes || []).map(function (n) {
        return '<div class="co-note k-' + esc(n.kind) + '"><span class="co-sub">' + esc(n.by) + " · " + esc(n.kind) + " · " + ago(n.at, now) + "</span><div>" + esc(n.text) + "</div></div>";
      }).join("") + "</div></div>";
  }

  /** Spend rows from PR 3's GET /spend, whatever it calls them; a map seat → { spend, budget }. */
  function spendMap(r) {
    var rows = (r && (r.spend || r.seats || r.rows)) || [];
    var out = {};
    if (Array.isArray(rows)) rows.forEach(function (x) {
      var name = x.seat || x.name;
      var usd = x.spend_usd != null ? x.spend_usd : x.usd != null ? x.usd : x.spend;
      if (name && isFinite(usd)) out[name] = { spend: Number(usd), budget: x.budget_month_usd != null ? Number(x.budget_month_usd) : x.budget != null ? Number(x.budget) : null };
    });
    return out;
  }
  function seatHtml(s, sp) {
    var budget = s.budget_month_usd;
    var spend = sp ? sp.spend : null;
    var p = budget && spend != null ? Math.round((spend / budget) * 100) : null;
    var money = spend != null
      ? "US$" + spend.toFixed(2) + (budget != null ? " de US$" + num(budget) : "") + bar(p == null ? 0 : Math.min(100, p), p >= 100 ? "over" : p >= 80 ? "warn" : "")
      : budget != null ? "tope US$" + num(budget) + "/mes" : "sin tope";
    return '<div class="co-seatrow' + (s.status !== "active" ? " off" : "") + '">'
      + '<span class="co-dot' + (s.live ? " live" : "") + '" title="' + (s.live ? "Hay un Lead en el puesto" : "Nadie en el puesto ahora") + '"></span>'
      + "<b>" + esc(s.name) + "</b>"
      + '<span class="co-it">' + esc(s.title || "") + (s.status !== "active" ? ' <span class="co-tag">' + esc(s.status) + "</span>" : "") + "</span>"
      + '<span class="co-money">' + money + "</span>"
      + (s.charter ? '<div class="co-charter">' + esc(s.charter) + "</div>" : "")
      + "</div>";
  }

  function logQuery(f) {
    var q = ["limit=50"];
    if (f && f.actor) q.push("actor=" + encodeURIComponent(f.actor));
    if (f && f.kind) q.push("kind=" + encodeURIComponent(f.kind));
    if (f && f.before != null) q.push("before=" + encodeURIComponent(f.before));
    return "?" + q.join("&");
  }
  function logRowHtml(r, now) {
    return '<div class="co-log"><span class="co-sub">' + ago(r.at, now) + "</span>"
      + '<span class="co-kind">' + esc(r.kind) + "</span><b>" + esc(r.actor) + "</b>"
      + '<span class="co-it">' + esc(r.summary) + (r.cost_usd != null ? ' <span class="co-sub">US$' + Number(r.cost_usd).toFixed(2) + "</span>" : "") + "</span></div>";
  }

  /** A proposal as a "Para vos" entry, so it gets the same row and the same act (POST /company/for-operator/act). */
  function proposalEntry(p, ws, now) {
    var approve = { id: "approve", label: "Aprobar", primary: false };
    var reject = { id: "reject", label: "Rechazar", primary: false };
    var actions = p.recommended === "reject" ? [Object.assign({}, reject, { primary: true }), approve] : [Object.assign({}, approve, { primary: true }), reject];
    return {
      ref: ws.id + ":proposal:" + p.n, workspace_id: ws.id, workspace: ws.slug, kind: "proposal",
      title: p.summary || p.title,
      context: ["P-" + p.n + " [" + p.kind + "] de " + p.by + ": " + p.title].concat(p.rationale ? [p.rationale] : []).slice(0, 2),
      age: ago(p.created_at, now), at: p.created_at, actions: actions, link: { proposal_n: p.n },
    };
  }

  function tabsHtml(on) {
    return TABS.map(function (t) { return '<button data-cotab="' + t[0] + '" class="' + (t[0] === on ? "on" : "") + '">' + t[1] + "</button>"; }).join("");
  }

  root.Company = {
    esc: esc, STATUS: STATUS, STATUS_ORDER: STATUS_ORDER, LOG_KINDS: LOG_KINDS, TABS: TABS, ago: ago,
    pct: pct, sparkPath: sparkPath, objectiveHtml: objectiveHtml, groupItems: groupItems, boardHtml: boardHtml,
    itemDetailHtml: itemDetailHtml, spendMap: spendMap, seatHtml: seatHtml, logQuery: logQuery, logRowHtml: logRowHtml,
    proposalEntry: proposalEntry, tabsHtml: tabsHtml,
  };
})(typeof window !== "undefined" ? window : globalThis);
