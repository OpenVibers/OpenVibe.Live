'use strict';
/**
 * The DVR highlights track in real Chrome (plan-dvr §4/§5): the real channel fragment and CSS with the player's
 * marker mapping/painting and seek setup — ticks sit at their stream positions, previous/next buttons stay inside the
 * bar at 1280 and 390 px, and clicking them seeks to the highlight.
 *
 *   node test/player-dvr-highlights-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('player-dvr-highlights-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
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
const FNS = ['_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrSpan', '_dvrFmtTime', '_dvrGapAt', '_dvrNearMarker', '_dvrMarkerRows', '_dvrMarkerNav', '_dvrStepMarker', '_dvrMarkersPaint', '_dvrPreviewHide', '_dvrPreviewPaint', 'setupDVRSeek'].map(extract).join('\n');
const STATE = {
    active: true, isLive: true, seekable: true, vodFile: '/api/vods/6026/file', hlsUrl: null,
    duration: 900, recorded: 900, activeAt: 709, playingPart: null, seeking: false, framesUrl: null,
    earlier: [{ vodId: 6025, at: 28, end: 706, src: 'https://media.test/o/med_1/master.m3u8', hls: true }],
    gaps: null, markers: [{ at_ms: 60000, kind: 'highlight', label: 'Hello' }, { at_ms: 300000, kind: 'chapter', label: 'Q&A' }, { at_ms: 870000, kind: 'highlight', label: 'End' }],
};
const fragment = fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/channel.css"></head>
<body style="margin:0;background:#0b1220"><section id="page-channel" class="page active">
${fragment}
</section>
<script src="/dvr-time.js"></script>
<script>
window.getLiveStreamElapsedSeconds = () => 1609;
function _dvrSeekBar(bar) { window.__seeks.push(Math.round(bar * 100) / 100); }
window.__seeks = [];
var dvrState = ${JSON.stringify(STATE)};
${FNS}
setupDVRSeek();
document.getElementById('dvr-progress-wrap').style.display = '';
document.getElementById('dvr-share-btn').hidden = false;
_dvrMarkersPaint(_dvrModel());
window.__ready = true;
window.__state = () => {
    const wrap = document.getElementById('dvr-progress-wrap').getBoundingClientRect();
    const bar = document.getElementById('dvr-progress-bar').getBoundingClientRect();
    const ticks = [...document.querySelectorAll('#dvr-progress-markers .dvr-marker')].map((t) => {
        const r = t.getBoundingClientRect(); return { left: r.left, top: r.top, cls: t.className };
    });
    const prev = document.getElementById('dvr-prev-marker'), next = document.getElementById('dvr-next-marker');
    const pr = prev.getBoundingClientRect(), nr = next.getBoundingClientRect();
    return { wrap: { left: wrap.left, right: wrap.right, width: wrap.width }, bar: { left: bar.left, right: bar.right, width: bar.width },
        ticks, prev: { hidden: prev.hidden, disabled: prev.disabled, title: prev.title, left: pr.left, right: pr.right },
        next: { hidden: next.hidden, disabled: next.disabled, title: next.title, left: nr.left, right: nr.right }, seeks: window.__seeks };
};
</script></body></html>`;

const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/channel.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/channel.css'))); }
    if (p === '/dvr-time.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(root, 'public/js/dvr-time.js'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovdvrh-')) });
    try {
        for (const width of [1280, 390]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
            const errors = () => p.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text);
            assert.deepStrictEqual(errors(), [], `no page errors at ${width}px`);
            const s = await p.evaluate('window.__state()');
            assert.strictEqual(s.ticks.length, 3, 'three marker ticks');
            assert.strictEqual(s.ticks[0].cls, 'dvr-marker is-highlight');
            assert.strictEqual(s.ticks[1].cls, 'dvr-marker is-chapter');
            for (const tick of s.ticks) assert.ok(tick.left >= s.bar.left - 1 && tick.left <= s.bar.right + 1, `tick inside the bar at ${width}px`);
            assert.ok(Math.abs(s.ticks[0].left - (s.bar.left + s.bar.width * (709 + 60 - 28) / 1581)) < 2, 'first tick sits at stream second 769');
            assert.strictEqual(s.prev.hidden, false);
            assert.strictEqual(s.prev.disabled, false);
            assert.strictEqual(s.prev.title, 'Previous highlight: End');
            assert.strictEqual(s.next.disabled, true, 'live edge has nothing ahead');
            assert.ok(s.prev.right <= s.wrap.right + 1 && s.next.right <= s.wrap.right + 1, 'step buttons stay inside the bar row');
            if (width === 1280) {
                await p.evaluate(`document.getElementById('dvr-prev-marker').click()`);
                assert.strictEqual(JSON.stringify(await p.evaluate('window.__seeks')), JSON.stringify([1551]), 'previous highlight seeks stream 1579 (End 870 s + 709) minus bar start 28');
                await p.evaluate(`dvrState.isLive = false; document.getElementById('video-element').currentTime = 10; _dvrMarkersPaint(_dvrModel());`);
                const rewound = await p.evaluate('window.__state()');
                assert.strictEqual(rewound.next.disabled, false);
                await p.evaluate(`document.getElementById('dvr-next-marker').click()`);
                assert.strictEqual(JSON.stringify(await p.evaluate('window.__seeks')), JSON.stringify([1551, 741]), 'next from 10 s into the recording seeks the Hello highlight (60 s elapsed)');
            }
        }
        console.log('player-dvr-highlights-chrome: ticks, buttons, seek clicks and layout at 1280 and 390 px ok');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
