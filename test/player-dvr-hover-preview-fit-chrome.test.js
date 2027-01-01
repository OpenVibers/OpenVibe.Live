'use strict';
// Real legacy rewind markup, styles, hover and held-touch paint, on an inert page.
// No player, media source, request, share or seek is made; only a loaded sample picture
// and a clock are supplied at the renderer boundary.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('player-dvr-hover-preview-fit-chrome: skipped (no Chrome)');
    process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const src = read('js/stream-player.js');
function extract(name) {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    let i = src.indexOf('{', start);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error('unbalanced ' + name);
}
const fragment = read('fragments/channel.html');
const overlay = fragment.slice(fragment.indexOf('<div class="video-overlay"'), fragment.indexOf('<!-- Stream stats overlay'))
    .replace('id="dvr-progress-wrap" style="display:none"', 'id="dvr-progress-wrap"')
    .replace('id="dvr-live-btn" title="Jump to live" style="display:none"', 'id="dvr-live-btn" title="Jump to live"');
assert.ok(overlay.includes('id="dvr-preview"') && overlay.includes('id="btn-fullscreen"'));
const picture = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="168" height="94"><rect width="168" height="94" fill="#456"/></svg>');
const page = theme => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k, v]) => k + ':' + v).join(';');
    const script = [
        "const dvrState = { active: true, seekable: true, earlier: [], seeking: false };",
        "let samplePicture = true, markerLabel = '';",
        "function _dvrNearMarker() { return markerLabel ? { kind: 'chapter', label: markerLabel } : null; }",
        "function _dvrSpan() { return { start: 0, total: 100 }; }",
        "function _dvrObjectElapsedMs(t) { return t * 1000; }",
        "function _dvrFramesCell() { return samplePicture ? { kind: 'frame', cover: true, url: " + JSON.stringify(picture) + " } : null; }",
        "function _dvrFrameImage() { return 'ok'; }",
        "function _dvrGapAt() { return null; }",
        "function _dvrModel() { return {}; }",
        "function _dvrLandable() { return 1; }",
        ...['_dvrFmtTime', '_dvrPreviewHide', '_dvrPreviewPaint', 'setupDVRSeek'].map(extract),
        "setupDVRSeek();"
    ].join('\n');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars};--ov-dur-2:0ms;--ov-dur-3:0ms;color-scheme:${theme === 'paper' ? 'light' : 'dark'}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'">
<style>${read('css/style.css')}\n${read('css/features/channel.css')}</style></head>
<body style="margin:0"><section id="page-channel"><div class="video-container always-show-controls" id="video-container" style="margin-top:56px;height:400px;max-height:none">${overlay}</div></section><script>${script}</script></body></html>`;
};
const state = `(() => {
    const p = document.getElementById('dvr-preview'), thumb = p.querySelector('.dvr-preview-thumb'), box = document.getElementById('video-container');
    const r = p.getBoundingClientRect(), b = box.getBoundingClientRect(), w = document.getElementById('dvr-progress-wrap').getBoundingClientRect(), t = document.getElementById('dvr-progress-bar').getBoundingClientRect();
    return { top: r.top - b.top, bottom: r.bottom, left: r.left - b.left, right: b.right - r.right, height: r.height, hidden: p.hidden,
        boxTop: b.top, boxBottom: b.bottom, cardBottomSpace: b.bottom - r.bottom, small: p.classList.contains('is-small'), tight: p.classList.contains('is-tight'),
        picture: getComputedStyle(thumb).display !== 'none' && !!thumb.style.backgroundImage, title: p.querySelector('b').textContent, sub: p.querySelector('span').textContent,
        barX: t.left + t.width / 2, barY: t.top + t.height / 2, trackLeft: t.left, trackRight: t.right, wrapLeft: w.left, wrapRight: w.right };
})()`;
const size = (p, height) => p.evaluate(`document.getElementById('video-container').style.height = '${height}px'`);
async function hover(p, fraction = .5) {
    for (let i = 0; i < 2; i++) {
        const r = await p.evaluate(state);
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.trackLeft + (r.trackRight - r.trackLeft) * fraction, y: r.barY, button: 'none', buttons: 0 });
    }
    return p.evaluate(state);
}
async function hold(p) {
    const r = await p.evaluate(state);
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: r.barX, y: r.barY }] });
    const read = await p.evaluate(state);
    assert.ok(read.bottom <= r.barY - 24 + .01, 'held card clears the finger by 24 pixels');
    await p.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await p.evaluate('dvrState.seeking=false; _dvrPreviewHide()');
    return read;
}
function fits(v, where) {
    assert.ok(!v.hidden && v.top >= 1.99, where + ': preview fits above bar: ' + JSON.stringify(v));
    assert.ok(v.left >= 7.99 && v.right >= 7.99, where + ': both sides fit');
    assert.equal(v.title, '0:50', where + ': time remains readable');
}
// When there is no picture, the last fallback must never grow taller than the small card.
async function compactTimeOnly(p, paint, where) {
    await size(p, 400);
    await p.evaluate("samplePicture=false; markerLabel='A long chapter label that needs several lines on a normal preview card'");
    const full = await paint(p);
    await p.evaluate("const q=document.getElementById('dvr-preview'); q.hidden=false; q.classList.add('is-small')");
    const small = await p.evaluate(state);
    assert.ok(full.height > small.height + 2, where + ': long label needs the compact treatment');
    // The touch fit check uses the unrounded lift; the applied CSS rounds the lift up by less than a pixel.
    const bottomSpace = paint === hold ? full.boxBottom - full.barY + 24 : small.cardBottomSpace;
    if (paint === hold) assert.ok(small.cardBottomSpace >= bottomSpace && small.cardBottomSpace < bottomSpace + 1.01);
    const min = Math.ceil(bottomSpace + small.height + 2);
    for (const delta of [-1, 0, 1]) {
        await size(p, min + delta);
        const v = await paint(p);
        assert.deepEqual([v.small, v.tight, v.picture], [delta >= 0, delta < 0, false], where + ' compact time only ' + delta);
        assert.ok(v.top >= (delta < 0 ? 0 : paint === hold ? .99 : 1.99), where + ' compact time only must not clip: ' + JSON.stringify(v));
        assert.ok(v.height <= small.height + .01, where + ' final card must not grow: ' + JSON.stringify(v));
        assert.equal(v.title, '0:50', where + ': time remains readable');
        assert.ok(v.left >= 7.99 && v.right >= 7.99, where + ': both sides fit');
        console.log(where + ' no-picture height ' + (min + delta) + ': top=' + v.top + ' height=' + v.height + ' compact=' + small.height);
    }
    await p.evaluate("markerLabel=''; samplePicture=true");
}
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const context = await browser.newContext(), p = await h.openPage(browser, context, { width, height: 844, block: ['http://*', 'https://*'] });
            const where = width + ' ' + theme;
            try {
                await p.goto('data:text/html;base64,' + Buffer.from(page(theme)).toString('base64'));
                const normal = await hover(p);
                fits(normal, where + ' tall mouse');
                assert.ok(normal.picture && !normal.small && !normal.tight, where + ': full picture when there is room');
                // The actual card sizes and bar space (including wrap) imply the first integer height that fits each card.
                await p.evaluate("document.getElementById('dvr-preview').classList.add('is-small')");
                const small = await p.evaluate(state);
                const fullMin = Math.ceil(normal.cardBottomSpace + normal.height + 2);
                const smallMin = Math.ceil(small.cardBottomSpace + small.height + 2);
                assert.ok(fullMin > smallMin + 2);
                for (const [height, expectedSmall, expectedTight] of [[fullMin - 4, true, false], [fullMin - 1, true, false], [fullMin, false, false], [fullMin + 1, false, false],
                    [smallMin - 1, false, true], [smallMin, true, false], [smallMin + 1, true, false]]) {
                    await size(p, height);
                    const v = await hover(p);
                    fits(v, where + ' ' + height);
                    assert.deepEqual([v.small, v.tight, v.picture], [expectedSmall, expectedTight, !expectedTight], where + ' ' + height + ': largest whole card that fits');
                    if (height === fullMin - 4) console.log(where + ': height ' + height + ', small card top ' + v.top + 'px');
                }
                await size(p, 400);
                const edgeLeft = await hover(p, .01), edgeRight = await hover(p, .99);
                assert.ok(edgeLeft.left >= 7.99 && edgeRight.right >= 7.99 && edgeLeft.picture && edgeRight.picture, where + ': unchanged edge clamping');
                await p.evaluate('samplePicture=false');
                await size(p, smallMin - 1);
                const absent = await hover(p);
                fits(absent, where + ' absent picture');
                assert.ok(!absent.picture && !absent.small && !absent.tight, where + ': time-only card has no empty picture');
                await compactTimeOnly(p, hover, where + ' mouse');
                await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1, button: 'none' });
                assert.equal((await p.evaluate(state)).hidden, true, where + ': leaving hides preview');
                await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                assert.ok(await p.evaluate("document.activeElement.closest('.video-controls') !== null"), where + ': existing keyboard controls remain reachable');
                console.log(where + ': mouse full minimum ' + fullMin + ', small minimum ' + smallMin + ', seven boundary cells; time only, horizontal ends and keyboard');
                await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await p.goto('data:text/html;base64,' + Buffer.from(page(theme)).toString('base64'));
                const tall = await hold(p);
                fits(tall, where + ' tall touch');
                assert.ok(tall.picture && !tall.small && !tall.tight);
                const touchMin = Math.ceil(tall.boxBottom - tall.bottom + tall.height + 2);
                await size(p, touchMin - 5);
                const shorter = await hold(p);
                fits(shorter, where + ' short touch');
                assert.ok(shorter.small && shorter.picture && !shorter.tight, where + ': existing touch fallback retains the smaller picture');
                await compactTimeOnly(p, hold, where + ' touch');
                assert.ok(await p.evaluate("document.getElementById('btn-play-pause').getBoundingClientRect().height >= 44"), where + ': touch controls retain 44px height');
                console.log(where + ': touch full/short geometry and clearance');
            } finally { await p.close(); await context.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exit(1); });
