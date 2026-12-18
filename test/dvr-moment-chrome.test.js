'use strict';
/**
 * Real-browser checks for the DVR moment clock (plan-dvr §1): the real channel fragment, CSS, dvr-time.js and
 * stream-player.js in Chrome.
 *  - A delayed stream A history/live response landing after SPA navigation to stream B cannot overwrite B's verified
 *    clock or parts (responses are bound to the current stream and player generation).
 *  - A relative ?t=-90s deep link stays pending while only the short clip-buffer fallback clock is known, then lands
 *    once the server's verified live edge arrives.
 *
 *   node test/dvr-moment-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('dvr-moment-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>DVR moment</title>'
    + '<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>'
    + '<section id="page-channel">' + fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8') + '</section>'
    + '<script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
    // stream-player.js lazy-loads these from the shared pin; serve them or the
    // load-cleanly assert below sees the stub's 404s.
    '/shared/ov-timeline.js': 'node_modules/openvibe-shared/ov-timeline.js',
    '/shared/player-prefs.js': 'node_modules/openvibe-shared/player-prefs.js',
};
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (u === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (files[u]) {
        res.writeHead(200, { 'content-type': u.endsWith('.css') ? 'text/css' : 'application/javascript', 'cache-control': 'no-store' });
        return fs.createReadStream(path.join(root, files[u])).pipe(res);
    }
    res.writeHead(404); res.end();
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovdvr-m-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        const errors = () => p.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text);
        assert.deepStrictEqual(errors(), [], 'the channel fragment and player load cleanly');

        // ── Delayed stream A response after navigating to stream B ──
        await p.evaluate(`(() => {
            window.__resolveLiveA = null;
            window.__resolveHistoryA = null;
            window.api = async (path) => {
                if (path === '/vods/stream/9001/live') {
                    return await new Promise((resolve) => { window.__resolveLiveA = resolve; });
                }
                if (path === '/streams/9001/history') {
                    return await new Promise((resolve) => { window.__resolveHistoryA = resolve; });
                }
                if (path === '/streams/9002/history') {
                    return { started_at: '2026-12-18T10:00:00Z', now_sec: 50,
                        parts: [{ part: 1, vod_id: 8002, at: 1, end: null, recording: true, src: null, hls: false }] };
                }
                throw new Error('unexpected ' + path);
            };
            history.replaceState({}, '', '/');
            initDVR({ id: 9001, started_at: '2026-12-17T09:00:00Z' });
            clearTimeout(dvrState.pollTimer); dvrState.pollTimer = null;
            window.__pollLiveA = pollDVR(9001);
            window.__pollHistoryA = _pollDvrParts(9001);
            // Navigate to stream B while A's requests are still in flight.
            initDVR({ id: 9002, started_at: '2026-12-18T10:00:00Z' });
            clearTimeout(dvrState.pollTimer); dvrState.pollTimer = null;
        })()`);
        await p.evaluate(`_pollDvrParts(9002)`);
        let b = await p.evaluate(`({ id: dvrState.streamId, vodId: dvrState.vodId, start: dvrState.streamStartTime, now: dvrState.serverNow, activeAt: dvrState.activeAt, earlier: dvrState.earlier.length })`);
        assert.strictEqual(b.id, 9002);
        assert.strictEqual(b.start, Date.parse('2026-12-18T10:00:00Z'), 'stream B has its verified start');
        assert.strictEqual(b.now, 50, 'stream B has its verified live edge');
        assert.strictEqual(b.activeAt, 1);
        await p.evaluate(`(async () => {
            window.__resolveLiveA({ vod: { id: 9991, file_path: 'old-a.mp4', is_recording: true } });
            window.__resolveHistoryA({ started_at: '2026-12-17T09:00:00Z', now_sec: 400,
                parts: [{ part: 1, vod_id: 8001, at: 5, end: null, recording: true, src: null, hls: false }] });
            await Promise.all([window.__pollLiveA, window.__pollHistoryA]);
        })()`);
        const afterA = await p.evaluate(`({ id: dvrState.streamId, vodId: dvrState.vodId, start: dvrState.streamStartTime, now: dvrState.serverNow, activeAt: dvrState.activeAt, earlier: dvrState.earlier.length })`);
        assert.deepStrictEqual(afterA, b, 'delayed stream A responses cannot overwrite stream B\'s verified clock, parts or recording');
        assert.strictEqual(afterA.vodId, null, 'nor stream B\'s VOD');

        // ── Relative ?t=-90s waits for the verified live edge, not the clip-buffer fallback ──
        await p.evaluate(`(() => {
            history.replaceState({}, '', '/?t=-90s');
            window.api = async (path) => {
                if (path === '/streams/9003/history') {
                    return { started_at: '2026-12-18T11:00:00Z', now_sec: 200,
                        parts: [{ part: 1, vod_id: 8003, at: 0, end: null, recording: true, src: null, hls: false }] };
                }
                throw new Error('unexpected ' + path);
            };
            window.__switches = [];
            switchToDVR = (t, part) => window.__switches.push([Math.round(t * 1000) / 1000, part ? part.vodId : 'rec']);
            jumpToLive = () => window.__switches.push(['live']);
            getLiveStreamElapsedSeconds = () => 30;   // the short fallback clock
            initDVR({ id: 9003 });                    // no stream start: only the fallback exists for now
            clearTimeout(dvrState.pollTimer); dvrState.pollTimer = null;
            dvrState.active = true; dvrState.duration = 400; dvrState.seekable = true;
            dvrState.vodFile = '/api/vods/8003/file'; dvrState.hlsUrl = null;
            _dvrApplyLinkSeek();
            window.__pendingMoment = { done: dvrState.linkSeekDone, switches: window.__switches.length, link: dvrState.linkSeek, edge: _dvrLiveEdge() };
        })()`);
        const pending = await p.evaluate(`window.__pendingMoment`);
        assert.strictEqual(pending.link, '-90s');
        assert.strictEqual(pending.edge, 30, 'only the short fallback clock is known');
        assert.strictEqual(pending.done, false, 'the relative moment stays pending');
        assert.strictEqual(pending.switches, 0, 'and does not seek against the fallback');
        await p.evaluate(`(async () => {
            await _pollDvrParts(9003);
            dvrState.serverNowAt = Infinity;   // freeze the verified clock for an exact assertion
            _dvrApplyLinkSeek();
        })()`);
        const landed = await p.evaluate(`({ done: dvrState.linkSeekDone, unavailable: dvrState.linkSeekUnavailable, switches: window.__switches, start: dvrState.streamStartTime, now: dvrState.serverNow })`);
        assert.strictEqual(landed.start, Date.parse('2026-12-18T11:00:00Z'));
        assert.strictEqual(landed.now, 200);
        assert.strictEqual(landed.done, true);
        assert.strictEqual(landed.unavailable, false);
        assert.strictEqual(landed.switches.length, 1, 'it seeks once the verified live edge arrives');
        assert.strictEqual(landed.switches[0][1], 'rec');
        assert.ok(Math.abs(landed.switches[0][0] - 110) < 0.2, '90 s before the verified 200 s edge is stream second 110: ' + JSON.stringify(landed.switches[0]));
        assert.deepStrictEqual(errors(), [], 'no page errors in either transition');

        console.log('dvr-moment-chrome: delayed stream A response ignored after navigation, relative ?t= waits for the verified clock, and both land exactly');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
