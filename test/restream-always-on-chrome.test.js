'use strict';
// Always on in the Restream tab (public/js/restream-always-on.js) in real Chrome, at 390 (touch) and 1280, dark and
// light: one switch, the sentence of what it does, what it would do now, the recordings with picture, title or day and
// length, to tick and put in order, Any time or hours on days, the places with their reasons, and the empty state. Our
// own controls only (no native checkbox or select), our icons, 44 px targets on touch, nothing past the side.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('restream-always-on-chrome: skipped (no Chrome)'); process.exit(0); }

const ROOT = path.join(__dirname, '..');
const view = {
    on: false, recordings: [], hours: [], time_zone: 'UTC',
    choices: [
        { id: 'rec_1', title: 'Rerun · recorded 20 December 2026 · A very long stream title that has to wrap on a phone', recorded_at: '2026-12-20T18:00:00.000Z', duration_seconds: 5400, picture: '/no-such-picture.jpg', offered: true, why_not: null },
        { id: 'rec_2', title: null, recorded_at: '2026-12-10T18:00:00.000Z', duration_seconds: 2700, picture: null, offered: true, why_not: null },
        { id: 'rec_3', title: 'Old one', recorded_at: '2026-11-01T18:00:00.000Z', duration_seconds: 30, picture: null, offered: false, why_not: 'It is kept only in cold storage (Backblaze), which reruns never read.' },
    ],
    places: [{ name: 'OpenVibe.Live', reruns: true, why: 'OpenVibe.Live shows it with a Rerun mark and the day it was recorded.' },
        { name: 'Twitch', reruns: false, why: 'Twitch does not allow reruns that look live.' }],
    now: { plays: false, why: 'Always on is off.' }, playing: false,
};
const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${theme}" class="${theme === 'light' ? 'theme-light' : ''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/broadcast.css"><title>Always on</title>${theme === 'light' ? '<style>:root{--bg-primary:#f6f7fb;--bg-card:#fff;--text-primary:#14161c;--text-secondary:#4a5060;--text-muted:#5f6675;color-scheme:light}body{background:#f6f7fb!important;color:#14161c}</style>' : ''}</head><body style="padding:16px">
<div style="max-width:640px"><div id="a"><div id="list-a"></div></div><div id="b"><div id="list-b"></div></div><div id="c"><div id="list-c"></div></div><div id="d"><div id="list-d"></div></div><div id="e"><div id="list-e"></div></div></div>
<script>
window.calls = [];
window.view = ${JSON.stringify(view)};
window.fail = null;       // a PUT throws these words
window.readFail = null;   // a GET throws this, as api() does ({ status, message, data })
window.holdNext = null;   // 'GET' or 'PUT': that next call waits for release()
window.release = null;
window.lastPut = null;
window.lose = false;      // a PUT is written, then its reply is lost (fetch throws, no status)
window.refuse = null;     // a PUT is refused before anything is written (thrown as api() does)
window.api = (p, o) => {
    const method = (o && o.method) || 'GET';
    calls.push(method + ' ' + p + (o && o.body ? ' ' + JSON.stringify(o.body) : ''));
    const held = holdNext === method ? (holdNext = null, new Promise((r) => { release = r; })) : null;
    const answer = (async () => {
        if (held) await held;
        if (method === 'GET' && readFail) throw readFail;
        if (p.includes('managed_stream_id=2')) return { always_on: { ...view, choices: [], recordings: [], places: [], now: { plays: false, why: 'Choose a recording to play.' } } };
        if (p.includes('managed_stream_id=3')) return { always_on: null };
        if (method === 'PUT') {
            if (fail) throw new Error(fail);
            if (refuse) throw refuse;
            const b = o.body;
            view = { ...view, on: b.on, recordings: b.recordings, hours: b.hours, time_zone: b.time_zone, now: b.on ? { plays: true, why: 'Up next: the first one on one place.' } : { plays: false, why: 'Always on is off.' } };
            if (lose) throw new TypeError('Failed to fetch');
        }
        return { always_on: JSON.parse(JSON.stringify(view)) };
    })();
    if (method === 'PUT') lastPut = answer;
    return answer;
};
window.toasts = [];
window.toast = (m, k) => toasts.push(k + ': ' + m);
window.until = (fn, ms) => new Promise((resolve) => {
    if (fn()) return resolve(true);
    const mo = new MutationObserver(() => { if (fn()) { mo.disconnect(); resolve(true); } });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    setTimeout(() => { mo.disconnect(); resolve(fn()); }, ms);
});
window.look = (sel = '#a') => {
    const card = document.querySelector(sel + ' .rs-ao');
    const targets = [...card.querySelectorAll('button, input')].filter((e) => e.offsetParent);
    const rects = [card, ...targets].map((e) => e.getBoundingClientRect());
    return { sw: document.documentElement.scrollWidth, out: rects.filter((x) => x.right > innerWidth + 0.5 || x.left < -0.5).length,
        // What a finger hits: the box, and for the switch the room its ::after adds around the pill.
        small: targets.filter((e) => { const r = e.getBoundingClientRect(), p = getComputedStyle(e, '::after'), add = (a, b) => (p.content !== 'none' && p.position === 'absolute' ? -parseFloat(p[a]) - parseFloat(p[b]) : 0); return r.height + add('top', 'bottom') < 43.5 || r.width + add('left', 'right') < 43.5; }).map((e) => e.className + ':' + e.textContent),
        // Width, height, the knob's vertical centre, and its nearer side gap (4 = 1 px border + 3 px inset in both states;
        // less is a knob past the pill). Its slide is finished first, so the look is where it stops.
        pill: [...card.querySelectorAll('[role=switch]')].map((e) => { e.firstElementChild.getAnimations().forEach((a) => a.finish()); const r = e.getBoundingClientRect(), k = e.firstElementChild.getBoundingClientRect(); return [r.width, r.height, Math.round((k.top + k.height / 2 - r.top - r.height / 2) * 10) / 10, Math.round(Math.min(k.left - r.left, r.right - k.right) * 10) / 10]; }),
        squeezed: [...card.querySelectorAll('.rs-ao-now > i, .rs-ao-empty > i, .rs-ao-places li > i')].filter((e) => e.offsetWidth !== 16).length,
        native: card.querySelectorAll('input[type=checkbox], input[type=radio], select').length, icons: card.querySelectorAll('[data-ov-icon]').length,
        fg: getComputedStyle(card).color, bg: getComputedStyle(document.body).backgroundColor, coarse: matchMedia('(pointer: coarse)').matches };
};
</script>
<script src="/js/restream-always-on.js"></script></body></html>`;

const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u.startsWith('/page-')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(u.slice(6))); }
    const f = path.join(ROOT, 'public', u);
    if (f.startsWith(path.join(ROOT, 'public')) && fs.existsSync(f) && fs.statSync(f).isFile()) {
        res.writeHead(200, { 'content-type': f.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(f));
    }
    res.writeHead(404); res.end();
});
const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
sink.on('connect', (_req, socket) => socket.destroy());
const listen = (s) => new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
const json = async (p, expr) => JSON.parse(await p.evaluate(`JSON.stringify(${expr})`));

(async () => {
    await Promise.all([listen(server), listen(sink)]);
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await harness.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    try {
        for (const [w, theme, touch] of [[390, 'dark', true], [390, 'light', true], [1280, 'dark', false], [1280, 'light', false]]) {
            const ctx = await browser.newContext();
            const p = await harness.openPage(browser, ctx, { width: w, height: 900 });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            const at = `${w}/${theme}`;
            await p.evaluate(`Promise.all([1, 2, 3].map((n) => ovRestreamAlwaysOn.show(document.getElementById('list-' + 'abc'[n - 1]), n, {})))`);
            const fit = (l, what) => {
                assert.ok(l.sw <= w && l.out === 0, `${at} ${what}: inside the screen (${l.sw}, ${l.out} out)`);
                if (l.coarse) assert.deepStrictEqual(l.small, [], `${at} ${what}: 44 px targets on touch`);
                for (const p of l.pill) assert.deepStrictEqual(p, [48, 28, 0, 4], `${at} ${what}: the switch is a pill with its knob in the middle, inside it on or off`);
                assert.strictEqual(l.squeezed, 0, `${at} ${what}: long words squeeze no glyph`);
                assert.strictEqual(l.native, 0, `${at} ${what}: no native checkbox or select`);
                assert.ok(l.icons > 0, `${at} ${what}: our icons`);
                assert.notStrictEqual(l.fg, l.bg, `${at} ${what}: the words are not the page's colour`);
            };
            const card = await json(p, `(() => { const c = document.querySelector('#a .rs-ao'); return {
                sw: c.querySelector('[role=switch]').getAttribute('aria-checked'), lede: c.querySelector('.rs-ao-lede').textContent,
                now: c.querySelector('.rs-ao-now').textContent, rows: [...c.querySelectorAll('.rs-ao-rec')].map((r) => r.querySelector('.rs-ao-txt').textContent),
                pics: c.querySelectorAll('.rs-ao-pic img').length, off: c.querySelector('.rs-ao-rec:last-child .rs-ao-tick').disabled,
                places: [...c.querySelectorAll('.rs-ao-places li')].map((l) => l.textContent), none: document.querySelectorAll('#c .rs-ao').length,
                empty: document.querySelector('#b .rs-ao-empty').textContent, save: !!c.querySelector('.rs-ao-save') }; })()`);
            assert.strictEqual(card.sw, 'false');
            assert.strictEqual(card.lede, 'While you are not live, your channel plays recordings you choose. Viewers see that it is a rerun.');
            assert.strictEqual(card.now, 'Always on is off.', `${at}: what it would do now, in OpenRestream's words`);
            assert.strictEqual(card.rows.length, 3);
            assert.match(card.rows[0], /very long stream title.*1 h 30 min/);
            assert.match(card.rows[1], /^(10 December 2026|December 10, 2026)/, `${at}: no title: the day (${card.rows[1]})`);
            assert.match(card.rows[1], /45 min/);
            assert.match(card.rows[2], /cold storage/, `${at}: why a recording cannot play`);
            assert.strictEqual(card.off, true, `${at}: one that cannot play is not ticked`);
            assert.strictEqual(card.pics, 1);
            assert.deepStrictEqual(card.places, ['OpenVibe.Live: carries itOpenVibe.Live shows it with a Rerun mark and the day it was recorded.', 'Twitch: does not carry itTwitch does not allow reruns that look live.']);
            assert.strictEqual(card.none, 0, `${at}: no card when the server says null`);
            assert.match(card.empty, /No recording yet\. Each time you go live/, `${at}: the empty state says what makes one`);
            assert.strictEqual(card.save, false, `${at}: nothing changed: no Save`);
            fit(await json(p, 'look()'), 'first look');

            // Tick two, put the second first, at these hours: Save sends them in that order.
            await p.evaluate(`document.querySelectorAll('#a .rs-ao-tick')[1].click(); document.querySelectorAll('#a .rs-ao-tick')[1].click()`);
            await p.evaluate(`document.querySelector('#a .rs-ao-rec:nth-child(2) .rs-ao-move').click()`);
            await p.evaluate(`[...document.querySelectorAll('#a .rs-ao-opt')].find((b) => b.textContent === 'At these hours').click()`);
            const picked = await json(p, `[...document.querySelectorAll('#a .rs-ao-rec.is-on b')].map((b) => b.textContent)`);
            assert.deepStrictEqual(picked.map((t) => t.slice(0, 3)), ['1. ', '2. '], `${at}: numbered in order`);
            assert.match(picked[0], /^1\. Rerun · recorded 20 December/, `${at}: moved up`);
            assert.strictEqual(await p.evaluate(`document.querySelectorAll('#a .rs-ao-day[aria-pressed=true]').length`), 7);
            fit(await json(p, 'look()'), 'hours open');
            await p.evaluate(`document.querySelector('#a .rs-ao-save .btn-primary').click()`);
            assert.ok(await p.evaluate(`until(() => toasts.includes('success: Saved.'), 3000)`), `${at}: saved`);
            const put = await p.evaluate(`calls.filter((c) => c.startsWith('PUT')).pop()`);
            const body = JSON.parse(put.slice(put.indexOf('{')));
            assert.deepStrictEqual([body.managed_stream_id, body.on, body.recordings, body.hours], [1, false, ['rec_1', 'rec_2'], [{ days: [1, 2, 3, 4, 5, 6, 7], from: '18:00', to: '23:00' }]]);
            assert.ok(body.time_zone, 'hours carry the browser\'s time zone');
            assert.strictEqual(await p.evaluate(`!!document.querySelector('#a .rs-ao-save')`), false, `${at}: saved: no Save`);

            // The switch saves at once; an error is said in the server's plain words and nothing is shown as on.
            await p.evaluate(`document.querySelector('#a [role=switch]').click()`);
            assert.ok(await p.evaluate(`until(() => document.querySelector('#a [role=switch]').getAttribute('aria-checked') === 'true', 3000)`), `${at}: switched on`);
            assert.strictEqual(await p.evaluate(`document.querySelector('#a .rs-ao-now').textContent`), 'Up next: the first one on one place.');
            await p.evaluate(`fail = 'Always on could not be reached right now. Nothing changed. Try again soon.'; document.querySelector('#a [role=switch]').click()`);
            assert.ok(await p.evaluate(`until(() => toasts.some((t) => t.startsWith('error: Always on could not be reached')), 3000)`), `${at}: the error in plain words`);
            assert.strictEqual(await p.evaluate(`document.querySelector('#a [role=switch]').getAttribute('aria-checked')`), 'true', `${at}: still on after the failed change`);
            fit(await json(p, 'look()'), 'switched on');

            // Unsaved edits and the switch: it sends the saved plan with only the switch turned, and the edits stay edits.
            await p.evaluate(`fail = null; document.querySelector('#a .rs-ao-rec:nth-child(2) .rs-ao-tick').click();
                for (let i = 0; i < 7; i++) document.querySelector('#a .rs-ao-day[aria-pressed=true]').click()`);
            const edits = `JSON.stringify([!!document.querySelector('#a .rs-ao-save'), document.querySelectorAll('#a .rs-ao-rec.is-on').length, document.querySelectorAll('#a .rs-ao-day[aria-pressed=true]').length])`;
            assert.strictEqual(await p.evaluate(edits), '[true,1,0]', `${at}: one recording unticked and no day: not saved yet`);
            const zoneSaved = await p.evaluate('view.time_zone');
            await p.evaluate(`document.querySelector('#a [role=switch]').click()`);
            assert.ok(await p.evaluate(`until(() => toasts.includes('success: Always on is off.'), 3000)`), `${at}: switched off`);
            const flip = await p.evaluate(`calls.filter((c) => c.startsWith('PUT')).pop()`);
            assert.deepStrictEqual(JSON.parse(flip.slice(flip.indexOf('{'))), { managed_stream_id: 1, on: false, recordings: ['rec_1', 'rec_2'], hours: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '18:00', to: '23:00' }], time_zone: zoneSaved },
                `${at}: the switch saved the saved plan, not the edits`);
            assert.strictEqual(await p.evaluate(`document.querySelector('#a [role=switch]').getAttribute('aria-checked')`), 'false');
            assert.strictEqual(await p.evaluate(edits), '[true,1,0]', `${at}: after the switch the edits are still there, with Save`);

            // The places reload mid-edit (broadcast-workspace asks show() again): the edits stay.
            await p.evaluate(`ovRestreamAlwaysOn.show(document.getElementById('list-a'), 1, {})`);
            assert.strictEqual(await p.evaluate(edits), '[true,1,0]', `${at}: a reload keeps the edits`);

            // A read that fails says why, with Try again; the last plan and the edits stay on a card already drawn.
            const away = 'Always on could not be reached right now. Nothing changed. Try again soon.';
            await p.evaluate(`readFail = { status: 502, message: ${JSON.stringify(away)}, data: { error: ${JSON.stringify(away)}, code: 'always_on.away' } };
                ovRestreamAlwaysOn.show(document.getElementById('list-a'), 1, {})`);
            assert.strictEqual(await p.evaluate(`document.querySelector('#a .rs-ao-trouble span').textContent`), away, `${at}: the reason a read failed`);
            assert.strictEqual(await p.evaluate(edits), '[true,1,0]', `${at}: a failed read keeps the plan and the edits`);
            fit(await json(p, 'look()'), 'a read failed');
            await p.evaluate(`ovRestreamAlwaysOn.show(document.getElementById('list-d'), 1, {})`);
            assert.deepStrictEqual(await json(p, `[document.querySelector('#d .rs-ao-trouble span') && document.querySelector('#d .rs-ao-trouble span').textContent, !!document.querySelector('#d [role=switch]')]`),
                [away, false], `${at}: no card yet: one that says why, no switch`);
            await p.evaluate(`readFail = { status: 502, message: 'Request failed', data: {} }; ovRestreamAlwaysOn.show(document.getElementById('list-e'), 1, {})`);
            assert.strictEqual(await p.evaluate(`document.querySelectorAll('#e .rs-ao').length`), 0, `${at}: a failure Always on did not answer, with nothing drawn: still nothing`);
            await p.evaluate(`readFail = null; document.querySelector('#d [data-k=retry]').click()`);
            assert.ok(await p.evaluate(`until(() => document.querySelector('#d [role=switch]'), 3000)`), `${at}: Try again draws the card`);
            await p.evaluate(`document.querySelector('#a [data-k=retry]').click()`);
            assert.ok(await p.evaluate(`until(() => !document.querySelector('#a .rs-ao-trouble'), 3000)`), `${at}: Try again clears the reason`);
            assert.strictEqual(await p.evaluate(edits), '[true,1,0]', `${at}: and the edits are still there`);
            await p.evaluate(`document.querySelector('#a [data-k=undo]').click()`);

            // Another slot while a change is on its way: its error is not said over the new slot's card.
            await p.evaluate(`holdNext = 'PUT'; fail = 'The old slot said no.'; document.querySelector('#a [role=switch]').click()`);
            await p.evaluate(`ovRestreamAlwaysOn.show(document.getElementById('list-a'), 2, {})`);
            await p.evaluate(`(async () => { release(); await lastPut.catch(() => {}); })()`);
            assert.deepStrictEqual(await json(p, `[toasts.filter((t) => t.includes('old slot')), document.querySelector('#a .rs-ao-now').textContent, document.querySelector('#a [role=switch]').disabled]`),
                [[], 'Choose a recording to play.', false], `${at}: the old slot's answer stays with the old slot`);
            // While another slot's card is still loading, the old card is gone: no click can send it to the new slot.
            const puts = await p.evaluate(`fail = null; calls.filter((c) => c.startsWith('PUT')).length`);
            await p.evaluate(`window.pending = (holdNext = 'GET', ovRestreamAlwaysOn.show(document.getElementById('list-a'), 1, {})); true`);
            const loading = await json(p, `(() => { const sw = document.querySelector('#a [role=switch]'); if (sw) sw.click(); return !!sw; })()`);
            await p.evaluate(`(async () => { release(); await pending; })()`);
            assert.strictEqual(loading, false, `${at}: no card while the new slot loads`);
            assert.strictEqual(await p.evaluate(`calls.filter((c) => c.startsWith('PUT')).length`), puts, `${at}: nothing sent while it loads`);
            assert.strictEqual(await p.evaluate(`document.querySelectorAll('#a .rs-ao-rec').length`), 3, `${at}: slot 1's card again`);
            await p.close();

            // A page in a time zone of its own: Los Angeles, or Berlin itself, against a plan saved with Berlin hours.
            const here = w === 390 && theme === 'dark' || w === 1280 && theme === 'dark' ? 'America/Los_Angeles' : 'Europe/Berlin';
            const q = await harness.openPage(browser, ctx, { width: w, height: 900 });
            await q.send('Emulation.setTimezoneOverride', { timezoneId: here });
            if (touch) await q.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await q.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            const berlin = [{ days: [1], from: '18:00', to: '19:00' }];
            await q.evaluate(`view = { ...view, on: true, recordings: ['rec_1', 'rec_2'], hours: ${JSON.stringify(berlin)}, time_zone: 'Europe/Berlin' }; ovRestreamAlwaysOn.show(document.getElementById('list-a'), 1, {})`);
            assert.strictEqual(await q.evaluate(`Intl.DateTimeFormat().resolvedOptions().timeZone`), here);
            assert.deepStrictEqual(await json(q, `[document.querySelector('#a .rs-ao-zone span').textContent, !!document.querySelector('#a [data-k=zone]')]`),
                ['Times are in Europe/Berlin.', here !== 'Europe/Berlin'], `${at} ${here}: the hours say their zone; another one is offered only when it differs`);
            fit(await json(q, 'look()'), 'the zone');

            // reorder-away: putting recordings in another order keeps the Berlin hours and their zone.
            await q.evaluate(`document.querySelector('#a [data-k="down-rec_1"]').click(); document.querySelector('#a [data-k=save]').click()`);
            assert.ok(await q.evaluate(`until(() => toasts.includes('success: Saved.'), 3000)`), `${at} ${here}: reorder saved`);
            const order = await q.evaluate(`calls.filter((c) => c.startsWith('PUT')).pop()`);
            assert.deepStrictEqual(JSON.parse(order.slice(order.indexOf('{'))), { managed_stream_id: 1, on: true, recordings: ['rec_2', 'rec_1'], hours: berlin, time_zone: 'Europe/Berlin' },
                `${at} ${here}: a reorder keeps the hours and their zone`);
            assert.strictEqual(await q.evaluate(`!!document.querySelector('#a .rs-ao-save')`), false, `${at}: no edit after Save: clean`);

            // edit-during-save: Tuesday ticked while the removal of rec_1 is on its way stays ticked, with Save.
            await q.evaluate(`holdNext = 'PUT'; document.querySelector('#a [data-k="tick-rec_1"]').click(); document.querySelector('#a [data-k=save]').click();
                document.querySelector('#a [data-k="day-0-1"]').click(); true`);
            await q.evaluate(`(async () => { release(); await lastPut; })()`);
            assert.ok(await q.evaluate(`until(() => toasts.filter((t) => t === 'success: Saved.').length === 2, 3000)`), `${at}: the removal saved`);
            assert.deepStrictEqual(await json(q, `[view.recordings, view.hours[0].days, document.querySelector('#a [data-k="day-0-1"]').getAttribute('aria-pressed'), !!document.querySelector('#a [data-k=save]'), document.querySelectorAll('#a .rs-ao-rec.is-on').length]`),
                [['rec_2'], [1], 'true', true, 1], `${at}: the newer edit stays, with Save`);
            await q.evaluate(`document.querySelector('#a [data-k=undo]').click()`);

            // A refusal before anything is written: said, nothing read again, the switch as it was.
            const gets = () => q.evaluate(`calls.filter((c) => c.startsWith('GET')).length`);
            let before = await gets();
            await q.evaluate(`refuse = { status: 400, message: 'Check the hours.', data: { error: 'Check the hours.', code: 'always_on.invalid' } }; document.querySelector('#a [role=switch]').click()`);
            assert.ok(await q.evaluate(`until(() => toasts.includes('error: Check the hours.'), 3000)`), `${at}: the refusal in its words`);
            assert.deepStrictEqual([await gets() - before, await q.evaluate(`document.querySelector('#a [role=switch]').getAttribute('aria-checked')`)], [0, 'true'], `${at}: refused: not read again, still on`);

            // lost-reply: the switch turned off is written but the reply is lost: the plan is read again and the switch
            // shows what is stored, not the old state.
            before = await gets();
            await q.evaluate(`refuse = null; lose = true; document.querySelector('#a [role=switch]').click()`);
            assert.ok(await q.evaluate(`until(() => document.querySelector('#a [role=switch]').getAttribute('aria-checked') === 'false' && !document.querySelector('#a [role=switch]').disabled, 3000)`),
                `${at}: a lost reply is read again: the switch shows it is off, as stored`);
            assert.strictEqual(await gets() - before, 1, `${at}: one read after the lost reply`);
            assert.strictEqual(await q.evaluate(`document.querySelector('#a .rs-ao-now').textContent`), 'Always on is off.');
            await q.close();
            await ctx.dispose();
        }
        console.log('restream-always-on-chrome: switch, sentence, now, recordings (picture, title or day, length, why not) to tick and order, hours on days, places with reasons, empty state; saves in order; the switch saves only the switch and edits stay through it and a reload; a failed read says why with Try again; each slot keeps its own answers; errors in plain words; a reorder keeps the zone of the hours; an edit during Save stays; a lost reply is read again, a refusal is not; 390/1280 dark/light inside the screen, own controls, 44 px on touch');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        sink.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
