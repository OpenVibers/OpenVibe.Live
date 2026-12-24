'use strict';
// Ask 23 (the owner, 12-23, a live channel at 390 and 1280 px): the stream chat's box showed unstyled for the first 0.7 s,
// three grey native buttons stacked under "Send a message…", then the real box with + and the round Send, and the
// text moved. The box's look (Shared ov-composer.css) came only when ov-composer.js had mounted the box and added the
// link itself. Now the chatUI feature names it, so its scripts run once it has loaded, and a channel prefetches it in
// its first response, with chat's scripts. On the real /@name page of a live channel and on Live's own Global
// chat (/chat?classic=1, the same chatUI), with ov-composer.css answered 0.7 s late, every frame from the first paint
// is read: no button in the chat box ever wears the browser's own button background, and the box keeps one height from
// the frame it first shows to the end. Skipped without Chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-composer-first-paint-chrome: skipped (no Chrome)'); process.exit(0); }

const CSS_LATE_MS = 700;
// Every frame: each chat box on screen (the .chat-input-row), its height, whether the shared box is mounted in it, and
// its visible buttons that wear the browser's own button background (a button with every author style reverted).
const SAMPLER = `(() => {
    const frames = window.__ovcFrames = [];
    const tick = () => {
        for (const row of document.querySelectorAll('.chat-input-row')) {
            const r = row.getBoundingClientRect();
            if (!row.getClientRects().length || r.width < 1 || r.bottom < 0 || r.top > innerHeight) continue;
            const ref = document.createElement('button'); ref.style.all = 'revert'; row.appendChild(ref);
            const native = getComputedStyle(ref).backgroundColor; ref.remove();
            const plain = [...row.querySelectorAll('button')].filter((b) => b.getClientRects().length && b.getBoundingClientRect().width > 0
                && getComputedStyle(b).backgroundColor === native).map((b) => b.className || b.getAttribute('aria-label') || 'button');
            frames.push({ t: Math.round(performance.now()), id: (row.querySelector('textarea') || {}).id || '', mounted: !!row.querySelector('form.ovc-v2'), height: Math.round(r.height), plain });
        }
        if (frames.length < 4000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
})()`;

(async () => {
    const tmp = crawl.tempEnv('composer-paint');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-paint-'));
    let browser = null;
    try {
        await crawl.seed(tmp, `(async()=>{const db=require('./server/db/database');await db.initDb();await db.run("INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (2, 'alex', 'Alex', 'alex@x', 'x', 'streamer')");const ch=await db.ensureChannel(2);const slot=await db.createManagedStream({user_id:2,channel_id:ch.id,slug:'irl',title:'Alex live',protocol:'webrtc',stream_key:'alex-slot'});await db.createStream({user_id:2,channel_id:ch.id,managed_stream_id:Number(slot.lastInsertRowid),title:'Alex live',protocol:'webrtc'});return true;})()`);
        browser = await h.launch({ tmpDir: dir });
        const srv = await crawl.boot(tmp);
        // The channel's first response fetches the box's look with chat's scripts, and does not wait for it to paint.
        const first = await srv.request('GET', '/@alex', { timeoutMs: 15000 });
        const link = (first.text.match(/<link[^>]*ov-composer\.css[^>]*>/g) || []);
        assert.equal(link.length, 1, 'the channel page names ov-composer.css once in its first response');
        assert.match(link[0], /rel="prefetch" as="style"/, 'prefetched: it does not hold up the channel\'s first paint');
        for (const [route, input, width] of [['/@alex', 'chat-input', 390], ['/@alex', 'chat-input', 1280], ['/chat?classic=1', 'global-chat-input', 390]]) {
            const at = `${route} at ${width} px`;
            const page = await h.openPage(browser, await browser.newContext(), { width, height: 844, block: ['*://openvibe.network/*', '*://*.openvibe.network/*', '*://openvibe.chat/*'] });
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: SAMPLER });
            // ov-composer.css answers 0.7 s late, as a phone on a slow link fetches it.
            await page.send('Fetch.enable', { patterns: [{ urlPattern: '*ov-composer.css*', requestStage: 'Request' }] });
            const late = [];
            page.on('Fetch.requestPaused', (p) => { late.push(p.request.url); setTimeout(() => page.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {}), CSS_LATE_MS); });
            await page.goto(srv.base + route, { maxMs: 20000 });
            const frames = await page.evaluate(`new Promise((done) => { const t0 = performance.now(); (function wait() {
                const f = document.querySelector('.chat-input-row form.ovc-v2');
                const styled = [...document.styleSheets].some((s) => { try { return /ov-composer/.test(s.href || '') && s.cssRules.length > 0; } catch (e) { return false; } });
                if ((f && styled) || performance.now() - t0 > 12000) setTimeout(() => done(window.__ovcFrames), 400); else setTimeout(wait, 50);
            })(); })`, 20000);
            await page.close();
            assert.ok(late.length >= 1, `${at}: the page fetched ov-composer.css`);
            const box = frames.filter((f) => f.id === input);
            assert.ok(box.some((f) => f.mounted), `${at}: the shared box mounted in the chat`);
            assert.deepEqual(box.filter((f) => f.plain.length).slice(0, 1), [], `${at}: no frame shows a button with the browser's own background (${JSON.stringify(summary(box))})`);
            const heights = [...new Set(box.map((f) => f.height))];
            assert.equal(heights.length, 1, `${at}: the box keeps one height from its first frame (${heights.join(' → ')} px; ${JSON.stringify(summary(box))})`);
        }
        console.log('chat-composer-first-paint-chrome: with ov-composer.css 0.7 s late, the chat box on a live channel (390, 1280) and on Global chat is styled from its first frame and keeps one height');
    } finally {
        if (browser) await browser.close();
        fs.rmSync(dir, { recursive: true, force: true });
        tmp.cleanup();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

function summary(frames) {
    const out = [];
    for (const f of frames) { const k = `${f.id}|${f.mounted}|${f.height}|${f.plain.join(',')}`; const last = out[out.length - 1]; if (!last || last.k !== k) out.push({ k, t: f.t }); }
    return out;
}
