/* A selection on the Desk survives the repaint. The Focus board rebuilds itself (innerHTML) on every
 * update of the terminal it shows, and a rebuild throws away whatever text you were selecting — drag
 * across an agent's answer while it works and the highlight is gone before ⌘C. While the pointer is
 * down inside a held area, or a selection sits in it, the repaint waits; it runs the moment the
 * selection goes (click elsewhere, Esc) or after MAX_MS, so a forgotten highlight never freezes it.
 * Loaded as a plain script by desk.html; src/select-hold.test.ts runs it in a vm. */
(function (root) {
  const MAX_MS = 30_000;

  function create({ doc, getSelection, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
    let downIn = null; // the element a press started in, until it is released
    let since = 0;     // when the current hold began
    const waiting = new Map(); // area → the repaint it is owed
    let timer = 0;

    const inside = (area, node) => !!node && (node === area || area.contains(node.nodeType === 1 ? node : node.parentNode));
    function selected(area) {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !String(sel)) return false;
      return inside(area, sel.anchorNode) || inside(area, sel.focusNode);
    }
    function held(area) {
      if (!area) return false;
      const on = (downIn && inside(area, downIn)) || selected(area);
      if (!on) { since = 0; return false; }
      if (!since) since = now();
      return now() - since < MAX_MS;
    }
    function release() {
      clearTimer(timer); timer = 0;
      for (const [area, fn] of [...waiting]) {
        if (held(area)) continue;
        waiting.delete(area);
        try { fn(); } catch (e) { console.warn("deferred repaint failed", e); }
      }
      // An expired hold stays expired until its selection goes (since is reset in held()).
      if (waiting.size) timer = setTimer(release, Math.max(50, MAX_MS - (now() - since)));
    }
    // true = the repaint is owed and will run on release; false = paint now.
    function defer(area, fn) {
      if (!held(area)) { waiting.delete(area); return false; }
      waiting.set(area, fn);
      clearTimer(timer); timer = setTimer(release, Math.max(50, MAX_MS - (now() - since)));
      return true;
    }
    function down(e) { downIn = e.target; since = 0; }
    function up() { downIn = null; setTimer(release, 0); }
    function change() { if (!downIn) release(); }
    if (doc) {
      doc.addEventListener("pointerdown", down, true);
      doc.addEventListener("pointerup", up, true);
      doc.addEventListener("pointercancel", up, true);
      doc.addEventListener("selectionchange", change);
    }
    return { held, defer, release, down, up, change, MAX_MS };
  }

  root.SelectHold = { create, MAX_MS };
})(globalThis);
