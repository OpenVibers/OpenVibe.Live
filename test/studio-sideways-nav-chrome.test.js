'use strict';
/**
 * The real /broadcast page on a phone held sideways, signed in as the slot's owner, with the app's own navigation loaded
 * (the navbar, the app bar under 760 px, the Dock) (plan 70, "Keep live Studio controls usable around the picture",
 * 12-22: the 360 and 390 px check, now with the phone on its side). At 844x390 and 740x360, in Paper and Vibe:
 *
 *   - Go live page: the Go Live bar sits whole at the bottom (above the app bar where there is one), its buttons are
 *     44 px and take their own taps, there is no sideways scroll, and every control on the page can be scrolled clear
 *     of the navbar, the app bar and the Go Live bar.
 *   - Live studio: an inert, authorized synthetic session (the owner's own live stream row, a canvas camera with no
 *     microphone, handed to the page's own resumeStreamView; nothing is sent, no stream starts). The picture fills the
 *     screen, the app's navigation and the Go Live bar step aside, and every studio control (the top bar, the rail on
 *     the left, the Chat and Viewers tabs and the chat input in the column on the right) is a 44 px target, inside the
 *     screen, apart from the others, and takes its own tap. A finger on Viewers shows who is watching; on Chat, the chat.
 *
 * Before the fix the Chat and Viewers tabs were 40 px tall, the one studio control under 44 px sideways.
 *
 * On a computer (1280x800, a mouse) the full page's Full screen opens the same studio with the chat as a column
 * (body.bcs-columns, its own copy of the tab rules): there too the Chat and Viewers tabs are 44 px and take their clicks.
 *
 *   node test/studio-sideways-nav-chrome.test.js
 */
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
const { afterPaint, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('studio-sideways-nav-chrome: skipped (no Chrome)'); process.exit(0); }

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

// The app's fixed navigation, as drawn by openvibe-shared (navbar.js, appbar.js, its menu sheet).
const NAV = '.ovnav-appbar, .openvibe-navbar, .ovs.is-open';

/** Every control on the page that is ever on screen, unclipped, is clear of the fixed bars at some scroll position. */
const SWEEP = `(async () => {
    const fixed = '.ovnav-appbar, .openvibe-navbar, .ovs.is-open, #gl-go-bar';
    const clipped = (e, x, y) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowY === 'visible' && getComputedStyle(p).overflowX === 'visible') continue;
        const r = p.getBoundingClientRect(); if (x < r.left || x > r.right || y < r.top || y > r.bottom) return true; } return false; };
    const name = (e) => e.id || e.getAttribute('aria-label') || e.textContent.trim().replace(/\\s+/g, ' ').slice(0, 40) || e.className;
    const seen = new Map(), clear = new Set();
    const max = document.documentElement.scrollHeight - innerHeight;
    const ys = []; for (let y = 0; y < max; y += 80) ys.push(y); ys.push(Math.max(0, max));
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

/** A phone held sideways, signed in as `who`, in `theme` (Paper or Vibe, saved on the device as theme-loader.js keeps a
 *  chosen theme, seasonal themes off so Vibe is Vibe on any date: trying one with ?ov-try= adds its Use it / Stop bar
 *  over the Go Live bar), the Dock quiet. */
async function phone(browser, srv, keys, who, width, height, theme, writes, { computer = false } = {}) {
    const page = await h.openPage(browser, await browser.newContext(), { width, height });
    if (!computer) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true,
            screenOrientation: { type: 'landscapePrimary', angle: 90 } });
        await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    }
    const token = keys.sign({ sub: String(9000 + who.id), id: 9000 + who.id, username: who.username, role: 'streamer' });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('ov_token', ${JSON.stringify(token)});
        localStorage.setItem('ov_theme', JSON.stringify({ id: ${JSON.stringify(theme)}, slug: ${JSON.stringify(theme)}, at: Date.now() }));
        localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', at: Date.now() }));` });
    // The Dock asks openvibe.network what waits: nothing does (its bubble on the studio is test/studio-floating-nav-chrome's).
    page.on('Fetch.requestPaused', (p) => {
        const cors = [{ name: 'Access-Control-Allow-Origin', value: srv.base }, { name: 'Access-Control-Allow-Headers', value: 'authorization, accept' },
            { name: 'Access-Control-Allow-Methods', value: 'GET' }];
        const reply = p.request.method === 'OPTIONS' ? { responseCode: 204, responseHeaders: cors }
            : { responseCode: 200, responseHeaders: cors.concat([{ name: 'Content-Type', value: 'application/json' }]),
                body: Buffer.from(JSON.stringify({ state: {}, counts: { waiting: 0 } })).toString('base64') };
        page.send('Fetch.fulfillRequest', { requestId: p.requestId, ...reply }).catch(() => {});
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://openvibe.network/api/v1/me/dock*' }] });
    // Inert: nothing may start or change a stream, and no publishing socket opens.
    page.on('Network.requestWillBeSent', (p) => {
        if (/\/api\/streams/.test(p.request.url) && !/^(GET|HEAD|OPTIONS)$/.test(p.request.method)) writes.push(`${p.request.method} ${p.request.url}`);
    });
    page.on('Network.webSocketCreated', (p) => { if (/\/ws\/(broadcast|call)/.test(p.url)) writes.push(`WebSocket ${p.url}`); });
    // Signed in, the page shows its address as /@name/studio (app.js showStudioAddress).
    await gotoReady(page, srv.base + '/broadcast', { timeout: 20000, canonicalPath: `/@${encodeURIComponent(who.username)}/studio`, mounted: '#page-broadcast.active' });
    await h.eventually(async () => assert.ok(await page.evaluate(`!!document.querySelector('#page-broadcast.active') && !!document.querySelector('.openvibe-navbar')`),
        `${width}x${height}: the broadcast page is up under the navbar`), { timeout: 20000 });
    assert.strictEqual(await page.evaluate("document.documentElement.getAttribute('data-theme')"), theme, `${width}x${height}: painted in ${theme}`);
    return page;
}

/** A finger on the middle of `sel` (touch start and end, as a phone sends them). */
async function tap(page, sel) {
    const at = JSON.parse(await page.evaluate(`JSON.stringify((() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })())`));
    await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
    await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

(async () => {
    const tmp = crawl.tempEnv('studio-side'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-side-'));
    let browser = null, srv = null;
    try {
        const seeded = await crawl.seed(tmp, SEED);
        const keys = crawl.networkKeys(tmp);
        browser = await h.launch({ tmpDir: dir, args: localChromeArgs });
        srv = await crawl.boot(tmp, keys.env);
        for (const [w, hgt] of [[844, 390], [740, 360]]) for (const theme of ['paper', 'vibe']) {
            const at = `${w}x${hgt} ${theme}`;
            const writes = [];
            // ── The Go live page ──
            const ready = await phone(browser, srv, keys, seeded.ready, w, hgt, theme, writes);
            await h.eventually(async () => assert.ok(await ready.evaluate("!!document.querySelector('#gl-go-bar #bc-ws-golive-btn') && getComputedStyle(document.getElementById('gl-go-bar')).position === 'fixed'"),
                `${at}: the Go Live bar is pinned at the bottom`), { timeout: 15000 });
            await afterPaint(ready, ['#gl-go-bar', '.ovnav-appbar']);
            const go = JSON.parse(await ready.evaluate(`JSON.stringify((() => { ${BOX}
                return { vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth, nav,
                    bar: box(document.getElementById('gl-go-bar')), appbar: box(document.querySelector('.ovnav-appbar')),
                    navbar: box(document.querySelector('.openvibe-navbar')),
                    buttons: [...document.querySelectorAll('#gl-go-bar button')].filter(box).map((b) => [b.id, box(b), takes(b)]) }; })())`));
            assert.ok(go.sw <= go.vw, `${at}: no sideways scroll (${go.sw})`);
            assert.ok(go.navbar, `${at}: the navbar is on the Go live page`);
            const floor = go.appbar ? go.appbar.t : go.vh;
            if (w < 760) assert.ok(go.appbar, `${at}: under 760 px the app bar is on the Go live page`);
            assert.ok(go.bar && go.bar.t >= go.navbar.b && go.bar.b <= floor + 0.5,
                `${at}: the Go Live bar sits whole between the navbar and the bottom (${go.bar && px(go.bar)} / floor ${floor})`);
            assert.ok(go.buttons.some(([id]) => id === 'bc-ws-golive-btn') && go.buttons.some(([id]) => id === 'gl-test-btn'), `${at}: Go Live and Preview are in the bar`);
            for (const [id, b, took] of go.buttons) {
                assert.strictEqual(took, true, `${at}: ${id} takes its own tap (${took})`);
                assert.ok(b.h >= 44 && b.w >= 44, `${at}: ${id} is a 44 px target (${px(b)})`);
                assert.ok(b.l >= 0 && b.r <= go.vw, `${at}: ${id} is inside the screen (${px(b)})`);
                for (const [what, n] of go.nav) assert.ok(!overlap(b, n), `${at}: ${what} (${px(n)}) is not over ${id} (${px(b)})`);
            }
            // The Go live page goes on building after it shows: the AI card (two reads, then 286 px above Go live), the
            // styled selects, the ranges. The sweep measures the page's height once, so it waits for the finished page
            // (a sweep of one still growing never scrolls to the controls at its new bottom).
            let shape = null;
            await h.eventually(async () => {
                const now = await ready.evaluate(`JSON.stringify([!!document.querySelector('#gl-ai-intro:not([hidden]) #gl-ai-intro-title'),
                    document.querySelectorAll('#page-broadcast select:not(.ov-sel-native)').length, document.documentElement.scrollHeight])`);
                const [intro, plain] = JSON.parse(now), same = now === shape;
                shape = now;
                assert.ok(intro && plain === 0 && same, `${at}: the Go live page is built and has stopped changing (${now})`);
            }, { timeout: 15000, every: 200 });
            const sweep = JSON.parse(await ready.evaluate(SWEEP, 30000));
            assert.ok(sweep.checked > 10, `${at}: the sweep saw the page's controls (${sweep.checked})`);
            assert.deepStrictEqual(sweep.never, [], `${at}: every control on the Go live page can be scrolled clear of the bars`);
            await ready.close();

            // ── The live studio ──
            const live = await phone(browser, srv, keys, seeded.live, w, hgt, theme, writes);
            const opened = JSON.parse(await live.evaluate(`(async () => {
                const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
                const g = canvas.getContext('2d'); setInterval(() => { g.fillStyle = '#356'; g.fillRect(0, 0, 640, 360); }, 50);
                const data = await api('/streams/${seeded.live.stream}');
                const stream = data.stream || data;
                const ss = createStreamState(stream); ss.localStream = canvas.captureStream(15);   // a camera, no microphone
                broadcastState.streams.set(stream.id, ss);
                await resumeStreamView(stream);
                return JSON.stringify({ id: stream.id, protocol: stream.protocol });
            })()`, 15000));
            assert.strictEqual(opened.id, seeded.live.stream, `${at}: the page opened the owner's own live stream`);
            await h.eventually(async () => assert.ok(await live.evaluate(`document.body.classList.contains('bc-studio-on') && !!document.getElementById('bc-studio')
                && document.querySelectorAll('#bcs-side-tabs [role=tab]').length === 2`), `${at}: the studio is up, its chat column with two tabs`), { timeout: 8000 });
            await afterPaint(live, ['#bc-studio', '#bc-chat-sidebar']);
            const studio = JSON.parse(await live.evaluate(`JSON.stringify((() => { ${BOX}
                const targets = [...document.querySelectorAll('#bc-studio .bcs-top button, #bc-studio .bcs-rail .bcs-btn, #bc-chat-sidebar :is(button, input, textarea, select, a[href])')]
                    .filter((e, i, all) => box(e) && all.indexOf(e) === i)
                    .map((e) => [e.dataset.act || (e.dataset.side && 'tab ' + e.dataset.side) || e.id || e.getAttribute('aria-label') || e.textContent.trim().slice(0, 30), box(e), takes(e)]);
                return { vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth, nav, targets,
                    picture: box(document.getElementById('bc-video-preview')), goBar: box(document.getElementById('gl-go-bar')) }; })())`));
            assert.ok(studio.sw <= studio.vw, `${at}: no sideways scroll in the studio (${studio.sw})`);
            assert.strictEqual(studio.goBar, null, `${at}: the Go Live bar steps aside for the studio`);
            assert.deepStrictEqual(studio.nav, [], `${at}: the navbar and the app bar step aside for the studio`);
            assert.ok(studio.picture && studio.picture.w >= studio.vw - 1 && studio.picture.h >= studio.vh - 1,
                `${at}: the picture fills the screen (${studio.picture && px(studio.picture)})`);
            for (const want of ['bcs-end', 'mic', 'cam', 'chat', 'more', 'bc-chat-input']) {
                assert.ok(studio.targets.some(([id]) => id === want), `${at}: ${want} is in the studio`);
            }
            const sideTabs = studio.targets.filter(([id]) => id === 'tab chat' || id === 'tab viewers').filter(([, b]) => b.l > studio.vw / 2);
            assert.strictEqual(sideTabs.length, 2, `${at}: the Chat and Viewers tabs head the column on the right`);
            for (const [id, b, took] of studio.targets) {
                assert.ok(b.w >= 44 && b.h >= 44, `${at}: the studio's ${id} is a 44 px target (${px(b)})`);
                assert.ok(b.l >= 0 && b.t >= 0 && b.r <= studio.vw + 0.5 && b.b <= studio.vh + 0.5, `${at}: the studio's ${id} is inside the screen (${px(b)})`);
                assert.strictEqual(took, true, `${at}: the studio's ${id} takes its own tap (${took})`);
            }
            for (let i = 0; i < studio.targets.length; i++) for (let j = i + 1; j < studio.targets.length; j++) {
                const [a, ab] = studio.targets[i], [b, bb] = studio.targets[j];
                assert.ok(!overlap(ab, bb), `${at}: the studio's ${a} (${px(ab)}) and ${b} (${px(bb)}) are apart`);
            }
            // A finger on Viewers shows who is watching; on Chat, the chat again.
            await tap(live, '#bcs-side-tabs [data-side="viewers"]');
            await h.eventually(async () => assert.ok(await live.evaluate(`document.body.classList.contains('bcs-side-viewers')
                && document.querySelector('#bcs-side-tabs [data-side="viewers"]').getAttribute('aria-selected') === 'true'`), `${at}: a tap on Viewers shows who is watching`));
            await tap(live, '#bcs-side-tabs [data-side="chat"]');
            await h.eventually(async () => assert.ok(await live.evaluate(`!document.body.classList.contains('bcs-side-viewers')
                && document.querySelector('#bcs-side-tabs [data-side="chat"]').getAttribute('aria-selected') === 'true'`), `${at}: a tap on Chat shows the chat again`));
            assert.deepStrictEqual(writes, [], `${at}: the synthetic session sent nothing`);
            await live.close();
        }
        // ── A computer: Full screen, the chat as a column (body.bcs-columns, the tab rules' second copy) ──
        {
            const at = '1280x800 computer', writes = [];
            const desk = await phone(browser, srv, keys, seeded.live, 1280, 800, 'paper', writes, { computer: true });
            assert.strictEqual(await desk.evaluate("!!window.bcStudio && !bcStudio.phone() && !document.getElementById('bc-studio')"), true, `${at}: a computer keeps the full page`);
            await desk.evaluate(`(async () => {
                const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
                const g = canvas.getContext('2d'); setInterval(() => { g.fillStyle = '#356'; g.fillRect(0, 0, 640, 360); }, 50);
                const data = await api('/streams/${seeded.live.stream}');
                const stream = data.stream || data;
                const ss = createStreamState(stream); ss.localStream = canvas.captureStream(15);
                broadcastState.streams.set(stream.id, ss);
                await resumeStreamView(stream);
                bcStudio.fullscreen();
                return true;
            })()`, 15000);
            await h.eventually(async () => assert.ok(await desk.evaluate(`document.body.classList.contains('bc-studio-on') && document.body.classList.contains('bcs-columns')
                && document.querySelectorAll('#bcs-side-tabs [role=tab]').length === 2`), `${at}: Full screen opens the studio, the chat a column with two tabs`), { timeout: 8000 });
            await afterPaint(desk, ['#bc-studio', '#bc-chat-sidebar']);
            const tabs = JSON.parse(await desk.evaluate(`JSON.stringify((() => { ${BOX}
                return { vw: innerWidth, tabs: [...document.querySelectorAll('#bcs-side-tabs [role=tab]')].map((e) => [e.dataset.side, box(e), takes(e)]) }; })())`));
            assert.strictEqual(tabs.tabs.length, 2, `${at}: two tabs`);
            for (const [id, b, took] of tabs.tabs) {
                assert.ok(b && b.w >= 44 && b.h >= 44, `${at}: the studio's tab ${id} is a 44 px target (${b && px(b)})`);
                assert.ok(b.l > tabs.vw / 2 && b.r <= tabs.vw + 0.5, `${at}: the tab ${id} heads the column on the right (${px(b)})`);
                assert.strictEqual(took, true, `${at}: the tab ${id} takes its own click (${took})`);
            }
            assert.ok(!overlap(tabs.tabs[0][1], tabs.tabs[1][1]), `${at}: the two tabs are apart`);
            await desk.evaluate("document.querySelector('#bcs-side-tabs [data-side=\"viewers\"]').click()");
            await h.eventually(async () => assert.ok(await desk.evaluate(`document.body.classList.contains('bcs-side-viewers')
                && document.querySelector('#bcs-side-tabs [data-side="viewers"]').getAttribute('aria-selected') === 'true'`), `${at}: a click on Viewers shows who is watching`));
            await desk.evaluate("document.querySelector('#bcs-side-tabs [data-side=\"chat\"]').click()");
            await h.eventually(async () => assert.ok(await desk.evaluate(`!document.body.classList.contains('bcs-side-viewers')
                && document.querySelector('#bcs-side-tabs [data-side="chat"]').getAttribute('aria-selected') === 'true'`), `${at}: a click on Chat shows the chat again`));
            assert.deepStrictEqual(writes, [], `${at}: the synthetic session sent nothing`);
            await desk.close();
        }
        console.log('studio-sideways-nav-chrome: /broadcast at 844x390 and 740x360, Paper and Vibe, and Full screen at 1280x800: the Go Live bar and every studio control are 44 px, clear and reachable');
    } finally {
        if (browser) await browser.close();
        if (srv && srv.close) srv.close();
        tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true });
    }
})().then(() => process.exit(0)).catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
