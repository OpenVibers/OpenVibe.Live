'use strict';

// Real Live styles (including the first-paint subset), featured chat implementation and
// installed Shared feed renderer. Only public response rows and the page backdrop are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { extract } = require('../server/web/critical-css');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-glass-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.resolve(__dirname, '..');
const baseline = process.env.OV_HOME_GLASS_BEFORE;
const evidence = process.env.OV_HOME_GLASS_SCREENSHOTS;
const palettes = Object.fromEntries(BUILTIN_THEMES.filter(t => ['vibe', 'cloud'].includes(t.slug)).map(t => [t.mode, t.variables]));
const ui = [
    '<section class="hero"><div class="hero-content"><div class="hero-stats"><div class="hero-stat-strip">',
    ...[42, 64, 31].map((n, i) => '<div class="hero-stat hero-stat--clickable" role="button" tabindex="0"><i>◈</i><div class="hero-stat-meta"><span class="hero-stat-num">' + n + '</span><span class="hero-stat-label">' + ['Watching', 'Following', 'Clips'][i] + '</span></div></div>'),
    // The page's own order (public/fragments/home.html): the featured card sits above the Feed glimpse, so taller
    // feed cards never push it out of view (it polls its chat only while on screen).
    '</div></div></div></section><div class="container">',
    '<div class="home-featured" id="home-featured" hidden></div>',
    '<section class="home-feed-glimpse" id="home-feed-glimpse" aria-label="Feed"><div id="home-feed-glimpse-list" class="home-feed-glimpse-list is-ready">',
    '<div class="home-fg-list"><a class="home-fg-card" href="#legacy"><strong class="home-fg-title">A Live update</strong><span class="home-fg-text">The earlier Live feed card stays readable.</span></a></div>',
    '<div id="shared-glimpse"></div></div></section>',
    '<aside class="ovfd-post" id="unrelated">A Shared card outside the Home feed</aside></div>',
].join('');

function boot() {
    window.esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const get = window.fetch.bind(window);
    window.fetch = (input, options) => {
        const url = new URL(input, location.href);
        if (url.origin === location.origin) return get(input, options);
        if (url.hostname === 'openvibe.network' && url.pathname === '/api/frame/feed') return Promise.resolve(Response.json({
            items: [{ id: 'f:live:post:fixture', site: 'live', kind: 'post', site_name: 'OpenVibe.Live',
                title: 'A post from the Shared Feed', text: 'Activity from the same site-wide feed.',
                url: 'https://openvibe.live/p/fiction', at: '2026-12-18T01:00:00Z' }],
            next_cursor: null,
        }));
        if (url.hostname === 'openvibe.network' && url.pathname === '/api/frame/feed/sites') return Promise.resolve(Response.json({ sites: {} }));
        return Promise.reject(new Error('No external traffic in the Home glass fixture'));
    };
    window.api = (url, options) => fetch('/api' + url, options).then(r => r.json());
    window.OpenVibeHome.feed(document.getElementById('shared-glimpse'), {
        glimpse: 1, moreLabel: 'Open the feed', onMore() {}, views: false,
        sibling: name => '/shared/' + name, mountIcons() {},
    });
    window.homeFeatured.boot(true);
}

const local = new Set(['/css/style.css', '/css/features/home.css', '/css/features/featured.css', '/js/home-featured.js']);
const server = http.createServer((req, res) => {
    const request = new URL(req.url, 'http://fixture');
    const q = request.searchParams;
    const src = q.get('before') === '1' && baseline ? baseline : root;
    const suffix = q.get('before') === '1' ? '?before=1' : '';
    const send = (type, value) => { res.setHeader('Content-Type', type); res.end(value); };
    if (request.pathname === '/') {
        const mode = q.get('theme') === 'light' ? 'light' : 'dark';
        const style = Object.entries(palettes[mode]).map(([name, value]) => name + ':' + value).join(';');
        const links = ['/css/style.css', '/shared/theme-loader.css', '/shared/ov-home.css', '/css/features/home.core.css',
            ...(q.get('core') === '1' ? [] : ['/css/features/home.css']), '/css/features/featured.css'];
        return send('text/html', '<!doctype html><html data-theme-mode="' + mode + '" style="' + style + '"><head>' +
            '<meta name="viewport" content="width=device-width,initial-scale=1">' + links.map(file => '<link rel="stylesheet" href="' + file + suffix + '">').join('') +
            '<style>body{background-image:repeating-linear-gradient(119deg,var(--bg-primary) 0 17px,var(--bg-tertiary) 17px 34px)}' +
            '#page-home .hero{min-height:0;padding-top:10px}.fixture-title{margin:8px 16px;font-size:1rem}</style></head>' +
            '<body><h1 class="fixture-title">OpenVibe.Live Home · local render</h1><main id="page-home" class="page active">' + ui +
            '</main><script src="/shared/ov-home.js"></script><script src="/js/home-featured.js' + suffix + '"></script><script>(' + boot.toString() + ')();</script></body></html>');
    }
    if (request.pathname === '/api/home/featured') return send('application/json', JSON.stringify({
        stream: { id: 44, user_id: 4, username: 'fixture', title: 'Featured channel', protocol: 'webrtc', display_name: 'Fixture' },
        count: 1, next_in_ms: 60000,
    }));
    if (request.pathname === '/api/home/featured/chat') return send('application/json', JSON.stringify({
        stream_id: 44, live: true, available: true, messages: [{ id: 1, username: 'viewer', display_name: 'Viewer', color: '#808080', message: 'Good evening' }],
    }));
    if (request.pathname === '/css/features/home.core.css') {
        const text = fs.readFileSync(path.join(src, 'public/css/features/home.css'), 'utf8');
        const manifest = JSON.parse(fs.readFileSync(path.join(src, 'public/css/critical-home.json'), 'utf8'));
        return send('text/css', extract(text, manifest.selectors, 'features/home.css'));
    }
    if (local.has(request.pathname)) return send(request.pathname.endsWith('.css') ? 'text/css' : 'text/javascript', fs.readFileSync(path.join(src, 'public', request.pathname)));
    if (request.pathname.startsWith('/shared/')) {
        const name = path.basename(request.pathname);
        if (shared.isBrowserFile(name)) return send(name.endsWith('.css') ? 'text/css' : 'text/javascript', fs.readFileSync(shared.path(name)));
    }
    res.statusCode = 404; res.end();
});

function samples(featuredTheme) {
    const find = (sel, text, behind) => {
        const e = document.querySelector(sel);
        const label = text ? e?.querySelector(text) : e;
        // The shared feed and featured chat are populated independently after navigation.
        if (!e || !label) return null;
        const s = getComputedStyle(e), ink = getComputedStyle(label).color;
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        for (const layer of [].concat(behind)) {
            ctx.fillStyle = layer;
            ctx.fillRect(0, 0, 1, 1);
        }
        ctx.fillStyle = s.backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        const background = ctx.getImageData(0, 0, 1, 1).data.slice(0, 3);
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = ink; ctx.fillRect(0, 0, 1, 1);
        const foreground = ctx.getImageData(0, 0, 1, 1).data.slice(0, 3);
        const luminance = c => Array.from(c, n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
            .reduce((total, value, i) => total + value * [.2126, .7152, .0722][i], 0);
        const a = luminance(background), b = luminance(foreground);
        return { filter: s.backdropFilter, background: s.backgroundColor, shadow: s.boxShadow, edge: s.borderTopColor,
            image: s.backgroundImage, contrast: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) };
    };
    const t = getComputedStyle(document.documentElement);
    const bg = t.getPropertyValue('--bg-tertiary').trim();
    let chatBg = t.getPropertyValue('--bg-card').trim();
    const card = document.querySelector('#home-featured .hf');
    if (featuredTheme && card) {
        const [body, bg, primary, secondary] = featuredTheme;
        for (const [name, color] of Object.entries({ '--bg-primary': body, '--bg-card': bg, '--text-primary': primary, '--text-secondary': secondary })) {
            card.style.setProperty(name, color);
        }
        window.dispatchEvent(new Event('ov:theme'));
        chatBg = [body, getComputedStyle(card).backgroundColor];
    }
    const unrelated = document.querySelector('#unrelated');
    const nested = document.querySelector('#shared-glimpse .ovfd-post > .ovfd-card');
    // Site-owned Shared cards lift their title into the header; older renders keep it in the body.
    const shared = find('#shared-glimpse .ovfd-post', '.ovfd-title', bg) ||
        find('#shared-glimpse .ovfd-post', '.ovfd-who > b', bg);
    return {
        stat: find('.hero-stat', '.hero-stat-label', bg),
        legacy: find('.home-fg-card', '.home-fg-text', bg),
        shared,
        chat: find('.hf-livechat', '.hf-lc-head', chatBg),
        chatName: find('.hf-livechat', '.hf-chat-name', chatBg),
        chatInitial: find('.hf-chat-dot', null, chatBg),
        unrelated: unrelated ? getComputedStyle(unrelated).backdropFilter : null,
        nested: nested ? getComputedStyle(nested).backdropFilter : null,
        overflow: document.documentElement.scrollWidth > innerWidth,
    };
}

(async () => {
    server.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    let browser;
    try {
        browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const read = (page, theme = null) => page.evaluate('(' + samples.toString() + ')(' + JSON.stringify(theme) + ')');
        const hasAll = s => s.stat && s.legacy && s.shared && s.chat &&
            s.chatName && s.chatInitial && s.unrelated !== null && s.nested !== null;
        for (const before of baseline ? [true, false] : [false]) {
            for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
                const context = await browser.newContext();
                try {
                    const page = await h.openPage(browser, context, { width, height: 900 });
                    const baseUrl = url + '/?theme=' + theme + (before ? '&before=1' : '');
                    await page.goto(baseUrl, { maxMs: 8000 });
                    let measured;
                    await h.eventually(async () => { measured = await read(page); assert.ok(hasAll(measured), 'waiting for glass fixture: ' + JSON.stringify(measured)); }, { timeout: 5000 });
                    if (!before) {
                        assert.equal(measured.overflow, false);
                        for (const key of ['stat', 'legacy', 'shared', 'chat']) {
                            const s = measured[key];
                            assert.match(s.filter, /blur\(14px\) saturate\(1\.4\)/);
                            assert.match(s.image, /linear-gradient/);
                            assert.notEqual(s.shadow, 'none');
                            assert.ok(s.contrast >= 4.5, key + ' contrast ' + s.contrast);
                        }
                        assert.ok(measured.chatName.contrast >= 4.5, 'chat name contrast ' + measured.chatName.contrast);
                        assert.ok(measured.chatInitial.contrast >= 4.5, 'chat initial contrast ' + measured.chatInitial.contrast);
                        assert.equal(measured.unrelated, 'none');
                        assert.equal(measured.nested, 'none', 'a Shared post does not blur both layers');
                    }
                    if (evidence) {
                        const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
                        fs.writeFileSync(path.join(evidence, (before ? 'before' : 'after') + '-' + width + '-' + theme + '.png'), Buffer.from(shot.data, 'base64'));
                    }
                    console.log('home glass ' + JSON.stringify({ before, width, theme, measured }));
                    if (!before && width === 390 && theme === 'light') {
                        await page.evaluate("document.querySelector('.hero-stats').classList.add('is-swapping')");
                        const swapping = await read(page);
                        assert.equal(swapping.stat.filter, 'none', 'there is no active filter while the stat board changes height');
                        assert.notEqual(swapping.chat.filter, 'none', 'no unrelated style changes outside the board');
                        // Calm and Off motion ask for solid surfaces too (openvibe-shared 4.504, ov-home.css), not only the window style.
                        // All four Home surfaces, blur and see-through alike. Polled: the board's tile may still be
                        // fading to solid from the swap above, at full motion.
                        await page.evaluate("document.documentElement.dataset.ovMotion='off'");
                        await h.eventually(async () => {
                            const still = await read(page);
                            for (const key of ['stat', 'legacy', 'shared', 'chat']) {
                                assert.equal(still[key].filter, 'none', key + ' has no blur under Off motion');
                                assert.doesNotMatch(still[key].background, /\/\s*0\.\d|rgba/, key + ' is solid under Off motion: ' + still[key].background);
                            }
                        }, { timeout: 5000 });
                        await page.evaluate("delete document.documentElement.dataset.ovMotion;document.documentElement.dataset.ovWindow='solid'");
                        // With motion back on the surfaces fade to solid, so this waits for the end of the fade.
                        await h.eventually(async () => {
                            const solid = await read(page);
                            for (const key of ['stat','legacy','shared','chat']) {
                                assert.equal(solid[key].filter, 'none');
                                assert.equal(solid[key].image, 'none');
                                assert.doesNotMatch(solid[key].background, /\/\s*0\.\d|rgba/);
                            }
                        }, { timeout: 5000 });
                        await page.goto(baseUrl + '&core=1', { maxMs: 8000 });
                        await h.eventually(async () => {
                            const core = await read(page); assert.ok(hasAll(core), 'waiting for first-paint glass fixture: ' + JSON.stringify(core));
                            for (const key of ['stat','legacy','shared','chat']) assert.match(core[key].filter, /blur\(14px\)/);
                        }, { timeout: 5000 });
                    }
                    if (!before && theme === 'dark') {
                        // The real home test swaps the card's ink immediately without a poll. Recheck
                        // those same light/dark overrides against glass, without booting any services.
                        for (const palette of [['#fff', '#f1f5f9', '#172033', '#374151'], ['#0d1320', '#172033', '#f1f5f9', '#cbd5e1']]) {
                            const swapped = await read(page, palette);
                            assert.ok(swapped.chatName?.contrast >= 4.5, width + ' themed chat name contrast ' + swapped.chatName?.contrast);
                            assert.ok(swapped.chatInitial?.contrast >= 4.5, width + ' themed chat initial contrast ' + swapped.chatInitial?.contrast);
                            console.log('chat theme swap', width, palette[0], swapped.chatName.contrast, swapped.chatInitial.contrast);
                        }
                    }
                } finally { await context.dispose(); }
            }
        }
    } finally {
        await browser?.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
