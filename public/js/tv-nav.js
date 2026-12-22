/* TV mode (plan 178): lean-back use on a TV or kiosk screen driven by a remote. Loaded only in a browser that opted in
   with ?tv=1 (public/js/app.js, feature "tv"); phones and desktops never load it, so nothing changes there.
   The arrow keys move focus to the nearest control in that direction, Enter presses it (the browser's own), and a TV
   remote's Back button goes back a page. A field keeps the arrows it uses (a text field's caret, a slider's own axis)
   and lets go of the rest, and Back in a field lets go of it, so the remote is never stuck in one. ?tv=0 turns it off.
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
    // Anything focusable; navigable() then drops the disabled ones and those taken out of the Tab order (tabindex -1).
    const FOCUSABLE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable="true"], '
        + 'audio[controls], video[controls]';
    // Inputs whose arrows mean nothing to them (a radio's would cycle its group with no way out: Enter checks it here).
    const ARROW_FREE_INPUTS = /^(checkbox|radio|button|submit|reset|image|color|file)$/;
    // Inputs with a caret: an arrow at the caret's end of the text, or up and down on one line, leaves them.
    const CARET_INPUTS = /^(text|search|url|tel|email|password)$/;

    const vertical = (el) => (el.getAttribute && (el.getAttribute('aria-orientation') === 'vertical' || el.getAttribute('orient') === 'vertical'));

    /** Where the caret is in a text field or editable element: { at, len } with nothing selected, else null. */
    function caretOf(el) {
        if (el.isContentEditable) {
            const doc = el.ownerDocument, sel = doc && doc.getSelection && doc.getSelection();
            const len = String(el.textContent || '').length;
            if (!sel || !sel.rangeCount) return len ? null : { at: 0, len: 0, text: '' };
            const r = sel.getRangeAt(0);
            if (!r.collapsed) return null;
            const pre = r.cloneRange(); pre.selectNodeContents(el); pre.setEnd(r.startContainer, r.startOffset);
            return { at: pre.toString().length, len, text: String(el.textContent || '') };
        }
        const text = String(el.value || '');
        let s = null, e = null;
        try { s = el.selectionStart; e = el.selectionEnd; } catch { /* email and number have no caret API */ }
        if (typeof s !== 'number' || typeof e !== 'number') return text ? null : { at: 0, len: 0, text };
        return s === e ? { at: s, len: text.length, text } : null;
    }

    /** True when the caret can go no further that way, so the arrow leaves the field instead of moving the caret. */
    function caretAtEdge(el, dir, multiline) {
        const c = caretOf(el);
        if (!c) return !String(el.value || el.textContent || '');   // a selection, or no caret API: keep it unless empty
        if (dir === 'left') return c.at === 0;
        if (dir === 'right') return c.at === c.len;
        if (!multiline) return true;                                  // one line: up and down have nowhere to go
        return dir === 'up' ? c.text.lastIndexOf('\n', c.at - 1) === -1 : c.text.indexOf('\n', c.at) === -1;
    }

    /**
     * True when the focused element uses this arrow itself, so TV mode leaves it alone; false when the arrow moves
     * focus. Nothing keeps every arrow: a text field lets go at the caret's edge, a slider only keeps its own axis, a
     * number keeps up and down, a closed select lets the remote's Enter open its list. Back lets go of the rest.
     */
    function keepsArrow(el, dir) {
        if (!el || !el.tagName) return false;
        const tag = el.tagName.toUpperCase(), across = dir === 'left' || dir === 'right';
        const role = (el.getAttribute && el.getAttribute('role')) || '';
        if (tag === 'TEXTAREA') return !caretAtEdge(el, dir, true);
        if (tag === 'SELECT') return (el.multiple || el.size > 1) && !across;
        if (tag === 'VIDEO' || tag === 'AUDIO') return !!el.controls && across;
        if (tag === 'INPUT') {
            const type = String(el.type || 'text').toLowerCase();
            if (ARROW_FREE_INPUTS.test(type)) return false;
            if (type === 'range') return vertical(el) ? !across : across;
            if (role === 'combobox' && el.getAttribute('aria-expanded') === 'true' && !across) return true;
            if (type === 'number') return !across || !caretAtEdge(el, dir, false);
            if (CARET_INPUTS.test(type)) return !caretAtEdge(el, dir, false);
            return true;   // date, time and the like step their parts with every arrow: Back lets go
        }
        if (el.isContentEditable) return !caretAtEdge(el, dir, true);
        if (role === 'slider') return vertical(el) ? !across : across;
        if (role === 'spinbutton') return !across;
        if (role === 'combobox') return el.getAttribute('aria-expanded') === 'true' && !across;
        return false;
    }

    /** True when the focused element keeps any arrow at all: Back then lets go of it instead of leaving the page. */
    function isEditor(el) {
        if (!el || !el.tagName) return false;
        const tag = el.tagName.toUpperCase();
        if (tag === 'TEXTAREA' || el.isContentEditable) return true;
        if (tag === 'INPUT') return !ARROW_FREE_INPUTS.test(String(el.type || 'text').toLowerCase());
        return ['left', 'right', 'up', 'down'].some((d) => keepsArrow(el, d));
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

    /** A control the remote can land on: shown, enabled, and in the Tab order (not tabindex -1, which is for script). */
    function navigable(el, win) {
        if (el.matches && el.matches(':disabled')) return false;            // also every control in a disabled fieldset
        if (el.getAttribute('aria-disabled') === 'true') return false;
        const ti = el.getAttribute('tabindex');
        if (ti !== null && parseInt(ti, 10) < 0) return false;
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

    // The field Back let go of: its arrows move focus until focus moves on or Enter goes back into it.
    let released = null;

    function onKey(e, doc) {
        // ?tv=0 (on load or on an in-app move) removes .ov-tv: the handler stays installed but does nothing.
        if (!doc.documentElement || !doc.documentElement.classList.contains('ov-tv')) return;
        if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        const win = doc.defaultView;
        const active = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null;
        if (released && released !== active) released = null;
        if (isBackKey(e)) {
            // Back in a field lets go of it (what was typed stays); Back again, or anywhere else, goes back a page.
            if (active && !released && isEditor(active)) { e.preventDefault(); released = active; return; }
            if (win.history.length > 1) { e.preventDefault(); win.history.back(); }
            return;
        }
        if (e.key === 'Enter') {
            if (released) { e.preventDefault(); released = null; return; }   // back into the field, nothing sent
            // A remote has no Space bar: Enter ticks a checkbox or picks a radio.
            const type = active && active.tagName && active.tagName.toUpperCase() === 'INPUT' ? String(active.type || '').toLowerCase() : '';
            if ((type === 'checkbox' || type === 'radio') && !active.disabled) { e.preventDefault(); active.click(); }
            return;
        }
        const dir = DIRS[e.key];
        if (!dir) return;
        if (active && active !== released && keepsArrow(active, dir)) return;
        const cands = [];
        for (const el of scopeOf(doc).querySelectorAll(FOCUSABLE)) {
            if (el === active || (active && el.contains(active)) || !navigable(el, win)) continue;
            cands.push({ rect: el.getBoundingClientRect(), item: el });
        }
        const next = active ? pick(active.getBoundingClientRect(), cands, dir) : pick(START, cands, 'down');
        if (!next) return;   // nothing that way: the arrow scrolls the page (or moves the caret) as usual
        e.preventDefault();
        released = null;
        next.focus({ focusVisible: true });
    }

    function install(doc) {
        if (!doc || doc.__ovTv) return;
        doc.__ovTv = true;
        // Bubble phase: a widget's own arrow handler runs first and its preventDefault wins.
        doc.addEventListener('keydown', (e) => onKey(e, doc));
    }

    return { pick, keepsArrow, isEditor, navigable, isBackKey, install, onKey };
});
