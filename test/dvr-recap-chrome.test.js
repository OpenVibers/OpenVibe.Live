'use strict';
/**
 * The "While you were away" recap mounted in real Chrome: the channel fragment with the real CSS, the player's real bar
 * (setupDVRSeek and the marker functions from stream-player.js / dvr-markers.js) and the real public/js/dvr-recap.js,
 * driven with real mouse, touch and key input at 1280, 390, 360 and 320 px.
 *
 *   - the panel never covers the DVR bar: a press anywhere along the bar under it reaches the bar (it took 19 px of the
 *     bar on a desktop and the whole bar on a phone), and on a phone it fits between the picture's top and the bar,
 *     with a long highlight label too;
 *   - its buttons take the press at their centre and are 44 px tall on touch;
 *   - its text reads at 4.5:1 in every built-in theme, over a black and a white picture alike ("Play recap" was white
 *     on --accent: 3.68:1 in the default theme);
 *   - during the reel, a touch seek on the bar (which sends no click: the bar cancels touchstart), a mouse drag released
 *     off the bar and the player's ArrowLeft hand the player back (the reel's next seek is cancelled); Mute/Unmute does
 *     not stop the reel.
 *
 *   node test/dvr-recap-chrome.test.js      (OV_SKIP_BROWSER=1 or no Chrome: skipped)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('dvr-recap-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8')
    + '\n' + fs.readFileSync(path.join(root, 'public/js/dvr-markers.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++; else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
}
const FNS = ['_dvrRecorded', '_dvrLiveEdge', '_dvrRecordingReady', '_dvrModel', '_dvrSpan', '_dvrLandable', '_dvrGo', '_dvrSeekBar', '_dvrSeekStream',
    '_dvrFmtTime', '_dvrGapAt', '_dvrNearMarker', '_dvrMarkerTarget', '_dvrMarkerRows', '_dvrMarkerNav', '_dvrStepMarker',
    '_dvrMarkersPaint', '_dvrObjectElapsedMs', '_dvrFramesCell', '_dvrPreviewHide', '_dvrPreviewPaint', 'setupDVRSeek'].map(extract).join('\n');
const M_OBJ = 'med_' + 'B'.repeat(26);
const STATE = {
    active: true, isLive: true, seekable: true, vodFile: '/api/vods/7001/file', hlsUrl: null, vodId: 7001,
    duration: 900, recorded: 900, activeAt: 709, playingPart: null, seeking: false, framesUrl: null, earlier: [],
    gaps: null, markerObjectId: M_OBJ, markerRevision: 1, markerFeed: null, markerGen: 0, markerFlight: null,
    streamId: 41, streamStartTime: Date.parse('2026-12-22T20:00:00Z'), epoch: 1, serverNow: null, serverNowAt: 0, seekSeq: 0,
    markers: [
        { id: 'hello', recordingId: M_OBJ, revision: 1, partVodId: 7001, localSec: 60, streamSec: 769, kind: 'highlight', label: 'Hello' },
        { id: 'qa', recordingId: M_OBJ, revision: 1, partVodId: 7001, localSec: 300, streamSec: 1009, kind: 'chapter', label: 'Q&A' },
        { id: 'end', recordingId: M_OBJ, revision: 1, partVodId: 7001, localSec: 600, streamSec: 1309, kind: 'highlight', label: 'End' },
    ],
};
const fragment = fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/channel.css"></head>
<body style="margin:0"><section id="page-channel" class="page active ch-is-live">
${fragment}
</section>
<script src="/dvr-time.js"></script>
<script>
var currentChannelUsername = 'alex', currentPage = 'channel';
window.getLiveStreamElapsedSeconds = () => 1609;
window.__seeks = [];
window.switchToDVR = (t, part) => { window.__seeks.push(Math.round(t)); dvrState.isLive = false; };
window.jumpToLive = () => { window.__seeks.push('live'); dvrState.isLive = true; };
var dvrState = ${JSON.stringify(STATE)};
${FNS}
document.getElementById('ch-live-area').style.display = '';
document.querySelector('.video-placeholder').style.display = 'none';   // the player hides it once the picture plays
document.getElementById('dvr-progress-wrap').style.display = '';
document.getElementById('dvr-live-btn').style.display = '';
setupDVRSeek();
_dvrMarkersPaint(_dvrModel());
</script>
<script src="/dvr-recap.js"></script>
<script>
window.__show = () => { _dvrRecapHide(false); return _dvrRecapShow(_dvrMarkerRows(_dvrModel())); };
window.__theme = (vars, mode) => { for (const k in vars) document.documentElement.style.setProperty(k, vars[k]); document.documentElement.setAttribute('data-theme-mode', mode); };
window.__measure = () => {
    const R = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const panel = document.getElementById('dvr-recap'), box = document.getElementById('video-container');
    const bar = document.getElementById('dvr-progress-bar'), wrap = document.getElementById('dvr-progress-wrap');
    const p = R(panel), b = R(bar);
    // Presses along the bar under the panel's width, at the bar's middle.
    const barHits = [];
    for (let x = Math.max(p.left, b.left) + 2; x < Math.min(p.right, b.right) - 2; x += 12) {
        const el = document.elementFromPoint(x, b.top + b.height / 2);
        barHits.push(!!(el && wrap.contains(el)));
    }
    const btn = (id) => {
        const el = document.getElementById(id), r = R(el), cs = getComputedStyle(el);
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { ...r, hit: !!(hit && (hit === el || el.contains(hit))), color: cs.color, bg: cs.backgroundColor };
    };
    const cs = (sel) => getComputedStyle(document.querySelector(sel));
    return { panel: p, box: R(box), wrap: R(wrap), barHits, play: btn('dvr-recap-play'), skip: btn('dvr-recap-skip'),
        panelBg: cs('#dvr-recap').backgroundColor, title: cs('.dvr-recap-title').color, titleShown: cs('.dvr-recap-title').display !== 'none',
        sub: cs('.dvr-recap-sub').color, coarse: matchMedia('(pointer: coarse)').matches };
};
window.__reel = () => ({ playing: dvrRecapState.playing, timer: !!dvrRecapState.timer, hidden: document.getElementById('dvr-recap').hidden, seeks: window.__seeks.slice() });
</script></body></html>`;

const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    const files = { '/style.css': 'public/css/style.css', '/channel.css': 'public/css/features/channel.css', '/dvr-time.js': 'public/js/dvr-time.js', '/dvr-recap.js': 'public/js/dvr-recap.js' };
    if (files[p]) {
        res.writeHead(200, { 'content-type': p.endsWith('.css') ? 'text/css' : 'application/javascript' });
        return res.end(fs.readFileSync(path.join(root, files[p])));
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
});

// Colours as Chrome computes them: rgb()/rgba() or color(srgb r g b / a), composited over what is behind.
function parse(c) {
    let m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(c);
    if (m) return { rgb: [+m[1], +m[2], +m[3]], a: m[4] == null ? 1 : +m[4] };
    m = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.]+))?\)$/.exec(c);
    assert.ok(m, `a colour Chrome computed: ${c}`);
    return { rgb: [+m[1] * 255, +m[2] * 255, +m[3] * 255], a: m[4] == null ? 1 : +m[4] };
}
const over = (c, under) => { const p = parse(c); return p.rgb.map((v, i) => v * p.a + under[i] * (1 - p.a)); };
const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovrecap-')) });
    try {
        for (const width of [1280, 390, 360, 320]) {
            const touch = width < 700;
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
            const errors = () => p.state.errors.filter((e) => !/favicon|fonts?\b|\.woff/.test(e.url || '')).map((e) => e.source + ': ' + e.text);
            assert.deepStrictEqual(errors(), [], `no page errors at ${width}px`);
            assert.strictEqual(await p.evaluate('window.__show()'), true, `the recap is offered at ${width}px`);

            // Placement, targets and contrast, in every built-in theme.
            for (const t of BUILTIN_THEMES) {
                await p.evaluate(`window.__theme(${JSON.stringify(t.variables)}, ${JSON.stringify(t.mode)})`);
                const s = await p.evaluate('window.__measure()');
                const at = `${t.id} at ${width}px`;
                assert.strictEqual(s.coarse, touch, `a ${touch ? 'touch' : 'mouse'} screen at ${width}px`);
                assert.ok(s.barHits.length > 3 && s.barHits.every(Boolean), `a press on the bar under the recap reaches the bar (${at}): ${s.barHits.join(',')}`);
                assert.ok(s.panel.bottom <= s.wrap.top + 0.5, `the recap ends above the bar (${at}: ${s.panel.bottom} > ${s.wrap.top})`);
                assert.ok(s.panel.top >= s.box.top - 0.5, `the recap fits inside the picture (${at}: top ${s.panel.top} < ${s.box.top})`);
                for (const b of [s.play, s.skip]) {
                    assert.ok(b.hit, `the recap's buttons take the press at their centre (${at})`);
                    if (touch) assert.ok(b.height >= 44 && b.width >= 44, `44 px touch targets (${at}: ${b.width}x${b.height})`);
                }
                for (const video of [[0, 0, 0], [255, 255, 255]]) {
                    const panel = over(s.panelBg, video);
                    const texts = [['the sub line', s.sub, panel], ['Play recap', s.play.color, over(s.play.bg, panel)], ['Skip live', s.skip.color, over(s.skip.bg, panel)]];
                    if (s.titleShown) texts.push(['the title', s.title, panel]);
                    for (const [name, fg, bg] of texts) {
                        const r = ratio(over(fg, bg), bg);
                        assert.ok(r >= 4.5, `${name} reads at 4.5:1 over a ${video[0] ? 'white' : 'black'} picture (${at}: ${r.toFixed(2)})`);
                    }
                }
            }
            // A long highlight label while the reel plays keeps the panel above the bar and inside the picture.
            await p.evaluate(`dvrRecapState.sub.textContent = 'Recap 2/3 · ' + 'a long label the AI wrote about this moment '.repeat(4)`);
            const long = await p.evaluate('window.__measure()');
            assert.ok(long.panel.bottom <= long.wrap.top + 0.5 && long.panel.top >= long.box.top - 0.5, `a long label still fits at ${width}px`);
            await p.evaluate('window.__show()');

            // The reel, with real input.
            const tap = async (x, y) => {
                if (touch) {
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
                    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                } else {
                    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
                    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
                    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
                }
            };
            const centre = async (id) => p.evaluate(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
            await tap(...await centre('dvr-recap-play'));
            let reel = await p.evaluate('window.__reel()');
            assert.ok(reel.playing && reel.timer, `Play recap starts the reel at ${width}px`);
            assert.deepStrictEqual(reel.seeks, [60], 'the reel seeks to the first highlight');

            // Mute/Unmute (the viewer turns the sound on to hear the recap; Fullscreen where a phone hides it) leaves
            // the reel playing.
            const control = await p.evaluate(`['btn-volume', 'btn-fullscreen'].find((id) => document.getElementById(id).getBoundingClientRect().width > 0)`);
            assert.ok(control, `a player control is shown at ${width}px`);
            await p.evaluate(`window.__pressed = null; document.getElementById(${JSON.stringify(control)}).addEventListener('click', (e) => { window.__pressed = e.currentTarget.id; e.stopImmediatePropagation(); }, { once: true, capture: true })`);
            if (control === 'btn-fullscreen') await p.evaluate(`document.getElementById('btn-fullscreen').onclick = null`);
            await tap(...await centre(control));
            assert.strictEqual(await p.evaluate('window.__pressed'), control, `the tap reached ${control} at ${width}px`);
            reel = await p.evaluate('window.__reel()');
            assert.ok(reel.playing && reel.timer && !reel.hidden, `${control} keeps the reel playing at ${width}px`);

            // The viewer seeks on the bar: a tap on a phone, a drag released off the bar with a mouse. A reel of its own,
            // so the check stands alone.
            await p.evaluate('window.__show(); _dvrRecapPlay()');
            const before = await p.evaluate('window.__reel()');
            assert.ok(before.playing && before.timer && !before.hidden, `the reel plays again at ${width}px`);
            const bar = await p.evaluate(`(() => { const r = document.getElementById('dvr-progress-bar').getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: r.top + r.height / 2 }; })()`);
            if (touch) {
                await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bar.x, y: bar.y }] });
                await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            } else {
                await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bar.x, y: bar.y });
                await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bar.x, y: bar.y, button: 'left', clickCount: 1 });
                await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bar.x + 40, y: bar.y - 120, button: 'left' });
                await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bar.x + 40, y: bar.y - 120, button: 'left', clickCount: 1 });
            }
            reel = await p.evaluate('window.__reel()');
            assert.strictEqual(reel.seeks.length, before.seeks.length + 1, `the viewer's seek on the bar went through at ${width}px: ${JSON.stringify(reel.seeks)}`);
            assert.ok(!reel.playing && !reel.timer && reel.hidden, `a ${touch ? 'touch' : 'drag'} seek on the bar stops the reel and cancels its next seek at ${width}px`);

            // The player's seek key.
            await p.evaluate(`window.__show(); _dvrRecapPlay(); document.getElementById('video-container').focus()`);
            assert.ok((await p.evaluate('window.__reel()')).playing, 'the reel plays again');
            await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
            await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
            reel = await p.evaluate('window.__reel()');
            assert.ok(!reel.playing && !reel.timer, `ArrowLeft in the player stops the reel at ${width}px`);
            assert.deepStrictEqual(errors(), [], `no page errors after the input at ${width}px`);
            await p.close();
        }
        console.log('dvr-recap-chrome: placement, targets, contrast in every theme and the reel\'s takeover at 1280, 390, 360 and 320 px ok');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
