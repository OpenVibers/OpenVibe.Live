'use strict';
/**
 * The live player's controls, walked (docs/player-controls.md; plan-one-player step 4: nothing a viewer can do today may
 * go away when the player moves to the shared one). The list is the doc's table; this test reads it.
 *
 *   list     every row names the tests that prove it, and they exist; every selector is in the channel fragment
 *   walk     the channel fragment, the real CSS and the real public/js/stream-player.js in Chrome, at 390 px (touch),
 *            a phone held sideways (878x321 and 740x300, touch) and 1280 px, live and rewound, with Live's own row and
 *            with the shared player's (LIVE_SHARED_PLAYER: the doc's last column names its buttons): each control in the
 *            table is there, on the video (inside the player's box,
 *            never under it), has the name Chrome gives a screen reader, is at least 44 px tall on touch, and a press
 *            at its middle reaches it; showing the controls moves nothing below the player
 *   use      ← on the player rewinds 10 s from live; LIVE takes a rewound viewer back; the pointer (or a finger) on
 *            the bar shows the clock there, on the video; the speaker opens the volume on the video; the volume is kept
 *            over a reload; the shared row's play and mute go through Live's own rules (the pause is kept over a
 *            reconnect, the mute is the person's), and with the switch off nothing of the shared player loads. With the
 *            switch on the rewind bar is the shared one (ov-timeline.js in the one row, fed by Live's rewind): its
 *            slider has a name, its "copy link" is 44 px on touch, ← on it is Live's key, and what does not fit the
 *            row is in its More, reachable there (also at 320 px)
 *
 *   node test/player-controls-walk-chrome.test.js      (OV_SKIP_BROWSER=1 or no Chrome: the list only)
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { localChromeArgs } = require('./helpers/chrome-ready');

const root = path.join(__dirname, '..');
const doc = fs.readFileSync(path.join(root, 'docs', 'player-controls.md'), 'utf8');
const fragment = fs.readFileSync(path.join(root, 'public', 'fragments', 'channel.html'), 'utf8');

// ── list ──
// The controls table: from its "| Control |" header to the first line after it that is not a row (the doc has other
// tables further down, the playback rig's among them).
const lines = doc.split('\n'), head = lines.findIndex((l) => /^\| Control \|/.test(l));
const table = lines.slice(head + 1, lines.findIndex((l, i) => i > head && !/^\|/.test(l)));
const rows = table.filter((l) => /^\| [^-]/.test(l)).map((l) => {
    const [name, where, part, proof, shared] = l.split('|').slice(1, -1).map((c) => c.trim());
    const sel = (/^`([^`]+)`$/.exec(where) || [])[1] || null, own = (/^`(\.(?:ov-player|ovtl)-[a-z-]+|\.is-golive)`$/.exec(shared || '') || [])[1];
    // With the switch on: the shared player's own button, or Live's same control (now in the shared row's slot)
    return { name, sel, shared: own ? `#video-overlay ${own}` : sel, sameOn: shared, part, proof: [...proof.matchAll(/`([^`]+\.test\.js)`/g)].map((m) => m[1]) };
});
assert.ok(rows.length >= 25, `the doc lists the player's controls (${rows.length} rows)`);
for (const r of rows) {
    assert.ok(r.proof.length, `${r.name}: names the tests that prove it`);
    for (const t of r.proof) assert.ok(fs.existsSync(path.join(__dirname, t)), `${r.name}: ${t} exists`);
    assert.ok(/^(player|prefs|captions|timeline|float|Live's own)$/.test(r.part), `${r.name}: a Shared part or Live's own (${r.part})`);
    if (r.sel) assert.ok(fragment.includes(`id="${r.sel.slice(1)}"`), `${r.name}: ${r.sel} is in the channel fragment`);
    assert.ok(r.sel ? /^(the same|`\.(ov-player|ovtl)-[a-z-]+`|`\.is-golive`)$/.test(r.sameOn) : r.sameOn === '—', `${r.name}: says what it is with LIVE_SHARED_PLAYER (${r.sameOn})`);
    // Every control of the bar is the shared timeline's with the switch on, but the time behind live (the shared line
    // of times steps out on a phone, so Live's readout stays in the row).
    if (r.part === 'timeline' && r.sel) assert.ok(r.sel === '#dvr-time-display' ? r.sameOn === 'the same' : /ovtl|is-golive/.test(r.sameOn), `${r.name}: the shared bar's with LIVE_SHARED_PLAYER (${r.sameOn})`);
}
const walked = rows.filter((r) => r.sel);
console.log(`player-controls-walk-chrome: the list has ${rows.length} controls, ${walked.length} walked on the page`);

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('player-controls-walk-chrome: walk skipped (no Chrome)');
    process.exit(0);
}

// Shown only somewhere: the stats gauge and the time live step aside on a phone (player-controls-fit), the time behind live is
// for a rewound viewer. The volume opens from the speaker (a hover; on a phone a tap pops it up, phone-volume) and the clock
// shows under the pointer: both are walked below. With the chat open beside the picture of a phone held sideways, the
// time live steps aside too (not in full screen, which has the whole width).
const away = (sel, width, state, chat) => (sel === '#btn-stats' && width <= 420) || (sel === '#uptime-badge' && (width <= 480 || chat)) || (sel === '#dvr-time-display' && state === 'live')
    || sel === '#volume-slider' || sel === '#dvr-preview';

// Words, not presses: no 44 px floor, and a screen reader reads their text.
const READOUT = new Set(['#dvr-time-display', '#uptime-badge', '#dvr-preview']);
// What today's bar lacks (docs/player-controls.md, "What the walk found"): Shared's timeline has a named slider
// and 44 px buttons, but its 28 px track still lacks a 44 px touch target. Nothing else may join these gaps.
const TODAY = { '#dvr-progress-bar': ['name', 'size'], '#dvr-share-btn': ['size'] };
const SHARED_TODAY = { '#dvr-progress-bar': ['size'] };
// Tab: every control in the row takes the focus in turn. Live's own bar is no slider (its keys are the player's, ← and →,
// walked below), so with the switch off it is the one control Tab passes; the shared bar is a slider and is demanded.
const TAB_TODAY = new Set(['#dvr-progress-bar']);

const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/shared/theme-loader.css': 'node_modules/openvibe-shared/theme-loader.css',
    '/shared/ov-timeline.js': 'node_modules/openvibe-shared/ov-timeline.js',
    '/shared/ov-timeline.css': 'node_modules/openvibe-shared/ov-timeline.css',   // the shared bar's look (switch on)
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
    '/js/stream-player-shared.js': 'public/js/stream-player-shared.js',
};
const SHARED = path.join(root, 'node_modules', 'openvibe-shared');
const sharedAsked = [];
// The in-place bar came with openvibe-shared 4.571.0 (with ov-player-canvas.js): before it the switch leaves Live's row.
const inPlace = fs.existsSync(path.join(SHARED, 'ov-player-canvas.js'));
const sharedVersion = JSON.parse(fs.readFileSync(path.join(SHARED, 'package.json'), 'utf8')).version;
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Controls walk</title>'
    + '<link rel="stylesheet" href="/shared/theme-loader.css"><link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>'
    + '<section id="page-channel" class="page active">' + fragment + '</section>'
    + '<script src="/shared/ov-timeline.js"></script><script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    // The shared player's files, beside ov-player-core.js (asked for only with the switch on)
    if (/^\/shared\/(ov-player-[a-z]+|player|player-prefs)\.(js|css)$/.test(u.pathname)) {
        sharedAsked.push(u.pathname);
        res.writeHead(200, { 'content-type': u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript' });
        return res.end(fs.readFileSync(path.join(SHARED, u.pathname.slice(8))));
    }
    if (files[u.pathname]) {
        if (u.pathname === '/js/stream-player-shared.js') sharedAsked.push(u.pathname);   // the shared row's own file, likewise
        res.writeHead(200, { 'content-type': u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript' });
        return res.end(fs.readFileSync(path.join(root, files[u.pathname])));
    }
    res.writeHead(404); res.end();
});

// ── In the page ──
/** A live stream (a drawn picture) with its rewind bar at the live edge; a seek or a return to live is only noted. */
function setup(live, keep, shared) {
    document.getElementById('ch-live-area').style.display = 'block';
    document.querySelector('.video-placeholder').style.display = 'none';
    // Anything below the player: it must not move when the controls show.
    const below = document.createElement('p');
    below.id = 'below-player'; below.textContent = 'Below the player';
    document.getElementById('video-container').after(below);
    playerType = 'webrtc';
    if (!keep) try { localStorage.clear(); } catch {}
    const c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    const g = c.getContext('2d');
    g.fillStyle = '#246'; g.fillRect(0, 0, 320, 180);
    document.getElementById('video-element').srcObject = c.captureStream(5);
    window.OV_LIVE_SHARED_PLAYER = shared;
    setupVideoControls();
    Object.assign(dvrState, {
        active: true, isLive: true, seekable: true, duration: live, earlier: [], activeAt: 0, playingPart: null, hlsUrl: null,
        serverNow: live, serverNowAt: Infinity, epoch: 'walk', streamId: 41, _edgeTracker: null, ranges: null, gaps: [],
        streamStartTime: Date.now() - live * 1000,   // a verified clock: the moment link is on (and Tab reaches it)
    });
    window.__seeks = [];
    _dvrSeekBar = (t) => { window.__seeks.push(Math.round(t)); };
    jumpToLive = () => { window.__seeks.push('live'); dvrState.isLive = true; updateDVRUI(); };
    showDVRControls();
}
function rewind() { dvrState.isLive = false; dvrState.playingPart = null; updateDVRUI(); }
/** A robot's stage with a game over the picture (bot-embed.js: the layer reaches the video's bottom edge, under the bar). */
function stage(on) {
    document.getElementById('page-channel').classList.toggle('ch-bot-overlay', on);
    const slot = document.getElementById('ch-bot-overlay-slot');
    slot.hidden = !on;
    slot.classList.toggle('is-stage-game', on);
    slot.innerHTML = on ? '<iframe title="Robot stage" srcdoc="<p>stage</p>"></iframe>' : '';
    document.getElementById('video-container').classList.add('always-show-controls');
}
/** Tab from the player until the focus leaves it: what took the focus, then which of `sels` never did. */
function tabbed(sels) {
    const missed = sels.filter((sel) => { const el = document.querySelector(sel); return ![...window.__focused].some((f) => f === el || el.contains(f)); });
    return { missed, order: [...window.__focused].map((f) => f.id ? '#' + f.id : '.' + [...f.classList].join('.')) };
}
/** A portrait stream's stage (player-shape.js's classes), with the controls held up; and back. */
function vertical(on) {
    document.getElementById('page-channel').classList.toggle('ch-is-live', on);
    document.getElementById('video-container').classList.toggle('is-vertical', on);
    document.querySelector('.stream-layout')?.classList.toggle('has-vertical-video', on);
    document.getElementById('video-container').classList.add('always-show-controls');
    document.getElementById('video-container').style.setProperty('--video-ar', on ? String(9 / 16) : '');
}
/** Each control: shown, its box, whether a press at its middle reaches it, and the player's box. */
function measure(sels) {
    const box = document.getElementById('video-container').getBoundingClientRect();
    const out = { box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom }, below: document.getElementById('below-player').getBoundingClientRect().top, controls: {} };
    for (const sel of sels) {
        const el = document.querySelector(sel);
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const shown = !!el.getClientRects().length && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
        const hit = shown && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        out.controls[sel] = { shown, disabled: !!el.disabled, inMore: !!el.closest('.ov-player-more-menu'), left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, reached: !!(hit && (hit === el || el.contains(hit) || hit.closest(sel))),
            at: hit ? `${hit.tagName.toLowerCase()}${hit.id ? '#' + hit.id : ''}${typeof hit.className === 'string' && hit.className ? '.' + hit.className.trim().split(/\s+/).join('.') : ''}` : null };
    }
    return out;
}
function preview(shared) {
    const p = document.querySelector(shared ? '#video-overlay .ovtl-preview' : '#dvr-preview');
    const r = p.getBoundingClientRect(), box = document.getElementById('video-container').getBoundingClientRect();
    if (shared) return { hidden: !p.classList.contains('is-show'), clock: p.querySelector('.ovtl-preview-t').textContent, onVideo: r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 };
    return { hidden: p.hidden, clock: p.querySelector('.dvr-preview-t b').textContent + ' ' + p.querySelector('.dvr-preview-t span').textContent,
        onVideo: r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 };
}
const inPage = [setup, rewind, stage, vertical, measure, preview, tabbed].map((f) => `window.__${f.name} = ${f.toString()};`).join('\n');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-controls-walk-'));
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
    const LIVE = 1800;
    // A phone held sideways is a touch screen too (878x321, 740x300: the whole row, on the video), also with its chat open
    // beside the picture (#2118: the picture is 492 px wide at 878x321 and 414 at 740x300). There Live's own row ran 4 px
    // past the picture's edge: both rows now leave out what a narrow phone leaves out, and wrap before they run over.
    const SIZES = [[390, 844], [878, 321], [740, 300], [1280, 900], [390, 844, 'chat'], [878, 321, 'chat'], [740, 300, 'chat']];
    try {
        // The shared row is walked at 320 px too: Live's own buttons stay reachable in it, or in its More.
        for (const asked of [false, true]) for (const [width, height, chat] of asked ? [[320, 640], ...SIZES] : SIZES) {
            const touch = width < 600 || height < 500;
            const shared = asked && inPlace;
            const W = `${width}x${height}${chat ? ' with the chat open' : ''}${shared ? ', shared row' : asked ? `, switch on with openvibe-shared ${sharedVersion} (no in-place bar)` : ''}`;
            const at = (r) => (shared ? r.shared : r.sel);
            const p = await h.openPage(browser, await browser.newContext(), { width, height });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            const open = async (keep) => {
                sharedAsked.length = 0;
                await p.goto(base + '/', { maxMs: 8000 });
                await p.evaluate(inPage);
                if (chat) await p.evaluate('document.body.classList.add("mobile-chat-visible")');
                await p.evaluate(`window.__setup(${LIVE}, ${!!keep}, ${asked})`);
                // The shared row takes the place of Live's once its files are in; with the switch off none is asked for.
                if (shared) await h.eventually(async () => assert.ok(await p.evaluate('document.getElementById("video-container").classList.contains("ov-shared-row") && getComputedStyle(document.querySelector("#video-overlay > .video-controls")).display === "none"'), `${W}: the shared row is up and Live's own is away`), { timeout: 5000, every: 50 });
                // With the rewind there, the shared bar takes the place of Live's (in the one row).
                if (shared) await h.eventually(async () => assert.ok(await p.evaluate('document.getElementById("video-container").classList.contains("ov-shared-bar") && !!document.querySelector("#video-overlay > .ov-player.is-one-row .ovtl-track") && getComputedStyle(document.getElementById("dvr-progress-wrap")).display === "none"'), `${W}: the shared bar is up and Live's own is away`), { timeout: 5000, every: 50 });
                else if (asked) {
                    // A shared release without the in-place bar: Live's row stays, and the picture is not wrapped.
                    await h.eventually(async () => assert.ok(sharedAsked.includes('/shared/ov-player-core.js')), { timeout: 3000, every: 50 });
                    await new Promise((ok) => setTimeout(ok, 500));
                    assert.ok(await p.evaluate('!document.querySelector(".ov-player") && !document.getElementById("video-container").classList.contains("ov-shared-row") && document.getElementById("video-element").parentNode.id === "video-container"'), `${W}: Live's row stays and the picture is its own`);
                } else { await new Promise((ok) => setTimeout(ok, 300)); assert.deepStrictEqual(sharedAsked.filter((f) => !f.endsWith('/player-prefs.js')), [], `${W}: with the switch off nothing of the shared player loads (Live's own prefs sync asks for player-prefs.js)`); }
            };
            await open(false);
            const mouse = (type, x, y) => p.send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
            const finger = (type, x, y) => p.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: Math.round(x), y: Math.round(y), id: 1 }] });
            const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
            /** The name Chrome's accessibility tree gives the control: what a screen reader says. */
            const spoken = async (sel) => {
                const { root: d } = await p.send('DOM.getDocument', { depth: 0 });
                const { nodeId } = await p.send('DOM.querySelector', { nodeId: d.nodeId, selector: sel });
                const { nodes } = await p.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
                const n = nodes.find((x) => !x.ignored) || nodes[0];
                return String((n && n.name && n.name.value) || '').trim();
            };
            // The controls rest hidden; a person wakes them (a pointer over the picture, or a touch on it).
            // On touch the first touch on the bar shows them and does not seek (#1683).
            const show = async () => {
                const track = shared ? '#video-overlay .ovtl-track' : '#dvr-progress-bar';
                const m = await p.evaluate(`window.__measure([${JSON.stringify(track)}])`), bar = m.controls[track];
                const x = (bar.left + bar.right) / 2, y = (bar.top + bar.bottom) / 2;
                // From rest: on touch a touch on controls already up is a seek. A tap below the player takes the touch's
                // hover off it.
                if (touch) {
                    // A phone held sideways: the player is the whole screen, and what is below it is a scroll away.
                    const bp = await p.evaluate('(() => { const b = document.getElementById("below-player"); b.scrollIntoView({ block: "end" }); const r = b.getBoundingClientRect(); return { x: r.left + 10, y: r.top + r.height / 2 }; })()');
                    await finger('touchStart', bp.x, bp.y); await finger('touchEnd');
                    await p.evaluate('scrollTo(0, 0); document.activeElement && document.activeElement.blur(); document.getElementById("video-overlay").style.opacity = ""');
                    await h.eventually(async () => assert.ok(await p.evaluate('+getComputedStyle(document.getElementById("video-overlay")).opacity <= 0.02'), 'the controls rest'), { timeout: 3000, every: 50 });
                }
                if (touch) { await finger('touchStart', x, y); await finger('touchEnd'); } else await mouse('mouseMoved', x, m.box.top + 30);
                await h.eventually(async () => assert.ok(await p.evaluate('+getComputedStyle(document.getElementById("video-overlay")).opacity >= 0.99'), 'the controls show'), { timeout: 3000, every: 50 });
                await sleep(350);
                assert.deepStrictEqual(await p.evaluate('window.__seeks'), [], 'showing the controls does not seek');
            };

            let before = (await p.evaluate('window.__measure([])')).below;
            // Live, rewound, then (back at live) a robot's stage with a game over the picture, a vertical stage and full
            // screen with the controls held up.
            for (const state of ['live', 'rewound', 'stage', 'vertical', 'fullscreen']) {
                const L = `${W}, ${state}`;
                // A phone's popped volume lies over the bar for 3.5 s: gone before the rewound walk.
                if (state === 'rewound') await p.evaluate('document.querySelector(".vc-volume-group").classList.remove("is-popped"); window.__rewind()');
                if (state === 'vertical') {
                    await p.evaluate('window.__vertical(true)');
                    // The box eases to the portrait shape (aspect-ratio 0.45 s, max-height 0.3 s): what is below it is
                    // read once those transitions are over, or a loaded runner reads it halfway (CI on #2158: 712 → 824).
                    await p.evaluate('Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {}))).then(() => true)');
                    before = (await p.evaluate('window.__measure([])')).below;
                }
                if (state === 'fullscreen') {
                    // The full screen control, pressed (a real press: the page may only go full screen on one).
                    await p.evaluate('window.__vertical(false)');
                    await sleep(600);   // the box eases back to the picture's shape
                    const f = (await p.evaluate(`window.__measure([${JSON.stringify(at(walked.find((r) => r.sel === '#btn-fullscreen')))}])`)).controls;
                    const c = Object.values(f)[0], x = (c.left + c.right) / 2, y = (c.top + c.bottom) / 2;
                    if (touch) { await finger('touchStart', x, y); await finger('touchEnd'); } else { await mouse('mouseMoved', x, y); await sleep(200); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); }
                    await h.eventually(async () => assert.ok(await p.evaluate('document.fullscreenElement === document.getElementById("video-container")'), `${L}: the full screen control fills the screen with the player`), { timeout: 3000, every: 50 });
                    // The press shows on the button (.vc-btn:active, 0.92 of its size) until Chrome lets the tap go, up to
                    // 0.9 s later on a loaded machine: the row is measured once nothing in it is pressed (it read 39 px).
                    await h.eventually(async () => assert.ok(await p.evaluate('!document.querySelector("#video-container :active")'), `${L}: the press on full screen lets go`), { timeout: 3000, every: 50 });
                    await sleep(300);
                }
                if (state === 'stage') { await p.evaluate('window.__stage(true)'); await sleep(300); }
                if (state === 'live' || state === 'rewound') await show();
                const m = await p.evaluate(`window.__measure(${JSON.stringify(walked.map(at))})`);
                if (state !== 'fullscreen') assert.strictEqual(m.below, before, `${L}: nothing below the player moved when the controls showed`);
                // Nothing in the row lies over anything else in it.
                const laid = walked.map(at).filter((sel) => m.controls[sel].shown && !m.controls[sel].inMore);
                for (let i = 0; i < laid.length; i++) for (let j = i + 1; j < laid.length; j++) {
                    const a = m.controls[laid[i]], c = m.controls[laid[j]];
                    const w = Math.min(a.right, c.right) - Math.max(a.left, c.left), hgt = Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top);
                    assert.ok(!(w > 1 && hgt > 1), `${L}: ${laid[i]} and ${laid[j]} do not overlap (${JSON.stringify([a, c])})`);
                }
                // What does not fit the shared row is in its More: open, each is there and takes a press.
                const folded = walked.map(at).filter((sel) => m.controls[sel].inMore);
                if (folded.length) {
                    assert.ok(shared, `${L}: only the shared row folds into More`);
                    const more = (await p.evaluate('window.__measure(["#video-overlay .ov-player-more"])')).controls['#video-overlay .ov-player-more'];
                    assert.ok(more.shown && more.reached && (!touch || more.height >= 44), `${L}: More is there, takes a press, 44 px on touch (${JSON.stringify(more)})`);
                    await p.evaluate('document.querySelector("#video-overlay .ov-player-more").click()');
                    Object.assign(m.controls, (await p.evaluate(`window.__measure(${JSON.stringify(folded)})`)).controls);
                }
                for (const r of walked) {
                    const c = m.controls[at(r)];
                    const aside = !!chat && state !== 'fullscreen';
                    if (aside && r.sel === '#uptime-badge') assert.ok(!c.shown, `${L}: the time live steps aside beside the chat`);
                    if (away(r.sel, width, state === 'rewound' ? state : 'live', aside) || (shared && r.sel === '#volume-slider')) continue;
                    assert.ok(c.shown, `${L}: ${r.name} (${at(r)}) is there`);
                    assert.ok(c.left >= m.box.left - 1 && c.right <= m.box.right + 1 && c.top >= m.box.top - 1 && c.bottom <= m.box.bottom + 1,
                        `${L}: ${r.name} is on the video, not below it (${JSON.stringify(c)} in ${JSON.stringify(m.box)})`);
                    assert.ok(c.reached, `${L}: a press on ${r.name} reaches it, not ${c.at} (${JSON.stringify(c)} in ${JSON.stringify(m.box)})`);
                    if (READOUT.has(r.sel)) continue;
                    const gaps = (shared ? SHARED_TODAY : TODAY)[r.sel] || [];
                    if (touch && !gaps.includes('size')) assert.ok(c.height >= 44, `${L}: ${r.name} is at least 44 px tall on touch (${JSON.stringify(c)})`);
                    if (!gaps.includes('name')) assert.ok(await spoken(at(r)), `${L}: a screen reader names ${r.name}`);
                }
                if (shared) assert.strictEqual(await spoken('#video-overlay .ovtl-track'), 'Seek', `${L}: the shared bar is a slider named "Seek"`);
                if (folded.length) await p.evaluate('document.querySelector("#video-overlay .ov-player-more").click()');
                if (state === 'live') {
                    // Tab from the player: every control in the row takes the focus in turn (what is in More: More). A
                    // control that is off (Go live at the live edge) takes no focus, as a disabled button never does.
                    const want = walked.filter((r) => !READOUT.has(r.sel) && !away(r.sel, width, 'live', !!chat) && !(shared && r.sel === '#volume-slider') && !(!shared && TAB_TODAY.has(r.sel)))
                        .map(at).filter((sel) => m.controls[sel].shown && !m.controls[sel].disabled);
                    const scrolled = await p.evaluate('[scrollX, scrollY]');
                    await p.evaluate('window.__focused = new Set(); document.addEventListener("focusin", (e) => { if (document.getElementById("video-container").contains(e.target)) window.__focused.add(e.target); }, true); document.getElementById("video-container").focus()');
                    for (let i = 0; i < 40; i++) {
                        await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                        if (!(await p.evaluate('document.getElementById("video-container").contains(document.activeElement)'))) break;
                    }
                    const tab = await p.evaluate(`window.__tabbed(${JSON.stringify([...want.filter((sel) => !m.controls[sel].inMore), ...(folded.length ? ['#video-overlay .ov-player-more'] : [])])})`);
                    assert.deepStrictEqual(tab.missed, [], `${L}: Tab reaches every control in the row (${tab.order.join(' ')})`);
                    // The focus that left the player scrolled the page: back where it was.
                    await p.evaluate(`document.activeElement && document.activeElement.blur(); scrollTo(${scrolled[0]}, ${scrolled[1]}); window.__seeks.length = 0`);
                    // ← on the player: 10 s behind live.
                    await p.evaluate('document.getElementById("video-container").focus()');
                    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
                    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
                    assert.deepStrictEqual(await p.evaluate('window.__seeks'), [LIVE - 10], `${L}: ← rewinds 10 s from live`);
                    if (shared) {
                        // On the shared slider ← is Live's key too (10 s from live, once), not the slider's own step.
                        await p.evaluate('window.__seeks.length = 0; document.querySelector("#video-overlay .ovtl-track").focus()');
                        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
                        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
                        assert.deepStrictEqual(await p.evaluate('window.__seeks'), [LIVE - 10], `${L}: ← on the shared bar rewinds 10 s from live, once`);
                    }
                    // The clock under the pointer (a finger on touch).
                    const bar = m.controls[at(walked.find((r) => r.sel === '#dvr-progress-bar'))];
                    const x = bar.left + bar.width * 0.5, y = (bar.top + bar.bottom) / 2;
                    // On touch, on controls a person has just woken. The walk and Tab above take seconds on a loaded
                    // runner, the controls rest 3.5 s after the last touch, and a touch on resting controls only shows
                    // them (#1683): the finger found no clock (1 of 15 with eight copies side by side, 3 of 8 at six
                    // times CPU slowdown). A first touch on the bar wakes them (on controls still up it is a tap, a seek
                    // this page only notes), and each touch keeps them up 3.5 s.
                    if (touch) {
                        await finger('touchStart', x, y); await finger('touchEnd');
                        await h.eventually(async () => assert.ok(await p.evaluate('+getComputedStyle(document.getElementById("video-overlay")).opacity >= 0.99'), `${L}: the controls show`), { timeout: 3000, every: 50 });
                        await p.evaluate('window.__seeks.length = 0');
                    }
                    if (touch) { await finger('touchStart', x, y); await finger('touchMove', x + 1, y); } else await mouse('mouseMoved', x, y);
                    let pv;
                    await h.eventually(async () => { pv = await p.evaluate(`window.__preview(${shared})`); assert.ok(!pv.hidden && /\d:\d\d/.test(pv.clock) && pv.onVideo, `${L}: the clock under the pointer, on the video (${JSON.stringify(pv)})`); }, { timeout: 3000, every: 50 });
                    if (touch) await finger('touchEnd'); else await mouse('mouseMoved', 5, 5);
                    const speaker = shared ? '#video-overlay .ov-player-mute' : '#btn-volume', slider = shared ? '#video-overlay .ov-player-volume-slider' : '#volume-slider';
                    // At 380 px and less the shared player leaves the volume to the phone's own buttons (player.css): Mute stays.
                    const phoneVolume = shared && width <= 380;
                    if (phoneVolume) assert.ok(m.controls['#video-overlay .ov-player-mute'].shown, `${L}: Mute stays where the phone's buttons set the volume`);
                    else {
                        // The volume opens from the speaker, on the video: a hover, or on a phone a tap that pops it up
                        // (the shared row shows it beside the speaker on a touch screen, where a tap on the speaker mutes).
                        const sp = m.controls[speaker];
                        if (!touch) await mouse('mouseMoved', (sp.left + sp.right) / 2, (sp.top + sp.bottom) / 2);
                        else if (!shared) { await finger('touchStart', (sp.left + sp.right) / 2, (sp.top + sp.bottom) / 2); await finger('touchEnd'); }
                        await h.eventually(async () => assert.ok(await p.evaluate(`document.querySelector(${JSON.stringify(slider)}).getBoundingClientRect().width >= 60`), `${L}: the speaker opens the volume`), { timeout: 3000, every: 50 });
                        await sleep(400);
                        const v = await p.evaluate(`window.__measure([${JSON.stringify(slider)}])`), c = v.controls[slider];
                        assert.ok(c.shown && c.reached && c.left >= v.box.left - 1 && c.right <= v.box.right + 1 && c.top >= v.box.top - 1 && c.bottom <= v.box.bottom + 1,
                            `${L}: the volume is on the video and takes a press (${JSON.stringify(c)} in ${JSON.stringify(v.box)})`);
                        assert.ok(await spoken(slider), `${L}: a screen reader names the volume`);
                        assert.strictEqual(v.below, before, `${L}: the open volume moves nothing below the player`);
                    }
                    // The volume is kept.
                    await p.evaluate(`(() => { const s = document.querySelector(${JSON.stringify(slider)}); s.value = s.max === '1' ? 0.4 : 40; s.dispatchEvent(new Event("input", { bubbles: true })); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
                    assert.strictEqual(await p.evaluate('getSavedVolume()'), 40, `${L}: the volume is kept`);
                    if (shared) {
                        // The shared play and mute go through Live's own rules: a pause the viewer chose is kept over a
                        // reconnect, a mute is the person's and kept; a second press undoes each.
                        for (let i = 0; i < 2; i++) {
                            const was = await p.evaluate('document.getElementById("video-element").paused');
                            await p.evaluate('document.querySelector("#video-overlay .ov-player-play").click()');
                            assert.strictEqual(await p.evaluate('viewerWantsPaused()'), !was, `${L}: the shared play ${was ? 'plays' : 'pauses, and the pause is kept'}`);
                            const muted = await p.evaluate('getSavedMuted()');
                            await p.evaluate('document.querySelector("#video-overlay .ov-player-mute").click()');
                            assert.strictEqual(await p.evaluate('getSavedMuted()'), !muted, `${L}: the shared mute ${muted ? 'turns the sound on again' : 'mutes, kept'}`);
                        }
                        assert.strictEqual(await p.evaluate('getSavedVolume()'), 40, `${L}: a mute and back keeps the volume`);
                        // The shared row's volume keys are kept as the person's too (↓ on its play button: 5 less).
                        await p.evaluate('document.querySelector("#video-overlay .ov-player-play").focus()');
                        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
                        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
                        assert.strictEqual(await p.evaluate('getSavedVolume()'), 35, `${L}: ↓ on the shared row turns the volume down, kept`);
                        await p.evaluate(`(() => { const s = document.querySelector(${JSON.stringify(slider)}); s.value = 0.4; s.dispatchEvent(new Event("input", { bubbles: true })); })()`);
                    }
                    await p.evaluate('window.__seeks.length = 0');
                } else if (state === 'rewound') {
                    // LIVE takes a rewound viewer back.
                    await p.evaluate(`document.querySelector(${JSON.stringify(at(walked.find((r) => r.sel === '#dvr-live-btn')))}).click()`);
                    assert.deepStrictEqual(await p.evaluate('window.__seeks'), ['live'], `${L}: LIVE goes back to live`);
                } else if (state === 'stage') {
                    await p.evaluate('window.__stage(false)');
                } else if (state === 'fullscreen') {
                    await p.evaluate('document.exitFullscreen().catch(() => {}); document.getElementById("video-container").classList.remove("always-show-controls")');
                    await h.eventually(async () => assert.ok(await p.evaluate('!document.fullscreenElement')), { timeout: 3000, every: 50 });
                }
            }
            // The volume set above is there again after a reload.
            await open(true);
            assert.strictEqual(await p.evaluate(shared ? 'Math.round(document.querySelector("#video-overlay .ov-player-volume-slider").value * 100)' : '+document.getElementById("volume-slider").value'), 40, `${W}: the volume is kept over a reload`);
            if (shared) {
                // Off again: Live's own row, with every one of its buttons back in it in its order.
                const order = await p.evaluate('window.OV_LIVE_SHARED_PLAYER = false; setupVideoControls(); [...document.querySelector("#video-overlay > .video-controls").children].map((n) => n.id || n.className)');
                assert.deepStrictEqual(order, ['btn-play-pause', 'vc-volume-group', 'dvr-time-display', 'vc-spacer', 'dvr-live-btn', 'viewer-count-badge', 'uptime-badge', 'btn-stats', 'ch-bot-mode-inline', 'btn-fs-chat', 'btn-clip', 'btn-fullscreen'], `${W}: off again, Live's row has its buttons back in order`);
                assert.ok(await p.evaluate('!document.querySelector("#video-overlay > .ov-player") && !document.getElementById("video-container").classList.contains("ov-shared-row") && !document.getElementById("video-container").classList.contains("ov-shared-bar") && getComputedStyle(document.getElementById("dvr-progress-wrap")).display !== "none"'), `${W}: off again, the shared row and bar are gone and Live's bar is back`);
            }
            const errors = p.state.errors.filter((e) => !/favicon|404/.test(`${e.url || ''} ${e.text || ''}`)).map((e) => `${e.source}: ${e.text}`);
            assert.deepStrictEqual(errors, [], `${W}: no page errors`);
            await p.close();
            console.log(`player-controls-walk-chrome: ${W} ok`);
        }
        console.log('player-controls-walk-chrome: every control on the list is there, on the video, named and reachable, at 390, 878x321, 740x300 and 1280 px (and 320 px with the shared row and bar), live, rewound, on a vertical stage and full screen, with Live\'s row and the shared one ok');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
