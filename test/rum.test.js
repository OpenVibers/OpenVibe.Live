'use strict';
/**
 * Real-user measurements (server/web/rum.js, public/js/ov-rum.js): a beacon becomes numbers in a reservoir per page
 * kind and device class, with nothing about the visitor kept. Checked here:
 *   - POST /api/rum takes the text/plain JSON navigator.sendBeacon sends and always answers 204;
 *   - page kinds and device classes; out-of-range or unmeasured values are left out; CLS keeps 3 decimals;
 *   - percentiles in the staff snapshot and the p75 gauge (only once a reservoir has 5 samples);
 *   - error messages are counted (at most 3 per beacon, at most 100 distinct); junk and floods are dropped;
 *   - app.js loads the script on every page load, after the page is idle.
 *
 *   node test/rum.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { createRum, pageKind, deviceClass } = require('../server/web/rum');

(async () => {
    // 12-10: a stream slot (/@alex/irl) is a channel page; an agent stream under a channel is not.
    assert.deepStrictEqual(['/', '/@goosely', '/vod/5', '/clip/9', '/chat', '/broadcast', '/dashboard', '/docs/whip', '/@a/b', '/@alex/irl/', '/@a/agents/ags_1', '/@a/agents', '/@a/b/c'].map(pageKind),
        ['home', 'channel', 'vod', 'clip', 'chat', 'broadcast', 'dashboard', 'other', 'channel', 'channel', 'other', 'other', 'other']);
    assert.deepStrictEqual([390, 800, 1440, 0].map(deviceClass), ['phone', 'tablet', 'desktop', 'desktop']);

    let t = 0;
    const rum = createRum({ now: () => t });
    const app = express();
    app.set('trust proxy', true);
    app.use('/api/rum', rum.router);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const beacon = (body, ip = '10.0.0.1') => fetch(`${base}/api/rum`, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8', 'cf-connecting-ip': ip }, body: typeof body === 'string' ? body : JSON.stringify(body) });

    // Ten phone loads of the home page.
    for (let i = 1; i <= 10; i++) {
        const r = await beacon({ path: '/', w: 390, ttfb: 100 * i, fcp: 800 + i, lcp: 1000 * i, cls: 0.0123, inp: 0, tbt: 50 * i, errs: i === 1 ? ['TypeError: x is undefined', 'b', 'c', 'd'] : [] }, `10.0.0.${i}`);
        assert.strictEqual(r.status, 204);
    }
    // Out of range, unmeasured and junk.
    await beacon({ path: '/', w: 390, lcp: 999999, fcp: 0, cls: 50 }, '10.0.1.1');
    assert.strictEqual((await beacon('not json', '10.0.1.2')).status, 204);
    await beacon({ path: '/@goosely', w: 1440, lcp: 2500 }, '10.0.1.3');

    const snap = rum.snapshot();
    const home = snap.pages['home|phone'];
    assert.strictEqual(home.beacons, 11, 'every well-formed beacon counts');
    assert.strictEqual(home.lcp.n, 10, 'an LCP over 60 s is left out');
    assert.deepStrictEqual([home.lcp.p50, home.lcp.p75, home.lcp.p95], [6000, 8000, 10000]);
    assert.strictEqual(home.fcp.n, 10, 'an unmeasured (0) FCP is left out');
    assert.strictEqual(home.cls.n, 10, 'a CLS over 10 is left out');
    assert.strictEqual(home.cls.p75, 0.012);
    assert.strictEqual(home.inp.n, 10, 'INP 0 is a real value (no slow interaction)');
    assert.strictEqual(snap.pages['channel|desktop'].lcp.p50, 2500);
    assert.strictEqual(snap.pages['channel|desktop'].ttff, undefined, 'no live picture: no ttff');
    await beacon({ path: '/@goosely', w: 1440, ttff: 1800 }, '10.0.1.4');
    assert.strictEqual(rum.snapshot().pages['channel|desktop'].ttff.p50, 1800, 'time to the first live picture');
    // Where it went: when the player started, and the first picture under the path that showed it.
    await beacon({ path: '/@goosely', w: 1440, ttff: 2600, tplayer: 900, ttff_hls: 2600 }, '10.0.1.5');
    const split = rum.snapshot().pages['channel|desktop'];
    assert.strictEqual(split.tplayer.p50, 900, 'the player started at 900 ms');
    assert.strictEqual(split.ttff_hls.p50, 2600, 'HLS showed its first picture at 2.6 s');
    assert.strictEqual(split.ttff_webrtc, undefined, 'no WebRTC sample, no WebRTC number');
    // A WebRTC viewer's steps (11-28): socket open, attached, media connected, first track, each from navigation.
    await beacon({ path: '/@goosely', w: 1440, ttff: 5200, tplayer: 1200, ttff_webrtc: 5200, rtc_ws: 1500, rtc_ready: 1900, rtc_ice: 4100, rtc_track: 2300 }, '10.0.1.8');
    const steps = rum.snapshot().pages['channel|desktop'];
    assert.deepStrictEqual([steps.rtc_ws.p50, steps.rtc_ready.p50, steps.rtc_ice.p50, steps.rtc_track.p50], [1500, 1900, 4100, 2300], 'each WebRTC step is kept');
    const player = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
    for (const step of ['ws', 'ready', 'ice', 'track']) assert.ok(player.includes(`_rtcMark('${step}')`), `the player marks ${step}`);
    assert.ok(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'ov-rum.js'), 'utf8').includes("body['rtc_' + step]"), 'the beacon sends them');
    // Before the first paint (11-20): the HTML in, the last render-blocking stylesheet in, the browser's round trip.
    await beacon({ path: '/', w: 1440, fcp: 1300, thtml: 420, tcss: 1100, rtt: 250 }, '10.0.1.6');
    await beacon({ path: '/', w: 1440, fcp: 600, thtml: 300, tcss: 0, rtt: 0 }, '10.0.1.7');
    const paint = rum.snapshot().pages['home|desktop'];
    assert.deepStrictEqual([paint.thtml.n, paint.tcss.p50, paint.rtt.p50, paint.tcss.n, paint.rtt.n], [2, 1100, 250, 1, 1], 'a browser that could not say is not a 0');
    assert.deepStrictEqual(snap.errors.map((e) => e.message), ['TypeError: x is undefined', 'b', 'c'], 'at most three errors per beacon');
    // The gauge: p75 per metric, only for reservoirs with at least 5 samples.
    const g = rum.p75Gauge();
    assert.ok(g.some((x) => x.labels.metric === 'lcp' && x.labels.page === 'home' && x.labels.device === 'phone' && x.value === 8000));
    assert.ok(!g.some((x) => x.labels.page === 'channel'), 'one channel sample is not a p75');
    assert.deepStrictEqual(rum.errorsGauge().map((x) => [x.labels.message, x.value]), [['TypeError: x is undefined', 1], ['b', 1], ['c', 1]]);
    // 12-11: each error says where it last happened (the page kind, the browser family), so it can be placed.
    assert.deepStrictEqual([rum.errorsGauge()[0].labels.page, rum.errorsGauge()[0].labels.browser], ['home', 'other'], 'a beacon from node is "other"');
    const { browserOf } = require('../server/web/rum');
    assert.deepStrictEqual([
        browserOf('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36'),
        browserOf('Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0'),
        browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1'),
        browserOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0'),
        browserOf('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36 EdgA/157.0.3810.82'),
        browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 EdgiOS/157.0.3810.82 Mobile/15E148 Safari/605.1.15'),
    ], ['chrome-android 157', 'firefox 146', 'safari-ios 26', 'edge 157', 'edge-android 157', 'edge-ios 157']);

    // A flood from one address: 20 a minute, then dropped until the next minute.
    const before = rum.snapshot().pages['clip|phone'];
    for (let i = 0; i < 25; i++) await beacon({ path: '/clip/1', w: 390, lcp: 1000 }, '10.9.9.9');
    assert.strictEqual(before, undefined);
    assert.strictEqual(rum.snapshot().pages['clip|phone'].beacons, 20);
    t += 60_000;
    await beacon({ path: '/clip/1', w: 390, lcp: 1000 }, '10.9.9.9');
    assert.strictEqual(rum.snapshot().pages['clip|phone'].beacons, 21);

    // At most 100 distinct error messages: the rarest (the oldest among equals) make room; a frequent one stays.
    rum.record({ path: '/', w: 390, errs: ['TypeError: x is undefined'] });
    for (let i = 0; i < 120; i++) rum.record({ path: '/', w: 390, errs: [`err ${i}`] });
    assert.ok(rum.snapshot().errors.length <= 25 && rum.snapshot().errors[0].message === 'TypeError: x is undefined');

    // Slow interactions are named (2026-11-20): page, event and element (tag with id or first class), over 200 ms only;
    // anything else in inp_on is not kept.
    rum.record({ path: '/broadcast', w: 390, inp: 450, inp_on: 'click button#bc-go-live' });
    rum.record({ path: '/broadcast', w: 390, inp: 320, inp_on: 'click button#bc-go-live' });
    rum.record({ path: '/broadcast', w: 390, inp: 150, inp_on: 'click button#bc-go-live' });
    rum.record({ path: '/', w: 1280, inp: 600, inp_on: 'pointerdown div.ovh-card' });
    rum.record({ path: '/', w: 1280, inp: 900, inp_on: 'click <img src=x onerror=alert(1)>' });
    rum.record({ path: '/', w: 1280, inp: 900, inp_on: 'keydown input Hello there' });
    assert.deepStrictEqual(rum.snapshot().slow, [
        { page: 'broadcast', on: 'click button#bc-go-live', count: 2, worst: 450 },
        { page: 'home', on: 'pointerdown div.ovh-card', count: 1, worst: 600 },
    ]);
    // What moved is named (11-28, the tablet home's CLS): page, device and element, for a CLS of 0.05 or more; anything
    // else in cls_on is not kept.
    rum.record({ path: '/', w: 820, cls: 0.34, cls_on: 'section#home-live', cls_at: 3240, cls_dy: 380, cls_live: 1 });
    rum.record({ path: '/', w: 820, cls: 0.12, cls_on: 'section#home-live' });
    rum.record({ path: '/', w: 820, cls: 0.02, cls_on: 'section#home-live' });
    rum.record({ path: '/', w: 390, cls: 0.2, cls_on: 'img.ovh-thumb' });
    rum.record({ path: '/', w: 820, cls: 0.5, cls_on: 'div <b>hello</b>' });
    rum.record({ path: '/', w: 820, cls: 0.5, cls_on: 'Hello there' });
    assert.deepStrictEqual(rum.snapshot().shifts, [
        { page: 'home', device: 'tablet', on: 'section#home-live', count: 2, worst: 0.34, recent: [{ cls: 0.34, at: 3200, dy: 380, live: true }, { cls: 0.12, at: 0, dy: 0, live: false }] },
        { page: 'home', device: 'phone', on: 'img.ovh-thumb', count: 1, worst: 0.2, recent: [{ cls: 0.2, at: 0, dy: 0, live: false }] },
    ], 'with when, how far and whether live (11-29), numbers only');
    // What a slow largest paint was (11-28, the phone channel's LCP p75 8.9 s): page, device and element, for 2.5 s or more.
    rum.record({ path: '/@goosely', w: 390, lcp: 8900, lcp_on: 'div.chat-msg' });
    rum.record({ path: '/@goosely', w: 390, lcp: 5100, lcp_on: 'div.chat-msg' });
    rum.record({ path: '/@goosely', w: 390, lcp: 1900, lcp_on: 'video#video-element' });
    rum.record({ path: '/@goosely', w: 390, lcp: 9000, lcp_on: 'div <i>x</i>' });
    assert.deepStrictEqual(rum.snapshot().lcp, [{ page: 'channel', device: 'phone', on: 'div.chat-msg', count: 2, worst: 8900 }], 'only slow paints, only well-formed names');
    // The browser side writes only a tag, an id or a first class (ov-rum.js what()).
    const rumJs = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'ov-rum.js'), 'utf8');
    assert.match(rumJs, /m\.inpOn = `\$\{e\.name\} \$\{what\(e\.target\)\}`/);
    assert.match(rumJs, /const on = what\(m\.clsNode\.nodeType === 1 \? m\.clsNode : m\.clsNode\.parentElement\);/, 'what moved is named by what() too');
    assert.ok(rumJs.includes('if (m.lcp >= 2500 && m.lcpNode && m.lcpNode.nodeType === 1) {') && rumJs.includes('const on = what(m.lcpNode);'), 'the slow paint is named by what() too');
    assert.ok(!/textContent|innerText|value/.test(rumJs.slice(rumJs.indexOf('const what'), rumJs.indexOf('watch(\'event\''))), 'never the words on it');
    server.close();

    // Across a restart: the state is numbers only, and a new process puts it back under what arrived since its boot.
    const saved = JSON.parse(JSON.stringify(rum.state()));
    assert.ok(!JSON.stringify(saved).includes('10.0.0.'), 'no address in the saved state');
    const next = createRum({ now: () => t });
    next.record({ path: '/', w: 390, lcp: 1234 });                                  // a beacon before the read
    assert.strictEqual(next.restore(saved), true);
    const homeNext = next.snapshot().pages['home|phone'];
    assert.strictEqual(homeNext.beacons, rum.snapshot().pages['home|phone'].beacons + 1);
    assert.strictEqual(homeNext.lcp.n, 11, 'the saved samples, then the new one');
    assert.deepStrictEqual(next.p75Gauge().find((x) => x.labels.metric === 'lcp' && x.labels.page === 'home').value, 8000);
    assert.ok(next.snapshot().errors.some((e) => e.message === 'TypeError: x is undefined'));
    // What moved and the slow taps come back too (11-28: deploys emptied them before a tablet's shifts could be read).
    assert.ok(rum.snapshot().shifts.length && rum.snapshot().slow.length, 'the first process had both');
    assert.deepStrictEqual(next.snapshot().shifts, rum.snapshot().shifts);
    assert.deepStrictEqual(next.snapshot().slow, rum.snapshot().slow);
    assert.deepStrictEqual(next.snapshot().lcp, rum.snapshot().lcp, 'the slow paints come back too');
    const junkShifts = createRum({ now: () => t });
    junkShifts.restore({ ...saved, shifts: [['home|tablet|<b>x</b>', 3, 0.5], ['home|watch|div', 2, 0.2], ['home|phone|div.ok', 2, 99]], slow: [['home|click <img>', 4, 900]] });
    assert.deepStrictEqual(junkShifts.snapshot().shifts, [{ page: 'home', device: 'phone', on: 'div.ok', count: 2, worst: 10, recent: [] }], 'only well-formed rows, worst within range');
    // The recent numbers come back only as numbers in range.
    const withRecent = createRum({ now: () => t });
    withRecent.restore({ ...saved, shifts: [['channel|phone|div#chat-sidebar', 3, 1.2, [[1.2, 4200, 380, 1], ['x', 1, 2, 0], [99, 9e9, -9e9, 0]]]] });
    assert.deepStrictEqual(withRecent.snapshot().shifts[0].recent, [{ cls: 1.2, at: 4200, dy: 380, live: true }, { cls: 10, at: 600000, dy: -2000, live: false }]);
    assert.deepStrictEqual(junkShifts.snapshot().slow, []);
    assert.strictEqual(createRum({ now: () => t + 15 * 86400000 }).restore(saved), false, 'older than 14 days: start empty');
    // Each error says when it was last seen, and one unseen for a week is not put back (11-20: errors fixed weeks ago
    // read as current); a save from before last-seen ages out a week after it is put back.
    const last = next.snapshot().errors.find((e) => e.message === 'TypeError: x is undefined');
    assert.strictEqual(last.last, new Date(t).toISOString());
    const later = createRum({ now: () => t + 8 * 86400000 });
    later.restore(JSON.parse(JSON.stringify({ ...saved, at: t + 8 * 86400000 - 60000 })));
    assert.ok(!later.snapshot().errors.some((e) => e.message === 'TypeError: x is undefined'), 'unseen for 8 days: dropped');
    const legacy = createRum({ now: () => t });
    legacy.restore({ ...saved, errors: [['Old error', 5]] });
    assert.deepStrictEqual(legacy.snapshot().errors.map((e) => [e.message, e.count, e.last]), [['Old error', 5, new Date(saved.at).toISOString()]], 'no last-seen: the save\'s time');
    const junk = createRum(); junk.restore({ v: 1, at: Date.now(), pages: { 'evil|key': { n: 9, samples: {} }, 'home|phone': { n: 2, samples: { lcp: [100, 'a', -5, 1e9] } } } });
    assert.deepStrictEqual([Object.keys(junk.snapshot().pages), junk.snapshot().pages['home|phone'].lcp.n], [['home|phone'], 1], 'malformed keys and values are left out');
    const index = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
    assert.ok(index.includes("app.get('/metrics/rum'") && index.includes('isLoopbackDirect(req)'), 'the host reads the snapshot on loopback only');
    // Restored once the database is open (read at module load, the read failed before the pool existed and the first save
    // overwrote the stored reservoirs: every deploy emptied them), and nothing is saved before a successful read.
    const initAt = index.indexOf('await db.initDb();');
    const restoreAt = index.indexOf('await restoreRum();');
    assert.ok(initAt > 0 && restoreAt > initAt, 'restoreRum() runs in start(), after initDb');
    assert.ok(index.indexOf('if (drill.enabled) return await startDrill();') < restoreAt, 'never in a restore drill');
    const fn = index.slice(index.indexOf('async function restoreRum()'), index.indexOf('async function restoreRum()') + 900);
    assert.ok(fn.indexOf("db.getState('rum_state')") < fn.indexOf('rumRestored = true') && fn.indexOf('rumRestored = true') < fn.indexOf("every('rum-save'"),
        'read first, then mark restored, then start saving');
    assert.ok(/catch \(err\) \{[^}]*return; \}/.test(fn), 'a failed read returns before any save is scheduled');
    assert.ok(index.includes("if (!drill.enabled && rumRestored) await db.setState('rum_state'"), 'the shutdown save waits for a restore too');
    assert.ok(!/^db\.getState\('rum_state'\)/m.test(index) && !/^\s{4}db\.getState\('rum_state'\)\.then/m.test(index), 'no read at module load any more');

    // app.js: every page load, once idle, through the runtime's versioned loader (a quarter of them gave too few
    // samples at this traffic; automated browsers are skipped in the script itself).
    const app_js = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
    assert.ok(app_js.includes("if (window.ov) (window.requestIdleCallback || setTimeout)(() => ov.loadScript('/js/ov-rum.js'));"));
    const client = fs.readFileSync(path.join(__dirname, '../public/js/ov-rum.js'), 'utf8');
    assert.ok(client.includes("navigator.sendBeacon('/api/rum'") && !/cookie|localStorage/i.test(client.replace(/\/\*[\s\S]*?\*\//g, '')), 'the beacon carries no identifier');
    assert.ok(/navigator\.webdriver \|\| \/bot\|crawl\|spider[^/]*headless/.test(client), 'automated browsers (crawlers, headless runs) send nothing');
    assert.ok(!/userAgent[^)]*sendBeacon|JSON\.stringify\(\{[^}]*userAgent/.test(client), 'the user agent is checked, never sent');

    // ov-rum.js in a sandbox: what it sends for a page shown at once, one opened in a background tab, and its errors.
    const runClient = ({ visibility, paints, lcp, errors = [], early = null }) => {
        const sent = [];
        const handlers = {};
        const observers = {};
        const vm = require('vm');
        const ctx = {
            navigator: { sendBeacon: (url, body) => { sent.push(JSON.parse(body)); return true; }, webdriver: false, userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/140 Mobile' },
            document: { visibilityState: 'visible' },
            location: { pathname: '/@goosely' }, innerWidth: 390, window: {},
            setInterval: () => 1, clearInterval: () => {},   // the death heartbeat (12-10, rum-hangs.test.js tests it)
            performance: {
                now: () => 30000,
                getEntriesByType: (t) => (t === 'visibility-state' ? visibility : t === 'navigation' ? [{ name: 'https://openvibe.live/@goosely', responseStart: 120, activationStart: 0 }] : []),
            },
            PerformanceObserver: class { constructor(cb) { this.cb = cb; } observe(o) { observers[o.type] = this.cb; } },
            addEventListener: (type, fn) => { handlers[type] = fn; },
            URL, JSON, Math, String, Object, Infinity,
        };
        ctx.window = ctx;
        if (early) ctx.__ovErrs = early;
        vm.createContext(ctx);
        vm.runInContext(client, ctx);
        const feed = (type, entries) => observers[type] && observers[type]({ getEntries: () => entries });
        feed('paint', paints);
        feed('largest-contentful-paint', lcp);
        for (const message of errors) if (handlers.error) handlers.error({ message });
        ctx.document.visibilityState = 'hidden';
        handlers.visibilitychange();
        return sent[0];
    };
    const shownAtOnce = runClient({ visibility: [{ name: 'visible', startTime: 0 }], paints: [{ name: 'first-contentful-paint', startTime: 900 }], lcp: [{ startTime: 1400 }] });
    assert.deepStrictEqual([shownAtOnce.fcp, shownAtOnce.lcp], [900, 1400], 'a page shown at once keeps its paints');
    // Opened in a background tab (hidden from the start), shown 28 s later: its paints say when the visitor looked.
    const background = runClient({ visibility: [{ name: 'hidden', startTime: 0 }, { name: 'visible', startTime: 28000 }], paints: [{ name: 'first-contentful-paint', startTime: 28488 }], lcp: [{ startTime: 28712 }] });
    assert.deepStrictEqual([background.fcp, background.lcp], [0, 0], 'a background tab sends no FCP or LCP (the 28-29 s samples of 2026-10-20)');
    assert.strictEqual(background.ttfb, 120, 'its other timings still count');
    // Hidden after its first paint but before the largest one: the first counts, the late one does not.
    const leftEarly = runClient({ visibility: [{ name: 'visible', startTime: 0 }, { name: 'hidden', startTime: 2000 }], paints: [{ name: 'first-contentful-paint', startTime: 800 }], lcp: [{ startTime: 1200 }, { startTime: 9000 }] });
    assert.deepStrictEqual([leftEarly.fcp, leftEarly.lcp], [800, 1200]);
    const errs = runClient({ visibility: [], paints: [], lcp: [], errors: ['ResizeObserver loop completed with undelivered notifications.', 'TypeError: x is undefined'] }).errs;
    assert.deepStrictEqual(errs, ['TypeError: x is undefined'], 'the ResizeObserver notice is not an error');

    // app.js's collector (11-20): errors from the page's first moment, and a code error the page caught and logged.
    {
        const src = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
        const snippet = src.slice(src.indexOf('/* ov-errors:start'), src.indexOf('/* ov-errors:end */'));
        assert.ok(snippet.length > 200 && src.indexOf('/* ov-errors:start') < src.indexOf("const API = '';"), 'the collector runs before anything else in app.js');
        const vm = require('vm');
        const handlers = {};
        const logged = [];
        const ctx = { addEventListener: (type, fn) => { handlers[type] = fn; }, console: { error: (...a) => logged.push(a) }, String, Array };
        ctx.window = ctx;
        vm.createContext(ctx);
        vm.runInContext(snippet, ctx);
        handlers.error({ message: 'Uncaught ReferenceError: x is not defined' });
        handlers.error({ message: 'ResizeObserver loop completed with undelivered notifications.' });
        ctx.console.error('Channel load error:', Object.assign(new Error('d is not a function'), { name: 'TypeError' }));
        ctx.console.error('Failed to fetch the chat'); // a plain log line, not a code error
        handlers.unhandledrejection({ reason: new Error('base is not defined') });
        assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.__ovErrs)), ['Uncaught ReferenceError: x is not defined', 'Channel load error: TypeError: d is not a function', 'unhandled rejection: base is not defined']);
        assert.strictEqual(logged.length, 2, 'the log still prints every line');
        const sent = runClient({ visibility: [], paints: [], lcp: [], early: ['a', 'Channel load error: TypeError: d is not a function', 'c', 'd'] });
        assert.deepStrictEqual(sent.errs, ['a', 'Channel load error: TypeError: d is not a function', 'c'], 'ov-rum.js sends the collector\'s first three');
    }

    console.log('rum: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
