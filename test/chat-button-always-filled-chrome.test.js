'use strict';
// The channel's chat button on a phone is never an empty shape (the owner, 12-21, from openvibe.live/@alex/irl: "most of
// the time it's just blank for some reason"). Its marks slid through a small window that hid them; once a mark was
// outside it, the shared rule that pauses endless animations of things off the screen paused it there, for good.
// In Chrome at 390 px, with the button's own markup, channel.css and Shared's theme-loader: at every moment of its loop
// a mark is on the bubble and inside it, nothing on it is ever paused as off screen, it stands above the app bar and
// takes the tap, and opening the chat leaves its marks as they are. From the first frame too: the typing dots are CSS
// alone, and the other marks only join once the real glyph script has drawn them (late here, as on a slow phone; never in
// the second page). Turned on its side, the button is the corner's 44 px and the unread number is whole.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));

// chat.js swaps the one icon of a plain chat button for a close mark; this button's marks are its own.
const chat = read('public/js/chat.js');
assert.ok(!/ch-fab-icons/.test(chat + read('public/fragments/channel.html') + read('public/css/features/channel.css')), 'the sliding window is gone');
assert.strictEqual((chat.match(/fab\.classList\.contains\('ch-fab'\) \? null : fab\.querySelector\('i'\)/g) || []).length, 2, 'opening the chat, and turning the phone, leave its marks alone');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-button-always-filled-chrome: skipped (no Chrome)');
    process.exit(0);
}
const button = (/<button class="mobile-chat-toggle ch-fab"[\s\S]*?<\/button>/.exec(read('public/fragments/channel.html')) || [])[0];
const reopen = (/<button type="button" class="ch-chat-reopen"[\s\S]*?<\/button>/.exec(read('public/fragments/channel.html')) || [])[0];
assert.ok(button && reopen, 'both chat buttons are in the channel page');
// 12-22 (the owner, live on his phone: "what happened to our cool animation"): the offline page had the bubble, a live one
// with its chat folded still had a plain circle in the same corner. One face, and the same one.
const facesOf = (b) => (/<span class="ch-fab-back"[\s\S]*<\/span>\s*(?=<span class="mobile-chat-badge")/.exec(b) || [''])[0].replace(/>\s+</g, '><').trim();
assert.ok(facesOf(button).length > 200 && facesOf(button) === facesOf(reopen), 'the two buttons wear the same face');
const html = `<!doctype html><html class="ov-has-appbar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/public/css/style.css"><link rel="stylesheet" href="/public/css/features/channel.css"><link rel="stylesheet" href="/shared/theme-loader.css">
<style>:root{--ovnav-appbar-h:58px}#bar{position:fixed;left:0;right:0;bottom:0;height:58px;z-index:9999;background:#111}</style><script src="/shared/theme-loader.js"></script></head>
<body><section id="page-channel" class="page active"><main style="height:2000px"></main>${button}</section><nav id="bar"></nav>
<script>
// Every frame from the first one with the button: how much of a mark is there, the button's own fading included.
window.__seen = [];
(function look() {
    const fab = document.getElementById('mobile-chat-toggle'), whole = Number(getComputedStyle(fab).opacity);
    window.__seen.push([Math.round(performance.now()), Math.max(...[...fab.querySelectorAll('.ch-fab-face')].map((f) => (f.matches('.ch-fab-talk') || f.querySelector('svg') ? Number(getComputedStyle(f).opacity) * whole : 0)))]);
    if (performance.now() < 20000) requestAnimationFrame(look);
})();
</script><script async src="/shared/ov-glyphs.js?LATE"></script></body></html>`;
const LATE_MS = 1200;
const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const file = url.startsWith('/shared/') ? path.join(shared, path.basename(url)) : url.startsWith('/public/') ? path.join(root, path.normalize(url)) : null;
    // The glyph script: late on the first page, never on the second.
    if (/ov-glyphs\.js\?never/.test(req.url)) { res.writeHead(503); return res.end(); }
    if (/ov-glyphs\.js\?late/.test(req.url)) { setTimeout(() => { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(fs.readFileSync(file)); }, LATE_MS); return undefined; }
    if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(file)); }
    if (url !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url.includes('live')) return res.end(html.replace('?LATE', '').replace('<body>', '<body class="on-channel-live">').replace('class="page active"', 'class="page active ch-is-live chat-collapsed"').replace(button, button + reopen.replace(' hidden>', '>')));
    return res.end(html.replace('?LATE', req.url.includes('never') ? '?never' : '?late'));
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-filled-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 390, height: 844 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
        await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.querySelectorAll('#mobile-chat-toggle .ch-fab-face > i > svg').length`), 3, 'the glyph script draws the three marks'), { timeout: 8000 });
        // Past Shared's first look for things to pause (1.5 s): the rule is running, and it leaves the button alone.
        const paused = JSON.parse(await p.evaluate(`new Promise((ok) => setTimeout(() => {
            const fab = document.getElementById('mobile-chat-toggle');
            ok(JSON.stringify({ off: [fab, ...fab.querySelectorAll('*')].filter((n) => n.hasAttribute('data-ov-offscreen')).length,
                moving: fab.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length }));
        }, 2300))`));
        assert.strictEqual(paused.off, 0, 'nothing on the button is paused as off screen');
        assert.ok(paused.moving >= 7, `its marks move: ${paused.moving} animations run`);
        const first = JSON.parse(await p.evaluate('JSON.stringify(window.__seen)'));
        assert.ok(first.length > 20 && first.every(([, o]) => o >= 0.95), `a mark is there in every frame from the first one: ${JSON.stringify(first.filter(([, o]) => o < 0.95).slice(0, 5))}`);
        // The whole loop, a twentieth of a second at a time: which mark shows, how much, and whether it is on the bubble.
        const loop = JSON.parse(await p.evaluate(`(() => {
            const fab = document.getElementById('mobile-chat-toggle'), bubble = fab.querySelector('.ch-fab-bubble').getBoundingClientRect();
            const faces = [...fab.querySelectorAll('.ch-fab-face')], runs = faces.map((f) => f.getAnimations()[0]);
            runs.forEach((a) => a.pause());
            const at = [], out = [];
            for (let t = 0; t < 12000; t += 50) {
                runs.forEach((a) => { a.currentTime = 12000 + t; });
                const shown = faces.map((f) => Number(getComputedStyle(f).opacity));
                at.push(shown);
                faces.forEach((f, i) => { const r = f.getBoundingClientRect(); if (shown[i] > .05 && (r.left < bubble.left || r.right > bubble.right || r.top < bubble.top || r.bottom > bubble.bottom)) out.push([t, i]); });
            }
            return JSON.stringify({ at, out });
        })()`));
        const best = loop.at.map((s) => Math.max(...s));
        assert.ok(best.every((o) => o >= 0.95), `one mark is solid at every moment, the changes included: least ${Math.min(...best)}`);
        const two = loop.at.filter((s) => s.filter((o) => o > 0.05).length > 1).length * 50;
        assert.ok(two <= 1400, `and two are only seen while they change places: ${two} ms of 12 s`);
        assert.ok([0, 1, 2, 3].every((i) => loop.at.some((s) => s[i] === 1)), 'and each of the four has its turn');
        assert.deepStrictEqual(loop.out, [], 'no mark leaves the bubble');
        const place = JSON.parse(await p.evaluate(`JSON.stringify((() => {
            const b = document.getElementById('mobile-chat-toggle').getBoundingClientRect(), top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
            return { w: b.width, h: b.height, bottom: b.bottom, right: b.right, hit: !!(top && top.closest('#mobile-chat-toggle')), wide: document.documentElement.scrollWidth };
        })())`));
        assert.ok(place.w >= 44 && place.h >= 44 && place.hit, 'a thumb-sized button that takes its own tap');
        assert.ok(place.bottom <= 844 - 58 && place.right <= 390 && place.wide <= 390, `above the app bar and on the screen: ${JSON.stringify(place)}`);
        // With motion Off the typing dots stand still, plainly there.
        const still = JSON.parse(await p.evaluate(`(() => { document.documentElement.setAttribute('data-ov-motion', 'off');
            return JSON.stringify([...document.querySelectorAll('.ch-fab-face')].map((f) => Number(getComputedStyle(f).opacity))); })()`));
        assert.deepStrictEqual(still, [1, 0, 0, 0], 'motion Off keeps the dots');
        // The phone on its side: the button is the top right corner's 44 px (12-27: the bubble's own 58 px won there), its
        // mark on the bubble and its number whole. Measured once the number has come in: in its first frame it is still
        // 18 px lower and smaller, which is not where it stands.
        await p.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: true });
        const side = JSON.parse(await p.evaluate(`(async () => {
            document.documentElement.removeAttribute('data-ov-motion');
            const fab = document.getElementById('mobile-chat-toggle'), b = document.getElementById('mobile-chat-badge'); b.style.display = ''; b.textContent = '99+';
            await Promise.all([...fab.getAnimations(), ...b.getAnimations()].map((a) => a.finished));   // their entrances, motion on again
            const r = fab.getBoundingClientRect(), q = b.getBoundingClientRect(), d = fab.querySelector('.ch-fab-talk').getBoundingClientRect(), bubble = fab.querySelector('.ch-fab-bubble').getBoundingClientRect();
            return JSON.stringify({ w: r.width, h: r.height, top: r.top, right: r.right, screen: document.documentElement.clientWidth, badge: { top: q.top, right: q.right, w: q.width, h: q.height },
                dots: d.width > 10 && d.left >= bubble.left && d.right <= bubble.right && d.top >= bubble.top && d.bottom <= bubble.bottom });
        })()`));
        assert.deepStrictEqual([side.w, side.h], [44, 44], `turned on its side the button is the corner's 44 px: ${JSON.stringify(side)}`);
        assert.ok(side.top >= 0 && side.right <= side.screen && side.dots, `in the corner, its mark on the bubble: ${JSON.stringify(side)}`);
        assert.ok(side.badge.w > 0 && side.badge.top >= 0 && side.badge.top <= 6 && side.badge.right <= side.screen && side.badge.right >= side.screen - 6 && side.badge.h <= side.h * 0.6,
            `the unread number is whole, at the corner, and smaller than the button: ${JSON.stringify(side)}`);
        await p.close();
        // The glyph script never comes: the dots stay, solid, and nothing takes a turn with an empty mark.
        const bare = await h.openPage(browser, context, { width: 390, height: 844 });
        await bare.goto(`http://127.0.0.1:${server.address().port}/?never`, { maxMs: 5000 });
        const alone = JSON.parse(await bare.evaluate(`JSON.stringify({ seen: window.__seen, turns: [...document.querySelectorAll('.ch-fab-face')].filter((f) => f.getAnimations().length).length })`));
        assert.ok(alone.seen.length > 5 && alone.seen.every(([, o]) => o >= 0.95) && alone.turns === 0, `without glyphs the dots stand: ${JSON.stringify([alone.turns, alone.seen.filter(([, o]) => o < 0.95).slice(0, 3)])}`);
        await bare.close();
        // A live channel with its chat folded, on a phone: the bubble, its marks moving; on a desktop the tab at the edge.
        const live = await h.openPage(browser, context, { width: 390, height: 844 });
        await live.goto(`http://127.0.0.1:${server.address().port}/?live`, { maxMs: 5000 });
        const folded = `JSON.stringify((() => { const b = document.getElementById('ch-chat-reopen'), q = (s) => { const n = b.querySelector(s), r = n.getBoundingClientRect(); return getComputedStyle(n).display !== 'none' && r.width > 2; };
            const r = b.getBoundingClientRect(); return { w: r.width, h: r.height, right: innerWidth - r.right, bg: getComputedStyle(b).backgroundImage + getComputedStyle(b).backgroundColor, bubble: q('.ch-fab-bubble'), circle: q('.fa-comments'), word: q('.ch-reopen-word'),
                turns: [...b.querySelectorAll('.ch-fab-face')].filter((f) => f.getAnimations().some((x) => x.playState === 'running')).length, off: b.querySelectorAll('[data-ov-offscreen]').length, other: getComputedStyle(document.getElementById('mobile-chat-toggle')).display }; })())`;
        await h.eventually(async () => {
            const f = JSON.parse(await live.evaluate(folded));
            assert.deepStrictEqual([f.w, f.h, f.bubble, f.circle, f.word, f.turns, f.off, f.other], [58, 58, true, false, false, 4, 0, 'none'], `live, folded, on a phone: the same bubble (${JSON.stringify(f)})`);
        }, { timeout: 8000 });
        await live.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
        const wide = JSON.parse(await live.evaluate(folded));
        assert.deepStrictEqual([wide.bubble, wide.circle, wide.word, wide.right < 20], [false, true, true, true], `a desktop keeps the tab at the window's edge (${JSON.stringify(wide)})`);
        console.log(`chat-button-always-filled-chrome: a solid mark in all ${first.length} first frames and through the whole loop (${two} ms of changes in 12 s), with late glyphs and with none`);
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
