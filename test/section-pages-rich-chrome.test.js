/**
 * A channel's section pages (/@name?section=videos|clips|clips-taken|pastes, server/seo/pages.js) show real cards, drawn
 * on the server: videos and clips with their picture, length, views and "3 days ago" (a <time datetime>), pastes with
 * their first readable lines (no blank lines, shebang or licence header; code in the mono face with its language),
 * views and age. A paste's card opens openvibe-shared's rich preview (ov-preview.js tip) on hover and keyboard focus,
 * on the section page and on the channel page (public/js/app-channel.js), from what the list answer already carried:
 * hovering asks the server nothing. A paste or video that is private, unlisted, locked, one-read, adult or shared with
 * named people is on no section page and in no preview.
 *
 * Media and Community are stubbed in-process (Community's list answer as it is: `preview` and the first 300
 * characters); the SEO middleware, the agent layer's twins, the static files and the SPA shell are mounted as
 * server/index.js mounts them. The browser part runs in Chrome at 390 and 1280 px, in a dark and a light theme.
 *
 *   node test/section-pages-rich-chrome.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-section-rich-'));
process.env.DATA_DIR = dataDir;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.optionalAuth = (req, res, next) => next();
const PastePreview = require('../public/js/paste-preview');

// ── The data: what Media and Community answer ──
const ago = (ms) => new Date(Date.now() - ms).toISOString().replace('T', ' ').slice(0, 19);
const DAY = 86400000;
const media = require('../server/media-client');
const missing = () => new media.MediaApiError('not found', 404, { error: 'not found' });
const VODS = [
    { id: 300, user_id: 7, title: 'Open build night', visibility: 'public', is_public: true, audience: 'public', status: 'ready', duration_seconds: 3725, counts: { views: 1234 }, thumbnail_url: '/fixture/vod-300.jpg', created_at: ago(3 * DAY + 3600000) },
    { id: 301, user_id: 7, title: 'Older open stream', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 1800, view_count: 1, created_at: ago(40 * DAY) },
    { id: 302, user_id: 7, title: 'Shared with Dana only', visibility: 'public', is_public: true, audience: 'people', status: 'ready', duration_seconds: 900, thumbnail_url: '/fixture/dana.jpg', created_at: ago(DAY) },
    { id: 303, user_id: 7, title: 'Private rehearsal', visibility: 'private', is_public: false, status: 'ready', duration_seconds: 60, created_at: ago(DAY) },
    { id: 304, user_id: 7, title: 'Unlisted test run', visibility: 'unlisted', is_public: false, status: 'ready', duration_seconds: 60, created_at: ago(DAY) },
];
for (let i = 0; i < 6; i++) VODS.push({ id: 310 + i, user_id: 7, title: `Filler night ${i}`, visibility: 'public', is_public: true, status: 'ready', duration_seconds: 600, created_at: ago((10 + i) * DAY) });
const CLIPS = [
    { id: 400, user_id: 7, channel_user_id: 7, vod_id: 300, title: 'Open saw clip', visibility: 'public', is_public: true, audience: 'public', status: 'ready', auto_generated: false, duration_seconds: 20, counts: { views: 9 }, thumbnail_url: '/fixture/clip-400.jpg', created_at: ago(2 * DAY) },
    { id: 401, user_id: 7, channel_user_id: 7, vod_id: 300, title: 'Link only cut', visibility: 'public', is_public: true, audience: 'link', status: 'ready', auto_generated: false, duration_seconds: 15, created_at: ago(DAY) },
];
media.listVods = async (q = {}) => {
    const rows = VODS.filter((v) => q.user_id == null || String(v.user_id) === String(q.user_id));
    return { vods: rows.map((v) => ({ ...v })), total: rows.length };
};
media.listClips = async (q = {}) => {
    const rows = CLIPS.filter((c) => (q.user_id == null || String(c.user_id) === String(q.user_id))
        && (q.channel_user_id == null || String(c.channel_user_id) === String(q.channel_user_id))
        && (q.auto_generated == null || Number(c.auto_generated) === Number(q.auto_generated)));
    return { clips: rows.map((c) => ({ ...c })), total: rows.length };
};
media.getVod = async (id) => { const v = VODS.find((x) => x.id === Number(id)); if (!v) throw missing(); return { ...v }; };
media.getClip = async (id) => { const c = CLIPS.find((x) => x.id === Number(id)); if (!c) throw missing(); return { ...c }; };
media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };

const SCRIPT = '#!/usr/bin/env node\n// Copyright 2026 Carol\n// SPDX-License-Identifier: MIT\n\n\'use strict\';\n\nfunction tidySaw(blade) {\n    return blade.trim();\n}\n';
const paste = (o) => ({ type: 'paste', visibility: 'public', locked: false, burn_after_read: false, is_nsfw: false, language: 'text', views: 0, created_at: ago(3 * DAY + 60000), ...o });
// Community sends these to an anonymous reader; the last six it never should, and Live must not show them if it did.
const PASTES = [
    paste({ slug: 'saw-js', title: 'Saw helper', language: 'javascript', views: 12, content: SCRIPT }),
    paste({ slug: 'notes', title: 'Build notes', language: 'markdown', views: 1, preview: { kind: 'markdown', title: 'Build notes', lines: ['# Shopping', '', 'Oak boards and glue'], highlight: [1, 3], language: 'markdown' }, content: '# Shopping\n\nOak boards and glue' }),
    paste({ slug: 'shot', title: 'Bench photo', type: 'screenshot', screenshot_url: 'https://openvibe.community/p/shot/screenshot', content: null }),
    paste({ slug: 'priv', title: 'Private diary', visibility: 'private', content: 'PRIVATE LINE' }),
    paste({ slug: 'unl', title: 'Unlisted draft', visibility: 'unlisted', content: 'UNLISTED LINE' }),
    paste({ slug: 'dana', title: 'For Dana only', audience: 'people', content: 'DANA LINE' }),
    paste({ slug: 'burn', title: 'Burner', burn_after_read: true, content: 'BURN LINE' }),
    paste({ slug: 'lock', title: null, locked: true, content: null }),
    paste({ slug: 'adult', title: 'Adult story', is_nsfw: true, content: 'ADULT LINE' }),
];
const HIDDEN_TITLES = ['Shared with Dana only', 'Private rehearsal', 'Unlisted test run', 'Link only cut', 'Private diary', 'Unlisted draft', 'For Dana only'];
const HIDDEN_LINES = ['PRIVATE LINE', 'UNLISTED LINE', 'DANA LINE', 'BURN LINE', 'ADULT LINE'];
const pastesClient = require('../server/pastes-client');
let communityCalls = 0;
pastesClient.request = async (method, sub, opts = {}) => {
    communityCalls++;
    const q = opts.query || {};
    if (method === 'GET' && sub === '' && q.username === 'carol') return { pastes: PASTES.map((p) => ({ ...p })), total: PASTES.length };
    return { pastes: [], total: 0 };
};
pastesClient.listPastes = async () => ({ pastes: [] });
pastesClient.getPaste = async () => { throw missing(); };

// ── The app, mounted as server/index.js mounts it ──
const express = require('express');
const seo = require('../server/seo');
const assets = require('../server/web/assets');
const shared = require('openvibe-shared/files');
assets.setSharedDir(path.dirname(shared.path('theme-loader.js')));
const pageStatus = require('../server/web/page-status');
const app = express();
let apiCalls = 0, pasteReads = 0;
app.use('/api', (req, res, next) => { apiCalls++; if (req.path.startsWith('/pastes')) pasteReads++; next(); });
// The channel page's own reads, as the SPA asks them (its paste rail is /api/pastes/by-user, Community's list answer).
app.get('/api/streams/channel/carol', (req, res) => res.json({ channel: { id: 7, user_id: 7, username: 'carol', display_name: 'Carol' }, streams: [], managed_streams: [], vods: [], vodTotal: 0, pasteTotal: 6 }));
app.get('/api/pastes/by-user/carol', (req, res) => res.json({ pastes: PASTES.filter((p) => p.visibility === 'public'), total: 6, username: 'carol' }));
app.use('/api', (req, res) => res.status(404).json({ error: 'no fixture' }));
app.use('/shared', (req, res, next) => {
    const file = path.basename(req.path);
    if (file !== req.path.slice(1) || !shared.isBrowserFile(file)) return next();
    return res.sendFile(shared.path(file));
});
for (const url of Object.keys(require('../server/web/critical-css').SUBSETS)) app.get(url, assets.serveCoreCss);
for (const prefix of ['/js', '/css', '/fragments']) app.use(prefix, assets.versionedStatic(prefix), express.static(path.join(assets.PUBLIC_DIR, prefix.slice(1))));
// The channel page itself is the SPA (its rails redrawn by app-channel.js); its sections are the server's pages.
app.get('/@carol', (req, res, next) => (req.query.section ? next() : seo.shellHtml('/@carol', 200).then((html) => res.type('html').send(html), next)));
require('../server/web/video-handover').register(app);
seo.register(app);
require('../server/agent-pages').mount(app);
const sendShell = require('../server/web/shell').createSendShell({
    shellHtml: seo.shellHtml, sendDocument: async () => false,
    assets: { setNoCache: (res) => res.setHeader('Cache-Control', 'no-cache'), cspReportOnly: () => '' },
});
app.get('*', pageStatus.spaFallback((res, urlPath) => sendShell(res, urlPath)));

let base;
function get(p, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(base + p, { method: 'GET', headers }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] || '' }));
        });
        req.on('error', reject);
        req.end();
    });
}
let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', e.message); }
}
const cardsOf = (html) => (html.match(/<li><a class="ch-list-card"[\s\S]*?<\/a><\/li>/g) || []);

async function serverChecks() {
    await check('first readable lines: no blank lines, shebang or licence header', async () => {
        assert.deepStrictEqual(PastePreview.readableLines(SCRIPT, 3, 'javascript'), ["'use strict';", 'function tidySaw(blade) {', '    return blade.trim();']);
        assert.deepStrictEqual(PastePreview.readableLines('/*\n * Copyright (c) 2025 X\n * Licensed under MIT\n */\nimport os', 2), ['import os']);
        assert.deepStrictEqual(PastePreview.readableLines('# A heading\n\nSome words', 2, 'markdown'), ['# A heading', 'Some words'], 'a heading is not a comment');
        assert.deepStrictEqual(PastePreview.readableLines('// A helper for saws\nrun()', 2), ['// A helper for saws', 'run()'], 'a comment without a licence stays');
    });
    await check('a preview only for a paste anyone may open', async () => {
        for (const p of PASTES.slice(2)) assert.strictEqual(PastePreview.previewOf(p), null, p.slug);
        const js = PastePreview.previewOf(PASTES[0]);
        assert.strictEqual(js.kind, 'code'); assert.strictEqual(js.language, 'javascript');
        assert.strictEqual(js.lines[0], "'use strict';");
        assert.strictEqual(PastePreview.previewOf(PASTES[1]).kind, 'markdown', "Community's stored preview leads");
    });

    await check('?section=videos: cards with picture, length, views and "3 days ago"', async () => {
        const r = await get('/@carol?section=videos', { accept: 'text/html' });
        assert.strictEqual(r.status, 200);
        const cards = cardsOf(r.body);
        assert.strictEqual(cards.length, 8, 'eight public videos');
        const first = cards[0];
        assert.ok(/<img src="https:\/\/openvibe\.live\/fixture\/vod-300\.jpg" alt="" loading="lazy" decoding="async" width="320" height="180">/.test(first), first);
        assert.ok(first.includes('<span class="ch-list-len">1:02:05</span>'), 'its length');
        assert.ok(first.includes('1,234 views'), 'its views');
        assert.ok(/<time datetime="\d{4}-\d\d-\d\dT[^"]+">3 days ago<\/time>/.test(first), 'its age in a time element');
        assert.ok(cards[1].includes('1 view ·') && cards[1].includes('1 month ago'));
        assert.ok(r.body.includes('<ol class="ch-list-grid">'));
        // What crawlers and feeds read stays: the canonical, the ItemList, the feed links, no script on a video list.
        assert.ok(r.body.includes('<link rel="canonical" href="https://openvibe.live/@carol?section=videos">'));
        assert.ok(/"@type":"ItemList"/.test(r.body) && r.body.includes('Open build night'));
        assert.ok(/<link rel="alternate" type="application\/(?:rss|atom)\+xml"/.test(r.body), 'feed links');
        assert.ok(!/<body[\s\S]*<script src=/.test(r.body), 'no script on a video list');
    });
    await check('?section=clips and clips-taken: the same cards', async () => {
        for (const s of ['clips', 'clips-taken']) {
            const cards = cardsOf((await get(`/@carol?section=${s}`)).body);
            assert.strictEqual(cards.length, 1, s);
            assert.ok(cards[0].includes('clip-400.jpg') && cards[0].includes('0:20') && cards[0].includes('9 views') && cards[0].includes('2 days ago'), cards[0]);
        }
    });
    await check('?section=pastes: first lines in the mono face with their language, views and age; deferred preview scripts', async () => {
        const r = await get('/@carol?section=pastes');
        const cards = cardsOf(r.body);
        assert.strictEqual(cards.length, 6, "the six public pastes (the burner, the locked and the adult one by title only)");
        const js = cards[0];
        assert.ok(js.includes('<span class="ch-list-lines is-code"><span class="ch-list-lang">javascript</span><code>&#39;use strict&#39;;\nfunction tidySaw(blade) {'), js);
        assert.ok(!js.includes('#!') && !js.includes('Copyright') && !js.includes('SPDX'), 'no shebang or licence');
        assert.ok(js.includes('12 views') && js.includes('>3 days ago</time>'));
        assert.ok(/ data-ov-preview="\{&quot;kind&quot;:&quot;code&quot;/.test(js), 'the preview rides with the card');
        assert.ok(cards[1].includes('<span class="ch-list-prose"># Shopping Oak boards and glue</span>'), cards[1]);
        assert.ok(cards[2].includes('<img src="https://openvibe.community/p/shot/screenshot"') && cards[2].includes('width="320" height="180"'));
        // The preview's look and its two deferred scripts after the cards: the look first, so the first tip is measured
        // dressed (at 390 px it was placed half off the screen).
        assert.ok(/<\/main><link rel="stylesheet" id="ov-preview-style" href="\/shared\/ov-preview\.css\?v=\w+"><script src="\/shared\/ov-preview\.js\?v=\w+" defer><\/script><script src="\/js\/paste-preview\.js\?v=\w+" defer><\/script><\/body>/.test(r.body), 'the look and two deferred scripts after the cards');
        assert.ok(!/<head>[\s\S]*ov-preview[\s\S]*<\/head>/.test(r.body), 'nothing of the preview blocks the first paint');
    });
    await check('nothing private, unlisted, link-only or shared with named people on a section page or its twin', async () => {
        for (const s of ['videos', 'clips', 'clips-taken', 'pastes']) {
            for (const twin of [false, true]) {
                const body = (await get(`/@carol${twin ? '.md' : ''}?section=${s}`, twin ? {} : { accept: 'text/html' })).body;
                for (const t of [...HIDDEN_TITLES, ...HIDDEN_LINES]) assert.ok(!body.includes(t), `${s}${twin ? ' (twin)' : ''} must not show "${t}"`);
                assert.ok(!/\/v\/30[234]"|\/c\/401"|\/p\/(?:priv|unl|dana)"/.test(body), `${s} links none of them`);
            }
        }
    });
}

async function browserChecks() {
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { quiet('  - browser part skipped (no Chrome)'); return; }
    const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');
    const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-section-rich-chrome-'));
    const browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
    const wait = (fn, timeout = 6000) => h.eventually(fn, { timeout, every: 60 });
    try {
        for (const width of [390, 1280]) {
            for (const themeId of ['vibe', 'cloud']) {
                const theme = BUILTIN_THEMES.find((t) => t.id === themeId);
                const at = `${width} ${themeId}`;
                const context = await browser.newContext();
                const p = await h.openPage(browser, context, { width, height: 844 });
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: theme.id, variables: theme.variables }))});` });

                await check(`${at}: videos fill the width in columns, 16:9 pictures, theme tokens, no sideways scroll`, async () => {
                    await gotoReady(p, `${base}/@carol?section=videos`);
                    // Measured once the page's stylesheets have applied, as the browser paints it.
                    await wait(async () => assert.ok(await p.evaluate("document.readyState === 'complete' && getComputedStyle(document.querySelector('.ch-list-grid')).display === 'grid'")));
                    const m = JSON.parse(await p.evaluate(`JSON.stringify((() => {
                        const lis = [...document.querySelectorAll('.ch-list-grid > li')];
                        const card = document.querySelector('.ch-list-card'), thumb = card.querySelector('.ch-list-thumb').getBoundingClientRect();
                        const probe = document.createElement('div'); probe.style.background = ${JSON.stringify(theme.variables['--bg-card'])}; document.body.append(probe);
                        const want = getComputedStyle(probe).backgroundColor; probe.remove();
                        return { cols: new Set(lis.map((li) => Math.round(li.getBoundingClientRect().left))).size,
                            ratio: thumb.width / thumb.height, cardH: card.getBoundingClientRect().height,
                            bg: getComputedStyle(card).backgroundColor, want,
                            wide: document.documentElement.scrollWidth - innerWidth,
                            pager: [...document.querySelectorAll('.pagination a, .ch-list-content > p:first-child a')].map((a) => a.getBoundingClientRect().height) };
                    })())`));
                    assert.ok(width === 390 ? m.cols >= 1 && m.cols <= 2 : m.cols >= 3 && m.cols <= 4, `${at}: ${m.cols} columns`);
                    assert.ok(Math.abs(m.ratio - 16 / 9) < 0.05, `${at}: the picture box is 16:9 before its picture (${m.ratio})`);
                    assert.ok(m.cardH >= 44, `${at}: a card is a 44 px target`);
                    assert.strictEqual(m.bg, m.want, `${at}: the card is the theme's --bg-card`);
                    assert.ok(m.wide <= 0, `${at}: no sideways scroll (${m.wide} px)`);
                    for (const hgt of m.pager) assert.ok(hgt >= 44, `${at}: the back and page links are 44 px targets (${hgt})`);
                });

                await check(`${at}: pastes show code in the mono face; hover or focus opens the shared preview without asking the server`, async () => {
                    await gotoReady(p, `${base}/@carol?section=pastes`);
                    const font = await p.evaluate("getComputedStyle(document.querySelector('.ch-list-lines code')).fontFamily");
                    assert.ok(/mono|consolas|courier/i.test(font), `${at}: mono (${font})`);
                    assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), `${at}: no sideways scroll`);
                    await wait(async () => assert.ok(await p.evaluate("!!(window.OVTip && window.PastePreview && document.querySelector('[data-ov-preview]').__ovPreview)"), `${at}: the tips are bound`));
                    const before = { api: apiCalls, community: communityCalls };
                    if (width === 1280) {
                        const c = JSON.parse(await p.evaluate("JSON.stringify((() => { const r = document.querySelector('[data-ov-preview]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })())"));
                        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y });
                    } else {
                        for (let i = 0; i < 6 && !(await p.evaluate("!!document.activeElement?.matches('[data-ov-preview]')")); i++) {
                            await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                            await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                        }
                    }
                    await wait(async () => {
                        const tip = await p.evaluate("(() => { const t = document.querySelector('.ovtip.ovtip-preview.is-on'); return t ? t.textContent : null; })()");
                        assert.ok(tip && tip.includes('tidySaw') && !tip.includes('Copyright'), `${at}: the rich preview shows the first lines (${tip})`);
                    });
                    // ov-tip places its card again once its stylesheet has come (the first tip of a page).
                    await wait(async () => {
                        const tipBox = JSON.parse(await p.evaluate("JSON.stringify((() => { const r = document.querySelector('.ovtip.ovtip-preview').getBoundingClientRect(); return { l: r.left, r: r.right }; })())"));
                        assert.ok(tipBox.l >= 0 && tipBox.r <= width, `${at}: the preview stays on the screen (${JSON.stringify(tipBox)})`);
                    });
                    assert.deepStrictEqual({ api: apiCalls, community: communityCalls }, before, `${at}: the preview asked the server nothing`);
                    assert.strictEqual(await p.evaluate("[...document.querySelectorAll('[data-ov-preview]')].map((a) => a.getAttribute('data-ov-preview')).join(' ').includes('LINE')"), false, `${at}: no hidden paste in a preview`);
                });
                await p.close();
            }
        }

        await check('390 without JavaScript: the section page is whole (cards, lines, pictures)', async () => {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width: 390, height: 844, js: false });
            await gotoReady(p, `${base}/@carol?section=pastes`);
            const n = await p.evaluate("document.querySelectorAll('.ch-list-card').length");
            assert.strictEqual(n, 6);
            assert.ok(await p.evaluate("document.querySelector('.ch-list-lines code').textContent.startsWith(\"'use strict';\")"));
            await p.close();
        });

        for (const width of [1280, 390]) {
            await check(`${width}: the channel page's paste cards open the shared preview from the list answer`, async () => {
                const context = await browser.newContext();
                const p = await h.openPage(browser, context, { width, height: 844 });
                // The Pastes tab, as a person opens it (again if the channel's own late load chose another): it loads its list.
                await gotoReady(p, `${base}/@carol`);
                const onPastes = async () => {
                    if (await p.evaluate("document.querySelector('#page-channel.ch-ready #ch-panel-pastes.is-current') && document.getElementById('ch-pastes-grid').getClientRects().length > 0")) return true;
                    await p.evaluate("document.getElementById('ch-tab-btn-pastes')?.click()");
                    return false;
                };
                await wait(async () => {
                    assert.ok(await onPastes(), 'the Pastes tab is open');
                    assert.ok(await p.evaluate("!!document.querySelector('#ch-pastes-grid a.ch-paste-card[data-paste=\"saw-js\"][data-ov-preview]')"), 'the paste rail drew its cards with their previews');
                }, 15000);
                assert.strictEqual(await p.evaluate("document.querySelectorAll('#ch-pastes-grid [data-ov-preview]').length"), 2, 'the two text pastes anyone may open, not the burner, locked or adult one');
                const before = pasteReads;
                const card = '#ch-pastes-grid a[data-paste="saw-js"]';
                await p.evaluate(`document.querySelector('${card}').scrollIntoView({ block: 'center' })`);
                // Once the page has stopped scrolling (the tab's own scroll): a scroll closes any tooltip, as it should.
                let last = null;
                await wait(async () => {
                    const y = await p.evaluate(`Math.round(scrollY) + ':' + Math.round(document.querySelector('${card}').getBoundingClientRect().top)`);
                    const same = y === last; last = y;
                    await new Promise((ok) => setTimeout(ok, 250));
                    assert.ok(same, 'the page has settled');
                });
                // Hover (1280) or keyboard focus (390), again if something else on the page scrolled and closed the tip.
                await p.evaluate("window.__scrolls = {}; addEventListener('scroll', (e) => { const t = e.target === document ? 'document' : (e.target.id || e.target.className || e.target.tagName); window.__scrolls[t] = (window.__scrolls[t] || 0) + 1; }, { capture: true, passive: true })");
                const open = async () => {
                    if (width === 1280) {
                        const c = JSON.parse(await p.evaluate(`JSON.stringify((() => { const r = document.querySelector('${card}').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })())`));
                        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: c.y });
                        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y });
                    } else {
                        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                        await p.evaluate(`document.querySelector('${card}').focus({ preventScroll: true })`);
                    }
                };
                await wait(async () => {
                    let tip = await p.evaluate("(() => { const t = document.querySelector('.ovtip.ovtip-preview.is-on'); return t ? t.textContent : null; })()");
                    if (!tip && await onPastes()) {
                        await open();
                        await new Promise((ok) => setTimeout(ok, 700));
                        tip = await p.evaluate("(() => { const t = document.querySelector('.ovtip.ovtip-preview.is-on'); return t ? t.textContent : null; })()");
                    }
                    assert.ok(tip && tip.includes('tidySaw') && !tip.includes('Copyright'), `${width}: the channel page's preview (${tip}) ` + await p.evaluate(`JSON.stringify((() => { const a = document.querySelector('${card}'); const r = a.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { r: [r.left, r.top, r.width, r.height], bound: !!a.__ovPreview, tipAttr: a.getAttribute('data-ov-tip'), ovtip: !!window.OVTip, hit: hit && (hit.id || hit.className || hit.tagName), inside: a.contains(hit), active: document.activeElement && (document.activeElement.id || document.activeElement.className), fv: a.matches(':focus-visible'), hover: a.matches(':hover'), scrolls: window.__scrolls, tips: [...document.querySelectorAll('.ovtip')].map((t) => t.className + ':' + t.textContent.slice(0, 30)) }; })())`));
                }, 12000);
                assert.strictEqual(pasteReads, before, `${width}: the preview asked the server nothing`);
                await p.close();
            });
        }
    } finally { await browser.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
}

const server = http.createServer(app).listen(0, '127.0.0.1', async () => {
    try {
        await db.initDb();
        await db.getDb().prepare(
            `INSERT INTO users (id, username, display_name, email, password_hash, role, bio, created_at) OVERRIDING SYSTEM VALUE
             VALUES (7, 'carol', 'Carol', 'carol@x', 'x', 'streamer', 'I build things.', '2025-01-01 00:00:00')`).run();
        await db.ensureChannel(7);
        base = `http://127.0.0.1:${server.address().port}`;
        quiet('Section pages: rich cards, the shared paste preview, nothing hidden');
        await serverChecks();
        await browserChecks();
    } catch (e) { failures++; quiet('  ✗', e && e.stack || e); }
    server.close();
    try { await db.closeDb?.(); } catch { /* */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
    quiet(failures ? `${failures} failed` : 'all passed');
    process.exit(failures ? 1 : 0);
});
