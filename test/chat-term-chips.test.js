'use strict';
// Live chat term chips (plan-link-graph-1218 piece 5): OpenVibe site names and features in live chat render as light
// chips, client-side, from Network's term registry; page-kind and unsafe terms are ignored, existing links and code
// stay untouched, user text never becomes markup, and the persisted "Site and feature chips" setting turns links into
// plain text without hiding the words. Runs in real Chrome at desktop and phone widths.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const root = path.join(__dirname, '..');
const chatJs = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');
const coreJs = fs.readFileSync(path.join(root, 'public/js/chat-core.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/chat-shared.css'), 'utf8');
const termJs = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared')), 'ov-terms.js'), 'utf8');
const start = chatJs.indexOf('/* ── Term chips');
const end = chatJs.indexOf('/* ── end term chips ── */', start);
assert.ok(start >= 0 && end > start, 'the term-chip block exists in chat.js');
const slice = chatJs.slice(start, end + '/* ── end term chips ── */'.length);

// Settings default on, the panel exposes it, and the chip style is scoped to enabled links.
assert.ok(/chatTermChips: true/.test(coreJs), 'Site and feature chips default on');
assert.ok(/data-setting="chatTermChips"/.test(chatJs) && /Site and feature chips/.test(chatJs), 'the settings panel has Site and feature chips');
assert.ok(/_chatSyncTermChips\(document\)/.test(chatJs), 'applying settings syncs chip links');
assert.ok(/_chatLinkTerms\(el\)/.test(chatJs), 'every rendered message runs the chip linker');
assert.ok(/\.chat-text a\.ov-term\[href\][\s\S]*border-radius: 5px/.test(css), 'enabled term links are styled as light chips');
assert.ok(!/\.chat-text a\.ov-term\s*\{/.test(css), 'off state (no href) is not styled');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-term-chips: skipped (no Chrome)'); process.exit(0); }

const TERMS = {
    version: 't1',
    terms: [
        { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port', site: 'connect', kind: 'feature' },
        { id: 'site:live', label: 'OpenVibe.Live', url: 'https://openvibe.live/', summary: 'Live streaming', site: 'live', kind: 'site' },
        { id: 'whip', label: 'WHIP ingest', aliases: ['WHIP'], url: 'https://openvibe.live/docs/whip', summary: 'Stream ingest', site: 'live', kind: 'page' },
        { id: 'bad', label: 'Unsafe Site', url: 'http://evil.example/', summary: 'Not https', site: 'evil', kind: 'site' },
    ],
};

const page = `<!doctype html><html lang="en" data-theme="vibe"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="ov-terms-url" content="/terms.json">
<style>
:root{color-scheme:dark;--bg-primary:#0a0f1c;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--accent:#3b82f6;--accent-light:#93c5fd}
*{box-sizing:border-box}body{margin:0;padding:12px;background:var(--bg-primary);color:var(--text-primary);font:14px/1.6 Inter,system-ui,sans-serif}
#msgs{display:flex;flex-direction:column;gap:8px;max-width:360px}
</style>
<link rel="stylesheet" href="/chat-shared.css">
</head><body><div id="msgs">
  <div class="chat-msg"><span class="chat-text" id="m1">Try OpenVibe Connect and OpenVibe.Live today. Connect again, WHIP ingest, and <a class="chat-link" href="/already">OpenVibe Connect</a> inside a link, <code>OpenVibe.Live</code> in code.</span></div>
  <div class="chat-msg"><span class="chat-text" id="m2"></span></div>
</div>
<script src="/shared/ov-terms.js"></script>
<script>window.__xss = 0; window.chatSettings = { chatTermChips: true };</script>
<script src="/term-slice.js"></script>
</body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/term-slice.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(slice); }
    if (u.pathname === '/shared/ov-terms.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(termJs); }
    if (u.pathname === '/chat-shared.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    if (u.pathname === '/terms.json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(TERMS)); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page);
});

async function waitFor(p, expr, ms = 6000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (await p.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`timed out waiting for ${expr}`);
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-term-chips-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 800 });
            await p.goto(base, { maxMs: 6000 });
            await waitFor(p, `document.querySelectorAll('#m1 a.ov-term').length === 2`);
            const first = await p.evaluate(`(() => {
                const m1 = document.getElementById('m1');
                const links = [...m1.querySelectorAll('a.ov-term')];
                return {
                    text: links.map((a) => a.textContent),
                    hrefs: links.map((a) => a.getAttribute('href')),
                    targets: links.map((a) => a.getAttribute('target')),
                    rels: links.map((a) => a.getAttribute('rel')),
                    ids: links.map((a) => a.getAttribute('data-ov-term')),
                    nested: m1.querySelectorAll('a a.ov-term, code a.ov-term').length,
                    whip: links.some((a) => /WHIP/i.test(a.textContent)),
                    plain: m1.textContent,
                    overflow: document.documentElement.scrollWidth - window.innerWidth,
                    bg: getComputedStyle(links[0]).backgroundColor,
                };
            })()`);
            assert.deepStrictEqual(first.text, ['OpenVibe Connect', 'OpenVibe.Live'], `${width}: site and feature terms linked once`);
            assert.deepStrictEqual(first.hrefs, ['https://connect.openvibe.link/', 'https://openvibe.live/']);
            assert.deepStrictEqual(first.targets, ['_blank', '_blank']);
            assert.deepStrictEqual(first.rels, ['noopener noreferrer', 'noopener noreferrer']);
            assert.deepStrictEqual(first.ids, ['connect', 'site:live']);
            assert.strictEqual(first.nested, 0, `${width}: existing anchors and code are never nested into`);
            assert.strictEqual(first.whip, false, `${width}: page-kind terms stay plain in chat`);
            assert.strictEqual(first.plain, 'Try OpenVibe Connect and OpenVibe.Live today. Connect again, WHIP ingest, and OpenVibe Connect inside a link, OpenVibe.Live in code.');
            assert.ok(first.bg !== 'rgba(0, 0, 0, 0)', `${width}: enabled chip has a tinted background`);
            assert.ok(first.overflow <= 1, `${width}: chips do not widen the page (${first.overflow})`);

            const off = await p.evaluate(`(() => {
                window.chatSettings.chatTermChips = false;
                _chatSyncTermChips(document);
                const as = [...document.querySelectorAll('#m1 a.ov-term')];
                return {
                    hrefs: as.map((a) => a.hasAttribute('href')),
                    targets: as.map((a) => a.hasAttribute('target')),
                    text: document.getElementById('m1').textContent,
                    bg: getComputedStyle(as[0]).backgroundColor,
                    color: getComputedStyle(as[0]).color,
                    ancestorColor: getComputedStyle(document.getElementById('m1')).color,
                };
            })()`);
            assert.deepStrictEqual(off.hrefs, [false, false], `${width}: off removes the links`);
            assert.deepStrictEqual(off.targets, [false, false], `${width}: off removes link targets`);
            assert.strictEqual(off.text, first.plain, `${width}: off keeps every word`);
            assert.strictEqual(off.bg, 'rgba(0, 0, 0, 0)', `${width}: off is plain text, not a chip`);
            assert.strictEqual(off.color, off.ancestorColor, `${width}: off inherits the message color`);

            const restored = await p.evaluate(`(() => {
                window.chatSettings.chatTermChips = true;
                _chatSyncTermChips(document);
                const as = [...document.querySelectorAll('#m1 a.ov-term')];
                return { hrefs: as.map((a) => a.getAttribute('href')), targets: as.map((a) => a.getAttribute('target')) };
            })()`);
            assert.deepStrictEqual(restored.hrefs, ['https://connect.openvibe.link/', 'https://openvibe.live/'], `${width}: on restores links`);
            assert.deepStrictEqual(restored.targets, ['_blank', '_blank']);

            const added = await p.evaluate(`(() => {
                window.chatSettings.chatTermChips = false;
                const wrap = document.createElement('div');
                wrap.className = 'chat-msg';
                wrap.innerHTML = '<span class="chat-text">A new message about OpenVibe Connect</span>';
                document.getElementById('msgs').appendChild(wrap);
                _chatLinkTerms(wrap);
                const a = wrap.querySelector('a.ov-term');
                const offHref = !!a && a.hasAttribute('href');
                window.chatSettings.chatTermChips = true;
                _chatSyncTermChips(document);
                return { offHref, onHref: !!a && a.getAttribute('href') === 'https://connect.openvibe.link/', text: wrap.querySelector('.chat-text').textContent };
            })()`);
            assert.strictEqual(added.offHref, false, `${width}: a new message obeys the off setting`);
            assert.strictEqual(added.onHref, true, `${width}: a new message gets its link when turned on`);
            assert.strictEqual(added.text, 'A new message about OpenVibe Connect');

            const safe = await p.evaluate(`(() => {
                const el = document.getElementById('m2');
                el.textContent = 'OpenVibe Connect <img src=x onerror="window.__xss = 1">';
                _chatLinkTerms(el);
                return { xss: window.__xss || 0, imgs: el.querySelectorAll('img').length, anchors: el.querySelectorAll('a.ov-term').length };
            })()`);
            assert.strictEqual(safe.xss, 0, `${width}: markup in message text never executes`);
            assert.strictEqual(safe.imgs, 0, `${width}: markup in message text stays text`);
            assert.strictEqual(safe.anchors, 1, `${width}: the plain term still links`);

            await p.close(); await context.dispose();
        }
        console.log('chat-term-chips-chrome: site/feature registry filtering, light chips, link/code skip, plain-text off setting, new messages, no XSS or overflow at 1280/390');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
