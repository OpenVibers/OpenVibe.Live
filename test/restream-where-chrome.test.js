'use strict';
// "Where it runs" in the Restream tab (public/js/restream-where.js) in real Chrome, at 390 (touch) and 1280, dark and light:
// nothing is drawn when the server says the choice does not apply; the row is two choices over the places; My machine with
// no machine opens one sheet with the command and the download, and the machine shows up there by itself, then one press
// uses it; with a machine the row names it; at 10 places on OpenVibe's server one line says the own machine has no such
// number, with the button. Inside the screen, no sideways scroll, 44 px targets on touch. The sheet's one command is a
// pairing code made then with --restream, says until when it is valid and brings a new one by itself when it ran out
// (Copy copies the new one); with no code, today's command with --restream. Under My machine: the switch "If it goes
// away, OpenVibe's server takes over" by keyboard, the upload-test line, and how many places our server took over.
// A Link machine that is paired but not sending yet is listed with the one thing to do, in the sheet and under My
// machine; each place our server took over says so on its own row, again after the list redraws, and a takeover during
// the stream shows by itself (the row is asked again under My machine).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('restream-where-chrome: skipped (no Chrome)'); process.exit(0); }
const { GET_LINK, FALLBACK_COMMAND } = require('../server/openre/where');

const ROOT = path.join(__dirname, '..');
const CARDS = [7, 8].map((id) => `<div class="bc-ws-restream-card" data-restreamid="${id}"><div class="bc-ws-restream-card-hd">Place ${id}</div><div class="bc-ws-restream-card-info">rtmp://x</div></div>`).join('');
const PAIRED = 'Attic box is paired but not sending yet. Turn on Send my streams in Link on this machine, or run openvibe-link restream on';
const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${theme}" class="${theme === 'light' ? 'theme-light' : ''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/broadcast.css"><title>Where</title>${theme === 'light' ? '<style>:root{--bg-primary:#f6f7fb;--bg-card:#fff;--text-primary:#14161c;--text-secondary:#4a5060;--text-muted:#5f6675;color-scheme:light}body{background:#f6f7fb!important;color:#14161c}</style>' : ''}</head><body style="padding:16px">
<div style="max-width:640px"><div id="a"><p class="bc-ws-restream-places">You have 10 places.</p><div id="list-a">${CARDS}</div></div><div id="b"><div id="list-b"></div></div></div>
<script>
window.calls = [];
window.state = { available: true, where: 'server', machines: [], get_link: ${JSON.stringify(GET_LINK)} };
window.api = async (p, o) => {
    calls.push(((o && o.method) || 'GET') + ' ' + p + (o && o.body ? ' ' + JSON.stringify(o.body) : ''));
    if (p.includes('managed_stream_id=2')) return { available: false };
    if (p === '/restream/where/pairing') {
        if (!window.pairFresh) return { command: ${JSON.stringify(FALLBACK_COMMAND)}, expires_at: null, fresh: false };
        pairs += 1;
        return { command: 'curl -fsSL https://openvibe.link/install | sh -s -- --pairing pair_' + pairs + ' --code CODE' + pairs + ' --restream', expires_at: new Date(Date.now() + pairMs).toISOString(), fresh: true };
    }
    if (p === '/restream/where/fallback') { state.own_fallback = o.body.on; return JSON.parse(JSON.stringify(state)); }
    if (o && o.method === 'PUT') { state.where = o.body.where; }
    const snap = JSON.parse(JSON.stringify(state));
    if (window.slowGet && !(o && o.method)) await new Promise((r) => setTimeout(r, slowGet));
    return snap;
};
window.pairs = 0; window.pairMs = 600; window.pairFresh = true;
window._wsCopyText = (t) => { window.copied = t; };
window.toast = () => {};
</script>
<script src="/js/restream-where.js"></script></body></html>`;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await Promise.all([listen(server), listen(sink)]);
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await harness.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    const measure = (p, sel) => p.evaluate(`JSON.stringify((() => {
        const els = [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.getClientRects().length);
        const r = els.map((e) => e.getBoundingClientRect());
        return { n: els.length, sw: document.documentElement.scrollWidth, out: r.filter((x) => x.right > innerWidth + 0.5 || x.left < -0.5).length,
            minH: Math.min(...r.map((x) => x.height)), coarse: matchMedia('(pointer: coarse)').matches };
    })())`).then(JSON.parse);
    try {
        for (const [w, theme, touch] of [[390, 'dark', true], [390, 'light', true], [1280, 'dark', false], [1280, 'light', false]]) {
            const ctx = await browser.newContext();
            const p = await harness.openPage(browser, ctx, { width: w, height: 900 });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            const at = `${w}/${theme}`;
            // Slot 2: the choice does not apply, nothing is drawn. Slot 1: 10 of 10 places on OpenVibe's server.
            await p.evaluate(`Promise.all([ovRestreamWhere.show(document.getElementById('list-b'), 2, {}), ovRestreamWhere.show(document.getElementById('list-a'), 1, { count: 10, limit: 10 })])`);
            const row = JSON.parse(await p.evaluate(`JSON.stringify({ b: document.querySelectorAll('#b .rs-where').length,
                first: document.querySelector('#a').firstElementChild.className, opts: [...document.querySelectorAll('#a .rs-where-opt')].map((b) => b.textContent + ':' + b.getAttribute('aria-pressed')),
                more: (document.querySelector('#a .rs-where-more') || {}).textContent || '' })`));
            assert.strictEqual(row.b, 0, `${at}: nothing drawn where it does not apply`);
            assert.strictEqual(row.first, 'rs-where', `${at}: the row is above the places`);
            assert.deepStrictEqual(row.opts, ['OpenVibe\'s server:true', 'My machine:false']);
            assert.ok(/takes 10 places\. Your own machine has no such number\.Use my machine$/.test(row.more), `${at}: the 10-place line (${row.more})`);
            let m = await measure(p, '#a .rs-where-opt, #a .rs-where .btn');
            assert.ok(m.sw <= w && m.out === 0, `${at}: inside the screen (${m.sw})`);
            assert.ok(m.minH >= (m.coarse ? 44 : 30) - 0.5, `${at}: targets ${m.minH}px (coarse=${m.coarse})`);

            // My machine, none yet: the sheet, with the one command (a code made now, and --restream) and the download.
            await p.evaluate(`ovRestreamWhere.opts.renewMinMs = 100; pairs = 0; pairMs = 600; copied = null; state.paired = [{ name: 'Attic box' }]`);
            await p.evaluate(`document.querySelector('#a .rs-where-more .btn').click()`);
            await sleep(50);
            const sheetNow = `JSON.stringify((() => { const d = document.querySelector('dialog.rs-where-sheet');
                return { open: !!(d && d.open), code: d.querySelector('code').textContent, href: d.querySelector('a').href, wait: d.querySelector('.rs-where-wait').textContent,
                    valid: d.querySelector('.rs-where-valid').textContent }; })())`;
            const sheet = JSON.parse(await p.evaluate(sheetNow));
            assert.ok(/^Valid until \d{1,2}:\d{2}( ?[AP]M)?\. A new one comes by itself after that\.$/.test(sheet.valid), `${at}: until when (${sheet.valid})`);
            assert.deepStrictEqual({ ...sheet, valid: '' }, { open: true, code: 'curl -fsSL https://openvibe.link/install | sh -s -- --pairing pair_1 --code CODE1 --restream',
                href: GET_LINK.download, wait: PAIRED, valid: '' }, `${at}: the sheet, with the machine that is paired but not sending`);
            assert.ok((await p.evaluate('JSON.stringify(calls)')).includes('GET /restream/where?managed_stream_id=1&sheet=1'), `${at}: the sheet asks for the paired machines`);
            // It ran out: a new one by itself, and Copy copies that one. Then it stays.
            let code = '';
            for (let i = 0; i < 20 && !/CODE2/.test(code); i++) { await sleep(100); code = JSON.parse(await p.evaluate(sheetNow)).code; }
            assert.ok(/--code CODE2 --restream$/.test(code), `${at}: a new code when it ran out (${code})`);
            await p.evaluate(`pairMs = 3600000`);
            await sleep(700);
            await p.evaluate(`[...document.querySelectorAll('dialog.rs-where-sheet .btn')].find((b) => b.textContent === 'Copy').click()`);
            const copied = await p.evaluate('copied');
            assert.ok(/--code CODE\d+ --restream$/.test(copied) && !/CODE1 /.test(copied + ' '), `${at}: Copy copies the new one (${copied})`);
            m = await measure(p, 'dialog.rs-where-sheet, dialog.rs-where-sheet .btn, dialog.rs-where-sheet a, dialog.rs-where-sheet .rs-where-paired li');
            assert.ok(m.sw <= w && m.out === 0, `${at}: the sheet is inside the screen`);
            assert.ok(m.minH >= (m.coarse ? 44 : 16) - 0.5, `${at}: sheet targets ${m.minH}px`);
            assert.ok(!(await p.evaluate('JSON.stringify(calls)')).includes('PUT'), `${at}: nothing written without a machine`);

            // The machine comes: the sheet shows it by itself (its next look, 5 s), and Use it moves the restreams there.
            await p.evaluate(`state.machines = [{ id: 'wrk_pc', name: 'Studio PC', carries: 0 }]; state.own_fallback = true; state.taken_over = 0; state.paired = []`);
            let here = '';
            for (let i = 0; i < 30 && !/is here/.test(here); i++) { await sleep(250); here = await p.evaluate(`(document.querySelector('.rs-where-wait') || {}).textContent || ''`); }
            assert.ok(/^Studio PC is here\.Use it$/.test(here), `${at}: the machine shows up by itself (${here})`);
            await p.evaluate(`document.querySelector('.rs-where-wait .btn').click()`);
            await sleep(50);
            const after = JSON.parse(await p.evaluate(`JSON.stringify({ sheet: document.querySelectorAll('dialog').length, calls,
                opts: [...document.querySelectorAll('#a .rs-where-opt')].map((b) => b.getAttribute('aria-pressed')), note: document.querySelector('#a .rs-where-note').textContent })`));
            assert.strictEqual(after.sheet, 0, `${at}: the sheet closes`);
            assert.ok(after.calls.includes('PUT /restream/where {"managed_stream_id":1,"where":"own"}'), `${at}: written once`);
            assert.deepStrictEqual(after.opts, ['false', 'true']);
            assert.strictEqual(after.note, 'Studio PC: 0 places now', `${at}: the machine named`);
            const under = JSON.parse(await p.evaluate(`JSON.stringify({ notes: [...document.querySelectorAll('#a .rs-where-note')].map((n) => n.textContent),
                sw: (document.querySelector('#a .rs-where-fallback') || {}).textContent, on: (document.querySelector('#a .rs-where-switch') || {}).checked,
                role: (document.querySelector('#a .rs-where-switch') || { getAttribute: () => null }).getAttribute('role') })`));
            assert.deepStrictEqual(under, { notes: ['Studio PC: 0 places now', 'How many places it can carry: run the upload test in Link\'s panel on that machine.'],
                sw: 'If it goes away, OpenVibe\'s server takes over (your first 10 places)', on: true, role: 'switch' }, `${at}: under My machine`);
            m = await measure(p, '#a .rs-where-fallback');
            assert.ok(m.n === 1 && m.sw <= w && m.out === 0 && m.minH >= (m.coarse ? 44 : 18) - 0.5, `${at}: the switch inside the screen, ${m.minH}px`);
            // By keyboard: focus it, Space turns it off, written once.
            await p.evaluate(`document.querySelector('#a .rs-where-switch').focus()`);
            await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
            await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
            await sleep(50);
            const off = JSON.parse(await p.evaluate(`JSON.stringify({ on: document.querySelector('#a .rs-where-switch').checked, state: state.own_fallback,
                puts: calls.filter((c) => c.startsWith('PUT /restream/where/fallback')) })`));
            assert.deepStrictEqual(off, { on: false, state: false, puts: ['PUT /restream/where/fallback {"managed_stream_id":1,"on":false}'] }, `${at}: Space turns it off`);
            // The machine is away and our server took two places; with an upload test, how many it can carry.
            await p.evaluate(`state.machines = []; state.taken_over = 2; state.own_fallback = true`);
            await p.evaluate(`ovRestreamWhere.show(document.getElementById('list-a'), 1, {})`);
            assert.strictEqual(await p.evaluate(`document.querySelector('#a .rs-where-note').textContent`), 'Your machine is away. OpenVibe\'s server took over 2 places.', `${at}: took over`);
            // Each place our server took says so on its own row; a second machine paired but not sending is listed.
            await p.evaluate(`state.took_over_places = [7]; state.paired = [{ name: 'Attic box' }]`);
            await p.evaluate(`ovRestreamWhere.show(document.getElementById('list-a'), 1, {})`);
            const took = `JSON.stringify([...document.querySelectorAll('#list-a .bc-ws-restream-card')].map((c) => c.dataset.restreamid + ':' + [...c.querySelectorAll('.rs-where-took')].map((n) => n.textContent).join('|')))`;
            assert.deepStrictEqual(JSON.parse(await p.evaluate(took)), ['7:OpenVibe\'s server took over', '8:'], `${at}: the place our server took`);
            assert.strictEqual(await p.evaluate(`(document.querySelector('#a .rs-where-paired') || {}).textContent`), PAIRED, `${at}: paired, not sending, under My machine`);
            m = await measure(p, '#a .rs-where-paired li, #list-a .rs-where-took');
            assert.ok(m.n === 2 && m.sw <= w && m.out === 0, `${at}: the paired line and the label inside the screen`);
            // The list redraws (a place edited): the label stays. Asked again by itself: a new takeover shows, one label each.
            await p.evaluate(`document.getElementById('list-a').innerHTML = ${JSON.stringify(CARDS)}; ovRestreamWhere.mark(document.getElementById('list-a'))`);
            assert.deepStrictEqual(JSON.parse(await p.evaluate(took)), ['7:OpenVibe\'s server took over', '8:'], `${at}: kept when the list redraws`);
            await p.evaluate(`ovRestreamWhere.opts.refreshMs = 100; state.took_over_places = [7, 8]; ovRestreamWhere.show(document.getElementById('list-a'), 1, {})`);
            let both = [];
            for (let i = 0; i < 30 && !(both[1] || '').endsWith('took over'); i++) { await sleep(100); both = JSON.parse(await p.evaluate(took)); }
            assert.deepStrictEqual(both, ['7:OpenVibe\'s server took over', '8:OpenVibe\'s server took over'], `${at}: a takeover during the stream shows by itself`);
            await p.evaluate(`ovRestreamWhere.opts.refreshMs = 30000; state.took_over_places = []; state.paired = []`);
            await p.evaluate(`state.machines = [{ id: 'wrk_pc', name: 'Studio PC', carries: 1, fits: 4 }]; state.taken_over = 0`);
            await p.evaluate(`ovRestreamWhere.show(document.getElementById('list-a'), 1, {})`);
            assert.deepStrictEqual(JSON.parse(await p.evaluate(`JSON.stringify([...document.querySelectorAll('#a .rs-where-note')].map((n) => n.textContent))`)),
                ['Studio PC: 1 place now, about 4 places by its upload test'], `${at}: the upload test's number`);

            // Back to OpenVibe's server in one press (a machine is there, so no sheet), while an older read (the look every
            // 30 s) is still on its way: that read, which says My machine, draws nothing.
            await p.evaluate(`slowGet = 300; ovRestreamWhere.show(document.getElementById('list-a'), 1, {}); slowGet = 0`);
            await p.evaluate(`document.querySelector('#a .rs-where-opt').click()`);
            await sleep(450);
            assert.strictEqual(await p.evaluate(`document.querySelector('#a .rs-where-opt').getAttribute('aria-pressed')`), 'true', `${at}: back on the server`);
            assert.strictEqual(await p.evaluate(`document.querySelectorAll('#a .rs-where-fallback').length`), 0, `${at}: the switch is only under My machine`);
            await p.evaluate(`state.took_over_places = [7]; ovRestreamWhere.show(document.getElementById('list-a'), 1, {})`);
            assert.strictEqual(await p.evaluate(`document.querySelectorAll('#list-a .rs-where-took').length`), 0, `${at}: no label on OpenVibe's server`);
            await p.evaluate(`state.took_over_places = []`);

            // No code could be made: today's command with --restream, and a way to try again.
            await p.evaluate(`state.machines = []; pairFresh = false`);
            await p.evaluate(`ovRestreamWhere.show(document.getElementById('list-a'), 1, {})`);
            await p.evaluate(`document.querySelectorAll('#a .rs-where-opt')[1].click()`);
            await sleep(50);
            const none = JSON.parse(await p.evaluate(sheetNow));
            assert.strictEqual(none.code, FALLBACK_COMMAND, `${at}: today's command with --restream`);
            assert.strictEqual(none.valid, 'No code just now: after this command, add the machine in Link. Try for a code', `${at}: no code (${none.valid})`);
            await p.evaluate(`pairFresh = true; [...document.querySelectorAll('dialog.rs-where-sheet .btn')].find((b) => b.textContent === 'Try for a code').click()`);
            await sleep(50);
            assert.ok(/--restream$/.test(JSON.parse(await p.evaluate(sheetNow)).code) && /CODE/.test(JSON.parse(await p.evaluate(sheetNow)).code), `${at}: a code on trying again`);
            await p.evaluate(`pairMs = 3600000; document.querySelector('dialog.rs-where-sheet').close()`);
            await p.close();
            await ctx.dispose();
        }
        console.log('restream-where-chrome: sheet with a code made now and --restream, valid until, a new one when it ran out, Copy, no-code fallback; own_fallback switch by keyboard, upload-test line, took-over line');
        console.log('restream-where-chrome: paired but not sending listed in the sheet and under My machine; "OpenVibe\'s server took over" on its row, kept on a redraw, shown by itself during the stream');
        console.log('restream-where-chrome: row above the places, 10-place line, sheet with command and download, machine shows up by itself, one press each way; 390/1280 dark/light inside the screen, 44 px on touch');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        sink.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
