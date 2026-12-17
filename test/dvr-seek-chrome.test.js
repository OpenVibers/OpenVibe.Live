'use strict';
/**
 * A click on the live rewind bar lands where it was aimed: real Chrome, hls.js 1.7.4, the channel fragment with the real
 * CSS and the real public/js/stream-player.js, real mouse events on the real bar, and a fixture EVENT playlist shaped
 * like Media's /v/<id>/dvr.m3u8 (fMP4 segments with an init segment, no end list; served from another origin, as
 * openvibe.media is).
 *
 * Stream 3413's shape (2026-12-17): the stream was 1,990 s old, its recording began 2.4 s in, and its DVR playlist held
 * 443.58 s — 22.3% of the bar. The fixture is scaled to that proportion (a 60 s playlist for a stream of the same
 * ratio), so a click at 96% is the owner's click.
 *
 *   - the bar is drawn from the playlist's own total, runs to the live edge, and draws the part the recording does not
 *     have yet apart (a hatched overlay from the playlist's end to the live edge);
 *   - a click inside the recording lands within 1 s of where it was aimed, mid-stream, and a seek while rewound
 *     does not restart the recording's player (letting go of the live picture again closed hls.js's MediaSource: it
 *     started over, and went back to the position before the click when its first segment came before the element was
 *     ready — 2 runs of 21 landed at the previous position instead of where it was aimed);
 *   - a click in the part the recording does not have goes to the newest playable moment, just behind its end: the
 *     thumb and the label stay there, where the bar says it is;
 *   - a measurement that is stale (the playlist has grown since) is refreshed by the click before it decides;
 *   - while the pointer is down the thumb stops where the recording ends;
 *   - when the recording keeps up, nothing is drawn apart and a click at the end goes back to live;
 *   - the label, its title and the thumb agree with where the picture is.
 *
 *   node test/dvr-seek-chrome.test.js      (OV_SKIP_BROWSER=1 or no Chrome: skipped; no ffmpeg: skipped)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const h = require('openvibe-shared/browser-harness');
const T = require(path.join(root, 'public', 'js', 'dvr-time.js'));

const skip = (why) => { console.log('dvr-seek-chrome: skipped (' + why + ')'); process.exit(0); };
if (process.env.OV_SKIP_BROWSER === '1') skip('OV_SKIP_BROWSER=1');
if (!h.findChrome()) skip('no Chrome');
if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0) skip('no ffmpeg');

// ── The fixture: a minute of fragmented MP4 cut into an EVENT playlist of fMP4 segments ──
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dvr-seek-'));
const ff = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=60:size=320x180:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=60',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-c:a', 'aac',
    '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'event', '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'seg%d.m4s', '-hls_flags', 'independent_segments',
    'dvr.m3u8'], { cwd: tmp, encoding: 'utf8' });
if (ff.status !== 0) { console.error('ffmpeg: ' + ff.stderr); process.exit(1); }
// ffmpeg closes the list when its input ends; a recording in progress has no end list.
const playlistText = fs.readFileSync(path.join(tmp, 'dvr.m3u8'), 'utf8').split('\n').filter((l) => l.trim() !== '#EXT-X-ENDLIST').join('\n');
fs.writeFileSync(path.join(tmp, 'dvr.m3u8'), playlistText);
const playlist = T.playlist(playlistText);
assert.strictEqual(playlist.ended, false, 'a recording in progress has no end list');
assert.match(playlistText, /#EXT-X-PLAYLIST-TYPE:EVENT/);
assert.match(playlistText, /#EXT-X-MAP:URI="init.mp4"/);
assert.match(playlistText, /#EXT-X-INDEPENDENT-SEGMENTS/);
assert.ok(playlist.segments >= 8 && playlist.total > 58 && playlist.total < 62, 'the fixture is about a minute: ' + playlist.total);

const START = 2.4;                                // the recording part starts 2.4 s into the stream
const RECORDED = playlist.total;                  // what its DVR playlist really holds
const OWNER_PENDING = 443.58 / (1990 - 2.4);      // stream 3413: its playlist held 22.3% of the bar
const TOTAL = RECORDED / OWNER_PENDING;           // the bar's length in stream seconds
const LIVE = START + TOTAL;                       // the stream's elapsed time
const STALE = 20;                                 // a measurement from when the playlist had 20 s

// ── Media's side: the playlist, its init segment and its segments, from another origin ──
const media = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    const file = u === '/v/7074/dvr.m3u8' ? 'dvr.m3u8'
        : /^\/v\/7074\/(init\.mp4|seg\d+\.m4s)$/.test(u) ? u.slice('/v/7074/'.length)
        : null;
    const at = file && path.join(tmp, file);
    if (!at || !fs.existsSync(at)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); return; }
    res.writeHead(200, {
        'content-type': file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
        'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin',
        'cache-control': 'no-cache, no-store, must-revalidate',
    });
    fs.createReadStream(at).pipe(res);
});

// ── The channel page: the real fragment, the real CSS, the real player ──
const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
    '/js/vendor/hls-1.7.4.min.js': 'public/js/vendor/hls-1.7.4.min.js',
};
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>DVR seek</title>'
    + '<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>'
    + '<section id="page-channel">' + fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8') + '</section>'
    + '<script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
const page = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return; }
    if (u === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (files[u]) {
        res.writeHead(200, { 'content-type': u.endsWith('.css') ? 'text/css' : 'application/javascript', 'cache-control': 'no-store' });
        fs.createReadStream(path.join(root, files[u])).pipe(res);
        return;
    }
    res.writeHead(404); res.end();
});

// ── In the page ──
/** What the player shows for where the picture is right now (updateDVRUI is the player's own once-a-second loop). */
const read = () => {
    updateDVRUI();
    const m = _dvrModel();
    const video = document.getElementById('video-element');
    const fill = document.getElementById('dvr-progress-fill');
    const pending = document.getElementById('dvr-progress-pending');
    const time = document.getElementById('dvr-time-display');
    const bar = document.getElementById('dvr-progress-bar').getBoundingClientRect();
    const over = pending.getBoundingClientRect();
    const hls = dvrState.dvrHls;
    const details = hls && hls.levels && hls.levels[0] && hls.levels[0].details;
    return {
        currentTime: video.currentTime, isLive: dvrState.isLive, active: dvrState.active, recorded: dvrState.recorded,
        fill: parseFloat(fill.style.width), label: time.hidden ? null : time.textContent, title: time.title,
        pendingHidden: pending.hidden, pendingLeft: parseFloat(pending.style.left), pendingWidth: parseFloat(pending.style.width),
        bar: { x: bar.left, y: bar.top, w: bar.width, h: bar.height }, overlay: { x: over.left, w: over.width },
        model: { start: m.start, total: m.total, live: m.live, dvrEnd: m.dvrEnd, gap: m.gap, pending: m.pending },
        hls: details ? { live: !!details.live, total: details.totalduration } : null,
        resets: window.__resets || 0,
    };
};

/** The stream as the server tells it, then the fixture's playlist as the player measures it. */
const setup = async (cfg) => {
    const video = document.getElementById('video-element');
    video.muted = true;
    // What happens to the picture, in order, for a failure's sake: the video's own events, every currentTime that is
    // set (and by whom), and hls.js's.
    const t0 = performance.now();
    const tl = [];
    const log = (...a) => { tl.push([Math.round(performance.now() - t0), ...a]); if (tl.length > 600) tl.shift(); };
    window.__tl = tl;
    window.__log = log;
    const state = () => {
        const sc = dvrState.dvrHls && dvrState.dvrHls.streamController;
        return {
            t: +video.currentTime.toFixed(3), seeking: video.seeking, ready: video.readyState, live: dvrState.isLive,
            hls: sc ? { state: sc.state, start: sc.startPosition, last: sc.lastCurrentTime, next: sc.nextLoadPosition, fragReq: sc.startFragRequested, enough: sc._hasEnoughToStart } : null,
        };
    };
    window.__state = state;
    for (const ev of ['seeking', 'seeked', 'playing', 'pause', 'waiting', 'stalled', 'emptied', 'loadedmetadata', 'ended', 'error']) {
        video.addEventListener(ev, () => log('video ' + ev, JSON.stringify(state())));
    }
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(v) {
            const who = new Error().stack.split('\n').slice(2, 5).map((l) => l.trim().replace(/\(.*\)/, '').slice(0, 70)).join(' | ');
            log('set currentTime ' + Number(v).toFixed(3) + ' <- ' + who, JSON.stringify(state()));
            desc.set.call(this, v);
        },
    });
    window.__hook = () => {
        const h = dvrState.dvrHls;
        if (!h || h.__hooked || !window.Hls) return;
        h.__hooked = true;
        for (const k of ['MEDIA_ATTACHING', 'MEDIA_ATTACHED', 'MEDIA_DETACHING', 'MANIFEST_PARSED', 'LEVEL_LOADED', 'LEVEL_UPDATED', 'FRAG_LOADING', 'FRAG_LOADED', 'FRAG_BUFFERED', 'FRAG_CHANGED', 'BUFFER_RESET', 'BUFFER_FLUSHED', 'BACK_BUFFER_REACHED', 'ERROR', 'DESTROYING']) {
            h.on(Hls.Events[k], (_e, d) => log('hls ' + k + (d && d.details ? ' ' + d.details : '') + (d && d.frag ? ' sn ' + d.frag.sn + ' ' + d.frag.start + '-' + d.frag.end : '') + (d && d.error ? ' ' + d.error : ''), JSON.stringify(state())));
        }
        window.__resets = 0;   // times the recording's player was torn down or hit an error: it must not be, for a seek
        for (const k of ['MEDIA_DETACHING', 'ERROR']) h.on(Hls.Events[k], () => { window.__resets++; });
    };
    document.getElementById('ch-live-area').style.display = 'block';
    document.querySelector('.video-placeholder').style.display = 'none';   // the loader card is gone once the picture is up
    playerType = 'webrtc';
    let seeks = 0;
    video.addEventListener('seeked', () => { seeks++; });
    window.__seeks = () => seeks;
    window.api = async (p) => {
        if (p === '/vods/stream/3413/live') return { vod: { id: 7074, file_path: 'vod-live-7074.mp4', is_recording: true } };
        // The recorder's wall clock says the recording is as long as the stream is old; the playlist holds far less.
        if (p === '/vods/7074/live-info') return { duration: cfg.wall, seekable: true, dvr_hls: null };
        if (p === '/streams/3413/history') return { now_sec: cfg.live, parts: [{ part: 1, vod_id: 7074, at: cfg.start, end: null, recording: true, src: null, hls: false }] };
        throw new Error('unexpected ' + p);
    };
    initDVR({ id: 3413, started_at: new Date(Date.now() - cfg.live * 1000).toISOString() });
    clearTimeout(dvrState.pollTimer); dvrState.pollTimer = null;
    await pollDVR(3413);
    clearTimeout(dvrState.pollTimer); dvrState.pollTimer = null;
    // The player takes an https playlist from the server only; the fixture is on this machine.
    dvrState.hlsUrl = cfg.hls;
    await _probeDvrPlaylist();
    // The stream's clock stands still for the test, so every number below is exact.
    dvrState.serverNowAt = Infinity;
    return window.__read();
};

/** Wait for the seek the click asked for to finish, and say where the picture is. */
const settle = async (before) => {
    const video = document.getElementById('video-element');
    window.__hook();
    window.__log('settle start, seeks ' + before, JSON.stringify(window.__state()));
    const t0 = performance.now();
    let last = -1;
    let lastAt = t0;
    while (performance.now() - t0 < 20000) {
        const n = window.__seeks();
        const now = performance.now();
        if (n !== last) { last = n; lastAt = now; window.__log('seeks ' + n, JSON.stringify(window.__state())); }
        if (n > before && !video.seeking && video.readyState >= 2) video.pause();   // hold the picture where the seek put it
        if (n > before && !video.seeking && video.readyState >= 2 && now - lastAt > 120) { window.__log('settle done', JSON.stringify(window.__state())); return window.__read(); }
        await new Promise((r) => setTimeout(r, 10));
    }
    const v = document.getElementById('video-element');
    return Object.assign(window.__read(), {
        timedOut: true, seeks: window.__seeks(), readyState: v.readyState, seeking: v.seeking, paused: v.paused,
        error: v.error && v.error.message, src: String(v.src).slice(0, 80), hlsLoaded: !!window.Hls,
        dvrSrc: dvrState.dvrSrc, dvrHls: !!dvrState.dvrHls, networkState: v.networkState,
    });
};

// ── In the test ──
const within = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps, what + ': ' + a + ' is not within ' + eps + ' of ' + b);
const near = within;
const fmt = (s) => {
    s = Math.max(0, Math.floor(s));
    const hh = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return hh > 0 ? hh + ':' + String(mm).padStart(2, '0') + ':' + ss : mm + ':' + ss;
};
/** The label, its title and the thumb are the picture's own numbers. */
const labels = (s) => {
    const at = START + s.currentTime;
    assert.strictEqual(s.label, '\u2212' + fmt(s.model.live - at), 'the label is how far behind live the picture is');
    assert.strictEqual(s.title, fmt(at) + ' of ' + fmt(s.model.live) + '; behind live', 'the title is where in the stream it is');
    near(s.fill, s.currentTime / s.model.total * 100, 0.5, 'the thumb is where the picture is');
};

(async () => {
    await new Promise((ok) => media.listen(0, '127.0.0.1', ok));
    await new Promise((ok) => page.listen(0, '127.0.0.1', ok));
    const cfg = { hls: 'http://127.0.0.1:' + media.address().port + '/v/7074/dvr.m3u8', start: START, live: LIVE, wall: TOTAL };
    const browser = await h.launch({ tmpDir: tmp });
    const seen = [];
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 1280, height: 900 });
        await p.goto('http://127.0.0.1:' + page.address().port + '/', { maxMs: 8000 });
        const errors = () => p.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text);
        assert.deepStrictEqual(errors(), [], 'the player loads on the channel fragment');
        await p.evaluate('window.__read = ' + read.toString());

        // The bar, as the stream's own numbers and the playlist's own total draw it.
        const s0 = await p.evaluate('(' + setup.toString() + ')(' + JSON.stringify(cfg) + ')', 30000);
        assert.strictEqual(s0.active, true, 'the recording makes the bar active');
        assert.strictEqual(s0.isLive, true);
        near(s0.recorded, RECORDED, 0.001, 'the bar is drawn from the playlist\'s own total (' + RECORDED.toFixed(2) + ' s), not the recorder\'s wall clock (' + TOTAL.toFixed(1) + ' s)');
        assert.ok(s0.bar.w > 300 && s0.bar.y > 0 && s0.bar.y + s0.bar.h < 900, 'the bar is on screen: ' + JSON.stringify(s0.bar));
        assert.strictEqual(s0.pendingHidden, false);
        near(s0.pendingLeft, OWNER_PENDING * 100, 0.01, 'the part that cannot be watched begins at 22.3% of the bar');
        near(s0.pendingWidth, (1 - OWNER_PENDING) * 100, 0.01);
        near(s0.overlay.x, s0.bar.x + s0.pendingLeft / 100 * s0.bar.w, 1, 'the overlay starts where the recording ends');
        near(s0.overlay.w, s0.pendingWidth / 100 * s0.bar.w, 1, 'and runs to the end of the bar');
        assert.strictEqual(s0.fill, 100);
        assert.strictEqual(s0.label, null, 'at the live edge the bar shows no time of its own');
        assert.strictEqual(s0.hls, null, 'nothing is playing from the playlist yet');

        const down = async (f) => {
            const pt = await p.evaluate('(() => { const r = document.getElementById("dvr-progress-bar").getBoundingClientRect(); const x = r.left + ' + f + ' * r.width, y = r.top + r.height / 2; const el = document.elementFromPoint(x, y); return { x, y, hit: el ? (el.id || el.className || el.tagName) : null }; })()');
            // The wrap's padding is part of the hit area (a press at the very end of the bar lands in it).
            assert.match(pt.hit, /^dvr-progress-(wrap|bar|fill|buffer|pending)$/, 'the press is on the bar, not on ' + pt.hit + ' at ' + pt.x + ',' + pt.y);
            await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
            return pt;
        };
        const up = (pt) => p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
        const click = async (f) => up(await down(f));
        const landed = async (f, aimed) => {
            await p.evaluate('window.__hook()');
            const pt = await down(f);
            const before = await p.evaluate('window.__seeks()');
            await up(pt);
            const s = await p.evaluate('(' + settle.toString() + ')(' + before + ')', 30000);
            if (Math.abs(s.currentTime - aimed) > 1) s.tl = await p.evaluate('window.__tl');   // what happened, for the failure
            return Object.assign(s, { press: pt });
        };
        const why = (s) => (s.tl ? '\n' + JSON.stringify(s.tl) : '');
        const note = (name, aimed, s) => seen.push(name + ': aimed ' + aimed.toFixed(2) + ' s, landed ' + s.currentTime.toFixed(2) + ' s');

        // A measurement from when the playlist had 20 s: the bar shows less than there is. A click at 15% is aimed at
        // the part it does not show; it asks the playlist again and lands inside the recording, where it was aimed.
        const stale = await p.evaluate('(() => { dvrState.recorded = ' + STALE + '; return window.__read(); })()');
        near(stale.pendingLeft, STALE / TOTAL * 100, 0.01, 'the stale bar draws the part it cannot vouch for from 7.4%');
        const a = await landed(0.15, 0.15 * TOTAL);
        assert.ok(!a.timedOut, 'the click started the recording: ' + JSON.stringify(a));
        assert.strictEqual(a.resets, 0, 'the first seek starts the recording\'s player once');
        assert.strictEqual(a.isLive, false);
        near(a.recorded, RECORDED, 0.001, 'the click re-read the playlist before deciding');
        near(a.pendingLeft, OWNER_PENDING * 100, 0.01, 'and the bar is whole again');
        within(a.currentTime, 0.15 * TOTAL, 1, 'a click at 15% of the bar lands where it was aimed' + why(a));
        assert.ok(a.hls && a.hls.live === true, 'an EVENT playlist with no end list is live to the player');
        near(a.hls.total, RECORDED, 0.01, 'and the player reads the same total');
        labels(a);
        note('15%', 0.15 * TOTAL, a);

        // Mid-stream, a click inside the recording lands within a second of where it was aimed.
        const b = await landed(0.10, 0.10 * TOTAL);
        assert.ok(!b.timedOut);
        assert.strictEqual(b.resets, 0, 'a seek while rewound does not restart the recording\'s player');
        within(b.currentTime, 0.10 * TOTAL, 1, 'a click at 10% of the bar lands where it was aimed' + why(b));
        labels(b);
        note('10%', 0.10 * TOTAL, b);

        // The owner's click, at 96% of the bar: the newest playable moment, just behind the end of the recording. The
        // thumb and the label stay there — where the bar says the recording ends.
        const c = await landed(0.96, RECORDED - T.END_MARGIN);
        assert.ok(!c.timedOut);
        assert.strictEqual(c.resets, 0, 'nor does a seek to the newest playable moment');
        assert.strictEqual(c.isLive, false, 'not back to live: the recording is minutes behind it');
        assert.ok(c.currentTime >= RECORDED - 1.5 && c.currentTime <= RECORDED - 0.2, 'the newest playable moment, just behind the end of the recording: ' + c.currentTime + ' of ' + RECORDED);
        near(c.fill, OWNER_PENDING * 100, 0.5, 'the thumb is at the end of what the recording has (22.3%), not at 96%');
        labels(c);
        note('96%', RECORDED - T.END_MARGIN, c);

        // The recording keeps up (3 s behind live): nothing is drawn apart, and a click at the end goes back to live.
        const d = await p.evaluate('(() => { dvrState.serverNow = ' + (START + RECORDED + 3) + '; return window.__read(); })()');
        assert.strictEqual(d.pendingHidden, true);
        near(d.model.gap, 3, 0.001);
        await click(1);
        const e = await p.evaluate('window.__read()');
        assert.strictEqual(e.isLive, true, 'a click at the end goes back to live');
        assert.strictEqual(e.label, null);
        assert.strictEqual(e.fill, 100);
        assert.strictEqual(e.hls, null, 'the recording let go of the picture');

        // From live, with the recording far behind again: while the pointer is down the thumb stops where the
        // recording ends; letting go there goes to the newest playable moment.
        await p.evaluate('(() => { dvrState.serverNow = ' + LIVE + '; return window.__read(); })()');
        const pt = await down(0.9);
        const drag = await p.evaluate('window.__read()');
        near(drag.fill, OWNER_PENDING * 100, 0.01, 'the thumb stops at the end of the recording while the pointer is down');
        const before = await p.evaluate('window.__seeks()');
        await up(pt);
        const g = await p.evaluate('(' + settle.toString() + ')(' + before + ')', 30000);
        assert.ok(!g.timedOut);
        assert.strictEqual(g.isLive, false);
        assert.ok(g.currentTime >= RECORDED - 1.5 && g.currentTime <= RECORDED - 0.2, 'the newest playable moment, just behind the end of the recording: ' + g.currentTime + ' of ' + RECORDED);
        labels(g);
        note('drag to 90%', RECORDED - T.END_MARGIN, g);

        assert.deepStrictEqual(errors(), [], 'no page errors');
    } finally {
        await browser.close();
        for (const s of [page, media]) { s.closeAllConnections(); s.close(); }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('dvr seek (chrome): ' + seen.join('; ') + ' — a click lands where the bar says it does');
})().catch((e) => { console.error(e); process.exit(1); });
