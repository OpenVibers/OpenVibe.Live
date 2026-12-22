'use strict';
// The channel's chat button on a phone is never an empty shape (the owner, 12-21, from openvibe.live/@alex/irl: "most of
// the time it's just blank for some reason"). Its marks slid through a small window that hid them; once a mark was
// outside it, the shared rule that pauses endless animations of things off the screen paused it there, for good.
// In Chrome at 390 px, with the button's own markup, channel.css and Shared's theme-loader: at every moment of its loop
// a mark is on the bubble and inside it, nothing on it is ever paused as off screen, it stands above the app bar and
// takes the tap, and opening the chat leaves its marks as they are.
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
assert.ok(button, 'the button is in the channel page');
const html = `<!doctype html><html class="ov-has-appbar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/public/css/style.css"><link rel="stylesheet" href="/public/css/features/channel.css"><link rel="stylesheet" href="/shared/theme-loader.css">
<style>:root{--ovnav-appbar-h:58px}#bar{position:fixed;left:0;right:0;bottom:0;height:58px;z-index:9999;background:#111}</style><script src="/shared/theme-loader.js"></script></head>
<body><section id="page-channel" class="page active"><main style="height:2000px"></main>${button.replace(/<i data-ov-icon[^>]*><\/i>/g, '<i><svg viewBox="0 0 24 24"><rect width="24" height="24"/></svg></i>')}</section><nav id="bar"></nav></body></html>`;
const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const file = url.startsWith('/shared/') ? path.join(shared, path.basename(url)) : url.startsWith('/public/') ? path.join(root, path.normalize(url)) : null;
    if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(file)); }
    if (url !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(html);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-filled-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 390, height: 844 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
        // Past Shared's first look for things to pause (1.5 s): the rule is running, and it leaves the button alone.
        const paused = JSON.parse(await p.evaluate(`new Promise((ok) => setTimeout(() => {
            const fab = document.getElementById('mobile-chat-toggle');
            ok(JSON.stringify({ off: [fab, ...fab.querySelectorAll('*')].filter((n) => n.hasAttribute('data-ov-offscreen')).length,
                moving: fab.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length }));
        }, 2300))`));
        assert.strictEqual(paused.off, 0, 'nothing on the button is paused as off screen');
        assert.ok(paused.moving >= 7, `its marks move: ${paused.moving} animations run`);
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
        const thin = best.filter((o) => o < 0.6).length * 50;
        assert.ok(thin <= 1000, `a mark is plainly there except in the four quick changes: ${thin} ms of 12 s are thin`);
        let run = 0, longest = 0;
        for (const o of best) { run = o < 0.6 ? run + 50 : 0; longest = Math.max(longest, run); }
        assert.ok(longest <= 250, `and a change takes no longer than a blink: ${longest} ms`);
        assert.ok(loop.at.every((s) => s.filter((o) => o > 0.5).length <= 1), 'never two marks on top of each other');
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
        console.log(`chat-button-always-filled-chrome: four marks in turn, never blank (${thin} ms of changes in 12 s), nothing paused off screen`);
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
