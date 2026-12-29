'use strict';
// The review of 12-22 (Live #1659): a failed Home refresh left the last visit's AI picks (their pictures) mounted in the
// AI Moments row and in the hero collage, and an older pulse reply could repaint picks after a newer empty one. A pick
// is shown only from the latest answer, which checked its frame, its recording and its owner's consent: until it
// answers, and when it never does, the row keeps the pick's node (focus) but shows neither its picture nor a name, and
// the collage keeps only its ordinary cards. Checked in Chrome, with the real app-home.js functions, at 390 and 1280 px
// in Paper and Vibe: cold and warm, a missing, kept and expired copy, a withdrawn pick beside a healthy sibling, and
// both orders of two replies.
//   node test/home-moments-withheld-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-moments-withheld-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const between = (from, to) => {
    const a = source.indexOf(from), b = source.indexOf(to, a);
    assert.ok(a >= 0 && b > a, `${from} … ${to} is in app-home.js`);
    return source.slice(a, b);
};
const fn = (src, name) => {
    const at = src.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(at >= 0, `${name} is there`);
    let depth = 0;
    for (let i = src.indexOf('{', src.indexOf(')', at)); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
};
// The order inside the real loader: the collage drops the old visit's AI frames before it asks for this visit's answer.
const loader = fn(source, 'loadHeroData');
assert.ok(loader.indexOf('_withholdHeroCollageMoments()') > 0 && loader.indexOf('_withholdHeroCollageMoments()') < loader.indexOf('apiSWR('),
    'loadHeroData withholds the old collage frames before its request');
assert.ok(/isCurrent: \(\) => _heroSlogansCurrent\(view\)/.test(loader), 'an earlier visit\'s hero reply neither draws nor replaces the kept copy');

const slice = [
    "const esc = (s) => String(s).replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]));",
    'function handleLinkClick() { return false; }',
    fn(appJs, 'ovImgW'),
    "const OV_IMG_RETRY = '';",
    // The page's api(): every request waits for the test to answer or fail it.
    'window.__pending = [];',
    'function api(path) { return new Promise((resolve, reject) => window.__pending.push({ path, resolve, reject })); }',
    between("const _SWR_PREFIX = 'ovswr:';", '/** A category the AI inferred'),
    fn(source, '_swrKey'), fn(source, '_swrTrim'), fn(source, 'apiSWR'), fn(source, '_wholeOnce'),
    between('// ── Hero floating thumbnail collage', '// ── Hero data: stats + collage + AI slogans'),
    between("let _heroMediaKey = '';", '// Playful countdown'),
    'let _homePulseRequest = 0;',
    fn(source, '_homeLater'),
    fn(source, 'loadHomePulse'),
    between('function _renderHomePulse(', '/* ── "While you were away"'),
].join('\n');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<script src="/theme-loader.js"></script><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/home.css">
</head><body><section id="page-home" class="active"><div class="hero" style="position:relative;height:420px">
<div id="hero-bg" class="hero-bg"><div class="hero-bg-layer"></div><div class="hero-bg-layer"></div></div><div id="hero-collage" class="hero-collage"></div></div>
<section id="home-pulse-section"><div id="pulse-grid" class="pulse-grid"></div></section>
<section id="home-moments-section" style="display:none"><div id="home-moments-row" class="moments-row"></div></section></section>
<script>${slice}
window.ovState = async () => {
    const shown = (el) => !!el && el.checkVisibility();
    // A shown picture that is still loading is waited for (its load or error event), never polled.
    const picture = async (img) => {
        if (!shown(img)) return false;
        if (!img.complete) await new Promise((done) => { img.addEventListener('load', done, { once: true }); img.addEventListener('error', done, { once: true }); });
        return img.naturalWidth > 0;
    };
    const row = document.getElementById('home-moments-row');
    const picks = [];
    for (const card of row.querySelectorAll('.moment-card:not(.home-rail-tail):not(.moment-end)')) {
        const img = card.querySelector('img');
        picks.push({ href: card.getAttribute('href'), shown: shown(card), picture: await picture(img), src: img && img.getAttribute('src'),
            who: card.querySelector('.moment-user')?.textContent || null });
    }
    const collage = [];
    for (const el of document.querySelectorAll('#hero-collage .hero-float')) {
        const img = el.querySelector('img');
        collage.push({ kind: [...el.classList].find((c) => c.startsWith('hero-float--')).slice(12), src: img && img.getAttribute('src') });
    }
    return { picks, visiblePictures: picks.filter((p) => p.shown && p.picture).map((p) => p.src), collage, theme: document.documentElement.dataset.themeMode };
};
</script></body></html>`;
const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p === '/theme-loader.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(fs.readFileSync(shared.path('theme-loader.js'))); }
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/home.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/home.css'))); }
    if (/^\/frame-[a-z]\.png$/.test(p)) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); return res.end(PNG); }
    if (p === '/api/content/moments') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"items":[],"next":null}'); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

// Each pick may be shown for ten more minutes (expires_in, main's #1734): within its deadline, so only the withholding
// rules here decide whether it paints.
const A = { title: 'Pick A', thumbnail: '/frame-a.png', href: '/vod/17?t=42', username: 'alex', display_name: 'Alex', expires_in: 600_000 };
const B = { title: 'Pick B', thumbnail: '/frame-b.png', href: '/vod/18?t=9', username: 'sam', display_name: 'Sam', expires_in: 600_000 };
const vod = { kind: 'vod', title: 'A VOD', thumbnail: '/frame-v.png', href: '/vod/30' };
const moment = (m) => ({ kind: 'moment', title: m.title, thumbnail: m.thumbnail, href: m.href, expires_in: m.expires_in });

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-moments-withheld-')), args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        for (const width of [390, 1280]) {
            for (const [theme, mode] of [['paper', 'light'], ['vibe', 'dark']]) {
                const label = `${width}px ${theme}`;
                const context = await browser.newContext();
                const p = await h.openPage(browser, context, { width, height: 900 });
                try {
                    const open = async () => { await p.goto(`${base}/?ov-try=${theme}`, { maxMs: 5000 }); await p.evaluate('localStorage.clear()'); };
                    const state = () => p.evaluate('ovState()');
                    // Starts loadHomePulse; returns the index of its request. Answering or failing one waits for that load alone.
                    const pulse = async () => p.evaluate(`(() => { const run = loadHomePulse(); const i = window.__pending.length - 1; (window.__runs = window.__runs || [])[i] = run; return i; })()`);
                    const answer = (i, body) => p.evaluate(`(async () => { window.__pending[${i}].resolve(${JSON.stringify(body)}); await window.__runs[${i}]; })()`);
                    const fail = (i) => p.evaluate(`(async () => { window.__pending[${i}].reject(new Error('offline')); await window.__runs[${i}]; })()`);
                    // _renderHeroData(data, at, ask, cached): a kept copy is drawn with cached = true.
                    const hero = (data, cached) => p.evaluate(`_renderHeroData(${JSON.stringify(data)}, undefined, undefined, ${cached ? 'true' : 'false'})`);
                    const withholdHero = () => p.evaluate('_withholdHeroCollageMoments()');
                    const keep = (d, at) => p.evaluate(`localStorage.setItem(_swrKey('/home/pulse'), JSON.stringify({ v: _SWR_SCHEMA, at: ${at}, d: ${JSON.stringify(d)} }))`);

                    // Cold, no kept copy: the fresh answer paints its pick with its picture and credit.
                    await open();
                    assert.equal((await state()).theme, mode, label + ' applies the theme');
                    await answer(await pulse(), { moments: [A] });
                    await hero({ media: [vod, moment(A)], moments: [A] });
                    let s = await state();
                    assert.deepStrictEqual(s.visiblePictures, [A.thumbnail], label + ' cold: the verified pick shows');
                    assert.equal(s.picks[0].who, 'Alex', label + ' cold: with its credit');
                    assert.ok(s.collage.some((c) => c.kind === 'moment' && c.src === A.thumbnail), label + ' cold: the collage shows the verified frame');
                    await p.evaluate("window.__pick = document.querySelector('#home-moments-row .moment-card')");

                    // Warm revisit with a kept copy: while the request is out and after it fails, the pick keeps its node but
                    // shows neither picture nor name; the collage keeps only its ordinary cards.
                    const warm = await pulse();
                    await withholdHero();
                    s = await state();
                    assert.deepStrictEqual(s.visiblePictures, [], label + ' warm, request out: no unverified picture');
                    assert.ok(s.picks.every((x) => !x.who), label + ' warm, request out: no unverified name');
                    assert.ok(!s.collage.some((c) => c.kind === 'moment'), label + ' warm, request out: no old collage frame');
                    assert.ok(s.collage.some((c) => c.kind === 'vod'), label + ' warm: ordinary collage cards stay');
                    await hero({ media: [vod, moment(A)], moments: [A] }, true);
                    assert.ok(!(await state()).collage.some((c) => c.kind === 'moment'), label + ' warm: the kept hero copy paints no frame');
                    await fail(warm);
                    s = await state();
                    assert.deepStrictEqual(s.visiblePictures, [], label + ' warm, request failed: the old pick stays withheld');
                    assert.ok(!s.collage.some((c) => c.kind === 'moment'), label + ' warm, request failed: no old collage frame');
                    assert.ok(await p.evaluate("document.querySelector('#home-moments-row .moment-card') === window.__pick"), label + ' the pick keeps its node');

                    // Warm, the answer withdraws A (an opt-out, a withdrawn recording or a lost file) and keeps a healthy sibling.
                    await answer(await pulse(), { moments: [B] });
                    await withholdHero();
                    await hero({ media: [vod, moment(B)], moments: [B] });
                    s = await state();
                    assert.deepStrictEqual(s.visiblePictures, [B.thumbnail], label + ' withdrawn: only the healthy sibling shows');
                    assert.ok(!s.picks.some((x) => x.href === A.href), label + ' withdrawn: the withdrawn pick is gone');
                    assert.deepStrictEqual(s.collage.filter((c) => c.kind === 'moment').map((c) => c.src), [B.thumbnail], label + ' withdrawn: collage');
                    // And the same picks answered again come back on the same node.
                    await p.evaluate("window.__pick = document.querySelector('#home-moments-row .moment-card')");
                    await answer(await pulse(), { moments: [B] });
                    assert.deepStrictEqual((await state()).visiblePictures, [B.thumbnail], label + ' confirmed again');
                    assert.ok(await p.evaluate("document.querySelector('#home-moments-row .moment-card') === window.__pick"), label + ' a confirmed pick is the same node');

                    // Both orders: an older reply with picks after a newer empty one, and an older one before a newer one.
                    let older = await pulse(), newer = await pulse();
                    await answer(newer, { moments: [] });
                    await answer(older, { moments: [A] });
                    s = await state();
                    assert.deepStrictEqual(s.visiblePictures, [], label + ' an older reply cannot repaint after a newer empty one');
                    assert.ok(!s.picks.some((x) => x.href === A.href), label + ' nor mount its pick');
                    older = await pulse(); newer = await pulse();
                    await answer(older, { moments: [A] });
                    assert.deepStrictEqual((await state()).visiblePictures, [], label + ' an older reply first draws nothing');
                    await answer(newer, { moments: [B] });
                    assert.deepStrictEqual((await state()).visiblePictures, [B.thumbnail], label + ' the newer reply draws');
                    assert.equal(await p.evaluate("JSON.parse(localStorage.getItem(_swrKey('/home/pulse'))).d.moments[0].href"), B.href,
                        label + ' the older reply did not overwrite the kept copy');
                    // A pick's deadline (main's #1734 redraw, _pulseAtDeadline) while a newer request is still out: the
                    // picks left are drawn again, but stay withheld (no picture, no name) until that request answers.
                    const out = await pulse();
                    await p.evaluate(`_renderHomePulse(_pulseAtDeadline(${JSON.stringify({ moments: [B] })}, _homePulseRequest - 1))`);
                    s = await state();
                    assert.deepStrictEqual(s.visiblePictures, [], label + ' deadline, newer request out: the pick left shows no picture');
                    assert.ok(s.picks.every((x) => !x.who), label + ' deadline, newer request out: nor a name');
                    await answer(out, { moments: [B] });
                    assert.deepStrictEqual((await state()).visiblePictures, [B.thumbnail], label + ' and the newer answer shows it again');

                    // Cold with a kept copy (fresh, then expired, then missing) and a failed request: no kept pick paints.
                    for (const [what, at] of [['kept', 'Date.now()'], ['expired', '0'], ['missing', null]]) {
                        await open();
                        if (at) await keep({ moments: [A] }, at);
                        await fail(await pulse());
                        s = await state();
                        assert.deepStrictEqual(s.visiblePictures, [], `${label} cold, ${what} copy, failed request: no unverified pick`);
                        assert.ok(s.picks.every((x) => x.href !== A.href), `${label} cold, ${what} copy: the kept pick is not mounted`);
                        await hero({ media: [vod, moment(A)], moments: [A] }, true);
                        assert.ok(!(await state()).collage.some((c) => c.kind === 'moment'), `${label} cold, ${what} copy: no kept collage frame`);
                    }
                    console.log('ok ' + label);
                } finally {
                    await p.close();
                    await context.dispose();
                }
            }
        }
        console.log('home-moments-withheld-chrome: unverified picks and collage frames withheld until the latest answer, at 390 and 1280 in Paper and Vibe');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
