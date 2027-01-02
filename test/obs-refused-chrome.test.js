'use strict';
// Why OBS was refused, where the streamer looks (public/js/obs-refused.js), at 390 and 1280, dark and light: Go live's
// state line for the slot, the studio's connection card (the real fragment and setRtmpStatusUI) and the dashboard. The
// sentence shows whole, as text (never HTML), with no sideways scroll, and goes away when the server has none. The
// real script, fragments and stylesheets; a fake /api/streams/obs-refused. No live service.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { afterPaint, gotoReady } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('obs-refused-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const workspace = read('public/js/broadcast-workspace.js');
assert.ok(workspace.includes('<div class="gl-wait" id="bc-ws-golive-section" aria-live="polite"'), "Go live's state line is a live region");
assert.ok(workspace.includes("ObsRefused.watch(document.getElementById('bc-ws-golive-section'), ms.id)"), 'Go live watches the slot it shows');
assert.ok(read('public/js/dashboard.js').includes("ObsRefused.dashboard(document.getElementById('dash-obs-refused'))"), 'the dashboard shows them');
const features = JSON.parse(read('public/features.json')).features;
for (const f of ['broadcast', 'dashboard']) assert.ok(features[f].js.includes('/js/obs-refused.js') && features[f].css.includes('/css/broadcast.css'), f);
const css = read('public/css/broadcast.css');
const block = css.slice(css.indexOf('/* Why OBS was refused'));
assert.ok(block.length > 100 && !/#[0-9a-f]{3,8}\b|rgba?\(/i.test(block), 'theme tokens only');

const card = read('public/fragments/broadcast.html').match(/<div id="bc-rtmp-status"[\s\S]*?<\/strong>[\s\S]*?<\/span>\s*<\/div>\s*<\/div>/)[0];
const dash = read('public/fragments/dashboard.html').match(/<div id="dash-obs-refused"[^>]*><\/div>/)[0];
const setStatus = read('public/js/broadcast.js').match(/\nfunction setRtmpStatusUI\([\s\S]*?\n\}\n/)[0];

// 390 characters, as OpenRestream may send: with a tag that must stay text, and a long unbroken name.
const WORDS = ('OpenVibe.Live cannot take HEVC (H.265) video yet. In OBS, pick an H.264 encoder: Settings, Output, Video Encoder <b>x264</b>, '
    + 'or an H.264 one of your graphics card: NVIDIA_NVENC_H.264_(new)_hardware_encoder_for_streaming. ').padEnd(389, 'Then press Start Streaming again. ').slice(0, 389) + '.';
assert.equal(WORDS.length, 390);

const page = (theme) => `<!doctype html><html data-theme-mode="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/features-broadcast.css"><link rel="stylesheet" href="/broadcast.css"><style>
:root { --bg-primary: ${theme === 'light' ? '#f6f7fa' : '#10131d'}; --bg-card: ${theme === 'light' ? '#fff' : '#181d2b'}; --text-primary: ${theme === 'light' ? '#182033' : '#edf0f6'};
  --text-secondary: ${theme === 'light' ? '#4d566b' : '#b2bdd1'}; --border: ${theme === 'light' ? '#cbd2df' : '#394253'}; --warning: ${theme === 'light' ? '#b45309' : '#f59e0b'}; --navbar-h: 0px; color-scheme: ${theme}; }
body { margin: 0; background: var(--bg-primary); color: var(--text-primary); } .fixture { max-width: 1100px; margin: 12px auto; padding: 0 12px; }
</style></head><body><main class="fixture">
<section id="page-broadcast" class="page active"><div class="gl-card">
  <div class="gl-wait" id="bc-ws-golive-section" aria-live="polite"><span class="gl-wait-dot" aria-hidden="true"></span><div>
    <b>Waiting for your streaming app…</b><small>This stream goes live by itself when your app connects over RTMP. Nothing to press here.</small></div></div>
  ${card}
</div></section>
<section id="page-dashboard" class="page active">${dash}</section>
</main><script>
let refused = [];
window.api = async (p) => { if (p !== '/streams/obs-refused') throw new Error('no such fixture call ' + p); return { refused }; };
window.setRefused = (list) => { refused = list; };
var _rtmpWasReceiving = false, _rtmpFeedLost = false;
function showDisconnectAlert() {} function dismissDisconnectAlert() {} function getActiveStreamState() { return null; }
function startRtmpPreview() {} function stopRtmpPreview() {}
</script><script src="/obs-refused.js"></script><script>${setStatus}</script></body></html>`;

const server = http.createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'");
    const assets = { '/style.css': 'public/css/style.css', '/features-broadcast.css': 'public/css/features/broadcast.css', '/broadcast.css': 'public/css/broadcast.css', '/obs-refused.js': 'public/js/obs-refused.js' };
    const file = assets[req.url.split('?')[0]];
    if (file) { res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : 'text/css'); return res.end(read(file)); }
    res.setHeader('Content-Type', 'text/html');
    return res.end(page(req.url.includes('light') ? 'light' : 'dark'));
});

const facts = (p) => p.evaluate(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, h: r.height }; };
    const line = document.getElementById('bc-ws-golive-section'), card = document.getElementById('bc-rtmp-status'), dash = document.getElementById('dash-obs-refused');
    const note = dash.querySelector('.ov-obs-refused');
    return {
        line: { refused: line.classList.contains('is-refused'), lead: line.querySelector('b').textContent, words: line.querySelector('small').textContent, box: box(line.querySelector('small')),
            color: getComputedStyle(line.querySelector('small')).color, border: getComputedStyle(line).borderTopColor },
        card: { refused: card.classList.contains('refused'), lead: document.getElementById('bc-rtmp-status-label').textContent, words: document.getElementById('bc-rtmp-status-detail').textContent,
            box: box(document.getElementById('bc-rtmp-status-detail')) },
        dash: note ? { lead: note.querySelector('strong').textContent, words: note.querySelector('span').textContent, box: box(note.querySelector('span')), n: dash.children.length } : null,
        tags: document.querySelectorAll('main b b, main small b, main span b, #bc-rtmp-status-detail *').length,
        body: getComputedStyle(document.body).backgroundColor,
        scrollWidth: document.documentElement.scrollWidth,
    };
})()`);

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-obs-refused-'));
    const browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['dark', 'light']) {
            const context = await browser.newContext(), p = await h.openPage(browser, context, { width, height: width === 390 ? 844 : 900 });
            await gotoReady(p, `http://127.0.0.1:${server.address().port}/?${theme}`, { mounted: '#bc-ws-golive-section' });
            const said = JSON.stringify([{ managed_stream_id: 12, title: 'Desk cam', words: WORDS }, { managed_stream_id: null, title: null, words: 'OpenVibe.Live cannot take AV1 video yet.' }]);
            await p.evaluate(`setRefused(${said}); ObsRefused.watch(document.getElementById('bc-ws-golive-section'), 12); ObsRefused.dashboard(document.getElementById('dash-obs-refused')); setRtmpStatusUI(false, null, ${JSON.stringify(WORDS)})`);
            await h.eventually(async () => assert.ok((await facts(p)).line.refused && (await facts(p)).dash), { timeout: 5000, every: 25 });
            await afterPaint(p, ['#bc-ws-golive-section']);
            let f = await facts(p);
            const where = `${width}/${theme}`;
            for (const [name, got] of [['Go live', f.line], ['the studio card', f.card], ['the dashboard', f.dash]]) {
                assert.equal(got.words, WORDS, `${where} ${name}: the whole sentence, as text`);
                assert.ok(got.box.left >= 0 && got.box.right <= width && got.box.h < (width === 390 ? 260 : 100), `${where} ${name} fits: ${JSON.stringify(got.box)}`);
            }
            assert.equal(f.line.lead, 'OBS connected, but Live cannot take its picture');
            assert.equal(f.card.lead, f.line.lead);
            assert.ok(f.card.refused, 'the card is marked');
            assert.equal(f.dash.lead, `Desk cam: ${f.line.lead}`);
            assert.equal(f.dash.n, 2, 'one note per slot (and the account key)');
            assert.equal(f.tags, 0, 'no HTML from the words');
            assert.ok(f.scrollWidth <= width, `${where}: no sideways scroll (${f.scrollWidth})`);
            assert.notEqual(f.line.color, f.body, `${where}: the words are readable on the page`);
            console.log(`obs-refused-chrome ${where}: Go live ${Math.round(f.line.box.h)} px, card ${Math.round(f.card.box.h)} px, dashboard ${Math.round(f.dash.box.h)} px`);

            // Gone: a stream of the slot runs (the server has none), and the line waits again.
            await p.evaluate(`setRefused([]); ObsRefused.watch(document.getElementById('bc-ws-golive-section'), 12); ObsRefused.dashboard(document.getElementById('dash-obs-refused')); setRtmpStatusUI(false, null, null)`);
            await h.eventually(async () => assert.ok(!(await facts(p)).line.refused && !(await facts(p)).dash), { timeout: 5000, every: 25 });
            f = await facts(p);
            assert.deepEqual([f.line.lead, f.line.words], ['Waiting for your streaming app…', 'This stream goes live by itself when your app connects over RTMP. Nothing to press here.']);
            assert.deepEqual([f.card.refused, f.card.lead], [false, 'Waiting for stream...']);
            await context.dispose();
        }
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
