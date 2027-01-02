'use strict';
// Browser gets the actual featured module/CSS and Express /featured handler. Only local stream,
// media and chat fixtures; no provider, production or network calls beyond loopback.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-featured-rotation-chrome: skipped (no Chrome)'); process.exit(0); }
process.env.NODE_ENV = 'test';
const ROOT = path.join(__dirname, '..');
const db = require('../server/db/database');
const media = require('../server/streaming/media-seen');
const previews = require('../server/media-proxy/live-preview');
const cadence = require('../server/streaming/live-thumb-cadence');
const totals = require('../server/streaming/viewer-totals');
const featured = require('../server/home/routes');
const newest = (id, overview = '') => ({
    id, user_id: id, username: `stream${id}`, display_name: `Stream ${id}`,
    title: `Fixture ${id}`, protocol: 'rtmp', is_live: 1, ai_overview_short: overview,
});
let streams, moment, requests, beforeAdvance;
db.getLiveStreams = async () => streams;
db.getLatestStreamMemory = async (id) => id === 1 ? moment : null;
db.get = async () => null;
media.withMedia = (rows) => rows;
previews.attach = () => {};
cadence.markListed = () => {};
totals.attach = async () => {};
const app = express();
app.get('/', (_req, res) => res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/featured.css"><button id="outside">Outside</button><button id="home-featured-toggle" hidden>Show featured</button>
<section id="home-featured" hidden></section><script>
let clock = Date.now();
Date.now = () => clock;
const interval = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
const managed = new Map(); let timerId = 0;
window.setInterval = (fn, ms, ...args) => {
    if (ms !== 500 && ms !== 30000) return interval(fn, ms, ...args);
    const id = --timerId; managed.set(id, { fn, ms }); return id;
};
window.clearInterval = (id) => { if (id < 0) managed.delete(id); else clear(id); };
window.advance = (ms) => {
    for (let left = ms; left > 0; left -= 500) {
        clock += Math.min(500, left);
        for (const t of [...managed.values()]) if (t.ms === 500) t.fn();
    }
};
window.refresh = () => { for (const t of managed.values()) if (t.ms === 30000) t.fn(); };
window.esc = (s) => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
window.timeAgo = (ms) => 'Captured at ' + ms;
window.api = (url, opts) => fetch('/api' + url, { ...opts, cache: 'no-store' }).then(r => r.json());
HTMLMediaElement.prototype.play = async function () {};
HTMLMediaElement.prototype.pause = function () {};
// The relay delivers its first frame on load: the card offers sound only once it has a picture.
window.flvjs = { isSupported: () => true, createPlayer: () => {
    let video;
    return {
        attachMediaElement(v) { video = v; },
        load() {
            Object.defineProperties(video, { readyState: { value: 2 }, videoWidth: { value: 640 }, videoHeight: { value: 360 } });
            video.dispatchEvent(new Event('loadeddata'));
        },
        on(){}, pause(){}, unload(){}, detachMediaElement(){}, destroy(){},
    };
} };
</script><script src="/home-featured.js"></script><script>homeFeatured.boot(true);</script>`));
app.get('/home-featured.js', (_req, res) => res.type('js').send(fs.readFileSync(path.join(ROOT, 'public/js/home-featured.js'))));
app.get('/featured.css', (_req, res) => res.type('css').send(fs.readFileSync(path.join(ROOT, 'public/css/features/featured.css'))));
app.get('/api/home/featured/chat', (_req, res) => res.json({ available: true, messages: [] }));
app.use('/api/home', async (req, _res, next) => {
    if (req.path === '/featured') requests.push(req.originalUrl);
    if (req.path === '/featured' && req.query.not && beforeAdvance) await beforeAdvance;
    next();
}, featured);

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    let browser;
    try {
        browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) {
            streams = [newest(1)];
            moment = null;
            requests = [];
            beforeAdvance = null;
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width, height: 844 });
            const view = () => p.evaluate(`(() => {
                const next = document.querySelector('.hf-next');
                const toggle = document.querySelector('.hf-auto');
                return {
                    id: document.querySelector('.hf')?.dataset.streamId,
                    next: next && !next.hidden, count: next?.textContent.trim(),
                    toggle: toggle && !toggle.hidden, auto: toggle?.getAttribute('aria-label'),
                    stamp: document.querySelector('.hf-now-head span')?.textContent || '',
                    now: document.querySelector('.hf-now-v')?.textContent || '',
                    sound: document.querySelector('.hf-sound')?.getAttribute('aria-pressed'),
                    focus: document.activeElement?.className,
                };
            })()`);
            const wait = (check) => h.eventually(async () => check(await view()), { timeout: 5000 });
            const refresh = () => p.evaluate('refresh()');
            const tick = (ms) => p.evaluate(`advance(${ms})`);
            const click = (sel) => p.evaluate(`document.querySelector('${sel}').click()`);
            const unfocus = () => p.evaluate('document.querySelector("#outside").focus()');
            const hover = (on) => p.evaluate(`document.getElementById('home-featured').dispatchEvent(new PointerEvent('${on ? 'pointerenter' : 'pointerleave'}', { pointerType: 'mouse' }))`);
            const switches = () => requests.filter(x => x.includes('?not=')).length;
            await p.goto(base + '/', { maxMs: 10000 });
            await wait(v => { assert.equal(v.id, '1'); assert.equal(v.next, false); assert.equal(v.toggle, false); assert.equal(v.now, ''); });

            // First moment on a card with no existing Right now row; then expiry restores its latest overview.
            const time = new Date(Date.now() - 30000).toISOString();
            moment = { captured_at: time, description: 'A fresh moment. — heard: Internal transcript.' };
            await refresh();
            await wait(v => { assert.equal(v.now, 'A fresh moment.'); assert.equal(v.stamp, 'Captured at ' + time); });
            moment = { captured_at: new Date(Date.now() - 600000).toISOString(), description: 'Expired moment.' };
            streams = [newest(2), newest(1, 'The current summary.')];
            await refresh();
            await wait(v => {
                assert.equal(v.id, '1');
                assert.equal(v.now, 'The current summary.');
                assert.equal(v.stamp, '');
                assert.equal(v.next, true);
                assert.match(v.count, /2 live/);
            });
            assert.ok(requests.includes('/api/home/featured?current=1'), 'refresh pins the current stream');

            // Neither a hover nor playing audio lets the clock or ordinary refresh select a different stream.
            await hover(true);
            await tick(20000);
            await refresh();
            await wait(v => assert.equal(v.id, '1'));
            assert.equal(switches(), 0);
            await hover(false);
            assert.ok(await p.evaluate(`!document.querySelector('.hf-media video') && !!document.querySelector('.hf-frame')`), 'a picture until somebody asks for more');
            await click('.hf-peek');
            await wait(v => assert.equal(v.sound, 'false', 'the relay has a picture and offers Unmute'));
            await click('.hf-sound');
            await wait(v => assert.equal(v.sound, 'true'));
            await tick(20000);
            await refresh();
            await wait(v => assert.equal(v.id, '1'));
            assert.equal(switches(), 0);
            await click('.hf-sound');

            // Manual keyboard Next works and restores Next focus after changing the preview.
            await click('.hf-auto');
            await wait(v => assert.equal(v.auto, 'Resume automatic switching'));
            await p.evaluate('document.querySelector(".hf-next").focus()');
            await wait(v => assert.match(v.focus, /hf-next/));
            await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
            await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            await wait(v => { assert.equal(v.id, '2', JSON.stringify({ v, requests, errors: p.state.errors })); assert.match(v.focus, /hf-next/); });
            assert.equal(switches(), 1);
            await unfocus();
            await tick(20000);
            assert.equal(switches(), 1, 'manual pause survives a rerender and blur');

            // 2→1 removes Next and repairs its focus; 1→2 restores the same live controls.
            await p.evaluate('document.querySelector(".hf-next").focus()');
            streams = [newest(2)];
            await refresh();
            await wait(v => { assert.equal(v.next, false); assert.equal(v.toggle, false); assert.match(v.focus, /hf-watch/); });
            streams = [newest(2), newest(1)];
            await refresh();
            await wait(v => { assert.equal(v.next, true); assert.match(v.count, /2 live/); });
            await unfocus();
            await click('.hf-auto');
            await wait(v => assert.equal(v.auto, 'Pause automatic switching'));

            // A focus/hover that begins during an auto request prevents a late response changing the card.
            let release;
            beforeAdvance = new Promise(r => { release = r; });
            await tick(13999);
            assert.equal(switches(), 1, 'no switch before fourteen seconds');
            await tick(500);
            await h.eventually(() => assert.equal(switches(), 2), { timeout: 5000 });
            await hover(true);
            release();
            beforeAdvance = null;
            await p.evaluate('new Promise(resolve => setTimeout(resolve, 300))');
            await wait(v => assert.equal(v.id, '2'));
            await hover(false);
            await tick(14000);
            await wait(v => assert.equal(v.id, '1'));

            // Reduced motion keeps manual Next but does not rotate.
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            await wait(v => { assert.equal(v.toggle, false); assert.equal(v.next, true); });
            const before = switches();
            await tick(20000);
            assert.equal(switches(), before);
            assert.equal((await view()).id, '1');
            await ctx.dispose();
            console.log(`home-featured-rotation-chrome: ${width}px, pinned refresh, 14s, pause/focus, live counts and fresh moment`);
        }
    } finally {
        await browser?.close();
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
