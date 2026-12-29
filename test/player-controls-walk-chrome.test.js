'use strict';
/**
 * The live player's controls, walked (docs/player-controls.md; plan-one-player step 4: nothing a viewer can do today may
 * go away when the player moves to the shared one). The list is the doc's table; this test reads it.
 *
 *   list     every row names the tests that prove it, and they exist; every selector is in the channel fragment
 *   walk     the channel fragment, the real CSS and the real public/js/stream-player.js in Chrome, at 390 px (touch)
 *            and 1280 px, live and rewound: each control in the table is there, on the video (inside the player's box,
 *            never under it), has the name Chrome gives a screen reader, is at least 44 px tall on touch, and a press
 *            at its middle reaches it; showing the controls moves nothing below the player
 *   use      ← on the player rewinds 10 s from live; LIVE takes a rewound viewer back; the pointer (or a finger) on
 *            the bar shows the clock there, on the video; the speaker opens the volume on the video; the volume is kept
 *            over a reload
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
const rows = doc.split('\n').filter((l) => /^\| [^-]/.test(l) && !/^\| Control \|/.test(l)).map((l) => {
    const [name, where, part, proof] = l.split('|').slice(1, -1).map((c) => c.trim());
    return { name, sel: (/^`([^`]+)`$/.exec(where) || [])[1] || null, part, proof: [...proof.matchAll(/`([^`]+\.test\.js)`/g)].map((m) => m[1]) };
});
assert.ok(rows.length >= 25, `the doc lists the player's controls (${rows.length} rows)`);
for (const r of rows) {
    assert.ok(r.proof.length, `${r.name}: names the tests that prove it`);
    for (const t of r.proof) assert.ok(fs.existsSync(path.join(__dirname, t)), `${r.name}: ${t} exists`);
    assert.ok(/^(player|prefs|captions|timeline|float|Live's own)$/.test(r.part), `${r.name}: a Shared part or Live's own (${r.part})`);
    if (r.sel) assert.ok(fragment.includes(`id="${r.sel.slice(1)}"`), `${r.name}: ${r.sel} is in the channel fragment`);
}
const walked = rows.filter((r) => r.sel);
console.log(`player-controls-walk-chrome: the list has ${rows.length} controls, ${walked.length} walked on the page`);

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('player-controls-walk-chrome: walk skipped (no Chrome)');
    process.exit(0);
}

// Shown only somewhere: the stats gauge and the time live step aside on a phone (player-controls-fit), the time behind live is
// for a rewound viewer. The volume opens from the speaker (a hover; on a phone a tap pops it up, phone-volume) and the clock
// shows under the pointer: both are walked below.
const away = (sel, width, state) => (sel === '#btn-stats' && width <= 420) || (sel === '#uptime-badge' && width <= 480) || (sel === '#dvr-time-display' && state === 'live')
    || sel === '#volume-slider' || sel === '#dvr-preview';

// Words, not presses: no 44 px floor, and a screen reader reads their text.
const READOUT = new Set(['#dvr-time-display', '#uptime-badge', '#dvr-preview']);
// What today's bar lacks (docs/player-controls.md, "What the walk found"): Shared's timeline has both (a named slider,
// 44 px buttons), so these two go when the bar does. Nothing else may join them.
const TODAY = { '#dvr-progress-bar': 'name', '#dvr-share-btn': 'size' };

const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/shared/theme-loader.css': 'node_modules/openvibe-shared/theme-loader.css',
    '/shared/ov-timeline.js': 'node_modules/openvibe-shared/ov-timeline.js',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
};
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Controls walk</title>'
    + '<link rel="stylesheet" href="/shared/theme-loader.css"><link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>'
    + '<section id="page-channel" class="page active">' + fragment + '</section>'
    + '<script src="/shared/ov-timeline.js"></script><script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (files[u.pathname]) {
        res.writeHead(200, { 'content-type': u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript' });
        return res.end(fs.readFileSync(path.join(root, files[u.pathname])));
    }
    res.writeHead(404); res.end();
});

// ── In the page ──
/** A live stream (a drawn picture) with its rewind bar at the live edge; a seek or a return to live is only noted. */
function setup(live, keep) {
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
    setupVideoControls();
    Object.assign(dvrState, {
        active: true, isLive: true, seekable: true, duration: live, earlier: [], activeAt: 0, playingPart: null, hlsUrl: null,
        serverNow: live, serverNowAt: Infinity, epoch: 'walk', streamId: 41, _edgeTracker: null, ranges: null, gaps: [],
    });
    window.__seeks = [];
    _dvrSeekBar = (t) => { window.__seeks.push(Math.round(t)); };
    jumpToLive = () => { window.__seeks.push('live'); dvrState.isLive = true; updateDVRUI(); };
    showDVRControls();
}
function rewind() { dvrState.isLive = false; dvrState.playingPart = null; updateDVRUI(); }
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
        out.controls[sel] = { shown, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, reached: !!(hit && (hit === el || el.contains(hit) || hit.closest(sel))),
            at: hit ? `${hit.tagName.toLowerCase()}${hit.id ? '#' + hit.id : ''}${typeof hit.className === 'string' && hit.className ? '.' + hit.className.trim().split(/\s+/).join('.') : ''}` : null };
    }
    return out;
}
function preview() {
    const p = document.getElementById('dvr-preview');
    const r = p.getBoundingClientRect(), box = document.getElementById('video-container').getBoundingClientRect();
    return { hidden: p.hidden, clock: p.querySelector('.dvr-preview-t b').textContent + ' ' + p.querySelector('.dvr-preview-t span').textContent,
        onVideo: r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 };
}
const inPage = [setup, rewind, measure, preview].map((f) => `window.__${f.name} = ${f.toString()};`).join('\n');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-controls-walk-'));
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
    const LIVE = 1800;
    try {
        for (const [width, height] of [[390, 844], [1280, 900]]) {
            const touch = width < 600;
            const p = await h.openPage(browser, await browser.newContext(), { width, height });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(base + '/', { maxMs: 8000 });
            await p.evaluate(inPage);
            await p.evaluate(`window.__setup(${LIVE})`);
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
                const m = await p.evaluate('window.__measure(["#dvr-progress-bar"])'), bar = m.controls['#dvr-progress-bar'];
                const x = (bar.left + bar.right) / 2, y = (bar.top + bar.bottom) / 2;
                // From rest: on touch a touch on controls already up is a seek. A tap below the player takes the touch's
                // hover off it.
                if (touch) {
                    const bp = await p.evaluate('(() => { const r = document.getElementById("below-player").getBoundingClientRect(); return { x: r.left + 10, y: r.top + r.height / 2 }; })()');
                    await finger('touchStart', bp.x, bp.y); await finger('touchEnd');
                    await p.evaluate('document.activeElement && document.activeElement.blur(); document.getElementById("video-overlay").style.opacity = ""');
                    await h.eventually(async () => assert.ok(await p.evaluate('+getComputedStyle(document.getElementById("video-overlay")).opacity <= 0.02'), 'the controls rest'), { timeout: 3000, every: 50 });
                }
                if (touch) { await finger('touchStart', x, y); await finger('touchEnd'); } else await mouse('mouseMoved', x, m.box.top + 30);
                await h.eventually(async () => assert.ok(await p.evaluate('+getComputedStyle(document.getElementById("video-overlay")).opacity >= 0.99'), 'the controls show'), { timeout: 3000, every: 50 });
                await sleep(350);
                assert.deepStrictEqual(await p.evaluate('window.__seeks'), [], 'showing the controls does not seek');
            };

            const before = (await p.evaluate('window.__measure([])')).below;
            for (const state of ['live', 'rewound']) {
                const L = `${width} px, ${state}`;
                // A phone's popped volume lies over the bar for 3.5 s: gone before the rewound walk.
                if (state === 'rewound') await p.evaluate('document.querySelector(".vc-volume-group").classList.remove("is-popped"); window.__rewind()');
                await show();
                const m = await p.evaluate(`window.__measure(${JSON.stringify(walked.map((r) => r.sel))})`);
                assert.strictEqual(m.below, before, `${L}: nothing below the player moved when the controls showed`);
                for (const r of walked) {
                    const c = m.controls[r.sel];
                    if (away(r.sel, width, state)) continue;
                    assert.ok(c.shown, `${L}: ${r.name} (${r.sel}) is there`);
                    assert.ok(c.left >= m.box.left - 1 && c.right <= m.box.right + 1 && c.top >= m.box.top - 1 && c.bottom <= m.box.bottom + 1,
                        `${L}: ${r.name} is on the video, not below it (${JSON.stringify(c)} in ${JSON.stringify(m.box)})`);
                    assert.ok(c.reached, `${L}: a press on ${r.name} reaches it, not ${c.at}`);
                    if (READOUT.has(r.sel)) continue;
                    if (touch && r.sel !== '#dvr-progress-bar' && TODAY[r.sel] !== 'size') assert.ok(c.height >= 44, `${L}: ${r.name} is at least 44 px tall on touch (${c.height})`);
                    if (TODAY[r.sel] !== 'name') assert.ok(await spoken(r.sel), `${L}: a screen reader names ${r.name}`);
                }
                if (state === 'live') {
                    // ← on the player: 10 s behind live.
                    await p.evaluate('document.getElementById("video-container").focus()');
                    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
                    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
                    assert.deepStrictEqual(await p.evaluate('window.__seeks'), [LIVE - 10], `${L}: ← rewinds 10 s from live`);
                    // The clock under the pointer (a finger on touch).
                    const bar = m.controls['#dvr-progress-bar'];
                    const x = bar.left + bar.width * 0.5, y = (bar.top + bar.bottom) / 2;
                    if (touch) { await finger('touchStart', x, y); await finger('touchMove', x + 1, y); } else await mouse('mouseMoved', x, y);
                    let pv;
                    await h.eventually(async () => { pv = await p.evaluate('window.__preview()'); assert.ok(!pv.hidden && /\d:\d\d/.test(pv.clock) && pv.onVideo, `${L}: the clock under the pointer, on the video (${JSON.stringify(pv)})`); }, { timeout: 3000, every: 50 });
                    if (touch) await finger('touchEnd'); else await mouse('mouseMoved', 5, 5);
                    {
                        // The volume opens from the speaker, on the video: a hover, or on a phone a tap that pops it up.
                        const sp = m.controls['#btn-volume'];
                        if (touch) { await finger('touchStart', (sp.left + sp.right) / 2, (sp.top + sp.bottom) / 2); await finger('touchEnd'); } else await mouse('mouseMoved', (sp.left + sp.right) / 2, (sp.top + sp.bottom) / 2);
                        await h.eventually(async () => assert.ok(await p.evaluate('document.getElementById("volume-slider").getBoundingClientRect().width >= 60'), `${L}: the speaker opens the volume`), { timeout: 3000, every: 50 });
                        await sleep(400);
                        const v = await p.evaluate('window.__measure(["#volume-slider"])'), c = v.controls['#volume-slider'];
                        assert.ok(c.shown && c.reached && c.left >= v.box.left - 1 && c.right <= v.box.right + 1 && c.top >= v.box.top - 1 && c.bottom <= v.box.bottom + 1,
                            `${L}: the volume is on the video and takes a press (${JSON.stringify(c)} in ${JSON.stringify(v.box)})`);
                        assert.ok(await spoken('#volume-slider'), `${L}: a screen reader names the volume`);
                        assert.strictEqual(v.below, before, `${L}: the open volume moves nothing below the player`);
                    }
                    // The volume is kept.
                    await p.evaluate('(() => { const s = document.getElementById("volume-slider"); s.value = 40; s.dispatchEvent(new Event("input", { bubbles: true })); s.dispatchEvent(new Event("change", { bubbles: true })); })()');
                    assert.strictEqual(await p.evaluate('getSavedVolume()'), 40, `${L}: the volume is kept`);
                    await p.evaluate('window.__seeks.length = 0');
                } else {
                    // LIVE takes a rewound viewer back.
                    await p.evaluate('document.getElementById("dvr-live-btn").click()');
                    assert.deepStrictEqual(await p.evaluate('window.__seeks'), ['live'], `${L}: LIVE goes back to live`);
                }
            }
            // The volume set above is there again after a reload.
            await p.goto(base + '/', { maxMs: 8000 });
            await p.evaluate(inPage);
            await p.evaluate(`window.__setup(${LIVE}, true)`);
            assert.strictEqual(await p.evaluate('+document.getElementById("volume-slider").value'), 40, `${width} px: the volume is kept over a reload`);
            const errors = p.state.errors.filter((e) => !/favicon|404/.test(`${e.url || ''} ${e.text || ''}`)).map((e) => `${e.source}: ${e.text}`);
            assert.deepStrictEqual(errors, [], `${width} px: no page errors`);
            await p.close();
            console.log(`player-controls-walk-chrome: ${width} px ok`);
        }
        console.log('player-controls-walk-chrome: every control on the list is there, on the video, named and reachable, live and rewound, at 390 and 1280 px ok');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
