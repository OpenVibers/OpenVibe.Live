'use strict';
// The owner, 12-20 (phone screenshot of Happening Now, "broken default avatar"): a streamer whose picture fails to load
// showed a dark initial on the dark picture background, because the face kept its has-pic class after the image
// failed. A failed picture and no picture at all both show the initial on the person's own colour, and the review
// (12-20) measured white on a white profile colour at 1:1 and on a drawn amber at 1.8:1: the initial must keep 4.5:1
// against every stop of its face's gradient, for explicit and drawn colours, while a picture that loads shows whole.
// The owner, 12-22 ("avatars dont load properly and lots of wasted/blank space and overly padded"): a picture on its way
// left an empty ring for as long as it took, and a card stood 204 px tall for three short lines.
//   node test/home-pulse-face-fallback-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const twitchAvatar = 'https://static-cdn.jtvnw.net/example-profile.png';

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-pulse-face-fallback-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const start = source.indexOf('function _renderHomePulse(');
const end = source.indexOf('/* ── "While you were away"', start);
assert.ok(start >= 0 && end > start, '_renderHomePulse is in app-home.js');
const slice = source.slice(start, end);
// a 2x2 opaque PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<script src="/theme-loader.js"></script><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/home.css">
<style>
:root{--bg-primary:#0a0f1c;--bg-secondary:#131c2e;--bg-card:#131c2e;--bg-tertiary:#243352;--text-primary:#e6edf7;--text-secondary:#96a7c2;--border:#26344d;--accent:#2dd4bf}
body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:Inter,system-ui,sans-serif;padding:16px}
</style></head><body><section id="home-pulse-section"><div id="pulse-grid" class="pulse-grid"></div></section>
<script>${slice}\nwindow._renderHomePulse=_renderHomePulse;</script>
<script>
</script></body></html>`;
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    res.setHeader('Content-Security-Policy', "img-src 'self' data:");
    if (p === '/theme-loader.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(fs.readFileSync(shared.path('theme-loader.js'))); }
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/home.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/home.css'))); }
    if (p === '/missing-avatar.png') { res.writeHead(404); return res.end(); }
    // the first request for this one never gets its body; only a second request is answered
    if (p === '/stuck-avatar.png' && !url.searchParams.has('again')) { res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length }); return res.flushHeaders(); }
    if (p === '/stuck-avatar.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG); }
    if (p === '/ok-avatar.png' || (p === '/api/img-proxy' && url.searchParams.get('url') === twitchAvatar)) {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(PNG);
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pulse-face-')), args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(base, { maxMs: 5000 });
        // Render one LIVE NOW card for a person and measure its face: the text colour against every colour stop of the
        // computed background (var() and color-mix resolved by the browser).
        const measure = `(async (person) => {
            _renderHomePulse({ liveNow: Object.assign({ viewer_count: 5 }, person) });
            const face = () => document.querySelector('#pulse-grid .pulse-fact-face');
            for (let i = 0; i < 60 && face() && face().querySelector('img') && !face().querySelector('img').complete; i++) await new Promise((r) => setTimeout(r, 25));
            await new Promise((r) => setTimeout(r, 60));
            const f = face(); const cs = getComputedStyle(f); const img = f.querySelector('img');
            const toRgb = (t) => { let m = t.match(/^rgba?\\(([\\d.]+)[ ,]+([\\d.]+)[ ,]+([\\d.]+)/); if (m) return [+m[1], +m[2], +m[3]];
                m = t.match(/^color\\(srgb ([\\d.e-]+) ([\\d.e-]+) ([\\d.e-]+)/); if (m) return [m[1] * 255, m[2] * 255, m[3] * 255]; return null; };
            const stops = (cs.backgroundImage.match(/(rgba?\\([^)]*\\)|color\\(srgb [^)]*\\))/g) || []).map(toRgb).filter(Boolean);
            const lum = (c) => c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
            const ink = lum(toRgb(cs.color));
            const ratios = stops.map((c) => { const L = lum(c); return (Math.max(L, ink) + 0.05) / (Math.min(L, ink) + 0.05); });
            return { text: f.textContent.trim(), hasPic: f.classList.contains('has-pic'), imgShown: !!(img && img.naturalWidth > 0 && img.getBoundingClientRect().width >= 30),
                bg: cs.backgroundImage.slice(0, 160), stops: stops.length, min: ratios.length ? Math.min(...ratios) : 0 };
        })`;
        const run = async (person) => p.evaluate(`${measure}(${JSON.stringify(person)})`);

        // A picture that loads: the picture, whole, no letter over it.
        const ok = await run({ username: 'okpic', display_name: 'Okpic', avatar_url: '/ok-avatar.png', profile_color: '#ffffff' });
        assert.ok(ok.hasPic && ok.imgShown && ok.text === '', 'a picture that loads shows whole, no initial: ' + JSON.stringify(ok));
        assert.equal(await p.evaluate(`document.querySelector('.pulse-fact-face img').getAttribute('src')`), '/ok-avatar.png',
            'other avatar sources keep their existing URL');

        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const themed = await h.openPage(browser, context, { width, height: 900 });
            try {
                for (const [theme, mode] of [['paper', 'light'], ['vibe', 'dark']]) {
                    await themed.goto(base + '/?ov-try=' + theme);
                    const label = width + 'px ' + theme;
                    const picture = await themed.evaluate(`${measure}(${JSON.stringify({ username: 'twitch', avatar_url: twitchAvatar })})`);
                    assert.ok(picture.hasPic && picture.imgShown && !picture.text, label + ' loads the Twitch avatar within the image policy');
                    assert.equal(await themed.evaluate('document.documentElement.dataset.themeMode'), mode, label + ' applies the selected theme');
                    assert.ok(await themed.evaluate(`(() => {
                        const oldPicture = document.querySelector('.pulse-fact-face img');
                        _renderHomePulse({ liveNow: {username: 'new', avatar_url: '/ok-avatar.png', viewer_count: 5} });
                        oldPicture.dispatchEvent(new Event('error'));
                        return document.querySelector('.pulse-fact-face img').getAttribute('src') === '/ok-avatar.png';
                    })()`), label + ' discards the old image failure after rendering another person');
                }
            } finally {
                await themed.close();
                await context.dispose();
            }
        }

        // A picture stuck on its way: the person's colour and initial meanwhile, never an empty ring; then the picture.
        const stuck = await p.evaluate(`(async () => {
            _renderHomePulse({ liveNow: { username: 'slow', display_name: 'Slow', viewer_count: 5, avatar_url: '/stuck-avatar.png', profile_color: '#0055aa' } });
            const f = document.querySelector('#pulse-grid .pulse-fact-face');
            const look = () => ({ text: f.textContent.trim(), hasPic: f.classList.contains('has-pic'), colour: /gradient/.test(getComputedStyle(f).backgroundImage) });
            const first = look();
            const until = async (test, ms) => { const end = performance.now() + ms; while (performance.now() < end && !test()) await new Promise((r) => setTimeout(r, 50)); return look(); };
            const waiting = await until(() => f.textContent.trim(), 8000);
            const there = await until(() => f.classList.contains('has-pic'), 20000);
            return { first, waiting, there };
        })()`);
        assert.deepEqual(stuck.first, { text: '', hasPic: false, colour: true }, 'at first the colour, no letter that would flash');
        assert.deepEqual(stuck.waiting, { text: 'S', hasPic: false, colour: true }, 'a slow picture shows the initial on the colour');
        assert.deepEqual(stuck.there, { text: '', hasPic: true, colour: false }, 'the picture, asked for again, takes its place');

        // A card is as tall as its words: the number and what it counts are one line, nothing is cut.
        for (const width of [390, 1280]) {
            const sized = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await sized.goto(base);
            const cards = await sized.evaluate(`(() => {
                const who = { username: 'alex', display_name: 'Alex', avatar_url: '/ok-avatar.png' };
                _renderHomePulse({ liveNow: { ...who, viewer_count: 1 }, justWrapped: { ...who, seconds: 480, peak_viewers: 2 }, streamsDay: { streams: 21, hours: 23.2, channels: 9 },
                    chatDay: { messages: 832, chatters: 32 }, topStreamer: { ...who, hours: 62, peak_viewers: 8 }, topFan: { ...who, points: 10415 } });
                return [...document.querySelectorAll('.pulse-fact-card')].map((c) => { const box = (x) => c.querySelector(x).getBoundingClientRect();
                    const w = c.querySelector('.pulse-fact-context'), n = box('.pulse-fact-number'), t = box('.pulse-fact-context');
                    return { kicker: c.querySelector('.pulse-kicker').textContent, words: w.textContent, height: c.getBoundingClientRect().height, beside: t.left > n.right && t.top < n.bottom && t.bottom > n.top, cut: w.scrollHeight > w.clientHeight + 1 }; });
            })()`);
            assert.equal(cards.length, 6);
            for (const c of cards) assert.ok(c.height <= 136 && c.beside && !c.cut, width + 'px: compact, the words beside the number and whole: ' + JSON.stringify(c));
            assert.equal(cards[0].words, 'viewer watching', 'one viewer is not "1 viewers"');
            await sized.close();
        }

        // A picture that fails, and no picture: the initial reads on its colour (4.5:1 on every stop).
        const colours = ['#ffffff', '#ffd400', '#f5a623', '#ffff00', '#00ff00', '#2dd4bf', '#808080', '#9a9a9a', '#777777', '#6b7280',
            '#ff0000', '#0000ff', '#000000', '#e5e7eb', '#14b8a6'];
        const names = 'abcdefghijklmnopqrstuvwxyz'.split('').map((c) => c + 'viber' + c.charCodeAt(0)).concat(['thatguymarcus21', 'savita', 'alex', 'goosely']);
        const cases = [
            ...colours.map((c) => ({ username: 'broken' + c.slice(1), display_name: 'Broken', avatar_url: '/missing-avatar.png', profile_color: c })),
            ...colours.map((c) => ({ username: 'none' + c.slice(1), display_name: 'None', profile_color: c })),
            ...names.map((n) => ({ username: n, display_name: n })),
            ...names.slice(0, 8).map((n) => ({ username: n, display_name: n, avatar_url: '/missing-avatar.png' })),
        ];
        let worst = { min: 99 };
        for (const person of cases) {
            const m = await run(person);
            assert.ok(!m.hasPic && m.text.length === 1, `${person.username}: the initial stands in for a missing or failed picture: ${JSON.stringify(m)}`);
            assert.ok(m.stops >= 2 && /gradient/.test(m.bg), `${person.username}: the initial sits on the person's colour: ${m.bg}`);
            assert.ok(m.min >= 4.5, `${person.username} (${person.profile_color || 'drawn colour'}${person.avatar_url ? ', failed picture' : ''}): the initial keeps 4.5:1, measured ${m.min.toFixed(2)}:1`);
            if (m.min < worst.min) worst = { min: m.min, who: person.username };
        }
        console.log(`worst contrast ${worst.min.toFixed(2)}:1 (${worst.who}) over ${cases.length} faces`);
        console.log('home-pulse-face-fallback-chrome: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
