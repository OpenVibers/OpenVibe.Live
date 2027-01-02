/* "Where it runs" in the Restream tab (the owner, 2027-01-01: "configure their own restreaming system using openvibe.link …
 * so it runs on their own PC or server … which means unlimited restream site slots"). One quiet row above the places:
 * OpenVibe's server or My machine. The server (GET/PUT /api/restream/where, server/openre/where.js) says whether the
 * choice applies to this slot at all; when it does not, nothing is drawn and the tab is as before.
 *
 *   My machine, none yet → one sheet: the one command for a server (a pairing code made for this person right then
 *                          and --restream, valid until the time it shows, a new one by itself when it ran out), the
 *                          download for a PC; the machine shows up there by itself (asked again every 5 s while the
 *                          sheet is open), then one press uses it.
 *   My machine, there    → its name, how many places it carries now and how many its upload test says it can (or
 *                          that the test is in Link's panel); the switch "If it goes away, OpenVibe's server takes
 *                          over", and how many places it took. Each is drawn only when the server sends it.
 *   OpenVibe's server at its 10 places → one line: the own machine has no such number, with the button.
 *   Paired, not sending  → a Link machine of theirs that is on but sends nothing yet, with the one thing to do (in the
 *                          row under My machine and in the sheet); drawn only when the server can tell (`paired`).
 *   Each place           → "OpenVibe's server took over" on its row while it does (`took_over_places`, the tab's place
 *                          numbers), kept when the list redraws (mark()). Under My machine the row is asked again every
 *                          30 s while it is on screen, so a takeover during the stream shows.
 * Built with DOM nodes only (names come from the person's own machines).
 */
(function () {
    'use strict';
    const POLL_MS = 5000;
    const el = (tag, attrs, ...kids) => {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (k === 'text') n.textContent = v;
            else if (k === 'on') n.addEventListener('click', v);
            else n.setAttribute(k, v);
        }
        n.append(...kids.filter(Boolean));
        return n;
    };
    const say = (msg, kind) => (typeof toast === 'function' ? toast(msg, kind) : null);
    const places = (n) => `${n} ${n === 1 ? 'place' : 'places'}`;
    const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    // A code is asked again at most this often, whatever its expiry says (a clock that is off must not loop).
    const opts = { renewMinMs: 15000, refreshMs: 30000 };   // tests shorten these
    const latest = new WeakMap();   // container → the answer it drew last: mark() labels its places again after a redraw
    const asked = new WeakMap();    // container → the number of its latest read: an older answer draws nothing
    const timers = new WeakMap();   // container → its next look (My machine only)
    const shown = new WeakMap();    // container → isCurrent of its latest show

    /** A read or change starts: any read still on its way draws nothing, and no look is pending. Its number. */
    function settle(container) {
        clearTimeout(timers.get(container));
        const n = (asked.get(container) || 0) + 1;
        asked.set(container, n);
        return n;
    }

    async function show(container, slotId, { count = 0, limit = 0, isCurrent = () => true } = {}) {
        if (!container || !container.parentElement) return;
        shown.set(container, isCurrent);
        const mine = settle(container);
        let w = null;
        try { w = await api(`/restream/where?managed_stream_id=${encodeURIComponent(slotId)}`); } catch { w = null; }
        if (asked.get(container) !== mine || !isCurrent()) return;
        draw(container, slotId, w, { count, limit });
    }

    /** Under My machine a place can be taken over during the stream: asked again while the panel is on screen. */
    function later(container, slotId, w, lim) {
        clearTimeout(timers.get(container));
        if (!w || !w.available || w.where !== 'own') return;
        const mine = asked.get(container);
        const isCurrent = shown.get(container) || (() => true);
        const look = () => {
            if (!container.isConnected || !isCurrent() || asked.get(container) !== mine) return;
            const fold = container.closest('details');
            if (document.hidden || (fold && !fold.open)) timers.set(container, setTimeout(look, opts.refreshMs));
            else show(container, slotId, { ...lim, isCurrent });
        };
        timers.set(container, setTimeout(look, opts.refreshMs));
    }

    /** "OpenVibe's server took over" on each place row it took, from the answer drawn last. */
    function mark(container) {
        if (!container) return;
        for (const n of container.querySelectorAll('.rs-where-took')) n.remove();
        const w = latest.get(container);
        if (!w || !w.available || w.where !== 'own') return;
        for (const id of w.took_over_places || []) {
            const card = container.querySelector(`.bc-ws-restream-card[data-restreamid="${Number(id)}"]`);
            const hd = card && card.querySelector(':scope > .bc-ws-restream-card-hd');
            if (hd) hd.after(el('p', { class: 'rs-where-took', text: 'OpenVibe\'s server took over' }));
        }
    }

    /** The person's Link machines that are on but send nothing yet, each with the one thing to do; null when none. */
    function pairedList(w) {
        const list = (w && Array.isArray(w.paired)) ? w.paired : [];
        if (!list.length) return null;
        return el('ul', { class: 'rs-where-paired' }, ...list.map((m) => el('li', {},
            el('span', { text: `${m.name} is paired but not sending yet. Turn on Send my streams in Link on this machine, or run ` }),
            el('code', { text: 'openvibe-link restream on' }))));
    }

    function draw(container, slotId, w, lim) {
        const parent = container.parentElement;
        if (!parent || !container.isConnected) return;
        const old = parent.querySelector(':scope > .rs-where');
        latest.set(container, w);
        mark(container);
        later(container, slotId, w, lim);
        if (!w || !w.available) { if (old) old.remove(); return; }
        const mine = w.where === 'own';
        const choose = (where) => () => {
            if (where === w.where) return;
            if (where === 'own' && !(w.machines || []).length) return openSheet(container, slotId, w, lim);
            return put(container, slotId, where, lim);
        };
        const opt = (where, label) => el('button', { type: 'button', class: 'rs-where-opt', 'aria-pressed': String(w.where === where), on: choose(where) }, label);
        const row = el('div', { class: 'rs-where', role: 'group', 'aria-label': 'Where it runs' },
            el('span', { class: 'rs-where-label', text: 'Where it runs' }),
            el('div', { class: 'rs-where-opts' }, opt('server', 'OpenVibe\'s server'), opt('own', 'My machine')));
        if (mine) {
            const ms = w.machines || [];
            const took = Number(w.taken_over) > 0 ? ` OpenVibe's server took over ${places(Number(w.taken_over))}.` : '';
            row.append(el('p', { class: 'rs-where-note', text: ms.length
                ? ms.map((m) => `${m.name}: ${places(m.carries)} now${Number.isInteger(m.fits) ? `, about ${places(m.fits)} by its upload test` : ''}`).join(' · ') + took
                : (took ? `Your machine is away.${took}` : w.own_fallback === true ? 'Your machine is away. While it is, OpenVibe\'s server takes your first 10 places.'
                    : 'Your machine is away. Your places wait for it to come back.') }));
            if (ms.length && !ms.some((m) => Number.isInteger(m.fits))) row.append(el('p', { class: 'rs-where-note', text: 'How many places it can carry: run the upload test in Link\'s panel on that machine.' }));
            row.append(pairedList(w) || '');
            if (typeof w.own_fallback === 'boolean') row.append(fallbackSwitch(container, slotId, w, lim));
        } else if (lim.limit > 0 && lim.count >= lim.limit) {
            row.append(el('p', { class: 'rs-where-note rs-where-more' },
                el('span', { text: `OpenVibe's server takes ${places(lim.limit)}. Your own machine has no such number.` }),
                el('button', { type: 'button', class: 'btn btn-small btn-outline', on: choose('own') }, 'Use my machine')));
        }
        const first = parent.querySelector(':scope > .bc-ws-restream-places') || parent.querySelector(':scope > .bc-ws-restream-more') || container;
        if (old) old.replaceWith(row); else first.before(row);
    }

    function fallbackSwitch(container, slotId, w, lim) {
        const box = el('input', { type: 'checkbox', role: 'switch', class: 'rs-where-switch' });
        box.checked = w.own_fallback;
        box.addEventListener('change', async () => {
            const on = box.checked;
            box.disabled = true;
            settle(container);
            try {
                draw(container, slotId, await api('/restream/where/fallback', { method: 'PUT', body: { managed_stream_id: slotId, on } }), lim);
            } catch (e) {
                box.checked = !on;
                box.disabled = false;
                later(container, slotId, latest.get(container), lim);
                say((e && e.message) || 'Could not change this', 'error');
            }
        });
        return el('label', { class: 'rs-where-fallback' }, box, el('span', { text: 'If it goes away, OpenVibe\'s server takes over (your first 10 places)' }));
    }

    async function put(container, slotId, where, lim) {
        settle(container);
        try {
            const w = await api('/restream/where', { method: 'PUT', body: { managed_stream_id: slotId, where } });
            draw(container, slotId, w, lim);
            say(where === 'own' ? 'Your restreams now run on your machine.' : 'Your restreams now run on OpenVibe\'s server.', 'success');
            return w;
        } catch (e) {
            later(container, slotId, latest.get(container), lim);
            say((e && e.message) || 'Could not change where it runs', 'error');
            return null;
        }
    }

    function openSheet(container, slotId, w, lim) {
        const get = w.get_link || {};
        const status = el('div', { class: 'rs-where-wait', role: 'status', text: 'Waiting for your machine…' });
        let command = '';
        const code = el('code', { text: 'Making your command…' });
        const valid = el('p', { class: 'rs-where-valid', 'aria-live': 'polite' });
        const copy = el('button', { type: 'button', class: 'btn btn-small btn-outline', disabled: '', on: () => copyCommand(command) }, 'Copy');
        const close = el('button', { type: 'button', class: 'btn btn-small btn-outline rs-where-close' }, 'Close');
        const dlg = el('dialog', { class: 'rs-where-sheet', 'aria-labelledby': 'rs-where-sheet-title' },
            el('h3', { id: 'rs-where-sheet-title', text: 'Run your restreams on your own machine' }),
            el('p', { class: 'rs-where-lede', text: 'Your stream goes to it once, and it sends it to all your places. No number of places from us.' }),
            el('p', { class: 'rs-where-step', text: 'On a server, run this one command. It adds the machine to your account and starts sending:' }),
            el('div', { class: 'rs-where-cmd' }, code, copy), valid,
            el('p', { class: 'rs-where-step' }, 'On a PC: ', el('a', { href: get.download || 'https://openvibe.link/#install', target: '_blank', rel: 'noopener', text: 'download OpenVibe.Link' })),
            status, close);
        let timer = null;
        let renew = null;
        const stop = () => { clearTimeout(timer); timer = null; clearTimeout(renew); renew = null; };
        // The command with a code made now; at its expiry (while the sheet is open) a new one. The code is only shown.
        let asks = 0;
        const pair = async () => {
            renew = null;
            const ask = ++asks;
            let p = null;
            try { p = await api('/restream/where/pairing', { method: 'POST', body: { managed_stream_id: slotId } }); } catch { p = null; }
            if (!dlg.open || ask !== asks) return;
            command = (p && p.command) || `${get.command || ''} -s -- --restream`;
            code.textContent = command;
            copy.removeAttribute('disabled');
            if (p && p.fresh && p.expires_at) {
                const left = Date.parse(p.expires_at) - Date.now();
                valid.replaceChildren(left > 0 ? `Valid until ${clock(p.expires_at)}. A new one comes by itself after that.` : 'This code ran out. A new one is on its way.');
                renew = setTimeout(pair, Math.max(opts.renewMinMs, left));
            } else {
                valid.replaceChildren('No code just now: after this command, add the machine in Link. ',
                    el('button', { type: 'button', class: 'btn btn-small btn-outline', on: () => { clearTimeout(renew); pair(); } }, 'Try for a code'));
            }
        };
        close.addEventListener('click', () => dlg.close());
        dlg.addEventListener('close', () => { stop(); dlg.remove(); });
        const found = (m) => {
            status.replaceChildren(el('span', { text: `${m.name} is here.` }),
                el('button', { type: 'button', class: 'btn btn-small btn-primary', on: async () => { if (await put(container, slotId, 'own', lim)) dlg.close(); } }, 'Use it'));
        };
        const look = async () => {
            timer = null;
            let now = null;
            try { now = await api(`/restream/where?managed_stream_id=${encodeURIComponent(slotId)}&sheet=1`); } catch { now = null; }
            if (!dlg.open) return;
            const m = now && now.available && (now.machines || [])[0];
            if (m) return found(m);
            const paired = pairedList(now);
            if (paired) status.replaceChildren(paired); else status.replaceChildren('Waiting for your machine…');
            timer = setTimeout(look, POLL_MS);
        };
        document.body.append(dlg);
        if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
        look();
        pair();
        return dlg;
    }

    function copyCommand(text) {
        if (typeof _wsCopyText === 'function') return _wsCopyText(text, 'Command copied');
        if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => say('Command copied', 'success'), () => {});
    }

    window.ovRestreamWhere = { show, mark, POLL_MS, opts };
})();
