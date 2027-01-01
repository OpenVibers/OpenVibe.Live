/* "Your page there": a stream slot's page on Twitch, YouTube or Kick, opened from its destination card on the Go live
   screen (openSite; server/profiles-elsewhere, LIVE_PAGES_ELSEWHERE; docs/restreaming.md#your-page-there): only the
   fields that site has, each with its count and its problems as you type, Take back per field, Link again said before
   typing when a permission is missing, and one quiet line on what the site has no API for.
   The rules are the server's: what you type is checked by POST …/check (nothing is sent to the site), so the problems
   here are the ones Save would answer. Every box has a fixed height: nothing below the text moves while typing. */
(function () {
    'use strict';
    const LABELS = { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick' };
    const TITLES = { twitch: 'Your Twitch page', youtube: 'Your YouTube broadcast', kick: 'Your Kick channel' };
    let st = null;   // { site, label, slotId, page, fields, versions, inputs, recheck, problems }

    const el = (tag, attrs, ...kids) => {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v == null || v === false) continue;
            if (k === 'on') for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn);
            else if (k === 'text') n.textContent = v;
            else n.setAttribute(k, v === true ? '' : v);
        }
        for (const kid of kids.flat()) if (kid != null) n.append(kid);
        return n;
    };
    const $ = (sel) => st && st.box.querySelector(sel);
    // Every address and page_ref is the sheet's own (sheet: the one that asked): a slot switched while an answer is
    // awaited never turns what one sheet sends into a write on another.
    const base = (sheet = st) => `/streams/managed/${encodeURIComponent(sheet.slotId)}/elsewhere/${sheet.site}`;
    const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
    const check = (field, value) => api(`${base()}/check`, { method: 'POST', body: { field, value } }).then((r) => r.problems || [], () => []);
    const say = (text, kind) => { const s = $('.pt-status'); s.textContent = text || ''; s.dataset.kind = kind || ''; };

    // Answers can come back out of order: only the newest question's counts. ticket('name') → is this one still the newest?
    const asked = {};
    const ticket = (what) => { const n = (asked[what] = (asked[what] || 0) + 1); return () => asked[what] === n; };

    // ── Save, Take back ──
    function fail(err) {
        const d = err && err.data;
        if (d && d.retry_after) return say(`One save a minute on ${st.label}. Try again in ${d.retry_after} seconds.`, 'error');
        if (d && d.needs_scope && st.fields) showNeed([d.needs_scope], d.relink_url);
        // 409: nothing to change yet (no YouTube broadcast) or not linked: said plainly, not as a failure.
        say((err && err.message) || `${st.label} did not answer. Try again.`, err && err.status === 409 ? '' : 'error');
        // The page there is another one now (the YouTube broadcast ended): shown as it is, so nothing goes over it unseen.
        if (d && d.code === 'page-moved') {
            const mine = st;
            api(base(mine)).then((fresh) => {
                if (st !== mine) return;
                Object.assign(st, { page: fresh.page, versions: fresh.versions || {}, pageRef: fresh.page_ref });
                siteFill();
            }, () => {});
        }
    }
    // Each save and take-back names the page it was shown (server/profiles-elsewhere: page_ref).
    const named = (body, sheet = st) => ({ ...body, page_ref: sheet.pageRef });
    // While a save runs the form holds still: what is sent is what was shown when Save was pressed, and the page read
    // back after it is never drawn over something typed meanwhile.
    function freeze(on) {
        const body = st.box.querySelector(':scope > .ovk-sheet-body');
        if (!body) return;
        if (on && body.contains(document.activeElement)) document.activeElement.blur();
        body.inert = on;
    }
    // work(mine): every write in it names the sheet Save was pressed on (base(mine), named(…, mine)). What comes back is
    // drawn only while that sheet is still the open one: another slot's sheet opened meanwhile is never redrawn by it.
    async function run(work, done) {
        st.busy = true; freeze(true); siteSync(); say(`Saving on ${st.label}…`);
        const mine = st;
        try {
            const out = await work(mine);
            if (st !== mine) return;
            const fresh = await api(base(mine));
            if (st !== mine) return;
            Object.assign(mine, { page: fresh.page, versions: fresh.versions, pageRef: fresh.page_ref });
            siteFill();
            say(out.changed ? done : `Nothing changed: ${mine.label} already shows this.`, 'ok');
        } catch (err) { if (st === mine) fail(err); } finally { if (st === mine) { st.busy = false; freeze(false); siteSync(); } }
    }

    // ── Twitch, YouTube, Kick: the fields that site has (fields()), nothing more ──
    function siteSync() {
        if (!st || !st.page) return;
        let dirty = false, bad = false;
        for (const [k, inp] of Object.entries(st.inputs)) {
            const back = st.box.querySelector(`[data-back="${k}"]`);
            // Shown once there is something to take back: before the first save it would only be one more grey button.
            if (back) { back.hidden = !(st.versions[k] > 0) || inp.disabled; back.disabled = st.busy; }
            if (inp.disabled) continue;
            if (inp.value !== (st.page[k] ?? '')) dirty = true;
            if ((st.problems[k] || []).length) bad = true;
        }
        $('.pt-save').disabled = !dirty || bad || st.busy;
    }
    function siteCount(k) {
        const c = st.box.querySelector(`[data-count="${k}"]`), max = st.fields[k].max;
        if (!c || !max) return;
        const n = [...st.inputs[k].value].length;
        c.textContent = `${n} of ${max} characters`;
        c.dataset.over = n > max ? '1' : '';
    }
    function siteFill() {
        for (const [k, inp] of Object.entries(st.inputs)) { inp.value = st.page[k] ?? ''; st.problems[k] = []; st.box.querySelector(`[data-problem="${k}"]`).textContent = ''; siteCount(k); }
        siteSync();
    }
    const listed = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);
    // Said before anything is typed: the fields it needs stay shut until the link has the permission.
    function showNeed(scopes, url) {
        const fields = Object.keys(st.fields).filter((k) => scopes.includes(st.fields[k].scope));
        for (const k of fields) if (st.inputs[k]) st.inputs[k].disabled = true;
        const what = listed(fields.map((k) => `your ${(st.fields[k].label || k).toLowerCase()}`));
        const box = $('.pt-need');
        box.replaceChildren(el('p', { text: `${st.label} needs one more permission before you can change ${what} here. Link ${st.label} again to give it.` }),
            el('button', { type: 'button', class: 'ovk-btn ovk-btn--primary', text: 'Link again', on: { click: () => {
                const site = st.site;
                st.box.close();
                // The Go live screen's own sign-in window, which finishes the link there; elsewhere the address itself.
                if (typeof window._wsConnectPlatform === 'function') window._wsConnectPlatform(site, scopes.join(' '));
                else window.open(url, 'restream_oauth', 'width=620,height=800');
            } } }));
        box.hidden = false;
        siteSync();
    }
    function siteSave() {
        const changes = {};
        for (const [k, inp] of Object.entries(st.inputs)) if (!inp.disabled && inp.value !== (st.page[k] ?? '')) changes[k] = inp.value;
        return run((mine) => api(base(mine), { method: 'PUT', body: named(changes, mine) }), `Saved. It is on ${st.label} now.`);
    }
    function siteField(k, rule) {
        const id = `pt-f-${k}`, words = (rule.label || k).toLowerCase();
        const long = rule.lines !== 1;
        const inp = el(long ? 'textarea' : 'input', { id, class: `form-input${long ? ' pt-plain' : ''}`, rows: long ? 6 : null, autocomplete: 'off',
            'aria-describedby': `${id}-problem`, on: { input: () => { siteCount(k); st.recheck[k](); siteSync(); } } });
        const line = el('p', { id: `${id}-problem`, class: 'pt-problem', 'data-problem': k, 'aria-live': 'polite' });
        st.inputs[k] = inp;
        const mine = st;
        st.recheck[k] = debounce(async () => {
            if (st !== mine) return;
            const text = inp.value, newest = ticket(`${st.site}:${k}`);
            const problems = await check(k, text);
            if (st !== mine || !newest() || inp.value !== text) return;
            st.problems[k] = problems;
            line.textContent = problems.length ? problems[0].words : '';
            siteSync();
        }, 250);
        return el('div', { class: 'pt-field' }, el('label', { for: id, text: rule.label || k }),
            rule.rule ? el('p', { class: 'pt-hint', text: `It must be ${rule.rule}.` }) : null,
            inp, line,
            el('div', { class: 'pt-field-foot' }, el('span', { class: 'pt-count ovk-muted', 'data-count': k, 'aria-live': 'polite' }),
                el('button', { type: 'button', class: 'ovk-btn ovk-btn--quiet', 'data-back': k, hidden: true, text: 'Take back', 'aria-label': `Take back your ${words}`,
                    on: { click: () => run((sheet) => api(`${base(sheet)}/take-back`, { method: 'POST', body: named({ field: k }, sheet) }), `Your ${words} is back as before your last save.`) } })));
    }
    /** Open the slot's page on Twitch, YouTube or Kick: its owner only (the server answers 403 to anybody else). */
    async function openSite(slotId, site) {
        if (!TITLES[site]) return;
        if (st && st.box.isConnected) st.box.remove();
        const mine = st = { site, label: LABELS[site], slotId, inputs: {}, recheck: {}, problems: {}, versions: {} };
        const title = TITLES[site];
        const box = st.box = el('dialog', { id: 'ov-page-there', class: 'ovk-sheet pt-sheet pt-site', 'aria-label': title },
            el('div', { class: 'ovk-sheet-head' }, el('h2', { text: title }),
                el('button', { type: 'button', class: 'ovk-icon-btn pt-close', 'aria-label': 'Close', text: '✕', on: { click: () => box.close() } })),
            el('div', { class: 'ovk-sheet-body' }, el('p', { class: 'pt-hint', text: `What people see on ${st.label}, changed from here.` }),
                el('div', { class: 'pt-need', role: 'status', hidden: true }), el('div', { class: 'pt-site-fields' }), el('p', { class: 'pt-hint pt-no-api' })),
            el('div', { class: 'pt-foot' }, el('p', { class: 'pt-status', role: 'status' }),
                el('div', { class: 'pt-actions' }, el('button', { type: 'button', class: 'ovk-btn ovk-btn--primary pt-save', disabled: true, text: 'Save', on: { click: siteSave } }))));
        document.body.append(box);
        box.addEventListener('close', () => { box.remove(); if (st === mine) st = null; });
        box.showModal();
        say(`Reading your page on ${st.label}…`);
        try {
            const data = await api(base(mine));
            if (st !== mine) return;
            Object.assign(st, { page: data.page, fields: data.fields, versions: data.versions || {}, pageRef: data.page_ref });
            $('.pt-site-fields').replaceChildren(...Object.entries(data.fields).map(([k, rule]) => siteField(k, rule)));
            $('.pt-no-api').textContent = data.no_api || '';
            siteFill();
            if (data.missing && data.missing.length) showNeed([...new Set(data.missing.map((m) => m.scope))], data.relink_url);
            say('');
        } catch (err) { if (st === mine) { $('.pt-foot .pt-actions').hidden = true; fail(err); } }
    }
    window.ovPageThere = { openSite, titles: TITLES };
})();
