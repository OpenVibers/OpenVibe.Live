/* "Your page there": a stream slot's page on RobotStreamer, edited from the slot's settings beside its RobotStreamer
   connection (server/profiles-elsewhere, LIVE_PAGES_ELSEWHERE; docs/restreaming.md#your-page-there). Twitch, YouTube
   and Kick open the same sheet from their destination card (openSite): only the fields that site has, each with its
   count and its problems as you type, Take back per field, Link again said before typing when a permission is
   missing, and one quiet line on what the site has no API for.
   Two tabs in one OpenVibe sheet: the page (name, description, the count, the problems as you type with where, ready
   parts, a preview drawn as RobotStreamer draws it) and the button rows (a colour each, a drawn row, what a press does on
   the stream: server/integrations/rs-presses.js). Save, Take back.
   The rules are the server's: what you type is checked by POST …/check (nothing is sent to RobotStreamer), so the
   problems here are the ones Save would answer. The preview is a sandboxed frame without scripts, its own policy
   allowing pictures from i.imgur.com only. Every box has a fixed height: nothing below the text moves while typing. */
(function () {
    'use strict';
    const SITE = 'robotstreamer';
    const LABELS = { robotstreamer: 'RobotStreamer', twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick' };
    const TITLES = { twitch: 'Your Twitch page', youtube: 'Your YouTube broadcast', kick: 'Your Kick channel' };
    const WIDTHS = { phone: 349, computer: 709 };
    const PARTS = [
        { key: 'two', label: 'Two pictures side by side', asks: [['pic', 'First picture'], ['pic', 'Second picture']],
            note: 'Side by side on a computer, one above the other on a phone.',
            make: (v) => `<img src=${v[0]} width=354><img src=${v[1]} width=354><br>` },
        { key: 'wide', label: 'One wide picture with a link', asks: [['pic', 'Picture'], ['url', 'Where it leads']],
            make: (v) => `<a href=${v[1]}><img src=${v[0]} width=709></a><br>` },
        { key: 'links', label: 'A line of links', asks: [['words', 'Words of link 1'], ['url', 'Address of link 1'], ['words', 'Words of link 2'], ['url', 'Address of link 2'], ['words', 'Words of link 3 (if you want)', true], ['url', 'Address of link 3 (if you want)', true]],
            make: (v) => [0, 2, 4].filter((i) => v[i] && v[i + 1]).map((i) => `<a href=${v[i + 1]}>${v[i]}</a>`).join(' - ') + '<br>' },
    ];
    let st = null;   // { slotId, robotId, page, fields, versions, tab, width, rows }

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

    // ── The preview, drawn as RobotStreamer draws a description (measured 12-28) ──
    function previewDoc(html, width) {
        return '<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">'
            + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src https://i.imgur.com http://i.imgur.com; style-src \'unsafe-inline\'">'
            + '<style>html,body{margin:0;background:rgb(44,44,50)}body{color:rgba(247,247,247,.7);font:' + (width > 400 ? 14 : 12)
            + 'px/1.5 Rubik,system-ui,sans-serif;text-align:center;overflow-wrap:anywhere}img{max-width:100%;max-height:1000px;vertical-align:top}'
            + 'a{color:inherit;text-decoration:none}</style></head><body>' + html + '</body></html>';
    }
    function drawPreview() {
        const wrap = $('.pt-frame-wrap'), frame = $('.pt-frame');
        const w = WIDTHS[st.width];
        const scale = Math.min(1, wrap.clientWidth / w);
        frame.style.width = `${w}px`;
        frame.style.height = `${Math.round(wrap.clientHeight / scale)}px`;
        frame.style.transform = `scale(${scale})`;
        frame.srcdoc = previewDoc($('#pt-desc').value, w);
    }

    // ── Problems as you type, with where ──
    function lineOf(text, at) { const before = text.slice(0, at); return `Character ${[...before].length + 1}`; }
    function showProblems(list, problems, where) {
        list.replaceChildren(...problems.slice(0, 20).map((p) => el('li', {}, el('span', { class: 'pt-where', text: `${where(p)}:` }), ` ${p.words}`)));
        list.dataset.none = problems.length ? '' : '1';
        if (!problems.length) list.append(el('li', { class: 'pt-fine', text: 'Nothing wrong. RobotStreamer takes this.' }));
    }
    // Answers can come back out of order: only the newest question's counts. ticket('name') → is this one still the newest?
    const asked = {};
    const ticket = (what) => { const n = (asked[what] = (asked[what] || 0) + 1); return () => asked[what] === n; };
    const descChanged = debounce(async () => {
        const ta = $('#pt-desc'), mine = st;
        if (!ta || !st.page) return;
        const text = ta.value, newest = ticket('description');
        const problems = await check('description', text);
        if (st !== mine || !newest() || ta.value !== text) return;
        st.descProblems = problems;
        showProblems($('#pt-desc-problems'), problems, (p) => lineOf(text, p.at));
        drawPreview();
        sync();
    }, 250);
    const nameChanged = debounce(async () => {
        const inp = $('#pt-name'), mine = st;
        if (!inp || !st.page) return;
        const text = inp.value, newest = ticket('name');
        const problems = await check('name', text);
        if (st !== mine || !newest() || inp.value !== text) return;
        st.nameProblems = problems;
        $('#pt-name-problem').textContent = problems.length ? problems[0].words : '';
        sync();
    }, 250);
    function count() {
        if (!st || !st.fields) return;
        const n = [...$('#pt-desc').value].length, max = st.fields.description.max;
        const c = $('.pt-count');
        c.textContent = `${n} of ${max} characters`;
        c.dataset.over = n > max ? '1' : '';
    }

    // ── Ready parts, put in at the cursor ──
    function openPart(part) {
        const sheet = $('#pt-part');
        const inputs = [];
        const ok = el('button', { type: 'button', class: 'ovk-btn ovk-btn--primary', disabled: true, text: 'Put it in' });
        const recheck = debounce(async () => {
            let fine = true;
            const newest = ticket('part');
            for (const { input, kind, optional, line } of inputs) {
                const v = input.value.trim();
                if (!v) { line.textContent = ''; if (!optional) fine = false; continue; }
                // A picture is checked as RobotStreamer would take it: on i.imgur.com, ending in .gif, .png or .jpg.
                const value = kind === 'pic' ? `<img src=${v}>` : kind === 'url' ? `<a href=${v}>` : v;
                const problems = await check('description', value);
                if (!newest()) return;
                line.textContent = problems.length ? problems[0].words : '';
                if (problems.length) fine = false;
            }
            ok.disabled = !fine;
        }, 200);
        const fields = part.asks.map(([kind, label, optional], i) => {
            const id = `pt-part-${i}`;
            const input = el('input', { id, class: 'form-input', type: kind === 'words' ? 'text' : 'url', inputmode: kind === 'words' ? null : 'url',
                autocomplete: 'off', spellcheck: 'false', placeholder: kind === 'pic' ? 'https://i.imgur.com/….png' : kind === 'url' ? 'https://…' : '', on: { input: recheck } });
            const line = el('p', { class: 'pt-problem', 'aria-live': 'polite' });
            inputs.push({ input, kind, optional, line });
            return el('div', { class: 'pt-field' }, el('label', { for: id, text: label }),
                kind === 'pic' ? el('p', { class: 'pt-hint', text: 'Pictures must be on imgur: put the picture on imgur.com, then paste its address that starts with https://i.imgur.com/.' }) : null,
                input, line);
        });
        ok.addEventListener('click', () => {
            const ta = $('#pt-desc');
            const text = part.make(inputs.map((x) => x.input.value.trim()));
            const at = ta.selectionStart ?? ta.value.length;
            ta.setRangeText(text, at, ta.selectionEnd ?? at, 'end');
            sheet.close();
            ta.focus();
            ta.dispatchEvent(new Event('input'));
        });
        sheet.querySelector('h2').textContent = part.label;
        sheet.querySelector('.ovk-sheet-body').replaceChildren(...(part.note ? [el('p', { class: 'pt-hint', text: part.note })] : []), ...fields,
            el('div', { class: 'pt-actions' }, ok, el('button', { type: 'button', class: 'ovk-btn ovk-btn--quiet', text: 'Cancel', on: { click: () => sheet.close() } })));
        sheet.showModal();
        inputs[0].input.focus();
    }

    // ── The button rows ──
    const hex = (v, fallback) => (/^[0-9a-f]{6}$/i.test(String(v || '')) ? `#${v}` : fallback);
    function rowsFromPage(rows) {
        return (rows || []).map((r, ri) => ({ from: ri, label: String(r.label || ''), buttons: (r.buttons || []).map((b, bi) => ({
            from: [ri, bi], label: String(b.label ?? ''), command: String(b.command ?? ''), price: b.price == null ? 0 : b.price,
            style: { bg: String(b.style?.bg || ''), text: String(b.style?.text || '') }, ...doesOf(b.command) })) }));
    }
    const doesOf = (command) => {
        const m = st.presses && Object.hasOwn(st.presses.commands, String(command ?? '')) ? st.presses.commands[command] : null;
        return m ? { does: m.does, sound: m.sound || '', say: m.say || '', stage: m.stage || '' } : { does: 'nothing', sound: '', say: '', stage: '' };
    };
    function drawRow(row) {
        return el('div', { class: 'pt-rs-row', 'aria-hidden': 'true' },
            row.label ? el('div', { class: 'pt-rs-row-label', text: row.label }) : null,
            el('div', { class: 'pt-rs-buttons' }, row.buttons.map((b) => {
                const btn = el('span', { class: 'pt-rs-btn', text: b.label || ' ' });
                btn.style.background = hex(b.style.bg, 'rgb(70,70,78)');
                btn.style.color = hex(b.style.text, '#ffffff');
                if (Number(b.price) > 0) btn.append(el('small', { text: ` ${b.price}` }));
                return btn;
            })));
    }
    // ── What a press does on your stream (server/integrations/rs-presses.js): the choice is Live's, kept by command ──
    const DOES = [['nothing', 'Nothing here'], ['sound', 'Play one of your sounds'], ['say', 'Read out a line you write'],
        ['overlay', 'Show "NAME pressed LABEL" on your overlay'], ['chat', 'Say "NAME pressed LABEL" in chat'], ['stage', 'Play it on your stage']];
    // Add steering buttons: a key each on robotstreamer.com (keycode, and W S A D as alt_keycodes), each played on the stage.
    const STEER = [['Forward', 38, 87, 'up'], ['Back', 40, 83, 'down'], ['Left', 37, 65, 'left'], ['Right', 39, 68, 'right'],
        ['Harvest', 32, 0, 'a'], ['Water', 88, 0, 'b']];
    const pressed = () => { st.pressDirty = true; sync(); };
    function doesEdit(b, ri, bi) {
        const id = `pt-does-${ri}-${bi}`;
        const extra = el('div', { class: 'pt-does-extra' });
        const drawExtra = () => {
            const input = (label, key, attrs) => el('div', { class: 'pt-field' }, el('label', { for: `${id}-${key}`, text: label }),
                el('input', { id: `${id}-${key}`, class: 'form-input', value: b[key] || '', autocomplete: 'off', ...attrs, on: { input: (e) => { b[key] = e.target.value; pressed(); } } }));
            extra.replaceChildren(b.does === 'sound' ? input('Which sound (its !command)', 'sound', { list: 'pt-sounds', spellcheck: 'false', autocapitalize: 'off', maxlength: 40 })
                : b.does === 'say' ? input('The line it reads out (only your words are read)', 'say', { maxlength: 200 })
                    : b.does === 'stage' ? input('The word it plays: up, down, left, right, a, b or your game\'s own', 'stage', { list: 'pt-stage-words', spellcheck: 'false', autocapitalize: 'off', maxlength: 40 }) : '');
        };
        drawExtra();
        return el('div', { class: 'pt-does' }, el('div', { class: 'pt-field' }, el('label', { for: id, text: 'What it does on your stream' }),
            el('select', { id, class: 'form-input', on: { change: (e) => { b.does = e.target.value; drawExtra(); pressed(); } } },
                DOES.map(([v, label]) => el('option', { value: v, selected: v === b.does, text: label })))), extra);
    }
    function pressesBox() {
        const p = st.presses;
        return el('fieldset', { class: 'pt-row pt-presses' }, el('legend', { text: 'Presses on your stream' }),
            el('label', { class: 'ovk-set-row ovk-set-switch' },
                el('span', { class: 'ovk-set-text' }, el('b', { text: 'Buttons do something while you are live' }),
                    el('small', { text: 'Only the buttons you choose below. One press in 5 seconds a person, on your stage one in 0.3 seconds.' })),
                el('input', { type: 'checkbox', class: 'ovk-switch pt-presses-on', role: 'switch', checked: p.on, on: { change: (e) => { p.on = e.target.checked; pressed(); } } })),
            el('div', { class: 'pt-field' }, el('label', { for: 'pt-cooldown', text: 'Seconds before the same button works again' }),
                el('input', { id: 'pt-cooldown', class: 'form-input', inputmode: 'numeric', pattern: '[0-9]*', value: String(p.cooldown || 0),
                    on: { input: (e) => { p.cooldown = Number(e.target.value) || 0; pressed(); } } })),
            el('datalist', { id: 'pt-sounds' }, (st.sounds || []).map((c) => el('option', { value: c }))),
            el('datalist', { id: 'pt-stage-words' }, ['up', 'down', 'left', 'right', 'a', 'b'].map((w) => el('option', { value: w }))));
    }
    function commandsOf() {
        const commands = {};
        for (const row of st.rows) for (const b of row.buttons) {
            if (!b.command || !b.does || b.does === 'nothing') continue;
            commands[b.command] = { label: b.label, does: b.does, ...(b.does === 'sound' ? { sound: b.sound || '' } : {}), ...(b.does === 'say' ? { say: b.say || '' } : {}),
                ...(b.does === 'stage' ? { stage: b.stage || '' } : {}) };
        }
        return commands;
    }
    // One row of six, added to the form only (nothing is saved until Save); the buttons there stay.
    function addSteering() {
        const taken = new Set(st.rows.flatMap((r) => r.buttons.map((b) => b.command)));
        const free = (c) => { let n = c; for (let i = 2; taken.has(n); i++) n = `${c}${i}`; taken.add(n); return n; };
        st.rows.push({ label: 'Steer the game', buttons: STEER.map(([label, keycode, alt, stage]) => ({ label, command: free(label.toLowerCase()), price: 0,
            keycode, ...(alt ? { alt_keycodes: [alt] } : {}), style: { bg: '', text: '' }, does: 'stage', sound: '', say: '', stage })) });
        st.rowsDirty = true; st.pressDirty = true;
        drawRows(); rowsChanged(); sync();
        say(`Steering buttons added. Save to put them on ${st.label}.${st.presses.on ? '' : ' Turn on "Buttons do something while you are live" too.'}`, 'ok');
    }

    const rowsChanged = debounce(async () => {
        if (!st || !st.page) return;
        const newest = ticket('panels'), mine = st;
        const problems = await check('panels', st.rows);
        if (st !== mine || !newest()) return;
        st.rowProblems = problems;
        showProblems($('#pt-rows-problems'), problems, (p) => (p.at.button ? `Row ${p.at.row}, button ${p.at.button}` : `Row ${p.at.row || ''}`).trim());
        sync();
    }, 250);
    function drawRows() {
        const list = $('.pt-rows');
        const max = st.fields.panels;
        const touched = () => { st.rowsDirty = true; rowsChanged(); sync(); };
        list.replaceChildren(...(st.presses ? [pressesBox()] : []), ...st.rows.map((row, ri) => {
            const preview = el('div', { class: 'pt-rs' }, drawRow(row));
            const redraw = () => { preview.replaceChildren(drawRow(row)); touched(); };
            const field = (label, value, set, attrs) => {
                const id = `pt-r${ri}-${Math.random().toString(36).slice(2, 7)}`;
                return el('div', { class: 'pt-field' }, el('label', { for: id, text: label }),
                    el('input', { id, class: 'form-input', value, ...attrs, on: { input: (e) => { set(e.target.value); redraw(); } } }));
            };
            const colour = (label, b, k, fallback) => {
                const id = `pt-c${ri}-${Math.random().toString(36).slice(2, 7)}`;
                return el('div', { class: 'pt-field pt-colour' }, el('label', { for: id, text: label }),
                    el('input', { id, type: 'color', value: hex(b.style[k], fallback), 'data-ov-title': label,
                        on: { input: (e) => { b.style[k] = e.target.value.replace('#', ''); redraw(); } } }));
            };
            return el('fieldset', { class: 'pt-row' },
                el('legend', { text: `Row ${ri + 1}` }),
                field('Row label (a row without buttons is a headline)', row.label, (v) => { row.label = v; }, { maxlength: max.rowLabel }),
                row.buttons.map((b, bi) => el('div', { class: 'pt-btn-edit' },
                    el('div', { class: 'pt-btn-grid' },
                        field(`Button ${bi + 1}`, b.label, (v) => { b.label = v; }, { maxlength: max.label }),
                        field('Command it sends', b.command, (v) => { b.command = v; }, { maxlength: max.command, spellcheck: 'false', autocapitalize: 'off' }),
                        field('Price (0 is free)', String(b.price), (v) => { b.price = v; }, { inputmode: 'numeric', pattern: '[0-9]*' }),
                        colour('Colour', b, 'bg', '#46464e'), colour('Text colour', b, 'text', '#ffffff')),
                    st.presses ? doesEdit(b, ri, bi) : null,
                    el('button', { type: 'button', class: 'ovk-btn ovk-btn--ghost', text: `Remove button ${bi + 1}`,
                        on: { click: () => { row.buttons.splice(bi, 1); drawRows(); touched(); } } }))),
                preview,
                el('div', { class: 'pt-actions' },
                    el('button', { type: 'button', class: 'ovk-btn ovk-btn--quiet', disabled: row.buttons.length >= max.buttons, text: 'Add a button',
                        on: { click: () => { row.buttons.push({ label: '', command: '', price: 0, style: { bg: '', text: '' } }); drawRows(); touched(); } } }),
                    el('button', { type: 'button', class: 'ovk-btn ovk-btn--danger', text: `Remove row ${ri + 1}`,
                        on: { click: () => { st.rows.splice(ri, 1); drawRows(); touched(); } } })));
        }), el('div', { class: 'pt-actions' }, el('button', { type: 'button', class: 'ovk-btn ovk-btn--quiet', disabled: st.rows.length >= max.rows, text: 'Add a row',
            on: { click: () => { st.rows.push({ label: '', buttons: [] }); drawRows(); touched(); } } }),
            st.presses ? el('button', { type: 'button', class: 'ovk-btn ovk-btn--quiet pt-steer', disabled: st.rows.length >= max.rows || max.buttons < STEER.length,
                text: 'Add steering buttons', on: { click: addSteering } }) : null));
        if (window.OpenVibeColorPicker) window.OpenVibeColorPicker.init(list);
    }

    // ── Save, Take back ──
    function sync() {
        if (st && st.site !== SITE) return siteSync();
        if (!st || !st.page) return;
        const pageTab = st.tab === 'page';
        const dirty = pageTab ? ($('#pt-desc').value !== st.page.description || $('#pt-name').value !== st.page.name) : !!(st.rowsDirty || st.pressDirty);
        const bad = pageTab ? (st.descProblems.length || st.nameProblems.length) : st.rowProblems.length;
        $('.pt-save').disabled = !dirty || !!bad || st.busy;
        const field = pageTab ? 'description' : 'panels';
        const n = st.versions[field] || 0;
        const back = $('.pt-back');
        back.disabled = !n || st.busy;
        $('.pt-back-note').textContent = n ? `Take back puts your ${pageTab ? 'description' : 'button rows'} back as before your last save (${n} kept).`
            : `Nothing to take back yet: each save keeps the ${pageTab ? 'description' : 'button rows'} from before it, five at most.`;
    }
    function fail(err) {
        const d = err && err.data;
        if (d && d.retry_after) return say(`One save a minute on ${st.label}. Try again in ${d.retry_after} seconds.`, 'error');
        if (d && d.needs_scope && st.site !== SITE && st.fields) showNeed([d.needs_scope], d.relink_url);
        // 409: nothing to change yet (no YouTube broadcast) or not linked: said plainly, not as a failure.
        say((err && err.message) || `${st.label} did not answer. Try again.`, err && err.status === 409 ? '' : 'error');
        // The page there is another one now (the YouTube broadcast ended): shown as it is, so nothing goes over it unseen.
        if (d && d.code === 'page-moved') {
            const mine = st;
            api(base(mine)).then((fresh) => {
                if (st !== mine) return;
                Object.assign(st, { page: fresh.page, versions: fresh.versions || {}, pageRef: fresh.page_ref });
                (st.site === SITE ? fill : siteFill)();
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
        st.busy = true; freeze(true); sync(); say(`Saving on ${st.label}…`);
        const mine = st;
        try {
            const out = await work(mine);
            if (st !== mine) return;
            const fresh = await api(base(mine));
            if (st !== mine) return;
            Object.assign(mine, { page: fresh.page, versions: fresh.versions, pageRef: fresh.page_ref });
            (mine.site === SITE ? fill : siteFill)();
            say(out.changed ? done : `Nothing changed: ${mine.label} already shows this.`, 'ok');
        } catch (err) { if (st === mine) fail(err); } finally { if (st === mine) { st.busy = false; freeze(false); sync(); } }
    }
    function save() {
        if (st.tab === 'page') {
            const changes = {};
            if ($('#pt-name').value !== st.page.name) changes.name = $('#pt-name').value;
            if ($('#pt-desc').value !== st.page.description) changes.description = $('#pt-desc').value;
            return run((mine) => api(base(mine), { method: 'PUT', body: named(changes, mine) }), 'Saved. People on your RobotStreamer page see it within a minute.');
        }
        // Both taken at once, as shown when Save was pressed: the rows there and what each press does here match.
        const rowsDirty = !!st.rowsDirty;
        const panels = JSON.parse(JSON.stringify(st.rows.map((r) => ({ ...r, buttons: r.buttons.map(({ does, sound, say, stage, ...b }) => b) }))));
        // Saved with every change of the rows too: a press finds its button by the command, says it by the label.
        const choice = st.presses && (st.pressDirty || rowsDirty) ? { on: st.presses.on, cooldown: st.presses.cooldown, commands: commandsOf() } : null;
        return run(async (mine) => {
            // Taken before the first answer is awaited: the slot and page Save was pressed on, whatever is open after it.
            const at = base(mine), rowsBody = named({ panels }, mine);
            // Asked first: a choice that would be refused stops here, before the rows are written there.
            if (choice) {
                const { problems = [] } = await api(`${at}/presses/check`, { method: 'POST', body: choice });
                if (problems.length) throw { status: 400, message: problems[0], data: { problems } };
            }
            // One write: closing the sheet or losing the reply cannot strand a second request.
            if (rowsDirty && choice) {
                const saved = await api(`${at}/panels-and-presses`, { method: 'PUT', body: { ...rowsBody, presses: choice } });
                mine.presses = saved.presses;
                return saved;
            }
            const out = rowsDirty ? await api(at, { method: 'PUT', body: rowsBody }) : { changed: false };
            if (choice) {
                mine.presses = await api(`${at}/presses`, { method: 'PUT', body: choice });
                return { changed: true };
            }
            return out;
        }, rowsDirty ? 'Saved. Your buttons are on RobotStreamer.' : 'Saved. A press does this from now on.');
    }
    const takeBack = () => run((mine) => api(`${base(mine)}/take-back`, { method: 'POST', body: named({ field: mine.tab === 'page' ? 'description' : 'panels' }, mine) }), 'Taken back.');

    function fill() {
        $('#pt-name').maxLength = st.fields.name.max;
        $('#pt-name').value = st.page.name;
        $('#pt-desc').value = st.page.description;
        st.rows = rowsFromPage(st.page.panels);
        st.rowsDirty = false;
        st.pressDirty = false;
        count(); descChanged(); nameChanged(); drawRows(); rowsChanged();
    }
    function showTab(tab) {
        st.tab = tab;
        $('.pt-tab-page').hidden = tab !== 'page';
        $('.pt-tab-rows').hidden = tab !== 'rows';
        if (tab === 'page') drawPreview();
        sync();
    }

    function build() {
        const seg = (name, items, value, on) => el('div', { class: 'ovk-seg ovk-seg--fill', role: 'radiogroup' }, items.map(([v, label]) =>
            el('label', { class: 'ovk-seg-item' }, el('input', { type: 'radio', name, value: v, checked: v === value, on: { change: () => on(v) } }), el('span', { text: label }))));
        const head = el('div', { class: 'ovk-sheet-head' }, el('h2', { text: 'Your RobotStreamer page' }),
            el('button', { type: 'button', class: 'ovk-icon-btn pt-close', 'aria-label': 'Close', text: '✕', on: { click: () => st.box.close() } }));
        const link = el('a', { href: `https://robotstreamer.com/robot/${encodeURIComponent(st.robotId)}`, target: '_blank', rel: 'noopener', text: `robot ${st.robotId}` });
        const page = el('div', { class: 'pt-tab-page' },
            el('div', { class: 'pt-field' }, el('label', { for: 'pt-name', text: 'Name' }),
                el('input', { id: 'pt-name', class: 'form-input', autocomplete: 'off', on: { input: () => { nameChanged(); sync(); } } }),
                el('p', { id: 'pt-name-problem', class: 'pt-problem', 'aria-live': 'polite' })),
            el('div', { class: 'pt-field' }, el('label', { for: 'pt-desc', text: 'Description' }),
                el('textarea', { id: 'pt-desc', class: 'form-input', rows: 7, spellcheck: 'false', autocapitalize: 'off', 'aria-describedby': 'pt-desc-problems',
                    on: { input: () => { count(); descChanged(); sync(); } } }),
                el('p', { class: 'pt-count ovk-muted', 'aria-live': 'polite' }),
                el('ul', { id: 'pt-desc-problems', class: 'pt-problems', 'aria-live': 'polite', 'aria-label': 'What RobotStreamer would refuse' })),
            el('div', { class: 'pt-parts' }, el('p', { class: 'pt-hint', text: 'Add a ready part where the cursor is:' }),
                PARTS.map((p) => el('button', { type: 'button', class: 'ovk-btn ovk-btn--quiet', text: p.label, on: { click: () => openPart(p) } }))),
            el('div', { class: 'pt-preview-head' }, el('span', { class: 'pt-hint', text: 'As RobotStreamer shows it' }),
                seg('pt-width', [['phone', 'Phone'], ['computer', 'Computer']], st.width, (v) => { st.width = v; drawPreview(); })),
            el('div', { class: 'pt-frame-wrap' }, el('iframe', { class: 'pt-frame', sandbox: '', title: 'Preview of your description on RobotStreamer', tabindex: '-1' })));
        const rows = el('div', { class: 'pt-tab-rows', hidden: true },
            el('p', { class: 'pt-hint', text: 'The buttons under your robot\'s video. A press sends its command to your robot. Sounds and keys set on RobotStreamer stay as they are.' }),
            el('ul', { id: 'pt-rows-problems', class: 'pt-problems', 'aria-live': 'polite', 'aria-label': 'What RobotStreamer would refuse' }),
            el('div', { class: 'pt-rows' }));
        const foot = el('div', { class: 'pt-foot' },
            el('p', { class: 'pt-status', role: 'status' }),
            el('div', { class: 'pt-actions' },
                el('button', { type: 'button', class: 'ovk-btn ovk-btn--primary pt-save', disabled: true, text: 'Save', on: { click: save } }),
                el('button', { type: 'button', class: 'ovk-btn ovk-btn--quiet pt-back', disabled: true, text: 'Take back', on: { click: takeBack } })),
            el('p', { class: 'pt-back-note pt-hint' }));
        const body = el('div', { class: 'ovk-sheet-body' },
            el('p', { class: 'pt-hint' }, 'What people see on your RobotStreamer page, ', link, '.'),
            seg('pt-tab', [['page', 'Page'], ['rows', 'Buttons']], 'page', showTab), page, rows);
        const part = el('dialog', { id: 'pt-part', class: 'ovk-sheet pt-part-sheet', 'aria-labelledby': 'pt-part-title' },
            el('div', { class: 'ovk-sheet-head' }, el('h2', { id: 'pt-part-title' }),
                el('button', { type: 'button', class: 'ovk-icon-btn pt-close', 'aria-label': 'Close', text: '✕', on: { click: () => part.close() } })),
            el('div', { class: 'ovk-sheet-body' }));
        return el('dialog', { id: 'ov-page-there', class: 'ovk-sheet pt-sheet', 'aria-label': 'Your RobotStreamer page' }, head, body, foot, part);
    }

    /** Open the slot's page there: its owner only (the server answers 403 to anybody else). */
    async function open(slotId, robotId) {
        if (st && st.box.isConnected) st.box.remove();
        const mine = st = { site: SITE, label: LABELS[SITE], slotId, robotId, tab: 'page', width: window.matchMedia('(min-width: 760px)').matches ? 'computer' : 'phone', descProblems: [], nameProblems: [], rowProblems: [], rows: [] };
        const box = st.box = build();
        document.body.append(box);
        // A's close event can come after B is open (it is queued): it takes away A's own sheet, never B's.
        box.addEventListener('close', () => { box.remove(); if (st === mine) st = null; });
        box.showModal();
        say('Reading your page on RobotStreamer…');
        try {
            const data = await api(base(mine));
            if (st !== mine) return;
            Object.assign(mine, { page: data.page, fields: data.fields, versions: data.versions || {}, pageRef: data.page_ref });
            const presses = await api(`${base(mine)}/presses`).catch(() => null), sounds = await soundsOf();
            if (st !== mine) return;
            Object.assign(mine, { presses, sounds });
            fill();
            say('');
            showTab('page');
        } catch (err) { if (st === mine) fail(err); }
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

    // The channel's sounds, by command, for the sound box's suggestions (Chat owns them; none is fine).
    async function soundsOf() {
        try {
            const me = typeof currentUser !== 'undefined' && currentUser ? currentUser.id : '';
            if (!me) return [];
            const r = await fetch(`/api/sounds/channel/${encodeURIComponent(me)}`);
            const list = (await r.json()).sounds || [];
            return [...new Set(list.map((x) => String(x.command || '')).filter(Boolean))].sort();
        } catch { return []; }
    }
    window.addEventListener('resize', debounce(() => { if (st && st.site === SITE && st.tab === 'page') drawPreview(); }, 150));
    window.ovPageThere = { open, openSite, titles: TITLES };
})();
