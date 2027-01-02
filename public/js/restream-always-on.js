/* Always on in the Restream tab (LIVE_RERUNS; GET/PUT /api/restream/always-on, server/openre/always-on.js). One card
 * under the places: one switch, what it does in one sentence, what it would do right now and why not (OpenRestream's
 * own words), the stream's finished recordings to tick and put in order, Any time or hours on days, and which places
 * carry it and which do not, with the reason. Nothing is drawn while the server answers null (switch off, the slot not
 * on OpenRe.Stream). The switch saves at once; the other choices save with Save. Built with DOM nodes only, our own
 * controls (no native checkbox or select) and icons (data-ov-icon).
 */
(function () {
    'use strict';
    const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const state = new WeakMap();   // container → { slotId, saved, draft, isCurrent, asked, busy }
    const el = (tag, attrs, ...kids) => {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (k === 'text') n.textContent = v;
            else if (k === 'on') n.addEventListener('click', v);
            else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
        }
        n.append(...kids.filter((x) => x != null && x !== false));
        return n;
    };
    const icon = (name) => el('i', { 'data-ov-icon': name, 'aria-hidden': 'true' });
    const say = (msg, kind) => (typeof toast === 'function' ? toast(msg, kind) : null);
    const day = (at) => (at ? new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) : '');
    function length(s) {
        if (!s) return '';
        if (s < 60) return 'under a minute';
        const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
        return h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
    }
    const plan = (v) => ({ on: v.on, recordings: [...v.recordings], hours: v.hours.map((h) => ({ days: [...h.days], from: h.from, to: h.to })), time_zone: v.time_zone });
    const zone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

    async function show(container, slotId, { isCurrent = () => true } = {}) {
        if (!container || !container.parentElement) return;
        const s = state.get(container) || { asked: 0 };
        s.slotId = slotId; s.isCurrent = isCurrent;
        const mine = ++s.asked;
        state.set(container, s);
        let a = null;
        try { a = (await api(`/restream/always-on?managed_stream_id=${encodeURIComponent(slotId)}`)).always_on; } catch { a = null; }
        if (s.asked !== mine || !isCurrent() || !container.isConnected) return;
        took(container, a);
    }

    function took(container, a) {
        const s = state.get(container);
        s.saved = a;
        s.draft = a ? plan(a) : null;
        draw(container);
    }

    async function save(container, draft, done) {
        const s = state.get(container);
        if (s.busy) return;
        s.busy = true;
        const mine = ++s.asked;
        draw(container);
        const body = { managed_stream_id: s.slotId, ...draft, time_zone: draft.hours.length ? zone() : draft.time_zone };
        try {
            const r = await api('/restream/always-on', { method: 'PUT', body });
            s.busy = false;
            if (s.asked !== mine || !s.isCurrent()) return;
            took(container, r.always_on);
            say(done, 'success');
        } catch (e) {
            s.busy = false;
            draw(container);
            say((e && e.message) || 'That was not saved. Try again soon.', 'error');
        }
    }

    function draw(container) {
        const s = state.get(container);
        const parent = container.parentElement;
        const old = parent && parent.querySelector(':scope > .rs-ao');
        if (!s || !s.saved || !parent) { if (old) old.remove(); return; }
        const focus = document.activeElement && old && old.contains(document.activeElement) ? document.activeElement.dataset.k : null;
        const a = s.saved, d = s.draft;
        const dirty = JSON.stringify(plan({ ...a, on: d.on })) !== JSON.stringify(d);
        const redraw = () => draw(container);
        const sw = el('button', { type: 'button', class: 'rs-ao-switch', role: 'switch', 'aria-checked': String(a.on), 'aria-labelledby': 'rs-ao-title', 'data-k': 'switch', disabled: s.busy,
            on: () => save(container, { ...d, on: !a.on }, a.on ? 'Always on is off.' : 'Always on is on.') }, el('span', { class: 'rs-ao-knob' }));
        const card = el('section', { class: 'rs-ao', 'aria-labelledby': 'rs-ao-title' },
            el('div', { class: 'rs-ao-head' }, el('h3', { id: 'rs-ao-title' }, icon('history'), ' Always on'), sw),
            el('p', { class: 'rs-ao-lede', text: 'While you are not live, your channel plays recordings you choose. Viewers see that it is a rerun.' }),
            a.now.why ? el('p', { class: 'rs-ao-now', role: 'status' }, icon(a.now.plays ? 'check-circle' : 'info'), el('span', { text: a.now.why })) : null,
            el('h4', { text: 'What plays' }), recordings(a, d, redraw),
            el('h4', { text: 'When' }), hours(d, redraw),
            a.places.length ? el('h4', { text: 'Where it plays' }) : null, a.places.length ? places(a.places) : null,
            dirty ? el('div', { class: 'rs-ao-save' },
                el('button', { type: 'button', class: 'btn btn-small btn-outline', 'data-k': 'undo', on: () => { s.draft = plan(a); redraw(); } }, 'Undo'),
                el('button', { type: 'button', class: 'btn btn-small btn-primary', 'data-k': 'save', disabled: s.busy, on: () => save(container, d, 'Saved.') }, 'Save')) : null);
        if (old) old.replaceWith(card); else parent.append(card);
        const back = focus && card.querySelector(`[data-k="${CSS.escape(focus)}"]`);
        if (back) back.focus();
    }

    function recordings(a, d, redraw) {
        if (!a.choices.length && !d.recordings.length) {
            return el('p', { class: 'rs-ao-empty' }, icon('film'), el('span', { text: 'No recording yet. Each time you go live on this stream with recording on, the finished video shows up here to choose.' }));
        }
        const byId = new Map(a.choices.map((c) => [c.id, c]));
        const rest = a.choices.filter((c) => !d.recordings.includes(c.id));
        const row = (c, i) => {
            const chosen = i >= 0;
            const name = c.title || day(c.recorded_at) || 'A recording';
            const meta = [c.title && day(c.recorded_at), length(c.duration_seconds), c.offered === false && c.why_not].filter(Boolean).join(' · ');
            const move = (by) => () => { const r = d.recordings; [r[i], r[i + by]] = [r[i + by], r[i]]; redraw(); };
            return el('li', { class: 'rs-ao-rec' + (chosen ? ' is-on' : '') },
                el('button', { type: 'button', class: 'rs-ao-tick', 'aria-pressed': String(chosen), 'aria-label': `Play ${name}`, 'data-k': `tick-${c.id}`,
                    disabled: !chosen && c.offered === false,
                    on: () => { if (chosen) d.recordings.splice(i, 1); else d.recordings.push(c.id); redraw(); } }, el('span', { class: 'rs-ao-box' }, icon('check'))),
                el('span', { class: 'rs-ao-pic' }, c.picture ? el('img', { src: c.picture, alt: '', loading: 'lazy' }) : icon('film')),
                el('span', { class: 'rs-ao-txt' }, el('b', { text: chosen ? `${i + 1}. ${name}` : name }), meta ? el('small', { text: meta }) : null),
                chosen ? el('span', { class: 'rs-ao-order' },
                    el('button', { type: 'button', class: 'rs-ao-move', 'aria-label': `Play ${name} earlier`, 'data-k': `up-${c.id}`, disabled: i === 0, on: move(-1) }, icon('arrow-up')),
                    el('button', { type: 'button', class: 'rs-ao-move', 'aria-label': `Play ${name} later`, 'data-k': `down-${c.id}`, disabled: i === d.recordings.length - 1, on: move(1) }, icon('arrow-down'))) : null);
        };
        return el('ol', { class: 'rs-ao-list' },
            ...d.recordings.map((id, i) => row(byId.get(id) || { id, title: 'An older recording' }, i)), ...rest.map((c) => row(c, -1)));
    }

    function hours(d, redraw) {
        const some = d.hours.length > 0;
        const opt = (label, on, pick) => el('button', { type: 'button', class: 'rs-ao-opt', 'aria-pressed': String(on), 'data-k': `when-${label}`, on: pick }, label);
        const box = el('div', { class: 'rs-ao-when' }, el('div', { class: 'rs-ao-opts', role: 'group', 'aria-label': 'When' },
            opt('Any time', !some, () => { d.hours = []; redraw(); }),
            opt('At these hours', some, () => { if (!some) { d.hours = [{ days: [1, 2, 3, 4, 5, 6, 7], from: '18:00', to: '23:00' }]; redraw(); } })));
        if (!some) return box;
        d.hours.forEach((h, n) => {
            const time = (k, label) => {
                const t = el('input', { type: 'time', class: 'form-input rs-ao-time', 'aria-label': label, value: h[k], 'data-k': `${k}-${n}` });
                t.addEventListener('change', () => { h[k] = t.value; redraw(); });
                return t;
            };
            box.append(el('div', { class: 'rs-ao-hour', role: 'group', 'aria-label': `Hours ${n + 1}` },
                el('div', { class: 'rs-ao-days' }, ...DAYS.map((name, i) => el('button', { type: 'button', class: 'rs-ao-day', 'aria-pressed': String(h.days.includes(i + 1)), 'data-k': `day-${n}-${i}`,
                    on: () => { h.days = h.days.includes(i + 1) ? h.days.filter((x) => x !== i + 1) : [...h.days, i + 1].sort(); redraw(); } }, name))),
                el('div', { class: 'rs-ao-span' }, time('from', 'From'), el('span', { text: 'to' }), time('to', 'To'),
                    el('button', { type: 'button', class: 'rs-ao-move', 'aria-label': 'Remove these hours', 'data-k': `drop-${n}`, on: () => { d.hours.splice(n, 1); redraw(); } }, icon('close')))));
        });
        if (d.hours.length < 14) box.append(el('button', { type: 'button', class: 'btn btn-small btn-outline rs-ao-add', 'data-k': 'add',
            on: () => { d.hours.push({ days: [6, 7], from: '10:00', to: '14:00' }); redraw(); } }, icon('plus'), ' Add hours'));
        return box;
    }

    function places(list) {
        return el('ul', { class: 'rs-ao-places' }, ...list.map((p) => el('li', { class: p.reruns ? 'is-on' : 'is-off' },
            icon(p.reruns ? 'check' : 'close'), el('span', {}, el('b', { text: `${p.name}: ${p.reruns ? 'carries it' : 'does not carry it'}` }), p.why ? el('small', { text: p.why }) : null))));
    }

    window.ovRestreamAlwaysOn = { show };
})();
