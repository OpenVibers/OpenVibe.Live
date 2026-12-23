'use strict';
/**
 * The real /broadcast page on a phone, signed in as the slot's owner, with the app's floating navigation loaded: the
 * app bar, the navbar, and the Dock (openvibe-shared dock.js) with an agent waiting, so its bubble "An agent is waiting
 * for your answer" shows (plan 70, "Keep live Studio controls usable around the picture", 12-22). At 360 and 390 px:
 *
 *   - Go live page: the Go Live bar sits whole above the app bar, clear of the Dock's bubble, and its buttons take
 *     their own taps; nothing on the page stays under the bar, the app bar or the navbar at every scroll position.
 *   - Private test (Test privately, _glTestPrivately with the card's camera on): opened while the bubble is up, no piece
 *     of the app's navigation is over its controls; ended, the bubble is back under the navbar.
 *   - Live studio: an inert, authorized synthetic session (the owner's own live stream row, a canvas camera with no
 *     microphone, handed to the page's own resumeStreamView; nothing is sent, no stream starts) opens the studio while
 *     the bubble is still up. No piece of the app's navigation is drawn over a studio control, its "No microphone"
 *     warning or its chat input, and each of them takes its own tap.
 *
 * Before the fix the bubble stayed over the studio's "No microphone" warning (and at 360 px the viewer count) for its
 * 6.5 s (a tap on it asks for the menu).
 *
 *   node --import ./test/helpers/pg-preload.mjs test/studio-floating-nav-chrome.test.js
 */
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
const { afterPaint, captureTimer, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('studio-floating-nav-chrome: skipped (no Chrome)'); process.exit(0); }

const SEED = `(async () => {
    const db = require('./server/db/database');
    await db.initDb();
    const owner = async (u) => {
        await db.createUser({ username: u, password_hash: 'x', display_name: u, email: u + '@example.test', stream_key: null });
        const id = (await db.get('SELECT id FROM users WHERE username = ?', [u])).id;
        await db.run("UPDATE users SET role = 'streamer' WHERE id = ?", [id]);
        const ch = await db.ensureChannel(id);
        await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (?, 'network', ?, ?)", [id, String(9000 + id), u]);
        const slot = await db.createManagedStream({ user_id: id, channel_id: ch.id, slug: 'cam', title: 'Phone cam', protocol: 'webrtc', streaming_method: 'browser', stream_key: u + '-slot-key' });
        return { id, username: u, channel: ch.id, slot: Number(slot.lastInsertRowid) };
    };
    const ready = await owner('readyowner');
    const live = await owner('liveowner');
    live.stream = Number((await db.createStream({ user_id: live.id, channel_id: live.channel, managed_stream_id: live.slot, title: 'Phone cam', protocol: 'webrtc' })).lastInsertRowid);
    return { ready, live };
})()`;

// The app's floating navigation, as drawn by openvibe-shared (navbar.js, appbar.js, dock.js).
const NAV = '.ovnav-appbar, .openvibe-navbar, .ovnav-callout, .ovs.is-open';

/** Every control on the page that is ever on screen, unclipped, is clear of the fixed bars at some scroll position. The
 *  Dock's bubble is not a bar: on this page it points at the menu button the navbar shows, and leaves by itself. */
const SWEEP = `(async () => {
    const fixed = '.ovnav-appbar, .openvibe-navbar, .ovs.is-open, #gl-go-bar';
    const clipped = (e, x, y) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowY === 'visible' && getComputedStyle(p).overflowX === 'visible') continue;
        const r = p.getBoundingClientRect(); if (x < r.left || x > r.right || y < r.top || y > r.bottom) return true; } return false; };
    const name = (e) => e.id || e.getAttribute('aria-label') || e.textContent.trim().replace(/\\s+/g, ' ').slice(0, 40) || e.className;
    const seen = new Map(), clear = new Set();
    const max = document.documentElement.scrollHeight - innerHeight;
    const ys = []; for (let y = 0; y < max; y += 100) ys.push(y); ys.push(Math.max(0, max));
    for (const y of ys) {
        window.scrollTo({ top: y, behavior: 'instant' });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        for (const e of document.querySelectorAll('#page-broadcast :is(button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button])')) {
            if (e.closest('#gl-go-bar')) continue;
            const r = e.getBoundingClientRect(), s = getComputedStyle(e);
            if (r.width < 4 || r.height < 4 || s.visibility === 'hidden' || s.pointerEvents === 'none') continue;
            const x = r.left + r.width / 2, y2 = r.top + r.height / 2;
            if (x < 0 || x >= innerWidth || y2 < 0 || y2 >= innerHeight || clipped(e, x, y2)) continue;
            const top = document.elementFromPoint(x, y2);
            const cover = top && !e.contains(top) && top.closest(fixed);
            if (!seen.has(e)) seen.set(e, '');
            if (!cover) clear.add(e); else seen.set(e, (cover.id || String(cover.className).split(' ')[0]) + ' at scroll ' + Math.round(scrollY));
        }
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
    return JSON.stringify({ checked: seen.size, never: [...seen].filter(([e]) => !clear.has(e)).map(([e, why]) => name(e) + ' under ' + why) });
})()`;

const BOX = `const box = (e) => { if (!e) return null; const s = getComputedStyle(e), r = e.getBoundingClientRect();
    if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0 || r.height === 0) return null;
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
  const takes = (e) => { const r = e.getBoundingClientRect(); const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!t && (t === e || e.contains(t)) ? true : (t ? (t.id || String(t.className).slice(0, 40)) : 'nothing'); };
  const nav = [...document.querySelectorAll(${JSON.stringify(NAV)})].map((e) => [e.className.split(' ')[0], box(e)]).filter(([, b]) => b);`;

const overlap = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;
const px = (b) => `${Math.round(b.l)},${Math.round(b.t)} ${Math.round(b.w)}×${Math.round(b.h)}`;

/** A phone tab signed in as `who`, with the Dock answering "an agent waits" and its bubble held until the test lets go. */
async function phone(browser, srv, keys, who, width, height, writes) {
    const page = await h.openPage(browser, await browser.newContext(), { width, height });
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    const token = keys.sign({ sub: String(9000 + who.id), id: 9000 + who.id, username: who.username, role: 'streamer' });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('ov_token', ${JSON.stringify(token)});` });
    // The bubble leaves after 6.5 s by itself (dock.js sayWaiting): hold it, so the studio opens under it every time.
    await captureTimer(page, { kind: 'timeout', period: 6500, contains: 'is-going', manual: true });
    page.on('Fetch.requestPaused', (p) => {
        const cors = [{ name: 'Access-Control-Allow-Origin', value: srv.base }, { name: 'Access-Control-Allow-Headers', value: 'authorization, accept' },
            { name: 'Access-Control-Allow-Methods', value: 'GET' }];
        const reply = p.request.method === 'OPTIONS' ? { responseCode: 204, responseHeaders: cors }
            : { responseCode: 200, responseHeaders: cors.concat([{ name: 'Content-Type', value: 'application/json' }]),
                body: Buffer.from(JSON.stringify({ state: {}, counts: { waiting: 1 } })).toString('base64') };
        page.send('Fetch.fulfillRequest', { requestId: p.requestId, ...reply }).catch(() => {});
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://openvibe.network/api/v1/me/dock*' }] });
    // Inert: nothing may start or change a stream, and no publishing socket opens.
    page.on('Network.requestWillBeSent', (p) => {
        if (/\/api\/streams/.test(p.request.url) && !/^(GET|HEAD|OPTIONS)$/.test(p.request.method)) writes.push(`${p.request.method} ${p.request.url}`);
    });
    page.on('Network.webSocketCreated', (p) => { if (/\/ws\/(broadcast|call)/.test(p.url)) writes.push(`WebSocket ${p.url}`); });
    // Signed in, the page shows its address as /@name/studio (app.js showStudioAddress): /broadcast alone is ready only
    // when the poll beats that replaceState, and a slower machine waits out the timeout on a page that is up.
    await gotoReady(page, srv.base + '/broadcast', { timeout: 20000, canonicalPath: `/@${encodeURIComponent(who.username)}/studio`, mounted: '#page-broadcast.active' });
    await h.eventually(async () => assert.ok(await page.evaluate(`(() => !!document.querySelector('#page-broadcast.active')
        && !!document.querySelector('.ovnav-callout') && !!document.querySelector('.openvibe-navbar [data-ov-status="waiting"]'))()`),
    `${width}: the broadcast page is up and the Dock says an agent waits`), { timeout: 20000 });
    return page;
}

(async () => {
    const tmp = crawl.tempEnv('studio-nav'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-nav-'));
    let browser = null, srv = null;
    try {
        const seeded = await crawl.seed(tmp, SEED);
        const keys = crawl.networkKeys(tmp);
        browser = await h.launch({ tmpDir: dir, args: localChromeArgs });
        srv = await crawl.boot(tmp, keys.env);
        for (const [w, hgt] of [[360, 740], [390, 844]]) {
            const writes = [];
            // ── The Go live page: the Go Live bar ──
            const ready = await phone(browser, srv, keys, seeded.ready, w, hgt, writes);
            await h.eventually(async () => assert.ok(await ready.evaluate("!!document.querySelector('#gl-go-bar #bc-ws-golive-btn') && getComputedStyle(document.getElementById('gl-go-bar')).position === 'fixed'"),
                `${w}: the Go Live bar is pinned at the bottom`), { timeout: 15000 });
            await afterPaint(ready, ['#gl-go-bar', '.ovnav-appbar', '.ovnav-callout']);
            const go = JSON.parse(await ready.evaluate(`JSON.stringify((() => { ${BOX}
                return { vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth, nav,
                    bar: box(document.getElementById('gl-go-bar')), appbar: box(document.querySelector('.ovnav-appbar')),
                    buttons: [...document.querySelectorAll('#gl-go-bar button')].filter(box).map((b) => [b.id, box(b), takes(b)]) }; })())`));
            assert.ok(go.sw <= go.vw, `${w}: no sideways scroll (${go.sw})`);
            assert.ok(go.appbar, `${w}: the app bar is on the Go live page`);
            assert.ok(go.bar && go.bar.t >= 0 && go.bar.b <= go.appbar.t + 0.5, `${w}: the Go Live bar sits whole above the app bar (${go.bar && px(go.bar)} / app bar top ${go.appbar.t})`);
            assert.ok(go.buttons.some(([id]) => id === 'bc-ws-golive-btn'), `${w}: Go Live is in the bar`);
            for (const [id, b, took] of go.buttons) {
                assert.strictEqual(took, true, `${w}: ${id} takes its own tap (${took})`);
                assert.ok(b.h >= 44, `${w}: ${id} is a 44 px target (${px(b)})`);
                for (const [what, n] of go.nav) assert.ok(!overlap(b, n), `${w}: ${what} (${px(n)}) is not over ${id} (${px(b)})`);
            }
            const sweep = JSON.parse(await ready.evaluate(SWEEP, 30000));
            assert.ok(sweep.checked > 10, `${w}: the sweep saw the page's controls (${sweep.checked})`);
            assert.deepStrictEqual(sweep.never, [], `${w}: every control on the Go live page can be scrolled clear of the bars`);

            // ── The private test, opened under the Dock's bubble (its own rule in broadcast.css, body.bc-testing) ──
            const tst = JSON.parse(await ready.evaluate(`(async () => {
                const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
                const g = canvas.getContext('2d'); setInterval(() => { g.fillStyle = '#356'; g.fillRect(0, 0, 640, 360); }, 50);
                _glPv.stream = canvas.captureStream(15);   // the card's camera, as the preview leaves it
                _glTestPrivately();
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                ${BOX}
                const targets = [...document.querySelectorAll('#bcs-test button, #bcs-test .bcs-pill, #bcs-test .bcs-live')]
                    .filter(box).map((e) => [e.dataset.act || e.textContent.trim().slice(0, 30) || e.className, box(e), takes(e)]);
                return JSON.stringify({ on: document.body.classList.contains('bc-testing'), bubble: !!document.querySelector('.ovnav-callout'), nav, targets }); })()`, 15000));
            assert.ok(tst.on, `${w}: the private test is up`);
            assert.ok(tst.bubble, `${w}: the Dock's bubble is still in the page while the private test opens`);
            for (const want of ['End test', 'flip', 'mic', 'cam', 'more', 'Go live now']) {
                assert.ok(tst.targets.some(([id]) => id === want), `${w}: ${want} is in the private test (${tst.targets.map(([id]) => id).join(', ')})`);
            }
            for (const [id, b, took] of tst.targets) {
                for (const [what, n] of tst.nav) assert.ok(!overlap(b, n), `${w}: ${what} (${px(n)}) is drawn over the private test's ${id} (${px(b)})`);
                assert.strictEqual(took, true, `${w}: the private test's ${id} takes its own tap (${took})`);
            }
            // Ended, the page is back with its navbar, and the bubble (still within its 6.5 s) under it, not over it.
            await ready.evaluate("document.querySelector('#bcs-test .bcs-end').click()");
            await afterPaint(ready, ['.ovnav-callout']);
            const back = JSON.parse(await ready.evaluate(`JSON.stringify((() => { ${BOX}
                return { on: document.body.classList.contains('bc-testing'), bubble: box(document.querySelector('.ovnav-callout')), navbar: box(document.querySelector('.openvibe-navbar')) }; })())`));
            assert.ok(!back.on, `${w}: the private test ended`);
            assert.ok(back.navbar && back.bubble && back.bubble.t >= back.navbar.b, `${w}: the bubble is back under the navbar (${back.bubble && px(back.bubble)})`);
            await ready.close();

            // ── The live studio, opened under the Dock's bubble ──
            const live = await phone(browser, srv, keys, seeded.live, w, hgt, writes);
            const opened = JSON.parse(await live.evaluate(`(async () => {
                const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
                const g = canvas.getContext('2d'); setInterval(() => { g.fillStyle = '#356'; g.fillRect(0, 0, 640, 360); }, 50);
                const data = await api('/streams/${seeded.live.stream}');
                const stream = data.stream || data;
                const ss = createStreamState(stream); ss.localStream = canvas.captureStream(15);   // a camera, no microphone
                broadcastState.streams.set(stream.id, ss);
                await resumeStreamView(stream);
                return JSON.stringify({ id: stream.id, owner: stream.user_id, protocol: stream.protocol, live: stream.is_live });
            })()`, 15000));
            assert.strictEqual(opened.id, seeded.live.stream, `${w}: the page opened the owner's own live stream`);
            assert.strictEqual(opened.protocol, 'webrtc');
            await h.eventually(async () => assert.ok(await live.evaluate(`document.body.classList.contains('bc-studio-on') && !!document.getElementById('bc-studio')
                && [...document.querySelectorAll('.bcs-flag')].some((f) => /No microphone/.test(f.textContent))`), `${w}: the studio is up, warning of no microphone`), { timeout: 8000 });
            await afterPaint(live, ['#bc-studio', '#bc-chat-sidebar']);
            const studio = JSON.parse(await live.evaluate(`JSON.stringify((() => { ${BOX}
                const targets = [...document.querySelectorAll('#bc-studio .bcs-top button, #bc-studio .bcs-rail .bcs-btn, #bc-studio .bcs-flag, #bc-chat-input')]
                    .filter(box).map((e) => [e.dataset.act || e.id || e.textContent.trim().slice(0, 30), box(e), takes(e)]);
                return { vw: innerWidth, sw: document.documentElement.scrollWidth, nav, targets, bubble: !!document.querySelector('.ovnav-callout'),
                    goBar: box(document.getElementById('gl-go-bar')) }; })())`));
            assert.ok(studio.bubble, `${w}: the Dock's bubble is still in the page while the studio opens`);
            assert.ok(studio.sw <= studio.vw, `${w}: no sideways scroll in the studio (${studio.sw})`);
            assert.strictEqual(studio.goBar, null, `${w}: the Go Live bar steps aside for the studio`);
            for (const want of ['bcs-end', 'mic', 'cam', 'chat', 'more', 'bc-chat-input']) {
                assert.ok(studio.targets.some(([id]) => id === want), `${w}: ${want} is in the studio`);
            }
            for (const [id, b, took] of studio.targets) {
                for (const [what, n] of studio.nav) assert.ok(!overlap(b, n), `${w}: ${what} (${px(n)}) is drawn over the studio's ${id} (${px(b)})`);
                // A warning is not a control: it is read, so it only has to be seen (its own words, not a bar's, at its centre).
                if (!/No microphone/.test(id)) assert.strictEqual(took, true, `${w}: the studio's ${id} takes its own tap (${took})`);
            }
            assert.deepStrictEqual(writes, [], `${w}: the synthetic session sent nothing`);
            await live.close();
        }
        console.log('studio-floating-nav-chrome: /broadcast at 360 and 390, app bar and Dock loaded: the Go Live bar and the live studio are not covered');
    } finally {
        if (browser) await browser.close();
        if (srv && srv.close) srv.close();
        tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true });
    }
})().then(() => process.exit(0)).catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
