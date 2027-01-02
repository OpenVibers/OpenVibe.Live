/* Always on in the Restream tab (LIVE_RERUNS; GET/PUT /api/restream/always-on, server/openre/always-on.js). One card
 * under the places: one switch, what it does in one sentence, what it would do right now and why not (OpenRestream's
 * own words), the stream's finished recordings to tick and put in order, Any time or hours on days, and which places
 * carry it and which do not, with the reason. Nothing is drawn while the server answers null (switch off, the slot not
 * on OpenRe.Stream). The switch saves at once, the saved plan with only the switch turned; the other choices save with Save,
 * and stay while the places reload, the switch is turned or a Save is on its way. A change with no plain answer is read
 * again before anything else is sent. The hours keep their time zone unless the person changes it. A read that fails
 * says why, with Try again. Built with DOM
 * nodes only, our own controls (no native checkbox or select) and icons (data-ov-icon).
 */
(function () {
    'use strict';
    const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const state = new WeakMap();   // container → { shown (the slot drawn), saved, draft, error, isCurrent, asked, busy, rev (edits made) }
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

    // Edits the person made and has not saved: the draft against the saved plan, the switch left out (it saves at once).
    const edited = (s) => Boolean(s.saved && s.draft) && JSON.stringify(plan({ ...s.saved, on: s.draft.on })) !== JSON.stringify(s.draft);
    const AWAY = 'Always on could not be read right now. Try again soon.';

    async function show(container, slotId, { isCurrent = () => true } = {}) {
        if (!container || !container.parentElement) return;
        const s = state.get(container) || { asked: 0, shown: null, busy: 0, rev: 0 };
        state.set(container, s);
        s.isCurrent = isCurrent;
        const mine = ++s.asked;
        // Another slot: the old card goes at once, so no click on it can reach this slot, and its edits are not carried over.
        if (s.shown !== slotId) { Object.assign(s, { shown: null, saved: null, draft: null, error: null, busy: 0 }); draw(container); }
        let a = null, error = null;
        try {
            a = (await api(`/restream/always-on?managed_stream_id=${encodeURIComponent(slotId)}`)).always_on;
        } catch (e) {
            // Said only when Always on answered (its own code: the switch is on here) or a card is already drawn for this
            // slot; any other failure with nothing drawn draws nothing, as before, so a switch that is off stays unseen.
            const ours = e && e.data && typeof e.data.code === 'string' && e.data.code.startsWith('always_on.');
            if (ours || (s.shown === slotId && s.saved)) error = (ours && e.message) || AWAY;
        }
        if (s.asked !== mine || !isCurrent() || !container.isConnected) return;
        took(container, slotId, a, { error });
    }

    // fresh: the answer to Save, the draft starts again from it, unless the person edited again while it was on its way
    // (rev moved past `sent`): that newer draft stays, with Save. Otherwise edits not yet saved on this slot's card are kept
    // (places reloading, the switch), with the switch as it now is. An error keeps the last plan and edits and says why.
    function took(container, slotId, a, { fresh = false, sent = null, error = null } = {}) {
        const s = state.get(container);
        const newer = fresh && sent !== s.rev;
        const keep = s.shown === slotId && s.draft && (newer || (!fresh && edited(s))) ? s.draft : null;
        s.shown = slotId;
        if (error) { s.error = error; draw(container); return; }
        s.error = null;
        s.saved = a;
        s.draft = !a ? null : keep ? { ...keep, on: a.on } : plan(a);
        draw(container);
    }

    async function save(container, body, done, { fresh = false } = {}) {
        const s = state.get(container);
        if (s.busy || !s.saved) return;
        const slot = s.shown, isCurrent = s.isCurrent;   // the slot of the card that was clicked, never one still loading
        const mine = ++s.asked, sent = s.rev;
        s.busy = mine;
        draw(container);
        const here = () => s.shown === slot && isCurrent() && container.isConnected;
        try {
            const r = await api('/restream/always-on', { method: 'PUT', body: { managed_stream_id: slot, ...body } });
            if (s.busy === mine) s.busy = 0;
            if (!here()) return;
            ++s.asked;   // the plan as saved is the newest: a read still on its way is older
            took(container, slot, r.always_on, { fresh, sent });
            say(done, 'success');
        } catch (e) {
            const words = (e && e.message) || 'That was not saved. Try again soon.';
            // No plain refusal (no answer, or the server could not tell): the change may have been saved. The plan is read
            // again, with the switch and Save still held, so nothing is sent until the card shows what is stored, or says
            // it could not be read.
            const unsure = !e || !(e.status >= 400 && e.status < 500);
            if (unsure && here()) { say(words, 'error'); await show(container, slot, { isCurrent }); }
            if (s.busy === mine) s.busy = 0;
            if (!here()) return;   // another slot is drawn now: the old one's error is not said over it
            draw(container);
            if (!unsure) say(words, 'error');
        }
    }

    function trouble(container, s) {
        return el('p', { class: 'rs-ao-now rs-ao-trouble', role: 'alert' }, icon('info'), el('span', { text: s.error }),
            el('button', { type: 'button', class: 'btn btn-small btn-outline', 'data-k': 'retry', on: () => show(container, s.shown, { isCurrent: s.isCurrent }) }, icon('retry'), ' Try again'));
    }

    function draw(container) {
        const s = state.get(container);
        const parent = container.parentElement;
        const old = parent && parent.querySelector(':scope > .rs-ao');
        if (!s || (!s.saved && !s.error) || !parent) { if (old) old.remove(); return; }
        const focus = document.activeElement && old && old.contains(document.activeElement) ? document.activeElement.dataset.k : null;
        const head = (sw) => el('div', { class: 'rs-ao-head' }, el('h3', { id: 'rs-ao-title' }, icon('history'), ' Always on'), sw);
        let card;
        if (!s.saved) {
            card = el('section', { class: 'rs-ao', 'aria-labelledby': 'rs-ao-title' }, head(null), trouble(container, s));
        } else {
            const a = s.saved, d = s.draft;
            const dirty = edited(s);
            const redraw = () => { s.rev += 1; draw(container); };   // every edit goes through here
            // The switch sends the saved plan with only the switch turned: edits not yet saved stay edits, with Save and Undo.
            const sw = el('button', { type: 'button', class: 'rs-ao-switch', role: 'switch', 'aria-checked': String(a.on), 'aria-labelledby': 'rs-ao-title', 'data-k': 'switch', disabled: Boolean(s.busy),
                on: () => save(container, { ...plan(a), on: !a.on }, a.on ? 'Always on is off.' : 'Always on is on.') }, el('span', { class: 'rs-ao-knob' }));
            card = el('section', { class: 'rs-ao', 'aria-labelledby': 'rs-ao-title' },
                head(sw),
                el('p', { class: 'rs-ao-lede', text: 'While you are not live, your channel plays recordings you choose. Viewers see that it is a rerun.' }),
                s.error ? trouble(container, s) : null,
                a.now.why ? el('p', { class: 'rs-ao-now', role: 'status' }, icon(a.now.plays ? 'check-circle' : 'info'), el('span', { text: a.now.why })) : null,
                el('h4', { text: 'What plays' }), recordings(a, d, redraw),
                el('h4', { text: 'When' }), hours(d, redraw, a),
                a.places.length ? el('h4', { text: 'Where it plays' }) : null, a.places.length ? places(a.places) : null,
                dirty ? el('div', { class: 'rs-ao-save' },
                    el('button', { type: 'button', class: 'btn btn-small btn-outline', 'data-k': 'undo', on: () => { s.draft = plan(a); redraw(); } }, 'Undo'),
                    el('button', { type: 'button', class: 'btn btn-small btn-primary', 'data-k': 'save', disabled: Boolean(s.busy),
                        on: () => save(container, plan(d), 'Saved.', { fresh: true }) }, 'Save')) : null);
        }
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

    // The hours are in the plan's time zone. It changes only when the person says so: choosing hours where there were none
    // takes this browser's zone (the times are typed here), and Use my time zone does; any other edit keeps the saved one.
    function hours(d, redraw, a) {
        const some = d.hours.length > 0;
        const opt = (label, on, pick) => el('button', { type: 'button', class: 'rs-ao-opt', 'aria-pressed': String(on), 'data-k': `when-${label}`, on: pick }, label);
        const box = el('div', { class: 'rs-ao-when' }, el('div', { class: 'rs-ao-opts', role: 'group', 'aria-label': 'When' },
            opt('Any time', !some, () => { d.hours = []; d.time_zone = a.time_zone; redraw(); }),
            opt('At these hours', some, () => { if (!some) { d.hours = [{ days: [1, 2, 3, 4, 5, 6, 7], from: '18:00', to: '23:00' }]; d.time_zone = zone(); redraw(); } })));
        if (!some) return box;
        const here = zone();
        box.append(el('p', { class: 'rs-ao-zone' }, el('span', { text: `Times are in ${d.time_zone}.` }),
            d.time_zone !== here ? el('button', { type: 'button', class: 'btn btn-small btn-outline', 'data-k': 'zone', on: () => { d.time_zone = here; redraw(); } }, `Use my time zone (${here})`) : null));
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
