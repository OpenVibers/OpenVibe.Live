/* TV mode (plan 178): lean-back use on a TV or kiosk screen driven by a remote. Loaded only in a browser that opted in
   with ?tv=1 (public/js/app.js, feature "tv"); phones and desktops never load it, so nothing changes there.
   The arrow keys move focus to the nearest control in that direction, Enter presses it (the browser's own), and a TV
   remote's Back button goes back a page. Text fields, sliders and widgets that handle the arrows themselves keep them.
   Its look (larger text, a clear focus ring) is css/tv.css. */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else { root.ovTv = api; api.install(root.document); }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
    const DIRS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
    // LG webOS (461) and Samsung Tizen (10009) send the remote's Back button with these codes; others name it GoBack.
    const BACK_CODES = [461, 10009];
    const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), '
        + 'textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
    // Inputs whose arrows mean nothing: every other input moves its caret, value or choice with them.
    const ARROW_FREE_INPUTS = /^(checkbox|button|submit|reset|image|color|file)$/;
    const ARROW_ROLES = /^(slider|spinbutton|textbox|combobox|searchbox)$/;

    /** True when the focused element uses the arrow keys itself, so TV mode must leave them alone. */
    function ownsArrows(el) {
        if (!el || !el.tagName) return false;
        const tag = el.tagName.toUpperCase();
        if (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'VIDEO' || tag === 'AUDIO') return true;
        if (tag === 'INPUT') return !ARROW_FREE_INPUTS.test(String(el.type || 'text').toLowerCase());
        if (el.isContentEditable) return true;
        const role = el.getAttribute ? el.getAttribute('role') : null;
        return !!role && ARROW_ROLES.test(role);
    }

    /** True for a TV remote's Back button (not the browser's own BrowserBack, which the browser already handles). */
    function isBackKey(e) {
        return !!e && (e.key === 'GoBack' || BACK_CODES.includes(e.keyCode));
    }

    const gap = (a1, a2, b1, b2) => Math.max(0, a1 - b2, b1 - a2);

    /**
     * The nearest candidate in direction `dir` from the rect `from` ({ left, top, right, bottom }), or null.
     * `cands` is [{ rect, item }]. A candidate counts when its centre lies beyond `from`'s centre that way; the score
     * is the distance along that way plus twice the sideways gap (so the control straight ahead beats a nearer one off
     * to the side), with the sideways centre offset as a small tie-break.
     */
    function pick(from, cands, dir) {
        const fcx = (from.left + from.right) / 2, fcy = (from.top + from.bottom) / 2;
        let best = null, bestScore = Infinity;
        for (const c of cands) {
            const r = c.rect, cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
            let beyond, along, side, cross;
            if (dir === 'right' || dir === 'left') {
                beyond = dir === 'right' ? cx > fcx && r.right > from.right : cx < fcx && r.left < from.left;
                along = dir === 'right' ? r.left - from.right : from.left - r.right;
                side = gap(r.top, r.bottom, from.top, from.bottom);
                cross = Math.abs(cy - fcy);
            } else {
                beyond = dir === 'down' ? cy > fcy && r.bottom > from.bottom : cy < fcy && r.top < from.top;
                along = dir === 'down' ? r.top - from.bottom : from.top - r.bottom;
                side = gap(r.left, r.right, from.left, from.right);
                cross = Math.abs(cx - fcx);
            }
            if (!beyond) continue;
            const score = Math.max(0, along) + 2 * side + cross / 20;
            if (score < bestScore) { bestScore = score; best = c.item; }
        }
        return best;
    }

    // With nothing focused yet, any arrow starts from the top-left corner of the screen and goes down into it.
    const START = { left: 0, right: 0, top: -1, bottom: -1 };

    function usable(el, win) {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return false;
        if (el.closest('[inert], [aria-hidden="true"]')) return false;
        return win.getComputedStyle(el).visibility !== 'hidden';
    }

    // An open dialog keeps focus inside it, as Tab does.
    function scopeOf(doc) {
        const open = [...doc.querySelectorAll('dialog[open], [aria-modal="true"]')].filter((d) => d.getBoundingClientRect().width > 0);
        return open.length ? open[open.length - 1] : doc;
    }

    function onKey(e, doc) {
        if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        const win = doc.defaultView;
        if (isBackKey(e)) {
            if (win.history.length > 1) { e.preventDefault(); win.history.back(); }
            return;
        }
        const dir = DIRS[e.key];
        if (!dir) return;
        const active = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null;
        if (active && ownsArrows(active)) return;
        const cands = [];
        for (const el of scopeOf(doc).querySelectorAll(FOCUSABLE)) {
            if (el === active || (active && el.contains(active)) || !usable(el, win)) continue;
            cands.push({ rect: el.getBoundingClientRect(), item: el });
        }
        const next = active ? pick(active.getBoundingClientRect(), cands, dir) : pick(START, cands, 'down');
        if (!next) return;   // nothing that way: the arrow scrolls the page as usual
        e.preventDefault();
        next.focus({ focusVisible: true });
    }

    function install(doc) {
        if (!doc || doc.__ovTv) return;
        doc.__ovTv = true;
        // Bubble phase: a widget's own arrow handler runs first and its preventDefault wins.
        doc.addEventListener('keydown', (e) => onKey(e, doc));
    }

    return { pick, ownsArrows, isBackKey, install, onKey };
});
