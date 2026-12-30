'use strict';
/**
 * The player's bar before the sound is on, the live end's picture, and a finger's preview, in real Chrome at 390 and
 * 1280 px: the channel fragment, the real CSS, the real public/js/stream-player.js and ov-timeline, and a frames index
 * the real server/streaming/live-dvr-frames.js pressed from real stills. Chrome runs with the autoplay rule a new
 * visitor has (sound only after a touch), so the player itself puts up "Tap for sound".
 *
 *   sound    with "Tap for sound" up, the seek bar, pause, stats, clip and full screen take the press themselves, a hover
 *            (or a finger) on the bar shows the preview, the pill stays top left, a tap on the picture and the first
 *            press on the speaker turn the sound ON (also for sound the page never told the button was held), and
 *            over a robot's controls the bar still takes its press
 *   stills   stills 70 s apart: the moment between two of them and the live end (90 s past the newest still, past the
 *            index's last range) show a picture; 2.1 spacings past the newest still shows the time alone; an hour
 *            behind live (words wider than a phone's small card) still shows a picture
 *   finger   a touch drag at both ends of the bar: the preview is above the finger and inside the player
 *
 * All three run with LIVE_SHARED_PLAYER off and on (test/helpers/shared-bar.js). With it on the row and the bar are the
 * shared player's, driven by their own classes: the bar is .ovtl-track and its preview .ovtl-preview, play, the speaker
 * and full screen are .ov-player-play, .ov-player-mute and .ov-player-full (its state the player's is-muted), and Live's
 * stats and clip sit in the shared row. The words under the preview are the shared bar's own ("12 s behind", "1 h 2 min
 * behind" where Live says "−0:12 behind live"); everything else is held to the same.
 *
 *   node test/player-bar-before-sound-chrome.test.js      (OV_SKIP_BROWSER=1 or no Chrome: skipped; OV_SHARED_PLAYER_MODES=off|on)
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { localChromeArgs } = require('./helpers/chrome-ready');
const SB = require('./helpers/shared-bar');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('player-bar-before-sound-chrome: skipped (no Chrome)');
    process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-bar-sound-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';
const frames = require('../server/streaming/live-dvr-frames');
const sharp = require('sharp');
const root = path.join(__dirname, '..');

const SPACING = 70000;                    // ms between stills
const STILLS = 13;                        // 0 … 840 s: one sheet of 12 and one recent tile
const NEWEST = (STILLS - 1) * SPACING / 1000;
const LIVE = NEWEST + 90;                 // the bar's live end, 90 s past the newest still (≤ 1.5 spacings)
const INDEX_AT = LIVE - 30;               // the index was read 30 s ago: its range ends before the live end
let T0 = 0;

const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/shared/theme-loader.css': 'node_modules/openvibe-shared/theme-loader.css',
    '/shared/ov-timeline.js': 'node_modules/openvibe-shared/ov-timeline.js',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
};
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bar before sound</title>'
    + '<link rel="stylesheet" href="/shared/theme-loader.css"><link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>'
    + '<section id="page-channel" class="page active">' + fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8') + '</section>'
    + '<script src="/shared/ov-timeline.js"></script><script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (files[u.pathname]) {
        res.writeHead(200, { 'content-type': u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript' });
        return res.end(fs.readFileSync(path.join(root, files[u.pathname])));
    }
    const shared = SB.sharedFile(u.pathname);
    if (shared) { res.writeHead(200, { 'content-type': u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(shared)); }
    if (u.pathname === '/api/streams/41/dvr-frames/100') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(frames.indexFor(41, 100, { now: T0 + INDEX_AT * 1000 })));
    }
    const m = /^\/api\/streams\/41\/dvr-frames\/100\/((?:sheet-\d+|t-\d+)\.jpg)$/.exec(u.pathname);
    const abs = m && frames.framePath(41, 100, m[1]);
    if (abs) { res.writeHead(200, { 'content-type': 'image/jpeg' }); return fs.createReadStream(abs).pipe(res); }
    res.writeHead(404); res.end();
});

// ── In the page ──
// The controls by mode: Live's own ids with the switch off, the shared row's own classes with it on.
const SELECTORS = {
    off: { bar: '#dvr-progress-bar', barOwn: '#dvr-progress-wrap', play: '#btn-play-pause', fullscreen: '#btn-fullscreen', volume: '#btn-volume' },
    on: { bar: '#video-overlay .ovtl-track', barOwn: '#video-overlay .ovtl-track', play: '#video-overlay .ov-player-play', fullscreen: '#video-overlay .ov-player-full', volume: '#video-overlay .ov-player-mute' },
};
/** The live stream with its bar: a real picture and sound (a canvas and a tone), the controls, the DVR bar at the live edge. */
const setup = async (opts) => {
    document.getElementById('ch-live-area').style.display = 'block';
    document.querySelector('.video-placeholder').style.display = 'none';
    playerType = 'webrtc';
    try { localStorage.clear(); } catch {}
    const video = document.getElementById('video-element');
    const c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    const g = c.getContext('2d');
    g.fillStyle = '#246'; g.fillRect(0, 0, 320, 180);
    const stream = c.captureStream(5);
    const ac = new AudioContext();
    const tone = ac.createOscillator();
    const out = ac.createMediaStreamDestination();
    tone.connect(out); tone.start();
    out.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
    setInterval(() => { g.fillStyle = `hsl(${Date.now() / 20 % 360},40%,30%)`; g.fillRect(0, 0, 320, 180); }, 200);
    video.srcObject = stream;
    setupVideoControls();
    Object.assign(dvrState, {
        active: true, isLive: true, seekable: true, duration: opts.live, earlier: [], activeAt: 0, playingPart: null, hlsUrl: null,
        serverNow: opts.live, serverNowAt: Infinity, epoch: 'bar', streamId: 41, _edgeTracker: null,
        framesPreloaded: new Set(), framesImages: new Map(), ranges: null, gaps: [],
    });
    document.getElementById('dvr-progress-wrap').style.display = '';
    // A seek is only noted: the picture stays the live one (the shared bar's seeks go through _dvrSeekStream).
    window.__seeks = [];
    window.__SEL = opts.sel;
    _dvrSeekBar = (barTime) => { window.__seeks.push(barTime); };
    _dvrSeekStream = async (aim) => { window.__seeks.push(aim(_dvrModel())); };
    setupDVRSeek();
    dvrState.framesUrl = _dvrFramesUrl(location.origin + '/api/streams/41/dvr-frames/100', 100);
    await _loadDvrFrames();
    if (opts.on) {
        dvrState.streamStartTime = Date.now() - opts.live * 1000;
        if (!(await window.__sharedUp())) return false;
        // The shared row folds what does not fit into More: the bar's own presses are what is walked here.
        await new Promise((ok) => setTimeout(ok, 600));
    }
    if (opts.play) playThenSound(video, () => video.play());
    return !!(dvrState.frames && dvrState.frames.status === 'ready');
};

const rectOf = (sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, x: r.left + r.width / 2, y: r.top + r.height / 2 };
};
/** What a press at the middle of each control would reach. */
const hits = () => {
    const at = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); };
    // A control a phone hides (stats) has nothing to press: it counts as reached.
    const reaches = (sel, own) => { if (!document.querySelector(sel).getClientRects().length) return true; const el = at(sel); return !!(el && el.closest(own || sel)); };
    const S = window.__SEL;
    return {
        bar: reaches(S.bar, S.barOwn),
        play: reaches(S.play),
        stats: reaches('#btn-stats'),
        clip: reaches('#btn-clip'),
        fullscreen: reaches(S.fullscreen),
        volume: reaches(S.volume),
    };
};
const sound = () => {
    const v = document.getElementById('video-element');
    const pill = document.querySelector('#unmute-overlay .unmute-pill');
    return {
        overlay: !!document.getElementById('unmute-overlay'), muted: v.muted, held: _soundHeldBack,
        saved: localStorage.getItem(PLAYER_MUTED_KEY),
        // What the speaker shows: Live's icon, or the shared player's is-muted.
        icon: document.querySelector('#video-overlay .ov-player') ? (document.querySelector('#video-overlay .ov-player').classList.contains('is-muted') ? 'ov-player is-muted' : 'ov-player volume-high')
            : document.querySelector('#btn-volume i').className,
        // Its place in the layout (the pop-in animation moves it a little for a moment).
        pill: pill ? { left: pill.offsetLeft, top: pill.offsetTop } : null,
    };
};
const preview = () => {
    const box = document.getElementById('video-container').getBoundingClientRect();
    const shared = document.querySelector('#video-overlay .ovtl-preview');
    if (shared) {
        const r = shared.getBoundingClientRect(), thumb = shared.querySelector('.ovtl-thumb'), shown = shared.classList.contains('is-show');
        return { hidden: !shown, pic: shown && !thumb.classList.contains('is-empty') && /url\(/.test(thumb.style.backgroundImage),
            emptyBox: shown && getComputedStyle(thumb).display !== 'none' && !/url\(/.test(thumb.style.backgroundImage), sub: shared.querySelector('.ovtl-preview-t span:not(.ovtl-preview-badge)').textContent,
            rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom }, box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom } };
    }
    const prev = document.getElementById('dvr-preview');
    const r = prev.getBoundingClientRect();
    const thumb = prev.querySelector('.dvr-preview-thumb');
    return {
        hidden: prev.hidden, pic: !prev.hidden && !prev.classList.contains('no-pic') && getComputedStyle(thumb).display !== 'none' && /url\(/.test(thumb.style.backgroundImage),
        emptyBox: !prev.hidden && getComputedStyle(thumb).display !== 'none' && !/url\(/.test(thumb.style.backgroundImage),
        sub: prev.querySelector('.dvr-preview-t span').textContent,
        rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom }, box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
    };
};
const inPage = SB.inPage + '\n' + [setup, rectOf, hits, sound, preview].map((f) => `window.__${f.name} = ${f.toString()};`).join('\n');

const until = async (p, expr, what, ms = 6000) => {
    let last;
    await h.eventually(async () => { last = await p.evaluate(expr); assert.ok(last && last.ok !== false, what + ': ' + JSON.stringify(last)); }, { timeout: ms, every: 40 });
    return last;
};

(async () => {
    // Real stills SPACING apart, pressed by the module that serves them.
    T0 = Date.now() - 3600 * 1000;
    for (let i = 0; i < STILLS; i++) {
        const src = path.join(tmp, `still-${i}.jpg`);
        await sharp({ create: { width: 640, height: 360, channels: 3, background: { r: 30 + i * 12, g: 80, b: 140 } } }).jpeg().toFile(src);
        await frames.noteThumbnail(41, src, { vodId: 100, partStartMs: T0, now: T0 + i * SPACING });
    }
    const idx = frames.indexFor(41, 100, { now: T0 + INDEX_AT * 1000 });
    assert.strictEqual(idx.frames.spacing_ms, SPACING, 'the index names the stills\' real spacing');
    assert.ok(idx.frames.max_distance_ms > SPACING / 2 && idx.frames.max_distance_ms < SPACING, `the reach is a little more than half of it (${idx.frames.max_distance_ms})`);

    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: tmp, args: [...localChromeArgs, '--autoplay-policy=document-user-activation-required'] });
    let mode = 'off', SEL = SELECTORS.off;
    const open = async (width, height, opts) => {
        opts = Object.assign({}, opts, { on: mode === 'on', sel: SEL });
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        if (width < 600) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        await p.goto(base + '/', { maxMs: 8000 });
        await p.evaluate(inPage);
        assert.ok(await p.evaluate(`window.__setup(${JSON.stringify(opts)})`), 'the frames index loaded');
        return p;
    };
    const mouse = (p, type, x, y) => p.send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    // A person's click: onto the control, then pressed once the bar has faded in (a press on a bar still fading in only
    // shows it, #1683).
    const click = async (p, x, y) => {
        await mouse(p, 'mouseMoved', x, y);
        await new Promise((ok) => setTimeout(ok, 400));
        await mouse(p, 'mousePressed', x, y);
        await mouse(p, 'mouseReleased', x, y);
    };
    const touch = (p, type, x, y) => p.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: Math.round(x), y: Math.round(y), id: 1 }] });
    // A touch on the hidden bar only shows it (#1683): wake it as a person does, then wait out the waking touch.
    const wake = async (p) => {
        const r = await p.evaluate(`window.__rectOf(${JSON.stringify(SEL.bar)})`);
        await touch(p, 'touchStart', r.x, r.y);
        await touch(p, 'touchEnd');
        await new Promise((ok) => setTimeout(ok, 400));
        assert.ok(await p.evaluate('window.__seeks.length === 0 && document.getElementById("video-overlay").style.opacity === "1"'), 'the waking touch shows the bar and does not seek');
    };
    const tap = async (p, x, y, phone) => { if (phone) { await touch(p, 'touchStart', x, y); await touch(p, 'touchEnd'); } else await click(p, x, y); };
    // Sound held back again, as the player does after a reconnect (video) or for JSMPEG's Web Audio (null: the
    // button's own `muted` was never told).
    const holdAgain = (p, jsmpeg) => p.evaluate(jsmpeg ? 'showUnmuteOverlay(null)'
        : 'document.getElementById("video-element").muted = true; showUnmuteOverlay(document.getElementById("video-element"))');

    try {
      for (mode of SB.modes()) {
        SEL = SELECTORS[mode];
        const BAR = `window.__rectOf(${JSON.stringify(SEL.bar)})`, VOL = `window.__rectOf(${JSON.stringify(SEL.volume)})`;
        for (const [width, height] of [[390, 844], [1280, 900]]) {
            const L = `switch ${mode}, ${width} px`;
            const phone = width < 600;

            // ── sound: the bar and its buttons before the sound is on ──
            const p = await open(width, height, { live: LIVE, play: true });
            const s0 = await until(p, '(() => { const s = window.__sound(); return Object.assign(s, { ok: s.overlay && s.muted && s.held }); })()', `${L}: the browser held the sound back and the player says so`);
            assert.deepStrictEqual(s0.pill, { left: 12, top: 12 }, `${L}: the pill stays top left`);
            const reach = await p.evaluate('window.__hits()');
            assert.deepStrictEqual(reach, { bar: true, play: true, stats: true, clip: true, fullscreen: true, volume: true }, `${L}: every control takes its own press while "Tap for sound" is up`);
            const bar = await p.evaluate(BAR);
            if (phone) {
                // A phone's bar is hidden until touched: the first touch on it shows the controls (and does not seek,
                // #1683), and as the page's first touch turns the sound on. Under "Tap for sound" it only did the sound.
                await touch(p, 'touchStart', bar.x, bar.y);
                await touch(p, 'touchEnd');
                const first = await until(p, `(() => { const s = window.__sound();
                    return Object.assign(s, { controls: document.getElementById('video-overlay').style.opacity, seeks: window.__seeks.length,
                        ok: !s.overlay && !s.held && document.getElementById('video-overlay').style.opacity === '1' }); })()`, `${L}: the first touch on the bar shows the controls and turns the sound on`);
                assert.strictEqual(first.seeks, 0, `${L}: that touch does not seek`);
                assert.strictEqual(first.muted, false, `${L}: the sound is on`);
                // Then a drag shows the preview at once (a person's next touch, after the waking touch's 300 ms).
                await new Promise((ok) => setTimeout(ok, 400));
                await touch(p, 'touchStart', bar.left + bar.width * 0.4, bar.y);
                await touch(p, 'touchMove', bar.left + bar.width * 0.5, bar.y);
                await until(p, '(() => { const s = window.__preview(); return Object.assign(s, { ok: !s.hidden }); })()', `${L}: the next drag on the bar shows the preview`);
                await touch(p, 'touchEnd');
                assert.ok(await p.evaluate('window.__seeks.length === 1'), `${L}: and lands a seek`);
            } else {
                await mouse(p, 'mouseMoved', bar.left + bar.width * 0.5, bar.y);
                await until(p, '(() => { const s = window.__preview(); return Object.assign(s, { ok: !s.hidden }); })()', `${L}: a hover on the bar shows the preview before the sound is on`);
                await mouse(p, 'mouseMoved', 5, 5);
                // The first press on the speaker, with the sound the browser held back: ON.
                const vol = await p.evaluate(VOL);
                await click(p, vol.x, vol.y);
                const s1 = await until(p, '(() => { const s = window.__sound(); return Object.assign(s, { ok: !s.overlay && !s.held }); })()', `${L}: the first press on the speaker took the sound`);
                assert.strictEqual(s1.muted, false, `${L}: the first press on the speaker turns the sound on`);
                assert.strictEqual(s1.saved, '0', `${L}: and keeps it on`);
                await until(p, '(() => { const s = window.__sound(); return Object.assign(s, { ok: /volume-high/.test(s.icon) }); })()', `${L}: the speaker shows it on (the shared one repaints on the video's volumechange)`);
            }
            // A tap on the picture itself still turns the sound on.
            await holdAgain(p, false);
            const pic = await p.evaluate('window.__rectOf("#video-container")');
            await tap(p, pic.x, pic.top + pic.height * 0.35, phone);
            const s2 = await until(p, '(() => { const s = window.__sound(); return Object.assign(s, { ok: !s.overlay && !s.held }); })()', `${L}: a tap on the picture turns the sound on`);
            assert.strictEqual(s2.muted, false, `${L}: the picture's tap unmutes the stream`);
            // Held back where the button never heard of it (JSMPEG's Web Audio): the first press still means ON.
            await holdAgain(p, true);
            const vol = await p.evaluate(VOL);
            await tap(p, vol.x, vol.y, phone);
            const s3 = await until(p, '(() => { const s = window.__sound(); return Object.assign(s, { ok: !s.overlay && !s.held }); })()', `${L}: the speaker took the held sound`);
            assert.strictEqual(s3.saved, '0', `${L}: the first press on the speaker turns the sound on, not on and off again`);
            assert.strictEqual(s3.muted, false, `${L}: the stream is not muted by that press`);
            await until(p, '(() => { const s = window.__sound(); return Object.assign(s, { ok: /volume-high/.test(s.icon) }); })()', `${L}: the speaker shows it on (the shared one repaints on the video's volumechange)`);
            if (phone) {
                // Playing 3 s with nobody touching (the shared row's own idle comes after 2.5 s): a tap on the picture
                // shows the row, and the first press on play pauses, as on Live's own row.
                await p.evaluate('document.getElementById("video-element").play()');
                await new Promise((ok) => setTimeout(ok, 3000));
                await tap(p, pic.x, pic.top + pic.height * 0.35, true);
                await new Promise((ok) => setTimeout(ok, 400));
                const play = await p.evaluate(`window.__rectOf(${JSON.stringify(SEL.play)})`);
                assert.ok(await p.evaluate('!document.getElementById("video-element").paused'), `${L}: playing before the press`);
                await tap(p, play.x, play.y, true);
                await until(p, '(() => ({ ok: document.getElementById("video-element").paused }))()', `${L}: after a quiet while, a tap on the picture and one press on play pauses`);
                await p.evaluate('document.getElementById("video-element").play()');
            }
            // Over a robot's controls the layer takes no press, and the bar still takes its own.
            await holdAgain(p, false);
            const robot = await p.evaluate(`(() => {
                // The phone's volume slider the speaker press popped up lies over the bar for 3.5 s: gone first.
                document.querySelector('.vc-volume-group').classList.remove('is-popped');
                document.getElementById('page-channel').classList.add('ch-bot-overlay');
                const slot = document.getElementById('ch-bot-overlay-slot');
                slot.hidden = false;
                slot.innerHTML = '<iframe title="Robot controls" srcdoc="<p>robot</p>"></iframe>';
                const s = slot.getBoundingClientRect();
                const el = document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2);
                return Object.assign(window.__hits(), { frame: !!(el && el.tagName === 'IFRAME') });
            })()`);
            assert.deepStrictEqual(robot, { bar: true, play: true, stats: true, clip: true, fullscreen: true, volume: true, frame: true }, `${L}: over a robot the frame and the bar take their presses`);
            await p.close();

            // ── stills: the hole between two stills and the live end ──
            const q = await open(width, height, { live: LIVE, play: false });
            if (phone) await wake(q);
            const qb = await q.evaluate(BAR);
            const at = (sec) => qb.left + qb.width * (sec / LIVE);
            const look = async (x, want, what) => {
                if (phone) { await touch(q, 'touchStart', x, qb.y); await touch(q, 'touchMove', x + 1, qb.y); } else await mouse(q, 'mouseMoved', x, qb.y);
                // The shared bar takes a new edge on its tick once the controls are seen, and its preview is painted on a
                // pointer's move: after a tick, a person's pointer has moved again.
                if (mode === 'on') {
                    await new Promise((ok) => setTimeout(ok, 1200));
                    if (phone) { await touch(q, 'touchMove', x, qb.y); await touch(q, 'touchMove', x + 1, qb.y); } else { await mouse(q, 'mouseMoved', x - 1, qb.y); await mouse(q, 'mouseMoved', x, qb.y); }
                }
                const s = await until(q, `(() => { const s = window.__preview(); return Object.assign(s, { ok: !s.hidden && s.pic === ${want} && !s.emptyBox }); })()`, `${L}: ${what}`);
                if (phone) await touch(q, 'touchEnd');
                return s;
            };
            // Halfway between the stills at 70 s and 140 s: 35 s from each.
            await look(at(105), true, 'between two stills there is a picture');
            // The live end: the newest still is 90 s back and past the index's last range.
            const end = await look(qb.right - 1, true, 'the live end shows the newest still');
            assert.ok(mode === 'on' ? /behind|live/.test(end.sub) : /Live edge|behind live/.test(end.sub), `${L}: the live end says where it is (${end.sub})`);
            // 2.1 spacings past the newest still is too far: the time alone. (The edge jumps here; a wake brings the shared
            // bar its new edge at once, where a live one moves a second at a time on its tick.)
            await q.evaluate(`dvrState.serverNow = ${NEWEST + 2.1 * SPACING / 1000}; dvrState._edgeTracker = null; window.dispatchEvent(new CustomEvent("ov-player-bar-wake"));`);
            await look(qb.right - 1, false, 'two spacings past the newest still shows the time alone');
            // An hour back the words are longer than a phone's small card is wide, whatever the font ("−1:01:35 behind
            // live"; CI's DejaVu wraps even "−13:43 behind live"): they stay on one line and the picture stays.
            await q.evaluate('dvrState.serverNow = 4500; dvrState._edgeTracker = null; window.dispatchEvent(new CustomEvent("ov-player-bar-wake"));');
            const far = await look(qb.left + qb.width * (805 / 4500), true, 'an hour behind live, between two stills there is a picture');
            assert.ok(mode === 'on' ? /1 h \d+ min behind$/.test(far.sub) : /^\u22121:\d\d:\d\d behind live$/.test(far.sub), `${L}: the moment is an hour behind live (${far.sub})`);
            await q.close();

            // ── finger: a touch drag at both ends ──
            const f = await open(width, height, { live: LIVE, play: false });
            if (width >= 600) await f.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await wake(f);
            const fb = await f.evaluate(BAR);
            const box = await f.evaluate('window.__rectOf("#video-container")');
            for (const [name, x] of [['start', box.left + 2], ['end', box.right - 2], ['middle', box.x]]) {
                await touch(f, 'touchStart', x, fb.y);
                await touch(f, 'touchMove', x, fb.y);
                const s = await until(f, '(() => { const s = window.__preview(); return Object.assign(s, { ok: !s.hidden && s.pic }); })()', `${L}: a drag at the ${name} shows the preview with its picture`);
                // A fingertip is about 44 px across: the card ends at least 24 px above where it touches, in both bars.
                const clear = 24;
                assert.ok(s.rect.bottom <= fb.y - clear, `${L}: at the ${name} the preview is above the finger, not under it (${JSON.stringify(s.rect)}, finger at ${fb.y})`);
                assert.ok(s.rect.left >= s.box.left && s.rect.right <= s.box.right && s.rect.top >= s.box.top, `${L}: at the ${name} the preview stays inside the player (${JSON.stringify(s)})`);
                await touch(f, 'touchEnd');
            }
            await f.close();
            console.log(`player-bar-before-sound-chrome: ${L} ok`);
        }
      }
        console.log('player-bar-before-sound-chrome: the bar works before the sound, the live end shows a picture, a finger sees the preview ok');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
