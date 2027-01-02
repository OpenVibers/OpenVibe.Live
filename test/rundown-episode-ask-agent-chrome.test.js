'use strict';
// A written, public Rundown episode has one shared Ask your agent chip in its action row (plan 122).
// The actual page renderer, lazy feature scripts and styles, on a loopback fixture with no agent/runtime/network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('required Chrome missing');
    console.log('rundown-episode-ask-agent-chrome: skipped (no Chrome)');
    process.exit(0);
}
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const app = pub('js/app.js');
const helpers = ['esc', 'videoHref'].map(name => {
    const fn = app.match(new RegExp('^function ' + name + '\\([\\s\\S]*?\\n\\}', 'm'));
    assert.ok(fn, 'app.js has ' + name + '()');
    return fn[0];
}).join('\n');
const feature = JSON.parse(pub('features.json')).features.rundown;
const TITLE = 'A night of "sample" <b>words</b> & stories';
const OTHER = 'The next episode';
const fixture = (id, title, audience = 'public', vod = null) => ({
    mine: false,
    stream: { id, title: 'A sample stream', started_at: '2026-12-30 12:00:00', is_live: false, user: { username: 'sample', display_name: 'Sample' } },
    episode: { stream_id: id, title, audience, counted: false, view_ref: null, vod_id: vod, chapters: [], reactions: {}, minutes: 30 },
    segments: [], more: [],
});
const data = {
    41: fixture(41, TITLE, 'public', 51),
    42: fixture(42, OTHER),
    43: fixture(43, 'Not a public episode', 'private'),
    44: fixture(44, 'Audience unknown', null),
    45: { ...fixture(45, 'Not yet written'), episode: null },
};
function html(theme, id) {
    const t = BUILTIN_THEMES.find(x => x.id === theme);
    const style = Object.entries(t.variables).map(([k, v]) => k + ':' + v).join(';');
    return `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${t.mode}" data-ov-motion="off"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>The Rundown</title><link rel="icon" href="data:,">
<link rel="stylesheet" href="/css/style.css">
${feature.css.map(c => `<link rel="stylesheet" href="${c}">`).join('')}
<style>:root{${style}}</style><script>
${helpers}
const currentUser = null;
function handleLinkClick() { return false; }
const fixtures = ${JSON.stringify(data)};
window.api = async p => { const m = /^\\/rundown\\/e\\/(\\d+)$/.exec(p); if (m && fixtures[m[1]]) return fixtures[m[1]]; throw new Error('unexpected fixture read'); };
</script></head><body><section id="page-rundown" class="page active">${pub('fragments/rundown.html')}</section>
${feature.js.map(j => `<script src="${j}"></script>`).join('')}
<script>loadRundownPage(['rundown','e',${JSON.stringify(String(id))}]).then(() => document.body.dataset.drawn = '1');</script>
</body></html>`;
}
const files = new Set(['/css/style.css', ...feature.css, ...feature.js]);
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'");
    if (files.has(url.pathname)) {
        const file = url.pathname;
        res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript');
        if (file.startsWith('/shared/')) {
            const name = path.basename(file);
            if (!shared.isBrowserFile(name)) { res.statusCode = 404; return res.end(); }
            return res.end(fs.readFileSync(shared.path(name)));
        }
        return res.end(pub(file.slice(1)));
    }
    const m = /^\/rundown\/e\/(\d+)$/.exec(url.pathname);
    if (m && data[m[1]]) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(html(url.searchParams.get('theme') === 'cloud' ? 'cloud' : 'vibe', m[1]));
    }
    res.statusCode = 404; res.end();
});
function snapshot() {
    const root = document.querySelector('#rundown-root');
    const all = [...root.querySelectorAll('[data-ov-ask]')], b = all[0];
    const rect = b && b.getBoundingClientRect();
    return { n: all.length, title: root.querySelector('.rd-h1')?.textContent, markup: root.querySelectorAll('.rd-h1 b').length,
        ask: b && b.getAttribute('data-ov-ask'), label: b && b.textContent.trim(), type: b && b.type,
        kit: !!b?.classList.contains('ovk-ask'), inRow: !!b?.closest('.rd-page .rd-actions'),
        watch: root.querySelectorAll('.rd-page .rd-actions a.rd-watch').length,
        width: rect?.width, height: rect?.height, left: rect?.left, right: rect?.right,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        hit: rect && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest('[data-ov-ask]') === b };
}
(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-rd-ask-'));
    const browser = await h.launch({ tmpDir, args: localChromeArgs });
    try {
        for (const width of [390, 1280]) for (const theme of ['vibe', 'cloud']) {
            const label = width + ' ' + theme;
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            if (width === 390) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(base + '/rundown/e/41?theme=' + theme, { maxMs: 8000 });
            await h.eventually(async () => assert.ok(await p.evaluate("document.body.dataset.drawn === '1' && !!document.querySelector('.rd-ep-head')")));
            const measure = () => p.evaluate('(' + snapshot.toString() + ')()');
            const check = async (id, title, watch) => {
                const s = await measure();
                assert.equal(s.n, 1, label + ': one episode chip');
                assert.equal(s.title, title, label + ': the episode title');
                assert.equal(s.markup, 0, label + ': title stays text');
                assert.equal(s.label, 'Ask your agent');
                assert.equal(s.type, 'button');
                assert.ok(s.kit && s.inRow, label + ': shared kit beside episode actions');
                assert.equal(s.ask.trim(), 'About the Rundown episode “' + title + '” on OpenVibe.Live (' + base + '/rundown/e/' + id + '):');
                assert.equal(s.watch, watch, label + ': original Watch link preserved');
                assert.ok(s.width >= 44 && s.height >= 44 && s.left >= 0 && s.right <= width && !s.overflow && s.hit, label + ': usable in view ' + JSON.stringify(s));
                return s;
            };
            const first = await check(41, TITLE, 1);
            // Keyboard navigation from the existing Watch link reaches the chip; do not activate it.
            await p.evaluate("document.querySelector('.rd-page .rd-actions a.rd-watch').focus()");
            for (const type of ['keyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            assert.ok(await p.evaluate("document.activeElement.matches('.rd-page .rd-actions .ovk-ask')"), label + ': Tab reaches the chip');
            await p.evaluate("loadRundownPage(['rundown','e','41'])");
            await check(41, TITLE, 1); // same page redraw: still exactly one
            await p.evaluate("loadRundownPage(['rundown','e','42'])");
            await check(42, OTHER, 0); // no recording: still one, with the new canonical link
            for (const id of [43, 44, 45]) {
                await p.evaluate("loadRundownPage(['rundown','e','" + id + "'])");
                assert.equal((await measure()).n, 0, label + ': nonpublic, unknown or no written episode has no chip');
            }
            console.log(label + ': one chip, ' + first.width + ' × ' + first.height + ', Tab and redraw controls pass');
            await p.close();
        }
        console.log('rundown-episode-ask-agent-chrome: 4/4 layout and metadata cells pass');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exit(1); });
