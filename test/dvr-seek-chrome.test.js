'use strict';
/**
 * The live rewind bar in real Chrome: hls.js 1.7.4, the channel fragment with the real CSS and the real
 * public/js/stream-player.js, real mouse events on the real bar.
 *
 * 1. One recording part (stream 3413's shape, 2026-12-17): its DVR playlist held 443.58 s of a 1,990 s stream. A fixture
 *    EVENT playlist shaped like Media's /v/<id>/dvr.m3u8 (fMP4 segments with an init segment, no end list) is scaled to
 *    that proportion (a 60 s playlist for a stream of the same ratio), so a click at 96% is the owner's click.
 *      - the bar is drawn from the playlist's own total, runs to the live edge, and draws the part the recording does not
 *        have yet apart (a hatched overlay from the playlist's end to the live edge);
 *      - a click inside the recording lands within 1 s of where it was aimed, mid-stream, and a seek while rewound
 *        does not restart the recording's player (letting go of the live picture again closed hls.js's MediaSource: it
 *        started over, and went back to the position before the click when its first segment came before the element was
 *        ready — 2 runs of 21 landed at the previous position instead of where it was aimed);
 *      - a click in the part the recording does not have goes to the newest playable moment, just behind its end: the
 *        thumb and the label stay there, where the bar says it is;
 *      - a measurement that is stale (the playlist has grown since) is refreshed by the click before it decides;
 *      - while the pointer is down the thumb stops where the recording ends;
 *      - when the recording keeps up, nothing is drawn apart and a click at the end goes back to live;
 *      - the label, its title and the thumb agree with where the picture is.
 *
 * 2. A real two-part rollover, and a plain VOD (the dot's review of #1462, 12-17). The recording rolls from part 1 to
 *    part 2 while the page is open, and part 1 is then reported the way production reports it (end: null):
 *      - part 1 stays on the bar — its end is the length of its own finished recording — a click in it plays it at its
 *        own time (its timeline playlist, and again as a plain file), and playing it to its end carries on into part 2;
 *      - a poll that changes nothing does not move the clock of the paused frame;
 *      - a part reported with no end and no URL (a viewer who may not see it) stays on the bar as a stretch with
 *        nothing to play, and a click there goes on to part 2;
 *      - a recording whose playlist cannot be read offers nothing: a click there plays the part before it to its end,
 *        and once the playlist can be read the click lands in part 2;
 *      - a recording that is a plain file (no DVR playlist) is drawn from its own length, and a click lands where it
 *        was aimed.
 *    Media's side is served over https from another origin (media.test), as the player requires of a URL the server gives it.
 *
 * 3. With LIVE_SHARED_PLAYER on (test/helpers/shared-bar.js), at 1280 and 390 px, the same recording on the shared bar
 *    (ov-timeline.js in the shared row, pressed by its own .ovtl-track): its recording ends where the playlist does; a
 *    press at 15% and at 10% lands within 1 s with the real hls.js and does not restart the recording's player; a press
 *    at 96% goes to the newest playable moment and the bar's place stays there; a press on controls still fading in only
 *    shows them; with the recording keeping up, a press at the end goes back to live. The rollover and the plain VOD are
 *    Live's engine under either bar (their parts are pressed on the shared bar in test/player-shared-bar-chrome.test.js).
 *
 *   node test/dvr-seek-chrome.test.js      (OV_SKIP_BROWSER=1 or no Chrome: skipped; no ffmpeg or no openssl: skipped;
 *                                           OV_SHARED_PLAYER_MODES=off|on: one of the two)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const h = require('openvibe-shared/browser-harness');
const SB = require('./helpers/shared-bar');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const T = require(path.join(root, 'public', 'js', 'dvr-time.js'));

// A busier machine than the one a wait was set for stretches it (openvibe-shared test-runner: 1 to 10).
const SCALE = Math.min(10, Math.max(1, Number(process.env.OV_TEST_TIMEOUT_SCALE) || 1));
const skip = (why) => {
    if (process.env.OV_REQUIRE_DVR_BROWSER === '1') { console.error('dvr-seek-chrome: required: ' + why); process.exit(1); }
    console.log('dvr-seek-chrome: skipped (' + why + ')'); process.exit(0);
};
if (process.env.OV_SKIP_BROWSER === '1') skip('OV_SKIP_BROWSER=1');
if (!h.findChrome()) skip('no Chrome');
if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0) skip('no ffmpeg');
if (spawnSync('openssl', ['version'], { encoding: 'utf8' }).status !== 0) skip('no openssl');

// ── The fixtures ──
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dvr-seek-'));
// Each cut runs in the directory its files belong to: ffmpeg writes relative segment names from its working
// directory, not from the playlist's.
const cut = (args, dir = tmp) => {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) { console.error('ffmpeg: ' + r.stderr); process.exit(1); }
};
/** ffmpeg closes a list when its input ends; a recording in progress has no end list. */
const openList = (file) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '#EXT-X-ENDLIST').join('\n'));
const ENC = ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-c:a', 'aac'];
const HLS = ['-f', 'hls', '-hls_time', '6', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'seg%d.m4s', '-hls_flags', 'independent_segments'];
// Part 2, the recording that follows the rollover (and, on its own, the one-part stream): a minute of fragmented MP4
// cut into an EVENT playlist of fMP4 segments.
cut(['-f', 'lavfi', '-i', 'testsrc=duration=60:size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=60', ...ENC, ...HLS, '-hls_playlist_type', 'event', 'dvr.m3u8']);
openList(path.join(tmp, 'dvr.m3u8'));
const playlistText = fs.readFileSync(path.join(tmp, 'dvr.m3u8'), 'utf8');
const playlist = T.playlist(playlistText);
assert.strictEqual(playlist.ended, false, 'a recording in progress has no end list');
assert.match(playlistText, /#EXT-X-PLAYLIST-TYPE:EVENT/);
assert.match(playlistText, /#EXT-X-MAP:URI="init.mp4"/);
assert.match(playlistText, /#EXT-X-INDEPENDENT-SEGMENTS/);
assert.ok(playlist.segments >= 8 && playlist.total > 58 && playlist.total < 62, 'the fixture is about a minute: ' + playlist.total);
// Part 1, 30 s: as the recording before the rollover (an EVENT playlist), then as the finished VOD it becomes — its
// timeline playlist (with an end list) and its plain file.
const part1Src = ['-f', 'lavfi', '-i', 'testsrc=duration=30:size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=30', ...ENC];
fs.mkdirSync(path.join(tmp, 'p1'));
fs.mkdirSync(path.join(tmp, 'p1v'));
cut([...part1Src, ...HLS, '-hls_playlist_type', 'event', 'dvr.m3u8'], path.join(tmp, 'p1'));
cut([...part1Src, ...HLS, '-hls_playlist_type', 'vod', 'master.m3u8'], path.join(tmp, 'p1v'));
cut([...part1Src, '-movflags', '+faststart', 'vod.mp4'], path.join(tmp, 'p1'));
openList(path.join(tmp, 'p1', 'dvr.m3u8'));
const P1 = T.playlist(fs.readFileSync(path.join(tmp, 'p1', 'dvr.m3u8'), 'utf8'));
assert.ok(P1.total > 29 && P1.total < 31, 'part 1 is about 30 s: ' + P1.total);
assert.strictEqual(T.playlist(fs.readFileSync(path.join(tmp, 'p1v', 'master.m3u8'), 'utf8')).ended, true, 'a finished VOD\'s playlist has an end list');
// A self-signed certificate for media.test: the player takes an https URL from the server only.
const tls = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '1', '-subj', '/CN=media.test', '-addext', 'subjectAltName=DNS:media.test'], { cwd: tmp, encoding: 'utf8' });
if (tls.status !== 0) { console.error('openssl: ' + tls.stderr); process.exit(1); }

const START = 2.4;                                // the recording part starts 2.4 s into the stream
const RECORDED = playlist.total;                  // what its DVR playlist really holds
const OWNER_PENDING = 443.58 / (1990 - 2.4);      // stream 3413: its playlist held 22.3% of the bar
const TOTAL = RECORDED / OWNER_PENDING;           // the bar's length in stream seconds
const LIVE = START + TOTAL;                       // the stream's elapsed time
const STALE = 20;                                 // a measurement from when the playlist had 20 s
// The rollover's stream: part 1 from 2.4 s (30 s long), a reconnect's gap, part 2 from 34 s (its playlist holds a
// minute), and the stream 300 s old.
const ROLL = { p1At: 2.4, p1: 30, p2At: 2.4 + 30 + 1.6, live: 300 };
const ROLL_TOTAL = ROLL.live - ROLL.p1At;
const rollFrac = (streamSec) => (streamSec - ROLL.p1At) / ROLL_TOTAL;

const TYPES = { '.m3u8': 'application/vnd.apple.mpegurl', '.mp4': 'video/mp4', '.m4s': 'video/mp4' };
/** A fixture file, with ranges (a plain file is sought through them) and CORS (hls.js reads it from another origin). */
const sendFile = (req, res, at) => {
    const size = fs.statSync(at).size;
    const head = { 'content-type': TYPES[path.extname(at)] || 'application/octet-stream', 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin', 'cache-control': 'no-cache, no-store, must-revalidate', 'accept-ranges': 'bytes' };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (start > end || start >= size) { res.writeHead(416, { 'content-range': 'bytes */' + size }); res.end(); return; }
        res.writeHead(206, { ...head, 'content-range': 'bytes ' + start + '-' + end + '/' + size, 'content-length': end - start + 1 });
        fs.createReadStream(at, { start, end }).pipe(res);
        return;
    }
    res.writeHead(200, { ...head, 'content-length': size });
    fs.createReadStream(at).pipe(res);
};

// ── Media's side: the playlist, its init segment and its segments, from another origin ──
// The playlist is answered as slowly as on our busy test machines (4 browsers at once, 12-28): setup's measurement then
// takes this long after the poll that started the stream's clock, on every machine, not only on those.
const SLOW_PLAYLIST_MS = 400;
const media = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    const file = u === '/v/7074/dvr.m3u8' ? 'dvr.m3u8'
        : /^\/v\/7074\/(init\.mp4|seg\d+\.m4s)$/.test(u) ? u.slice('/v/7074/'.length)
        : null;
    const at = file && path.join(tmp, file);
    if (!at || !fs.existsSync(at)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); return; }
    setTimeout(() => {
        if (!fs.existsSync(at)) { res.destroy(); return; }   // a late answer after the test removed its files
        res.writeHead(200, {
            'content-type': file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
            'access-control-allow-origin': '*',
            'cross-origin-resource-policy': 'cross-origin',
            'cache-control': 'no-cache, no-store, must-revalidate',
        });
        fs.createReadStream(at).on('error', () => res.destroy()).pipe(res);
    }, file === 'dvr.m3u8' ? SLOW_PLAYLIST_MS : 0);
});

// ── Media's side of the rollover: part 1 (as the recording, then as a finished VOD's playlist and file) and part 2,
//    from another origin, over https ──
const mediaParts = https.createServer({ key: fs.readFileSync(path.join(tmp, 'key.pem')), cert: fs.readFileSync(path.join(tmp, 'cert.pem')) }, (req, res) => {
    const u = req.url.split('?')[0];
    const dir = u.startsWith('/v/7075/') ? tmp : u.startsWith('/v/7074/tl/') ? path.join(tmp, 'p1v') : path.join(tmp, 'p1');
    const name = u === '/v/7074' ? 'vod.mp4' : u.slice(u.lastIndexOf('/') + 1);
    const at = /^(dvr|master)\.m3u8$|^(init|seg\d+)\.(mp4|m4s)$|^vod\.mp4$/.test(name) ? path.join(dir, name) : null;
    if (!at || !fs.existsSync(at)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); return; }
    sendFile(req, res, at);
});
const hits = [];   // what Media was asked for, for a failure's sake
mediaParts.on('request', (req, res) => { res.on('finish', () => hits.push(req.method + ' ' + req.url.split('?')[0] + (req.headers.range ? ' [' + req.headers.range + ']' : '') + ' ' + res.statusCode)); });

// ── The channel page: the real fragment, the real CSS, the real player ──
const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/dvr-landing.js': 'public/js/dvr-landing.js',
    '/shared/ov-timeline.js': 'node_modules/openvibe-shared/ov-timeline.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
    '/js/vendor/hls-1.7.4.min.js': 'public/js/vendor/hls-1.7.4.min.js',
    '/shared/theme-loader.css': 'node_modules/openvibe-shared/theme-loader.css',
    '/shared/player-prefs.js': 'node_modules/openvibe-shared/player-prefs.js',
};
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>DVR seek</title>'
    + '<link rel="stylesheet" href="/shared/theme-loader.css"><link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>'
    + '<section id="page-channel">' + fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8') + '</section>'
    + '<script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
const page = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return; }
    if (u === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    // A recording that is a plain file (the stream's own /api/vods/:id/file route).
    if (u === '/api/vods/7076/file') { sendFile(req, res, path.join(tmp, 'p1', 'vod.mp4')); return; }
    if (files[u]) {
        res.writeHead(200, { 'content-type': u.endsWith('.css') ? 'text/css' : 'application/javascript', 'cache-control': 'no-store' });
        fs.createReadStream(path.join(root, files[u])).pipe(res);
        return;
    }
    const shared = SB.sharedFile(u);   // the shared row's files (the switch on)
    if (shared) { res.writeHead(200, { 'content-type': u.endsWith('.css') ? 'text/css' : 'application/javascript', 'cache-control': 'no-store' }); fs.createReadStream(shared).pipe(res); return; }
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
    const missing = document.getElementById('dvr-progress-missing');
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
        model: { start: m.start, total: m.total, live: m.live, dvrEnd: m.dvrEnd, gap: m.gap, pending: m.pending, recorded: m.recorded },
        hls: details ? { live: !!details.live, total: details.totalduration } : null,
        resets: window.__resets || 0,
        // The parts, the one playing, and the stretches with nothing to play.
        earlier: dvrState.earlier.map((p) => ({ vodId: p.vodId, at: p.at, end: p.end, playable: p.playable, hls: p.hls, src: p.src })),
        playing: dvrState.playingPart ? dvrState.playingPart.vodId : null,
        dvrSrc: dvrState.dvrSrc,
        missing: missing.hidden ? [] : [...missing.children].filter((el) => !el.hidden).map((el) => { const r = el.getBoundingClientRect(); return { x: r.left, w: r.width }; }),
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
    // The stream's clock stands still for the test, so every number below is exact. pollDVR started it running, so
    // stopping it is a new anchor to the bar's edge smoother (#1623): the seconds the clock ran since the poll became an
    // offset that lengthened the bar and was given back at 0.05 s a second. Setup takes a few milliseconds here and far
    // longer on a busy machine (12-28: there a click at 95% went past the recording's end, to live, and a click at 75%
    // landed 2 px short). A fresh smoother starts from the stopped clock, as on a page opened with it.
    dvrState.serverNowAt = Infinity;
    dvrState._edgeTracker = null;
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

/**
 * The rollover's stream as the server tells it. Phase 1: part 1 is the recording. Phase 2: it rolled to part 2, and
 * part 1 is reported the way production reports it (end: null), as the timeline playlist, the plain file, or — for a
 * viewer who may not see it — with no VOD and no URL. Phase 3: one recording that is a plain file.
 */
const setupParts = async (cfg) => {
    const video = document.getElementById('video-element');
    video.muted = true;
    let seeks = 0;
    video.addEventListener('seeked', () => { seeks++; });
    window.__seeks = () => seeks;
    window.__resets = 0;
    document.getElementById('ch-live-area').style.display = 'block';
    document.querySelector('.video-placeholder').style.display = 'none';
    playerType = 'webrtc';
    window.__phase = cfg.phase;
    window.__hidden = false;          // part 1 as a viewer who may not see it gets it
    window.__noPlaylist = !!cfg.noPlaylist;   // the recording's playlist cannot be read
    const fetch0 = window.fetch.bind(window);
    window.fetch = async (url, opts) => (window.__noPlaylist && String(url).includes('/dvr.m3u8') ? { ok: false, status: 404 } : fetch0(url, opts));
    window.api = async (p) => {
        const phase = window.__phase;
        const live = phase === 1 ? 7074 : phase === 3 ? 7076 : 7075;
        if (p === '/vods/stream/3413/live') return { vod: { id: live, file_path: 'vod-live-' + live + '.mp4', is_recording: true } };
        if (p === '/vods/7074/live-info') return phase === 1
            ? { duration: cfg.p1 - 2, seekable: true, dvr_hls: cfg.origin + '/v/7074/dvr.m3u8' }
            : { duration: cfg.p1, isRecording: false, seekable: true, dvr_hls: null };
        if (p === '/vods/7075/live-info') return { duration: cfg.live - cfg.p2At, seekable: true, dvr_hls: cfg.origin + '/v/7075/dvr.m3u8' };
        if (p === '/vods/7076/live-info') return { duration: cfg.p1, seekable: true, dvr_hls: null };
        if (p === '/streams/3413/history') {
            if (phase === 1) return { now_sec: cfg.p1At + cfg.p1 + 2, parts: [{ part: 1, vod_id: 7074, at: cfg.p1At, end: null, recording: true, src: null, hls: false }] };
            if (phase === 3) return { now_sec: cfg.p1At + cfg.p1 + 1, parts: [{ part: 1, vod_id: 7076, at: cfg.p1At, end: null, recording: true, src: null, hls: false }] };
            const part1 = window.__hidden ? { vod_id: null, src: null, hls: false } : cfg.part1;
            return { now_sec: cfg.live, parts: [Object.assign({ part: 1, at: cfg.p1At, end: null, recording: false }, part1), { part: 2, vod_id: 7075, at: cfg.p2At, end: null, recording: true, src: null, hls: false }] };
        }
        throw new Error('unexpected ' + p);
    };
    const tl = [];   // what hls.js did, for a failure's sake
    window.__tl = tl;
    window.__hook = () => {
        const hls = dvrState.dvrHls;
        if (!hls || hls.__hooked || !window.Hls) return;
        hls.__hooked = true;
        for (const k of ['MEDIA_ATTACHING', 'MEDIA_ATTACHED', 'MANIFEST_PARSED', 'LEVEL_LOADED', 'FRAG_LOADING', 'FRAG_LOADED', 'FRAG_BUFFERED', 'ERROR', 'DESTROYING']) {
            hls.on(Hls.Events[k], (_e, d) => tl.push(k + (d && d.details ? ' ' + d.details : '') + (d && d.frag ? ' sn ' + d.frag.sn + ' ' + d.frag.start + '-' + d.frag.end : '') + (d && d.error ? ' ' + d.error : '') + (d && d.reason ? ' ' + d.reason : '') + (d && d.response ? ' ' + d.response.code : '')));
        }
    };
    // Every poll answers with the stream's clock again; it stands still for the test, so every number below is exact
    // (and the edge smoother starts again from it, as in setup).
    window.__poll = async () => { await pollDVR(3413); clearTimeout(dvrState.pollTimer); dvrState.pollTimer = null; dvrState.serverNowAt = Infinity; dvrState._edgeTracker = null; };
    initDVR({ id: 3413, started_at: new Date(Date.now() - cfg.live * 1000).toISOString() });
    clearTimeout(dvrState.pollTimer); dvrState.pollTimer = null;
    await window.__poll();
    return window.__read();
};

/** Wait until the picture sits where the click aimed (within a second, not seeking) and hold it there. */
const settleParts = async (aimed) => {
    const video = document.getElementById('video-element');
    const t0 = performance.now();
    let okSince = 0;
    while (performance.now() - t0 < 30000) {
        window.__hook();
        const ok = !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - aimed) <= 1;
        if (ok) {
            if (!okSince) okSince = performance.now();
            video.pause();
            if (performance.now() - okSince > 200) return window.__read();
        } else okSince = 0;
        await new Promise((r) => setTimeout(r, 10));
    }
    return Object.assign(window.__read(), {
        timedOut: true, readyState: video.readyState, seeking: video.seeking, paused: video.paused,
        error: video.error && video.error.message, src: String(video.src).slice(0, 120), dvrSrc: dvrState.dvrSrc, hlsLoaded: !!window.Hls, tl: window.__tl,
    });
};

/** Let what is playing run to its end: the player carries on at the start of the next part (the recording's playlist). */
const carry = async (cfg) => {
    const video = document.getElementById('video-element');
    video.play().catch(() => {});
    const t0 = performance.now();
    while (performance.now() - t0 < 30000) {
        window.__hook();
        if (dvrState.playingPart === null && dvrState.dvrSrc === cfg.p2 && !video.seeking && video.readyState >= 2 && video.currentTime > 0.5) return window.__read();
        await new Promise((r) => setTimeout(r, 20));
    }
    return Object.assign(window.__read(), {
        timedOut: true, readyState: video.readyState, seeking: video.seeking, paused: video.paused,
        error: video.error && video.error.message, src: String(video.src).slice(0, 120), dvrSrc: dvrState.dvrSrc, tl: window.__tl,
    });
};

/** Does the picture play on from where it is? */
const plays = async (beyond) => {
    const video = document.getElementById('video-element');
    video.play().catch(() => {});
    const t0 = performance.now();
    while (performance.now() - t0 < 15000) {
        if (video.currentTime > beyond && !video.seeking && !video.paused) return { ok: true, currentTime: video.currentTime };
        await new Promise((r) => setTimeout(r, 50));
    }
    return { ok: false, currentTime: video.currentTime, paused: video.paused, readyState: video.readyState, error: video.error && video.error.message };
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
/** The same, for a picture at `at` seconds of the stream (an earlier part is not at the recording's start). */
const agree = (s, at, what) => {
    assert.strictEqual(s.label, '\u2212' + fmt(s.model.live - at), what + ': the label is how far behind live the picture is');
    assert.strictEqual(s.title, fmt(at) + ' of ' + fmt(s.model.live) + '; behind live', what + ': the title is where in the stream it is');
    near(s.fill, (at - s.model.start) / s.model.total * 100, 0.5, what + ': the thumb is where the picture is');
};

// Record the real target and opacity at dispatch before the document's capture guard.
const wakeProbe = (cfg) => {
    const html = document.documentElement;
    html.dataset.theme = cfg.theme;
    html.dataset.themeMode = cfg.mode;
    html.dataset.ovMotion = cfg.motion;
    for (const [key, value] of Object.entries(cfg.vars)) html.style.setProperty(key, value);
    const player = document.getElementById('video-container');
    const overlay = document.getElementById('video-overlay');
    const wrap = document.getElementById('dvr-progress-wrap');
    let entered = null;
    window.__wakePress = null;
    player.addEventListener('pointerenter', () => { entered = performance.now(); });
    window.addEventListener('pointerdown', (e) => {
        window.__wakePress = {
            onBar: wrap.contains(e.target), opacity: +getComputedStyle(overlay).opacity,
            sinceEnter: entered == null ? null : performance.now() - entered, type: e.pointerType,
        };
    }, true);
    const bar = document.getElementById('dvr-progress-bar').getBoundingClientRect();
    let away;
    for (const [x, y] of [[2, innerHeight - 2], [innerWidth - 2, innerHeight - 2], [2, 2], [innerWidth - 2, 2]]) {
        const hit = document.elementFromPoint(x, y);
        if (hit && !player.contains(hit)) { away = { x, y }; break; }
    }
    return { away, bar: { x: bar.x, y: bar.y + bar.height / 2, w: bar.width },
        width: innerWidth, bg: getComputedStyle(html).getPropertyValue('--bg-primary').trim() };
};
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function waitForOpacity(pg, shown) {
    for (let attempt = 0; attempt < 220; attempt++) {
        const opacity = await pg.evaluate('Number(getComputedStyle(document.getElementById("video-overlay")).opacity)');
        if (shown ? opacity > 0.98 : opacity < 0.02) return;
        await pause(35);
    }
    assert.fail(`controls never became ${shown ? 'shown' : 'hidden'}`);
}
async function verifyMountedWake(pg, width, themeName, motion) {
    const theme = BUILTIN_THEMES.find((it) => it.id === themeName);
    assert.ok(theme, 'the exact Shared palette exists');
    const start = await pg.evaluate(`(${wakeProbe})(${JSON.stringify({ theme: themeName, mode: theme.mode, vars: theme.variables, motion })})`);
    assert.strictEqual(start.width, width);
    assert.strictEqual(start.bg, theme.variables['--bg-primary']);
    assert.ok(start.away && start.bar.w > 100, 'player has an outside position and an on-screen bar');
    const point = (f) => ({ x: start.bar.x + Math.round(start.bar.w * f), y: start.bar.y });
    const mouse = (type, at, extra = {}) => pg.send('Input.dispatchMouseEvent', { type, ...at, ...extra });
    await mouse('mouseMoved', start.away);
    await waitForOpacity(pg, false);
    const snapshot = '({ seeks: window.__seeks(), seq: dvrState.seekSeq, fill: document.getElementById("dvr-progress-fill").style.width })';
    const before = await pg.evaluate(snapshot);
    const at = point(0.15);
    const press = () => mouse('mousePressed', at, { button: 'left', buttons: 1, clickCount: 1 });
    if (motion === 'off') {
        await mouse('mouseMoved', at);
        // The real Shared override is .001ms; give it a paint while the hover is still new.
        await pg.evaluate('new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))');
        await press();
    } else {
        await Promise.all([mouse('mouseMoved', at), press()]);
    }
    const pressed = await pg.evaluate('({ ...window.__wakePress, seeking: dvrState.seeking })');
    assert.equal(pressed.onBar, true, 'the actual pointerdown hit the DVR');
    assert.equal(pressed.type, 'mouse');
    if (motion === 'off') {
        assert.ok(pressed.opacity > 0.98 && pressed.sinceEnter != null && pressed.sinceEnter < 120, 'Motion Off made the pressed bar immediately visible');
    } else {
        assert.ok(pressed.opacity < 0.98, 'initial press arrived before the fade finished');
    }
    assert.equal(pressed.seeking, false, 'the waking press cannot set real dvrState.seeking');
    for (const f of [0.35, 0.55, 0.75]) {
        await mouse('mouseMoved', point(f), { button: 'left', buttons: 1 });
        assert.equal(await pg.evaluate('dvrState.seeking'), false, 'the held gesture cannot start DVR seeking');
    }
    await mouse('mouseReleased', point(0.75), { button: 'left', buttons: 0, clickCount: 1 });
    await pause(250);
    assert.deepEqual(await pg.evaluate(snapshot), before, 'no seek invocation, media seek, or thumb movement through drag and release');
    await waitForOpacity(pg, true);
    return { at, mouse, before };
}

(async () => {
    await new Promise((ok) => media.listen(0, '127.0.0.1', ok));
    await new Promise((ok) => mediaParts.listen(0, '127.0.0.1', ok));
    await new Promise((ok) => page.listen(0, '127.0.0.1', ok));
    const cfg = { hls: 'http://127.0.0.1:' + media.address().port + '/v/7074/dvr.m3u8', start: START, live: LIVE, wall: TOTAL };
    const ORIGIN = 'https://media.test:' + mediaParts.address().port;
    const pageUrl = 'http://127.0.0.1:' + page.address().port + '/';
    let browser;
    const seen = [];
    try {
        browser = await h.launch({ tmpDir: tmp, args: ['--host-resolver-rules=MAP media.test 127.0.0.1'] });
        if (process.env.OV_DVR_WAKE_ONLY === '1') {
            for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) for (const motion of ['off', 'full']) {
                const context = await browser.newContext();
                try {
                    const pg = await h.openPage(browser, context, { width, height: 900 });
                    await pg.goto(pageUrl, { maxMs: 8000 });
                    await pg.evaluate('window.__read = ' + read.toString());
                    const s0 = await pg.evaluate('(' + setup.toString() + ')(' + JSON.stringify(cfg) + ')', 30000);
                    assert.equal(s0.active, true, 'the real recording made DVR active');
                    const { at, mouse, before } = await verifyMountedWake(pg, width, theme, motion);
                    await mouse('mouseMoved', at);
                    await mouse('mousePressed', at, { button: 'left', buttons: 1, clickCount: 1 });
                    assert.equal(await pg.evaluate('dvrState.seeking'), true, 'a fresh visible press starts real DVR seeking');
                    await mouse('mouseReleased', at, { button: 'left', buttons: 0, clickCount: 1 });
                    assert.ok(await pg.evaluate('dvrState.seekSeq') > before.seq, 'the fresh release invoked the DVR seek');
                    const landed = await pg.evaluate('(' + settle.toString() + ')(' + before.seeks + ')', 30000);
                    assert.ok(!landed.timedOut, 'the fresh visible press seeks the mounted recording: ' + JSON.stringify(landed));
                    within(landed.currentTime, 0.15 * TOTAL, 1, 'fresh seek lands where shown');
                    console.log(`mounted DVR wake: ${width}px ${theme} motion ${motion} passed`);
                } finally { await context.dispose(); }
            }
            return;
        }
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 1280, height: 900 });
        await p.goto(pageUrl, { maxMs: 8000 });
        const errors = () => p.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text);
        const errorsOn = (pg) => pg.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text);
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
        assert.deepStrictEqual(s0.missing, [], 'nothing on the bar is a stretch with nothing to play');

        const down = async (f, pg = p) => {
            const pt = await pg.evaluate('(() => { const r = document.getElementById("dvr-progress-bar").getBoundingClientRect(); const x = r.left + ' + f + ' * r.width, y = r.top + r.height / 2; const el = document.elementFromPoint(x, y); return { x, y, hit: el ? (el.id || el.className || el.tagName) : null }; })()');
            // The wrap's padding is part of the hit area (a press at the very end of the bar lands in it).
            assert.match(pt.hit, /^dvr-progress-(wrap|bar|fill|buffer|pending)$/, 'the press is on the bar, not on ' + pt.hit + ' at ' + pt.x + ',' + pt.y);
            // a mouse comes to the bar first and the controls finish fading in (#1683: a press on hidden or still-fading
            // controls only shows them; were they not shown in time, the seek's wait would fail later: say so here)
            await pg.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
            const shown = await pg.evaluate('new Promise((ok) => { const t0 = Date.now(); (function w() { const o = document.getElementById("video-overlay"); if (!o || parseFloat(getComputedStyle(o).opacity) > 0.98) return ok(true); if (Date.now() - t0 > ' + 3000 * SCALE + ') return ok(false); requestAnimationFrame(w); })(); })', 5000 * SCALE);
            assert.ok(shown, 'the controls faded in before the press at ' + f);
            await pg.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
            return pt;
        };
        const up = (pt, pg = p) => pg.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
        const click = async (f, pg = p) => up(await down(f, pg), pg);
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

        // ── Where each seek's first frame really lands (MEDIA-04), with the switch on (localStorage ov_dvr_landing=1) ──
        // The real public/js/dvr-landing.js and Shared's real ov-timeline measureLanding, at 390 and 1280 px: the
        // recording keeps up with live (3 s behind), so 25, 50, 75 and 95% of the bar are all in it. Each seek's first
        // decoded frame is measured once, on the wall clock, against where the video was sent; near live goes live
        // and is not measured; of two clicks at once only the newer one is reported, and nothing comes late after it.
        const landings = async () => {
            for (const width of [390, 1280]) {
                const lc = await browser.newContext();
                try {
                    const pg = await h.openPage(browser, lc, { width, height: 900 });
                    await pg.goto(pageUrl, { maxMs: 8000 });
                    await pg.evaluate("localStorage.setItem('ov_dvr_landing', '1'); window.__landed = []; const ci = console.info; console.info = (...a) => { if (String(a[0]).startsWith('[DVR] seek landed')) window.__landed.push({ line: a[0], landing: dvrState.landing }); ci.apply(console, a); }");
                    await pg.evaluate('window.__read = ' + read.toString());
                    const s = await pg.evaluate('(' + setup.toString() + ')(' + JSON.stringify(cfg) + ')', 30000);
                    assert.strictEqual(s.active, true, width + ' px: the recording makes the bar active');
                    const loaded = await pg.evaluate('new Promise((ok) => { const t0 = Date.now(); (function w() { const ot = window.OpenVibeTimeline && typeof OpenVibeTimeline.measureLanding; if ((typeof OVDvrLanding === "object" && ot) || Date.now() - t0 > 3000) return ok({ file: typeof OVDvrLanding, ot: ot || null }); setTimeout(w, 20); })(); })', 5000);
                    assert.strictEqual(loaded.file, 'object', width + ' px: the switch loads the measuring file');
                    assert.strictEqual(loaded.ot, 'function', width + ' px: and Shared\'s ov-timeline with it, before the first seek');
                    const kept = await pg.evaluate('(() => { dvrState.serverNow = ' + (START + RECORDED + 3) + '; return window.__read(); })()');
                    assert.strictEqual(kept.pendingHidden, true, 'the recording keeps up');
                    const total = kept.model.total;
                    const measured = '({ landing: dvrState.landing, bar: document.getElementById("dvr-progress-bar").dataset.landing || null, sent: dvrState.playingFrom && dvrState.playingFrom.t, origin: dvrState.streamStartTime, t: document.getElementById("video-element").currentTime, isLive: dvrState.isLive, pending: OVDvrLanding.pending(), reports: window.__landed.length })';
                    const waitLanding = () => pg.evaluate('new Promise((ok) => { const t0 = Date.now(); (function w() { if (dvrState.landing || Date.now() - t0 > 17000) return ok(); setTimeout(w, 20); })(); })', 20000).then(() => pg.evaluate(measured));
                    for (const f of [0.25, 0.5, 0.75, 0.95]) {
                        let r0, m;
                        const aim = async (at) => {
                            r0 = await pg.evaluate('window.__hook(); dvrState.landing = null; window.__landed.length');
                            const before = await pg.evaluate('window.__seeks()');
                            await click(at, pg);
                            const st = await pg.evaluate('(' + settle.toString() + ')(' + before + ')', 30000);
                            assert.ok(!st.timedOut, width + ' px ' + at + ': the seek finished: ' + JSON.stringify(st));
                            m = await waitLanding();
                        };
                        await aim(f);
                        // A busy machine: Chrome drew no frame at all in the 15 s after the seek (the fallback is right then, five times on 12-26).
                        // Aimed again from elsewhere on the bar, twice at most; a player that never measures a frame still fails.
                        for (let again = 0; again < 2 && m.landing && m.landing.how === 'seeked'; again++) { await aim(0.1); await aim(f); }
                        const L = m.landing;
                        const what = width + ' px, ' + Math.round(f * 100) + '%: ' + JSON.stringify(m);
                        assert.ok(L, what + ': measured, the first seek too');
                        near(m.sent, Math.min(f * total, RECORDED - T.END_MARGIN), 2 * total / kept.bar.w + 0.01, what + ': sent where the click aimed (to two pixels: its own rounding and the bar\'s)');
                        near(L.target, m.origin + (START + m.sent) * 1000, 1, what + ': measured against where it was sent, on the wall clock');
                        assert.strictEqual(L.clock, 'wall');
                        assert.strictEqual(L.vodId, 7074);
                        assert.strictEqual(L.how, 'frame', what + ': a decoded frame, not the seeked fallback');
                        assert.strictEqual(L.status, 'ok', what);
                        assert.ok(Math.abs(L.errorMs) <= 500, what);
                        near(L.landed, m.origin + (START + m.t) * 1000, 500, what + ': where the picture is');
                        assert.strictEqual(L.gap, null);
                        assert.strictEqual(m.bar, 'ok', what + ': the bar says so');
                        assert.strictEqual(m.reports, r0 + 1, what + ': reported once');
                        seen.push('landing ' + width + ' px ' + Math.round(f * 100) + '%: ' + L.errorMs + ' ms off after ' + L.tookMs + ' ms');
                    }
                    // Near live with the recording keeping up: back to live, nothing measured, nothing left waiting.
                    await pg.evaluate('dvrState.landing = null');
                    await click(1, pg);
                    await pause(300);
                    const atLive = await pg.evaluate(measured);
                    assert.strictEqual(atLive.isLive, true, width + ' px: near live goes live');
                    assert.strictEqual(atLive.landing, null, width + ' px: live is not a seek');
                    assert.strictEqual(atLive.pending, false);
                    // Two clicks at once, from live: only the newer seek is reported, and nothing late comes after it.
                    const reports0 = await pg.evaluate('dvrState.landing = null; window.__landed.length');
                    await click(0.25, pg);
                    await click(0.75, pg);
                    const aimed = await pg.evaluate('dvrState.playingFrom.t');   // where the newer click sent the video
                    near(aimed, 0.75 * total, 2 * total / kept.bar.w + 0.01, width + ' px: the newer click is the last one sent');   // two pixels: the click's and the bar's edge are both rounded
                    await pg.evaluate('new Promise((ok) => { const t0 = Date.now(); (function w() { const l = dvrState.landing; if ((l && Math.abs(l.target - (dvrState.streamStartTime + (' + START + ' + ' + aimed + ') * 1000)) <= 1) || Date.now() - t0 > 17000) return ok(); setTimeout(w, 20); })(); })', 20000);
                    await pause(1500);
                    const twice = await pg.evaluate('({ landing: dvrState.landing, origin: dvrState.streamStartTime, reports: window.__landed.slice(' + reports0 + ').map((r) => r.landing && r.landing.target) })');
                    const want = twice.origin + (START + aimed) * 1000;
                    assert.ok(twice.landing, width + ' px: the newer seek is measured: ' + JSON.stringify(twice));
                    near(twice.landing.target, want, 1, width + ' px: the newer seek is the one standing');
                    assert.strictEqual(twice.landing.status, 'ok', JSON.stringify(twice));
                    near(twice.reports[twice.reports.length - 1], want, 1, width + ' px: no report came after the newer one: ' + JSON.stringify(twice.reports));
                    assert.ok(twice.reports.length <= 2, width + ' px: one report per seek at most');
                    await pg.evaluate('jumpToLive()');
                    assert.deepStrictEqual(errorsOn(pg), [], width + ' px: no page errors while measuring');
                } finally { await lc.dispose(); }
            }
        };
        if (process.env.OV_DVR_LANDING_ONLY === '1') { await landings(); console.log('dvr seek landing (chrome): ' + seen.join('; ')); return; }

        // ── 3. The switch on: the same recording pressed on the shared bar ──
        for (const width of SB.modes().includes('on') ? [1280, 390] : []) {
            const W = 'switch on, ' + width + ' px';
            const sc = await browser.newContext();
            try {
                const pg = await h.openPage(browser, sc, { width, height: 900 });
                await pg.goto(pageUrl, { maxMs: 8000 });
                await pg.evaluate('window.__read = ' + read.toString());
                await pg.evaluate(SB.inPage);
                const s = await pg.evaluate('(' + setup.toString() + ')(' + JSON.stringify(cfg) + ')', 30000);
                assert.strictEqual(s.active, true, W + ': the recording makes the bar active');
                assert.ok(await pg.evaluate('window.__sharedUp(15000)', 20000), W + ': the shared bar is up');
                let b = await SB.settled(pg);
                const rec = b.ranges[b.ranges.length - 1];
                near((rec[1] - b.start) / (b.end - b.start), OWNER_PENDING, 0.01, W + ': the shared bar\'s recording ends where its playlist does (22.3%)');
                const press = async (f) => {
                    b = await SB.settled(pg);
                    const x = b.left + Math.min(f * b.width, b.width - 1), y = b.y;
                    assert.ok(await pg.evaluate(`(() => { const e = document.elementFromPoint(${x}, ${y}); return !!(e && e.closest('#video-overlay .ovtl-track')); })()`), W + ': the press at ' + f + ' is on the shared track');
                    await pg.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
                    const shown = await pg.evaluate('new Promise((ok) => { const t0 = Date.now(); (function w() { const o = document.getElementById("video-overlay"); if (parseFloat(getComputedStyle(o).opacity) > 0.98) return ok(true); if (Date.now() - t0 > ' + 3000 * SCALE + ') return ok(false); requestAnimationFrame(w); })(); })', 5000 * SCALE);
                    assert.ok(shown, W + ': the controls faded in before the press at ' + f);
                    await pg.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
                    await pg.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
                };
                const landedOn = async (f) => {
                    await pg.evaluate('window.__hook()');
                    const before = await pg.evaluate('window.__seeks()');
                    await press(f);
                    return pg.evaluate('(' + settle.toString() + ')(' + before + ')', 30000);
                };
                const a = await landedOn(0.15);
                assert.ok(!a.timedOut, W + ': the press started the recording: ' + JSON.stringify(a));
                assert.strictEqual(a.isLive, false);
                within(a.currentTime, 0.15 * TOTAL, 1, W + ': a press at 15% of the shared bar lands where it was aimed');
                const c10 = await landedOn(0.10);
                assert.ok(!c10.timedOut);
                assert.strictEqual(c10.resets, 0, W + ': a seek while rewound does not restart the recording\'s player');
                within(c10.currentTime, 0.10 * TOTAL, 1, W + ': a press at 10% lands where it was aimed');
                const c96 = await landedOn(0.96);
                assert.ok(!c96.timedOut);
                assert.strictEqual(c96.isLive, false, W + ': not back to live: the recording is minutes behind it');
                assert.ok(c96.currentTime >= RECORDED - 1.5 && c96.currentTime <= RECORDED - 0.2, W + ': a press at 96% goes to the newest playable moment: ' + c96.currentTime + ' of ' + RECORDED);
                await pg.evaluate('window.dispatchEvent(new CustomEvent("ov-player-bar-wake"))');
                b = await SB.settled(pg);
                near((b.now - b.start) / (b.end - b.start), OWNER_PENDING, 0.01, W + ': the shared bar\'s place is the end of what the recording has, not 96%');
                // A press on controls that are not shown yet only shows them (#1683): no seek.
                const away = await pg.evaluate('(() => { for (const [x, y] of [[2, innerHeight - 2], [innerWidth - 2, innerHeight - 2], [2, 2]]) { const e = document.elementFromPoint(x, y); if (e && !document.getElementById("video-container").contains(e)) return { x, y }; } return null; })()');
                assert.ok(away, W + ': a place off the player');
                await pg.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: away.x, y: away.y });
                await pg.evaluate('new Promise((ok) => { const t0 = Date.now(); (function w() { if (parseFloat(getComputedStyle(document.getElementById("video-overlay")).opacity) < 0.02 || Date.now() - t0 > 8000) return ok(); setTimeout(w, 35); })(); })', 10000);
                const seq0 = await pg.evaluate('dvrState.seekSeq');
                const wx = b.left + 0.3 * b.width;
                await Promise.all([
                    pg.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: wx, y: b.y }),
                    pg.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: wx, y: b.y, button: 'left', buttons: 1, clickCount: 1 }),
                ]);
                await pg.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: wx, y: b.y, button: 'left', buttons: 0, clickCount: 1 });
                await pause(300);
                assert.strictEqual(await pg.evaluate('dvrState.seekSeq'), seq0, W + ': a press on the shared bar while it is still fading in does not seek');
                // The recording keeps up (3 s behind live): a press at the end goes back to live.
                await pg.evaluate('dvrState.serverNow = ' + (START + RECORDED + 3) + '; dvrState._edgeTracker = null; window.dispatchEvent(new CustomEvent("ov-player-bar-wake"))');
                await press(1);
                await pause(400);
                assert.strictEqual(await pg.evaluate('dvrState.isLive'), true, W + ': a press at the end of the shared bar goes back to live');
                assert.deepStrictEqual(errorsOn(pg), [], W + ': no page errors');
                seen.push(W + ': 15% ' + a.currentTime.toFixed(2) + ' s, 10% ' + c10.currentTime.toFixed(2) + ' s, 96% ' + c96.currentTime.toFixed(2) + ' s');
            } finally { await sc.dispose(); }
        }
        if (!SB.modes().includes('off')) { console.log('dvr seek (chrome): ' + seen.join('; ') + ' — the shared bar lands where it says'); return; }

        await verifyMountedWake(p, 1280, 'vibe', 'full');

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

        // ── A real two-part rollover (the dot's review of #1462) ──
        const fresh = async () => {
            const ctx = await browser.newContext();
            const pg = await h.openPage(browser, ctx, { width: 1280, height: 900 });
            await pg.send('Security.setIgnoreCertificateErrors', { ignore: true });
            await pg.goto(pageUrl, { maxMs: 8000 });
            await pg.evaluate('window.__read = ' + read.toString());
            return pg;
        };
        const settleOn = (pg, aimed) => pg.evaluate('(' + settleParts.toString() + ')(' + aimed + ')', 40000);
        const carryOn = (pg, p2) => pg.evaluate('(' + carry.toString() + ')(' + JSON.stringify({ p2 }) + ')', 40000);
        const P2 = ORIGIN + '/v/7075/dvr.m3u8';
        const roll = Object.assign({ origin: ORIGIN, phase: 1, part1: { vod_id: 7074, src: ORIGIN + '/v/7074/tl/master.m3u8', hls: true } }, ROLL);
        const q = await fresh();
        assert.deepStrictEqual(errorsOn(q), [], 'the player loads on the channel fragment');
        const one = await q.evaluate('(' + setupParts.toString() + ')(' + JSON.stringify(roll) + ')', 30000);
        assert.deepStrictEqual(one.earlier, [], 'before the rollover there is one part: the recording');
        near(one.model.start, ROLL.p1At, 1e-9);
        near(one.recorded, P1.total, 0.01, 'the recording is measured by its own playlist');
        assert.deepStrictEqual(one.missing, []);

        // The recording rolls to part 2: part 1 is reported the way production reports it — end: null.
        const rolled = await q.evaluate('(async () => { window.__phase = 2; await window.__poll(); return window.__read(); })()');
        near(rolled.model.start, ROLL.p1At, 1e-9, 'part 1 is still on the bar: it begins where part 1 did');
        assert.deepStrictEqual(rolled.earlier.map((x) => [x.vodId, x.at, x.end, x.playable, x.hls]), [[7074, 2.4, 32.4, true, true]], 'its end is the length of its own finished recording');
        assert.deepStrictEqual(rolled.missing, [], 'nothing on the bar is a stretch with nothing to play');
        near(rolled.recorded, RECORDED, 0.01, 'part 2 is measured by its own playlist');
        near(rolled.model.dvrEnd, ROLL.p2At + RECORDED, 0.01);

        // A click in part 1 plays it at its own time.
        await click(rollFrac(17.28), q);
        const in1 = await settleOn(q, 14.88);
        assert.ok(!in1.timedOut, 'the click started part 1: ' + JSON.stringify(in1));
        assert.strictEqual(in1.playing, 7074);
        assert.strictEqual(in1.dvrSrc, ORIGIN + '/v/7074/tl/master.m3u8');
        assert.strictEqual(in1.isLive, false);
        within(in1.currentTime, 14.88, 1, 'a click at 17.28 s of the stream lands 14.88 s into part 1');
        agree(in1, ROLL.p1At + in1.currentTime, 'part 1');
        note('rollover: part 1', 14.88, in1);

        // A poll that changes nothing: the paused frame's clock stays where it was (the playing part is then an older
        // object than the ones the poll rebuilt).
        const same = await q.evaluate('(async () => { await window.__poll(); return window.__read(); })()');
        assert.strictEqual(same.currentTime, in1.currentTime, 'the same paused frame');
        assert.strictEqual(same.playing, 7074);
        assert.strictEqual(same.label, in1.label, 'its clock has not moved');
        assert.strictEqual(same.title, in1.title);
        assert.strictEqual(same.fill, in1.fill);
        near(same.model.start, ROLL.p1At, 1e-9);

        // Part 1 played to its end carries on into part 2, at its start.
        await click(rollFrac(31.9), q);
        const nearEnd = await settleOn(q, 29.5);
        assert.ok(!nearEnd.timedOut, JSON.stringify(nearEnd));
        assert.strictEqual(nearEnd.playing, 7074);
        const in2 = await carryOn(q, P2);
        assert.ok(!in2.timedOut, 'part 1 ended and part 2 began: ' + JSON.stringify(in2));
        assert.strictEqual(in2.playing, null, 'the recording part is playing');
        assert.strictEqual(in2.dvrSrc, P2);
        assert.strictEqual(in2.isLive, false);
        assert.ok(in2.currentTime > 0.5 && in2.currentTime < 12, 'at the start of part 2: ' + in2.currentTime);
        agree(in2, ROLL.p2At + in2.currentTime, 'part 2 after the rollover');

        // A click in part 2 lands where it was aimed; a click in the gap between the parts plays part 1 to its end.
        await click(rollFrac(ROLL.p2At + 20), q);
        const mid2 = await settleOn(q, 20);
        assert.ok(!mid2.timedOut, JSON.stringify(mid2));
        assert.strictEqual(mid2.playing, null);
        within(mid2.currentTime, 20, 1, 'a click at 54 s of the stream lands 20 s into part 2');
        agree(mid2, ROLL.p2At + mid2.currentTime, 'part 2');
        note('rollover: part 2', 20, mid2);
        await click(rollFrac(33.2), q);
        const gap = await settleOn(q, 29.5);
        assert.ok(!gap.timedOut, JSON.stringify(gap));
        assert.strictEqual(gap.playing, 7074, 'the gap between the parts plays the part before it to its end');

        // Back to live.
        await q.evaluate('document.getElementById("dvr-live-btn").click()');
        const liveAgain = await q.evaluate('window.__read()');
        assert.strictEqual(liveAgain.isLive, true);
        assert.strictEqual(liveAgain.playing, null);
        assert.strictEqual(liveAgain.dvrSrc, null, 'the recording let go of the picture');

        // A viewer who may not see part 1 gets it with no end and no URL: it stays on the bar as a stretch with nothing
        // to play, and a click there goes on to part 2.
        const hidden = await q.evaluate('(async () => { window.__hidden = true; await window.__poll(); return window.__read(); })()');
        assert.deepStrictEqual(hidden.earlier.map((x) => [x.vodId, x.at, x.end, x.playable, x.src]), [[null, 2.4, null, false, null]]);
        near(hidden.model.start, ROLL.p1At, 1e-9, 'the bar still begins where part 1 did');
        assert.strictEqual(hidden.missing.length, 1, 'the stretch with nothing to play is drawn');
        near(hidden.missing[0].x, hidden.bar.x, 1, 'from the start of the bar');
        near(hidden.missing[0].w, rollFrac(ROLL.p2At) * hidden.bar.w, 1, 'to where part 2 starts');
        await click(rollFrac(17.28), q);
        const skipped = await settleOn(q, 0);
        assert.ok(!skipped.timedOut, JSON.stringify(skipped));
        assert.strictEqual(skipped.playing, null, 'the recording part, the next thing that can be played');
        assert.strictEqual(skipped.dvrSrc, P2);
        assert.ok(skipped.currentTime < 3, 'at its start: ' + skipped.currentTime);
        assert.deepStrictEqual(errorsOn(q), [], 'no page errors in the rollover');
        await q.evaluate('jumpToLive()');   // part 2 lets go of the picture: its playlist reloads no more

        // ── A recording whose playlist cannot be read offers nothing ──
        const r = await fresh();
        const blocked = await r.evaluate('(' + setupParts.toString() + ')(' + JSON.stringify(Object.assign({}, roll, { phase: 2, noPlaylist: true })) + ')', 30000);
        assert.strictEqual(blocked.recorded, null, 'the first probe failed');
        assert.strictEqual(blocked.model.recorded, 0, 'the recorder\'s wall clock is not offered as if the playlist had it');
        near(blocked.model.dvrEnd, ROLL.p2At, 1e-9);
        near(blocked.pendingLeft, rollFrac(ROLL.p2At) * 100, 0.01, 'nothing past part 2\'s start is drawn as playable');
        await click(0.5, r);
        const fallback = await settleOn(r, 29.5);
        assert.ok(!fallback.timedOut, JSON.stringify(fallback));
        assert.strictEqual(fallback.playing, 7074, 'the click plays the part before it to its end, not a picture with nothing behind it: ' + JSON.stringify(fallback));
        assert.strictEqual(fallback.recorded, null, 'the click asked again and the playlist still cannot be read');
        await r.evaluate('window.__noPlaylist = false');
        await click(0.5, r);
        const readable = await settleOn(r, RECORDED - T.END_MARGIN);
        assert.ok(!readable.timedOut, JSON.stringify(readable));
        near(readable.recorded, RECORDED, 0.01, 'the click re-read the playlist');
        assert.strictEqual(readable.playing, null);
        assert.ok(readable.currentTime >= RECORDED - 1.5 && readable.currentTime <= RECORDED - 0.2, 'the newest playable moment of part 2: ' + readable.currentTime);
        assert.deepStrictEqual(errorsOn(r), [], 'no page errors with an unreadable playlist');
        await r.evaluate('jumpToLive()');

        // ── The same rollover with part 1 a plain file ──
        const s = await fresh();
        const fileRoll = Object.assign({}, roll, { phase: 2, part1: { vod_id: 7074, src: ORIGIN + '/v/7074', hls: false } });
        const fileStart = await s.evaluate('(' + setupParts.toString() + ')(' + JSON.stringify(fileRoll) + ')', 30000);
        assert.deepStrictEqual(fileStart.earlier.map((x) => [x.vodId, x.at, x.end, x.playable, x.hls]), [[7074, 2.4, 32.4, true, false]]);
        await click(rollFrac(17.28), s);
        const file1 = await settleOn(s, 14.88);
        assert.ok(!file1.timedOut, 'the click started part 1\'s file: ' + JSON.stringify(file1));
        assert.strictEqual(file1.playing, 7074);
        assert.strictEqual(file1.dvrSrc, ORIGIN + '/v/7074');
        within(file1.currentTime, 14.88, 1, 'a click at 17.28 s of the stream lands 14.88 s into part 1\'s file');
        agree(file1, ROLL.p1At + file1.currentTime, 'part 1 as a file');
        note('rollover: part 1 as a file', 14.88, file1);
        await click(rollFrac(31.9), s);
        const fileEnd = await settleOn(s, 29.5);
        assert.ok(!fileEnd.timedOut, JSON.stringify(fileEnd));
        const file2 = await carryOn(s, P2);
        assert.ok(!file2.timedOut, 'the file ended and part 2 began: ' + JSON.stringify(file2));
        assert.strictEqual(file2.playing, null);
        assert.strictEqual(file2.dvrSrc, P2);
        assert.deepStrictEqual(errorsOn(s), [], 'no page errors with a plain file part');
        await s.evaluate('jumpToLive()');

        // ── A plain VOD: a recording with no DVR playlist, played as its file ──
        const t = await fresh();
        const plain = await t.evaluate('(' + setupParts.toString() + ')(' + JSON.stringify(Object.assign({}, roll, { phase: 3 })) + ')', 30000);
        assert.deepStrictEqual(plain.earlier, []);
        near(plain.model.start, ROLL.p1At, 1e-9);
        near(plain.model.recorded, ROLL.p1, 1e-9, 'the bar is drawn from the file\'s own length');
        assert.strictEqual(plain.pendingHidden, true);
        const plainAim = ROLL.p1At + 0.5 * (ROLL.p1 + 1);
        await click(0.5, t);
        const plainIn = await settleOn(t, plainAim - ROLL.p1At);
        assert.ok(!plainIn.timedOut, 'the click started the file: ' + JSON.stringify(plainIn));
        assert.ok(String(plainIn.dvrSrc).startsWith('/api/vods/7076/file'), 'the recording\'s own file route: ' + plainIn.dvrSrc);
        assert.strictEqual(plainIn.playing, null);
        assert.strictEqual(plainIn.isLive, false);
        within(plainIn.currentTime, plainAim - ROLL.p1At, 1, 'a click at half the bar lands where it was aimed');
        agree(plainIn, ROLL.p1At + plainIn.currentTime, 'a plain VOD');
        note('plain VOD', plainAim - ROLL.p1At, plainIn);
        const playing = await t.evaluate('(' + plays.toString() + ')(' + (plainIn.currentTime + 0.5) + ')', 20000);
        assert.ok(playing.ok, 'and it plays on: ' + JSON.stringify(playing));
        assert.deepStrictEqual(errorsOn(t), [], 'no page errors with a plain VOD');
        await landings();
    } finally {
        if (browser) await browser.close();
        for (const s of [page, media, mediaParts]) { s.closeAllConnections(); s.close(); }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('dvr seek (chrome): ' + seen.join('; ') + ' — a click lands where the bar says it does, across a two-part rollover and a plain VOD');
})().catch((e) => { console.error(e); if (hits.length) console.error('media requests: ' + hits.join(' | ')); process.exit(1); });
