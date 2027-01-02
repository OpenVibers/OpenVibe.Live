'use strict';
// The Captions switch in an encoder slot's card on the Go live page (public/js/broadcast-workspace.js _glCaptionsHTML,
// _glCaptionsToggle), drawn in Chrome with the page's own stylesheets: at 390 and 1280 px, light and dark, it reads
// "Captions" and its one line, is a named switch, off to begin with, its whole row a target of at least 44 px, with no
// sideways scroll. A tap saves it through the slot's PUT at once; a save that fails puts the switch back. Not offered,
// it is not drawn. OV_SHOTS=<dir> keeps the pictures. No request leaves this machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('encoder-captions-chrome: skipped (no Chrome)'); process.exit(0); }
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const { BUILTIN_THEMES } = require(path.join(shared, 'builtin-themes.js'));
const { gotoReady } = require('./helpers/chrome-ready');

const root = path.join(__dirname, '..', 'public');
const src = fs.readFileSync(path.join(root, 'js/broadcast-workspace.js'), 'utf8');
const from = src.indexOf('function _glCaptionsHTML(');
const to = src.indexOf('function _glAppPickHTML(');
assert.ok(from > 0 && to > from, 'the switch code is where this test looks for it');
const code = src.slice(from, to);
const LINE = 'Your words are transcribed on OpenVibe servers and shown to viewers 5 to 15 seconds later.';

(async () => {
    const puts = [];
    let refuse = false;
    const page = (offered) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/broadcast.css"></head>
<body><main style="padding:12px"><section class="gl-card" id="card"></section></main><script>
window.toasts = [];
function toast(m, kind) { window.toasts.push([m, kind]); }
async function api(url, opts = {}) {
    const r = await fetch('/api' + url, { method: opts.method || 'GET', headers: { 'content-type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, message: data.error || 'Request failed' };
    return data;
}
const _wsState = { captionsOffered: ${offered}, selectedMs: { id: 41, encoder_captions: false }, managedStreams: [] };
${code}
document.getElementById('card').innerHTML = '<div class="gl-wait"><div><b>Waiting for your streaming app</b></div></div>' + _glCaptionsHTML(_wsState.selectedMs);
</script></body></html>`;
    const files = { '/style.css': path.join(root, 'css/style.css'), '/kit.css': path.join(shared, 'kit.css'), '/broadcast.css': path.join(root, 'css/features/broadcast.css') };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://localhost');
        if (files[url.pathname]) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(files[url.pathname])); }
        if (req.method === 'PUT' && url.pathname === '/api/streams/managed/41') {
            let body = '';
            req.on('data', (d) => { body += d; });
            req.on('end', () => {
                const b = JSON.parse(body);
                puts.push(b);
                if (refuse) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"Could not save"}'); }
                res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ managed_stream: { id: 41, encoder_captions: !!b.encoder_captions } }));
            });
            return;
        }
        const theme = BUILTIN_THEMES.find((t) => t.id === url.searchParams.get('ov-try'));
        if (url.pathname !== '/golive' || !theme) { res.writeHead(404); return res.end(); }
        const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(page(url.searchParams.get('offered') !== '0')
            .replace('<html>', `<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">`).replace('</head>', `<style>:root{${vars}}</style></head>`));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    const shots = process.env.OV_SHOTS || null;
    const themes = ['paper', 'vibe'].map((id) => BUILTIN_THEMES.find((t) => t.id === id));
    assert.ok(themes.every(Boolean) && new Set(themes.map((t) => t.mode)).size === 2, 'a light and a dark theme');

    async function visit(query, width, theme, look) {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width, height: 900 });
        try {
            if (width < 500) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
            await gotoReady(p, `${origin}/golive?ov-try=${theme}${query}`, { timeout: 45000 });
            return await look(p);
        } finally { await p.close(); await ctx.dispose(); }
    }
    const until = (p, js, what) => h.eventually(async () => assert.ok(await p.evaluate(js), what), { timeout: 10000 });
    const tap = async (p) => {
        const r = await p.evaluate('(() => { const b = document.querySelector(".gl-captions b").getBoundingClientRect(); return [b.left + 4, b.top + b.height / 2]; })()');
        for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', clickCount: 1 });
    };

    try {
        for (const width of [390, 1280]) {
            for (const theme of themes) {
                puts.length = 0; refuse = false;
                await visit('', width, theme.id, async (p) => {
                    const row = await p.evaluate(`(() => { const r = document.querySelector('.gl-captions').getBoundingClientRect(); const i = document.getElementById('gl-encoder-captions');
                        return { h: r.height, left: r.left, right: r.right, words: document.querySelector('.gl-captions').innerText, role: i.getAttribute('role'), on: i.checked,
                            sideways: document.documentElement.scrollWidth > innerWidth, fg: getComputedStyle(document.querySelector('.gl-captions b')).color, bg: getComputedStyle(document.querySelector('.gl-captions')).backgroundColor }; })()`);
                    assert.ok(row.h >= 44, `${width} ${theme.id}: the row is a 44 px target (${row.h})`);
                    assert.ok(row.left >= 0 && row.right <= width, `${width} ${theme.id}: inside the screen`);
                    assert.equal(row.sideways, false, `${width} ${theme.id}: no sideways scroll`);
                    assert.ok(row.words.includes('Captions') && row.words.includes(LINE), `${width} ${theme.id}: the switch and its one line`);
                    assert.equal(row.role, 'switch');
                    assert.equal(row.on, false, 'off to begin with');
                    assert.notEqual(row.fg, row.bg, 'words and row are told apart');
                    if (shots) fs.writeFileSync(path.join(shots, `encoder-captions-${width}-${theme.id}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

                    // A tap on the row turns it on and saves it through the slot's PUT, at once.
                    await tap(p);
                    await until(p, 'window.toasts.length === 1 && !document.getElementById("gl-encoder-captions").disabled', 'saved');
                    assert.deepEqual(puts, [{ encoder_captions: true }]);
                    assert.equal(await p.evaluate('document.getElementById("gl-encoder-captions").checked'), true);
                    assert.equal(await p.evaluate('_wsState.selectedMs.encoder_captions'), true);

                    // A save that fails puts the switch back.
                    refuse = true;
                    await tap(p);
                    await until(p, 'window.toasts.length === 2 && !document.getElementById("gl-encoder-captions").disabled', 'answered');
                    assert.equal(await p.evaluate('document.getElementById("gl-encoder-captions").checked'), true, 'still on: the save failed');
                    assert.deepEqual(await p.evaluate('window.toasts[1]'), ['Could not save', 'error']);
                });
            }
        }
        // Not offered (no LIVE_CAPTIONS or no live transcript): nothing drawn.
        await visit('&offered=0', 390, 'paper', async (p) => {
            assert.equal(await p.evaluate('document.querySelector(".gl-captions")'), null, 'no switch when not offered');
        });
    } finally {
        await browser.close();
        server.close();
    }
    console.log('encoder-captions-chrome: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
