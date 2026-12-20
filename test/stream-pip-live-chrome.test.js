'use strict';
/**
 * M7-PIP (owner, 12-20) + review FIX (dot, 12-20), in real Chrome on the house browser harness:
 *   - a PiP added on Go Live while the viewer watches a slot that had none appears;
 *   - the source ending draws it away, and the source coming back as a NEW stream brings it back;
 *   - FIX: a slow OLDER poll response landing after a fresher one does not resurrect a removed PiP;
 *   - FIX: an edit landing while the page is still setting up (account read in flight) is not missed;
 *   - FIX: a viewer who never placed the box follows the streamer's new place/sound defaults; a viewer
 *     who placed it (or chose its sound) keeps theirs;
 *   - a rename lands without reconnect; removal goes; the main stream restarting keeps the PiP.
 * The harness stubs the shared float engine and the FLV player (presence, geometry calls and the stream
 * each box connected to are asserted, not decoded frames) and drives the poll list + push events.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('stream-pip-live-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const pipJs = fs.readFileSync(path.join(root, 'public/js/stream-pip.js'), 'utf8');
const pipCss = fs.readFileSync(path.join(root, 'public/css/features/pip.css'), 'utf8');
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PiP live updates</title>
<style>body{margin:0;background:#0a0f1c;font:14px system-ui}#video-container{position:relative;width:100%;height:540px;background:#111}</style>
<div id="video-container"><video id="main" muted playsinline></video></div>
<script>
window.__floatSets = []; window.__floatOpts = null;
window.OVFloat = { attach(el, opts) {
    window.__floatOpts = opts;
    const geom = { ...(opts.defaults || {}), mode: 'dock', tuck: null };
    window.__geomNow = () => ({ ...geom });
    el.style.position = 'absolute'; el.style.left = '60%'; el.style.top = '62%'; el.style.width = '240px'; el.style.height = '135px';
    opts.frame && opts.frame.appendChild(el);
    return { geom: () => ({ ...geom }), set(p) { Object.assign(geom, p); window.__floatSets.push(JSON.parse(JSON.stringify(p))); },
        settle() {}, save() {}, destroy() {}, tuck() {}, untuck() {}, reset() {}, toggleMode() {}, setAspect() {}, metrics: () => ({ rw: 960 }) };
} };
window.__flvUrls = [];
window.flvjs = { isSupported: () => true, Events: { ERROR: 'error' },
    createPlayer(cfg) { window.__flvUrls.push(cfg.url); return { on() {}, attachMediaElement() {}, load() {}, destroy() {} }; } };
window.__pipsList = []; window.__polls = 0; window.__holdNext = false; window.__releaseHold = null; window.__pollLog = [];
window.fetch = (url) => {
    const snapshot = JSON.parse(JSON.stringify(window.__pipsList));
    window.__polls++;
    window.__pollLog.push(snapshot.map((p) => p.source_msid + ':' + (p.live ? p.stream_id : 'off')).join(','));
    if (window.__holdNext) {
        window.__holdNext = false;
        return new Promise((res) => { window.__releaseHold = () => res({ ok: true, json: async () => ({ pips: snapshot }) }); });
    }
    return Promise.resolve({ ok: true, json: async () => ({ pips: snapshot }) });
};
window.__push = (name, detail) => window.dispatchEvent(new CustomEvent('openvibe:' + name, { detail }));
window.__removals = [];
const __origRemove = Element.prototype.remove;
Element.prototype.remove = function () { if (this.classList && this.classList.contains('ov-pip')) window.__removals.push(new Error('ov-pip removed').stack); return __origRemove.call(this); };
window.__pip = (over) => Object.assign({ source_msid: 222, title: 'Cam2', username: 'alex', slug: null, stream_id: 900, live: true, protocol: 'rtmp', defaults: { x: .7, y: .7, w: .25 }, muted: true }, over || {});
</script>
<style>${pipCss}</style>
<script>${pipJs}</script>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page); });
const ev = (p, expr) => p.evaluate(expr);
const boxTitle = async (p) => ev(p, `(() => { const el = document.querySelector('.ov-pip:not(.is-leaving)'); return el ? (el.querySelector('.ov-pip-title')?.textContent || '').trim() : null; })()`);
async function waitBox(p, contains, timeout = 9000) {
    try {
        await h.eventually(async () => {
            const t = await boxTitle(p);
            assert.ok(t && t.includes(contains), `box title ${JSON.stringify(t)} should include ${contains}`);
        }, { timeout, every: 50 });
    } catch (e) {
        const diag = await ev(p, `(() => ({ polls: window.__polls, pollLog: window.__pollLog, boxes: document.querySelectorAll('.ov-pip').length, flv: window.__flvUrls[window.__flvUrls.length - 1] || null, removals: (window.__removals || []).length }))()`).catch(() => ({}));
        const errs = p.state.errors.filter((x) => x.source === 'exception').map((x) => x.text || x.message || '').slice(0, 3);
        assert.fail(`${e.message} — diag ${JSON.stringify(diag)} errors ${JSON.stringify(errs)}`);
    }
}
async function waitNoBox(p, timeout = 9000) {
    await h.eventually(async () => {
        assert.strictEqual(await ev(p, `!!document.querySelector('.ov-pip:not(.is-leaving)')`), false, 'no live box');
    }, { timeout, every: 50 });
}
const push = (p, name, detail, list) => ev(p, `(() => { ${list ? `window.__pipsList = ${list};` : ''} window.__push(${JSON.stringify(name)}, ${JSON.stringify(detail)}); })()`);

async function flow(p, width) {
    const L = `${width}px`;
    // 1. Attach with NO pips: the page must still watch (the old code returned and never polled again).
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [] })`);
    assert.strictEqual(await boxTitle(p), null, `${L}: no PiP configured, no box`);

    // 2. Added offline on Go Live (pips-changed), then live: stream-live brings the box on stream 900.
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ live: false, stream_id: null })]`);
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls >= 1`), 'the add was polled'), { timeout: 9000, every: 50 });
    assert.strictEqual(await boxTitle(p), null, `${L}: listed but offline, still no box`);
    await push(p, 'stream-live', { managed_id: 222, stream_id: 900 }, `[window.__pip()]`);
    await waitBox(p, 'Cam2');
    assert.match(await ev(p, `window.__flvUrls.join(' ')`), /900\.flv/, `${L}: connected to the source stream`);

    // 3. FIX: stale poll cannot resurrect. Hold the next poll (snapshot: still live), remove the PiP and let
    // a fresher poll apply the removal, then release the held older response.
    await ev(p, `window.__holdNext = true`);
    await push(p, 'pips-changed', { managed_id: 111 });   // starts the held poll after the 250ms debounce
    await h.eventually(async () => assert.ok(await ev(p, `typeof window.__releaseHold === 'function'`), 'held poll in flight'), { timeout: 9000, every: 50 });
    await push(p, 'pips-changed', { managed_id: 111 }, `[]`);
    await waitNoBox(p);
    await ev(p, `new Promise((r) => { window.__releaseHold(); setTimeout(r, 700); })`);   // held older response lands now
    assert.strictEqual(await boxTitle(p), null, `${L}: the older poll response did not resurrect the removed PiP`);

    // 4. FIX: an edit during page setup is not missed. Slow account read; edit lands mid-setup; catch-up wins.
    await ev(p, `window.streamPip.detach(); window.currentUser = { username: 'kim' }; window.__apiResolve = null;
        window.api = () => new Promise((res) => { window.__apiResolve = () => res({ pip: {} }); });`);
    await ev(p, `window.__attachDone = false;
        window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [window.__pip()] }).then(() => { window.__attachDone = true; });`);
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ title: 'MovedCam', defaults: { x: .1, y: .2, w: .3 }, muted: false })]`);
    await ev(p, `window.__apiResolve && window.__apiResolve()`);
    await h.eventually(async () => assert.strictEqual(await ev(p, `window.__attachDone`), true, 'attach settled'), { timeout: 9000, every: 50 });
    await waitBox(p, 'MovedCam');

    // 5. FIX: untouched viewer follows new defaults (place + sound); after placing it themselves, they keep theirs.
    await h.eventually(async () => {
        assert.strictEqual(await ev(p, `window.__geomNow().x`), 0.1, 'untouched box took the new default place');
    }, { timeout: 9000, every: 50 });
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: untouched box took the new sound default`);
    await ev(p, `window.__floatOpts.onChange({ x: .33, y: .33, w: .25, mode: 'dock', tuck: null, muted: false, at: Date.now() })`);
    const setsBefore = await ev(p, `window.__floatSets.length`);
    const pollsBefore = await ev(p, `window.__polls`);
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ title: 'MovedCam', defaults: { x: .9, y: .9, w: .25 }, muted: true })]`);
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls`) > pollsBefore, 'list applied (poll landed)'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 150))`);   // the fetch resolves and syncs just after the counter moves
    const newSets = await ev(p, `window.__floatSets.slice(${setsBefore})`);
    assert.ok(!newSets.some((s) => s.x !== undefined || s.y !== undefined || s.w !== undefined), `${L}: a placed box keeps its own place when defaults move again (new sets: ${JSON.stringify(newSets)})`);
    // Their own sound choice is theirs too: the muted default above reached the still-untouched sound
    // (muted true); the viewer turns sound on themselves, and the next muted default must not override it.
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), true, `${L}: untouched sound took the muted default`);
    await ev(p, `document.querySelector('[data-act="mute"]').click()`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: viewer turned the sound on themselves`);
    const pollsBefore2 = await ev(p, `window.__polls`);
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ title: 'MovedCam', defaults: { x: .9, y: .9, w: .25 }, muted: true })]`);
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls`) > pollsBefore2, 'list applied again (poll landed)'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 400))`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: viewer's sound choice survives a later muted default`);

    // 6. Source ends, returns as a NEW stream, rename without reconnect, removal, main restart keeps it.
    await push(p, 'stream-ended', { managed_id: 222, stream_id: 900 }, `[window.__pip({ live: false, stream_id: null })]`);
    await waitNoBox(p);
    await push(p, 'stream-live', { managed_id: 222, stream_id: 901 }, `[window.__pip({ stream_id: 901, title: 'Cam Two' })]`);
    await waitBox(p, 'Cam Two');
    const lastFlv = await ev(p, `window.__flvUrls[window.__flvUrls.length - 1]`);
    assert.match(lastFlv, /901\.flv/, `${L}: reconnected to the new stream id`);
    await push(p, 'pips-changed', { managed_id: 111 }, `[]`);
    await waitNoBox(p);
    await push(p, 'stream-live', { managed_id: 222, stream_id: 901 }, `[window.__pip({ stream_id: 901, title: 'Cam Two' })]`);
    await waitBox(p, 'Cam Two');
    await ev(p, `window.streamPip.attach({ id: 556, managed_stream_id: 111, pip_overlays: window.__pipsList })`);
    assert.ok(await boxTitle(p), `${L}: the PiP survives the main stream restarting`);
}

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pip-live-'));
    let browser = null;
    try {
        browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 800 });
            await gotoReady(p, url, { timeout: 20000 });
            await flow(p, width);
            assert.deepStrictEqual(p.state.errors.filter((e) => e.source === 'exception'), [], `${width}: no uncaught page exceptions`);
            await p.close();
            await context.dispose();
            console.log(`ok ${width}px`);
        }
        console.log('stream-pip-live-chrome: added appears, stale poll cannot resurrect, setup edit caught, untouched follows defaults / placed keeps theirs, restart+rename+remove+main-restart: passed at 1280 and 390');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
