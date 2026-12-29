/*
   OpenVibe.Live — who is in the chat, beside the popout chat (2026-12-21, Maticus: "can you make pop out guestlist
   re-sizable"; the owner: "redesign and improve responsiveness and layout of it and style and make resizable and movable
   easily but still minimalistic").

   One panel, #pc-guests, in the popout's body:

     size    drag its inner edge (or the corner when it floats); arrow keys on the edge; double-click for the default
     place   drag its header to a side of the window, or let go in the middle and it floats there; the dots move it to
             the next side with a tap or the keyboard; double-click the header for the default place and size
     layout  it follows its own width: pictures only when it is a thin rail, one column of names, several when it is wide

   Until somebody moves it, it sits on the right of a wide window and on top of a narrow one. The chat always keeps enough
   room to read: a floating list stays above the message box and leaves a column of messages beside it. Place, sizes and whether it is open are remembered in this browser (localStorage).

   chat.js hands over the people: the "openvibe-chat-users" event carries what the chat server sent.
*/
(function () {
    'use strict';
    const KEY = 'openvibe_popout_guests';
    const NEXT = { right: 'bottom', bottom: 'left', left: 'top', top: 'float', float: 'right' };
    const NAMES = { right: 'on the right', left: 'on the left', top: 'on top', bottom: 'at the bottom', float: 'floating' };
    const MIN = { w: 60, h: 74, fw: 132, fh: 130 };
    const CHAT = { w: 230, h: 200 };             // what the chat keeps, whatever the panel asks for
    const DEFAULT = { w: 212, h: null, fw: 232, fh: 300 };   // h null: on top or at the bottom it follows the window (tall())
    const FIND_FROM = 16;                        // a list this long gets a search field

    const host = document.querySelector('.pc-body');
    const button = document.getElementById('pc-btn-users');
    if (!host || !button) return;

    const el = (tag, attrs, ...kids) => {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
        n.append(...kids);
        return n;
    };
    const clamp = (v, lo, hi) => Math.round(Math.max(lo, Math.min(Math.max(lo, hi), v)));
    const still = () => document.documentElement.dataset.ovMotion === 'off' || matchMedia('(prefers-reduced-motion: reduce)').matches;

    // ── What is remembered ──────────────────────────────────────────────────
    const state = { open: false, dock: '', x: null, y: null, ...DEFAULT };
    try {
        const saved = JSON.parse(localStorage.getItem(KEY)) || {};
        for (const k of ['w', 'h', 'fw', 'fh', 'x', 'y']) if (Number.isFinite(saved[k])) state[k] = saved[k];
        if (saved.h === 124) state.h = null;   // the fixed first height until 12-23, saved by everyone who opened the list: never chosen
        if (NEXT[saved.dock]) state.dock = saved.dock;
        state.open = saved.open === true;
    } catch { /* a private window, or nothing saved */ }
    const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* */ } };

    // ── The panel ───────────────────────────────────────────────────────────
    const count = el('b', {}, '0');
    const words = el('span', {}, ' in chat');
    const move = el('button', { type: 'button', class: 'pg-move', title: 'Drag to move · tap for the next side' }, el('i', { class: 'pg-dots', 'aria-hidden': 'true' }));
    const close = el('button', { type: 'button', class: 'pg-close', 'aria-label': 'Close the list', title: 'Close' }, el('i', { class: 'fa-solid fa-xmark', 'aria-hidden': 'true' }));
    const head = el('div', { class: 'pg-head' }, move, el('span', { class: 'pg-count' }, count, words), close);
    const find = el('input', { type: 'search', class: 'pg-find', placeholder: 'Find someone', 'aria-label': 'Find someone in the chat', autocomplete: 'off', hidden: '' });
    const list = el('ul', { class: 'pg-list' });
    const rest = el('p', { class: 'pg-rest' }, 'Loading…');
    const body = el('div', { class: 'pg-body', id: 'pc-users-body' }, list, rest);
    const edge = el('div', { class: 'pg-edge', role: 'separator', tabindex: '0', 'aria-label': 'Resize the list', title: 'Drag to resize · double-click for the default size' });
    const corner = el('div', { class: 'pg-corner', 'aria-hidden': 'true', title: 'Drag to resize' });
    const panel = el('section', { class: 'pg', id: 'pc-guests', 'aria-label': 'People in the chat', hidden: '' }, head, find, body, edge, corner);
    const drop = el('div', { class: 'pg-drop', hidden: '' });
    host.append(panel, drop);
    button.setAttribute('aria-controls', 'pc-guests');

    const room = () => ({ w: host.clientWidth, h: host.clientHeight });
    /** Where the messages end and the message box begins: a floating list never goes below it. */
    function floor() {
        const log = document.getElementById('pc-msgs');
        return log ? clamp(log.getBoundingClientRect().bottom - host.getBoundingClientRect().top, 0, host.clientHeight) : host.clientHeight;
    }
    const canFloat = (r) => r.w >= 420 && floor() >= 250;
    const canSide = (r) => r.w >= CHAT.w + MIN.w;
    const canStack = (r) => r.h >= CHAT.h + MIN.h;
    /** Where it goes in this window: the chosen place when it fits, else the nearest that does. The choice itself stays. */
    function place() {
        const r = room();
        const want = state.dock || (r.w >= 480 ? 'right' : 'top');
        if (want === 'float' ? canFloat(r) : want === 'left' || want === 'right' ? canSide(r) : canStack(r)) return want;
        return canStack(r) && r.w < 480 ? 'top' : canSide(r) ? 'right' : 'top';
    }
    /** Its height on top or at the bottom: what the person dragged it to, else a share of the window, so a phone or a narrow
        popout opens on a screenful of names (a fixed 124 px left one row of them above an empty chat). */
    const tall = (max) => clamp(state.h ?? Math.min(320, Math.max(124, room().h * .4)), MIN.h, max.h);
    const limits = (dock) => {
        const r = room();
        return dock === 'float' ? { w: Math.min(r.w - CHAT.w - 16, r.w * .6), h: floor() - 16 } : { w: Math.min(r.w - CHAT.w, r.w * .6), h: Math.min(r.h - CHAT.h, r.h * .6) };
    };

    /** Draws the panel where the state says. The chat stays at its newest message when it was there. */
    function apply() {
        const log = document.getElementById('pc-msgs');
        const atEnd = log && log.scrollHeight - log.scrollTop - log.clientHeight < 60;
        const dock = place(); const max = limits(dock); const r = room();
        panel.hidden = !state.open;
        host.dataset.guests = state.open ? dock : '';
        panel.dataset.dock = dock;
        button.classList.toggle('active', state.open);
        button.setAttribute('aria-expanded', String(state.open));
        if (dock === 'float') {
            const w = clamp(state.fw, MIN.fw, max.w), h = clamp(state.fh, MIN.fh, max.h);
            const x = clamp(state.x ?? r.w - w - 14, 8, r.w - w - 8), y = clamp(state.y ?? 14, 8, floor() - h - 8);
            Object.assign(panel.style, { width: `${w}px`, height: `${h}px`, left: `${x}px`, top: `${y}px` });
        } else {
            const side = dock === 'left' || dock === 'right';
            Object.assign(panel.style, { left: '', top: '', width: side ? `${clamp(state.w, MIN.w, max.w)}px` : '', height: side ? '' : `${tall(max)}px` });
        }
        const upright = dock === 'left' || dock === 'right' || dock === 'float';
        edge.setAttribute('aria-orientation', upright ? 'vertical' : 'horizontal');
        const now = Math.round(upright ? panel.offsetWidth : panel.offsetHeight);
        edge.setAttribute('aria-valuemin', upright ? (dock === 'float' ? MIN.fw : MIN.w) : MIN.h);
        edge.setAttribute('aria-valuemax', Math.max(now, Math.round(upright ? max.w : max.h)));
        edge.setAttribute('aria-valuenow', now);
        edge.setAttribute('aria-valuetext', `${now} pixels ${upright ? 'wide' : 'tall'}`);
        move.setAttribute('aria-label', `Move the list. It is ${NAMES[dock]}; press for ${NAMES[NEXT[dock]]}`);
        if (atEnd) log.scrollTop = log.scrollHeight;
    }

    /** Applies a change of place and lets the panel glide from where it was. */
    function glide(change) {
        const from = panel.getBoundingClientRect();
        change(); apply(); save();
        if (still() || panel.hidden || !from.width || !panel.animate) return;
        const to = panel.getBoundingClientRect();
        panel.animate([{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)`, opacity: .75 }, { transform: 'none', opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }

    function toggle(open = !state.open) {
        if (open === state.open) return;
        state.open = open; apply(); save();
        if (open) { if (typeof window.requestUserList === 'function') window.requestUserList(); } else if (panel.contains(document.activeElement)) button.focus();
    }
    button.addEventListener('click', () => toggle());
    close.addEventListener('click', () => { button.focus(); toggle(false); });

    // ── Drags: one pointer at a time; Escape or a lost pointer puts things back ──
    function dragging(handle, { start, step, end }) {
        handle.addEventListener('pointerdown', (e) => {
            if ((e.pointerType === 'mouse' && e.button !== 0) || !e.isPrimary) return;
            const from = start(e);
            if (!from) return;
            const before = { ...state }; let moved = false;
            const go = (ev) => {
                if (ev.pointerId !== e.pointerId) return;
                const dx = ev.clientX - e.clientX, dy = ev.clientY - e.clientY;
                if (!moved && Math.hypot(dx, dy) < 5) return;
                // Taken only once it is a drag: a captured pointer's click would land on the header, not on its buttons.
                if (!moved) { moved = true; try { handle.setPointerCapture(e.pointerId); } catch { /* */ } }
                step(from, dx, dy, ev);
            };
            const done = (ok) => {
                window.removeEventListener('pointermove', go); window.removeEventListener('pointerup', up);
                window.removeEventListener('pointercancel', lost); document.removeEventListener('keydown', key, true);
                if (!ok) Object.assign(state, before);
                end(from, moved && ok);
                if (moved) { handle._dragged = true; setTimeout(() => { handle._dragged = false; }, 0); }
            };
            const up = (ev) => { if (ev.pointerId === e.pointerId) done(true); };
            const lost = (ev) => { if (ev.pointerId === e.pointerId) done(false); };
            const key = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); done(false); } };
            window.addEventListener('pointermove', go); window.addEventListener('pointerup', up);
            window.addEventListener('pointercancel', lost); document.addEventListener('keydown', key, true);
        });
    }

    // Size: the edge between the panel and the chat, or the corner of a floating one.
    function size(from, dx, dy) {
        const max = limits(from.dock);
        if (from.dock === 'float') { state.fw = clamp(from.w + dx, MIN.fw, max.w); state.fh = clamp(from.h + dy, MIN.fh, max.h); }
        else if (from.dock === 'right') state.w = clamp(from.w - dx, MIN.w, max.w);
        else if (from.dock === 'left') state.w = clamp(from.w + dx, MIN.w, max.w);
        else if (from.dock === 'top') state.h = clamp(from.h + dy, MIN.h, max.h);
        else state.h = clamp(from.h - dy, MIN.h, max.h);
        apply();
    }
    const grab = (e) => { e.preventDefault(); host.classList.add('pg-busy'); return { dock: place(), w: panel.offsetWidth, h: panel.offsetHeight }; };
    const let_go = () => { host.classList.remove('pg-busy'); apply(); save(); };
    dragging(edge, { start: grab, step: (f, dx, dy) => size(f, dx, f.dock === 'float' ? 0 : dy), end: let_go });
    dragging(corner, { start: grab, step: size, end: let_go });
    edge.addEventListener('dblclick', () => { Object.assign(state, DEFAULT); apply(); save(); });
    edge.addEventListener('keydown', (e) => {
        const dock = place(); const f = { dock, w: panel.offsetWidth, h: panel.offsetHeight };
        const by = { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] }[e.key];
        if (e.key === 'Home') Object.assign(state, DEFAULT); else if (by) size(f, ...by); else return;
        e.preventDefault(); apply(); save();
    });

    // Place: the panel follows the pointer; near a side of the window that side lights up, elsewhere it floats.
    function side(ev) {
        const b = host.getBoundingClientRect(); const r = room();
        const x = ev.clientX - b.left, y = ev.clientY - b.top;
        const reach = (n) => Math.max(56, Math.min(150, n * .2));
        const near = [['left', x / reach(r.w), canSide(r)], ['right', (r.w - x) / reach(r.w), canSide(r)], ['top', y / reach(r.h), canStack(r)], ['bottom', (r.h - y) / reach(r.h), canStack(r)]]
            .filter(([, d, fits]) => fits && (d < 1 || !canFloat(r))).sort((a, c) => a[1] - c[1])[0];
        return near ? near[0] : canFloat(r) ? 'float' : place();
    }
    dragging(head, {
        start: (e) => {
            if (e.target.closest('.pg-close')) return null;
            const p = panel.getBoundingClientRect(); const w = Math.min(p.width, 232), h = Math.min(p.height, 300);
            return { p, w, h, gx: Math.min(e.clientX - p.left, w - 20), gy: e.clientY - p.top, to: place() };
        },
        step: (f, dx, dy, ev) => {
            const b = host.getBoundingClientRect();
            f.x = ev.clientX - b.left - f.gx; f.y = ev.clientY - b.top - f.gy; f.to = side(ev);
            panel.classList.add('moving'); host.classList.add('pg-busy'); host.dataset.guests = 'moving';
            Object.assign(panel.style, { width: `${f.w}px`, height: `${f.h}px`, left: `${f.x}px`, top: `${f.y}px` });
            drop.hidden = f.to === 'float'; drop.dataset.to = f.to;
            const max = limits(f.to); drop.style.setProperty('--size', `${f.to === 'left' || f.to === 'right' ? clamp(state.w, MIN.w, max.w) : tall(max)}px`);
        },
        end: (f, moved) => {
            const put = () => { panel.classList.remove('moving'); host.classList.remove('pg-busy'); drop.hidden = true; };
            if (!moved) { const was = panel.classList.contains('moving'); put(); if (was) apply(); return; }
            glide(() => { put(); state.dock = f.to; if (f.to === 'float') { state.x = f.x; state.y = f.y; } });
        },
    });
    head.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) glide(() => Object.assign(state, DEFAULT, { dock: '', x: null, y: null })); });
    move.addEventListener('click', () => {
        if (head._dragged) return;
        const r = room(); let to = place();
        do to = NEXT[to]; while (!(to === 'float' ? canFloat(r) : to === 'left' || to === 'right' ? canSide(r) : canStack(r)) && to !== place());
        glide(() => { state.dock = to; });
    });

    // ── The people ──────────────────────────────────────────────────────────
    const rows = new Map();
    function picture(u) {
        const blank = () => el('span', { class: 'pg-pic pg-blank', 'aria-hidden': 'true' }, String(u.display_name || u.username).trim().charAt(0).toUpperCase() || '?');
        if (!u.avatar_url) return blank();
        const small = typeof ovImgW === 'function' ? ovImgW(u.avatar_url, 64) : u.avatar_url;
        const img = el('img', { class: 'pg-pic', src: small, alt: '', loading: 'lazy', draggable: 'false' });
        // The resized copy, then the original, then the first letter: never the browser's broken-image mark.
        img.addEventListener('error', () => { if (small !== u.avatar_url && !img.dataset.full) { img.dataset.full = '1'; img.src = u.avatar_url; } else img.replaceWith(blank()); });
        return img;
    }
    function row(u) {
        const here = u.presence && (u.presence.live ? 'live' : u.presence.state);
        const sig = JSON.stringify([u.display_name, u.avatar_url, u.role, here]);
        const old = rows.get(u.username);
        if (old && old.sig === sig) return old.node;
        const name = u.display_name || u.username;
        const b = el('button', { type: 'button', class: 'pg-row', title: name, 'data-username': u.username }, el('span', { class: 'pg-face' }, picture(u)), el('span', { class: 'pg-name' }, name));
        if (['online', 'live', 'away', 'dnd'].includes(here)) b.firstChild.append(el('i', { class: `pg-state is-${here}` }));
        const badge = typeof getBadgeHTML === 'function' ? getBadgeHTML(u.role) : '';
        if (badge) b.insertAdjacentHTML('beforeend', badge);   // chat.js's own fixed markup, nothing a person typed
        // The same menu a name in the chat opens; the list used to be a link that took the popout away from its chat.
        b.addEventListener('click', (e) => { if (typeof showChatContextMenu === 'function') showChatContextMenu(e); });
        const node = el('li', {}, b);
        rows.set(u.username, { sig, node });
        return node;
    }
    function filter() {
        const q = find.hidden ? '' : find.value.trim().toLowerCase();
        let shown = 0;
        for (const [username, r] of rows) { const hit = !q || username.toLowerCase().includes(q) || r.node.textContent.toLowerCase().includes(q); r.node.hidden = !hit; shown += hit; }
        rest.classList.toggle('none', !!q && !shown);
        return q;
    }
    let last = null;
    function draw(users) {
        last = users || last;
        if (!last) return;
        const { logged = [], anonCount = 0, hiddenCount = 0 } = last;
        const total = logged.length + anonCount + hiddenCount;
        count.textContent = String(total);
        button.title = `${total} in chat`;
        let badge = button.querySelector('.pg-badge');
        if (!badge) { badge = el('span', { class: 'pg-badge' }); button.append(badge); }
        badge.textContent = total > 999 ? '999+' : String(total);
        const names = new Set(logged.map((u) => u.username));
        for (const [k, r] of rows) if (!names.has(k)) { r.node.remove(); rows.delete(k); }
        let at = list.firstChild;
        for (const u of logged) {
            const was = rows.get(u.username)?.node; const node = row(u);
            if (was && was !== node) { const held = was.contains(document.activeElement); if (at === was) at = node; was.replaceWith(node); if (held) node.firstChild.focus(); }
            if (node === at) at = at.nextSibling; else list.insertBefore(node, at);
        }
        find.hidden = logged.length < FIND_FROM;
        const q = filter();
        const more = [anonCount && `${anonCount} anon${anonCount === 1 ? '' : 's'}`, hiddenCount && `${hiddenCount} private`].filter(Boolean).join(' · ');
        rest.textContent = q && rest.classList.contains('none') ? 'Nobody by that name' : total ? more : 'Nobody here yet';
        rest.hidden = !rest.textContent;
    }
    find.addEventListener('input', () => draw());
    find.addEventListener('keydown', (e) => { if (e.key === 'Escape' && find.value) { e.stopPropagation(); find.value = ''; draw(); } });
    window.addEventListener('openvibe-chat-users', (e) => draw(e.detail));

    // The window, and the message box growing under a floating list.
    const again = () => { if (!panel.classList.contains('moving')) apply(); };
    if (window.ResizeObserver) {
        const seen = new ResizeObserver(again); seen.observe(host);
        const log = document.getElementById('pc-msgs'); if (log) seen.observe(log);
    } else window.addEventListener('resize', again);
    apply();
})();
