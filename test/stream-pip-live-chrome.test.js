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
 *   - FIX round 2: a go-live during the pending first listing is not ignored; saved local settings and a late
 *     account layout/sound survive polls; an owner mute edit does not silence Listen; Reset/Home use the
 *     current owner defaults and a rename reaches every accessible label.
 *   - merged with main's pop-out window (#1630, review C4 12-22): P pops a box out where the browser has no
 *     picture-in-picture, the live feed still renames and follows it while it is out without a session behind
 *     the window, closing resumes exactly one session on the new stream, and Home uses the current defaults.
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

async function flow(p, width, url) {
    const L = `${width}px`;
    // A fresh page per round-2 scenario: the account module caches its layout read for the visit, and the
    // stubs/counters are per-page state.
    const fresh = async () => { await gotoReady(p, url, { timeout: 20000 }); };   // Page.navigate to the same URL reloads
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
    // Their own sound choice is theirs too, exactly like their place (review FIX round 2): the onChange above
    // saved muted:false in their local settings, so the poll's muted:true default must not reach the video at
    // all. The viewer then taps mute themselves (muted true), and a later unmuted default must not override that.
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: saved local sound survives the muted default`);
    await ev(p, `document.querySelector('[data-act="mute"]').click()`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), true, `${L}: viewer muted it themselves`);
    const pollsBefore2 = await ev(p, `window.__polls`);
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ title: 'MovedCam', defaults: { x: .9, y: .9, w: .25 }, muted: false })]`);
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls`) > pollsBefore2, 'list applied again (poll landed)'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 400))`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), true, `${L}: viewer's sound choice survives a later unmuted default`);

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

    // 7. FIX round 2 (1): a newly configured source goes live while its first offline listing is still
    // pending (held poll in flight). The push must not be ignored: the box appears at once, not on the
    // 30-second poll.
    await fresh();
    await ev(p, `window.__pipsList = [window.__pip({ live: false, stream_id: null })]; window.__holdNext = true;`);
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [window.__pip({ live: false, stream_id: null })] })`);
    await h.eventually(async () => assert.ok(await ev(p, `typeof window.__releaseHold === 'function'`), 'first listing held in flight'), { timeout: 9000, every: 50 });
    await push(p, 'stream-live', { managed_id: 222, stream_id: 900 }, `[window.__pip()]`);
    await waitBox(p, 'Cam2');
    await ev(p, `window.__releaseHold && window.__releaseHold()`);   // the stale offline listing lands after; harmless

    // 8. FIX round 2 (2a): saved LOCAL sound/place are the viewer's, not the streamer's: the first poll's
    // defaults must not overwrite them (the legacy saved geom is what a returning viewer's box is drawn from).
    await fresh();
    await ev(p, `localStorage.setItem('ov-pip-geom-555-222', JSON.stringify({ x: .5, y: .5, w: .25, mode: 'dock', tuck: null, muted: false, at: 12345 }));
        window.__pipsList = [window.__pip({ muted: true })];`);
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [window.__pip({ muted: true })] })`);
    await waitBox(p, 'Cam2');
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls >= 1`), 'first poll landed'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 400))`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: first poll did not overwrite saved local sound`);
    assert.strictEqual(await ev(p, `window.__geomNow().x`), 0.5, `${L}: first poll did not overwrite saved local place`);

    // 9. FIX round 2 (2b): the account read lands AFTER the 900 ms setup race (slow layout). The saved account
    // place + sound must still reach the box, and the next poll must not wash them away.
    await fresh();
    await ev(p, `localStorage.clear(); window.currentUser = { username: 'kim' };
        window.api = () => new Promise((res) => setTimeout(() => res({ pip: { '111:222': { x: .21, y: .22, w: .3, mode: 'dock', tuck: null, muted: false, at: 999888 } } }), 1500));
        window.__pipsList = [window.__pip({ muted: true })];`);
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [window.__pip({ muted: true })] })`);
    await waitBox(p, 'Cam2');
    await h.eventually(async () => assert.strictEqual(await ev(p, `window.__geomNow().x`), 0.21, 'late account place applied'), { timeout: 12000, every: 50 });
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: late account sound reached the video`);
    const pollsBefore3 = await ev(p, `window.__polls`);
    await push(p, 'pips-changed', { managed_id: 111 });
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls`) > pollsBefore3, 'next poll landed'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 400))`);
    assert.strictEqual(await ev(p, `window.__geomNow().x`), 0.21, `${L}: account place survives the next poll`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: account sound survives the next poll`);

    // 10. FIX round 2 (3): an owner mute edit must not silence Listen (main stays muted, button stays pressed,
    // and this PiP keeps sounding).
    await fresh();
    await ev(p, `localStorage.clear(); window.__pipsList = [window.__pip({ muted: false })];`);
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [window.__pip({ muted: false })] })`);
    await waitBox(p, 'Cam2');
    await ev(p, `document.querySelector('[data-act="listen"]').click()`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: Listen unmutes this PiP`);
    assert.strictEqual(await ev(p, `document.getElementById('main').muted`), true, `${L}: Listen mutes the main stream`);
    const pollsBefore4 = await ev(p, `window.__polls`);
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ muted: true })]`);
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls`) > pollsBefore4, 'mute edit poll landed'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 400))`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: owner mute edit did not silence Listen`);
    assert.strictEqual(await ev(p, `document.getElementById('main').muted`), true, `${L}: main stays muted under Listen`);
    assert.strictEqual(await ev(p, `document.querySelector('[data-act="listen"]').getAttribute('aria-pressed')`), 'true', `${L}: Listen button stays pressed`);

    // 11. FIX round 2 (4): Reset/Home go to the streamer's CURRENT defaults (moved since attach), and a rename
    // reaches every accessible label (box, buttons), not just the title pill.
    await fresh();
    await ev(p, `localStorage.clear(); window.__pipsList = [window.__pip({ defaults: { x: .7, y: .7, w: .25 }, muted: true })];`);
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [window.__pip({ defaults: { x: .7, y: .7, w: .25 }, muted: true })] })`);
    await waitBox(p, 'Cam2');
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ defaults: { x: .15, y: .16, w: .3 }, muted: false })]`);
    await h.eventually(async () => assert.strictEqual(await ev(p, `window.__geomNow().x`), 0.15, 'untouched box followed the moved defaults'), { timeout: 9000, every: 50 });
    await ev(p, `window.__floatOpts.onChange({ x: .55, y: .55, w: .25, mode: 'dock', tuck: null, muted: true, at: Date.now() })`);
    await ev(p, `document.querySelector('[data-act="reset"]').click()`);
    assert.strictEqual(await ev(p, `window.__geomNow().x`), 0.15, `${L}: Reset uses the current owner place, not attach-time`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: Reset restores the current owner sound`);
    await ev(p, `window.__floatOpts.onChange({ x: .55, y: .55, w: .25, mode: 'dock', tuck: null, muted: true, at: Date.now() });
        document.querySelector('.ov-pip').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))`);
    assert.strictEqual(await ev(p, `window.__geomNow().x`), 0.15, `${L}: Home uses the current owner place`);
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ title: 'StudioCam', defaults: { x: .15, y: .16, w: .3 }, muted: false })]`);
    await waitBox(p, 'StudioCam');
    const labels = await ev(p, `(() => { const el = document.querySelector('.ov-pip');
        return { box: el.getAttribute('aria-label') || '', listen: el.querySelector('[data-act="listen"]').getAttribute('aria-label') || '',
                 mute: el.querySelector('[data-act="mute"]').title || '', tab: el.querySelector('[data-ov-float-tab]').getAttribute('aria-label') || '' }; })()`);
    for (const [k, v] of Object.entries(labels)) assert.ok(v.includes('StudioCam') && !v.includes('Cam2'), `${L}: renamed label reached ${k} (${JSON.stringify(v)})`);

    // 12. Merged with main's pop-out window (#1630; review C4, 12-22): both passive intents on one box. Where the
    // browser has no picture-in-picture, P pops the box into its own small player window; while it is out the
    // live feed still renames it and follows its source (offline, then back as a NEW stream) without starting a
    // session behind the window; closing the window resumes exactly one session, on the new stream, and Home
    // still places it at the streamer's CURRENT default.
    await fresh();
    await ev(p, `localStorage.clear();
        Object.defineProperty(document, 'pictureInPictureEnabled', { value: false, configurable: true });
        window.__opens = [];
        window.open = (url) => { const w = { url, closed: false, focus() {}, close() { this.closed = true; } }; window.__opens.push(w); return w; };
        window.__pipsList = [window.__pip()];`);
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [window.__pip()] })`);
    await waitBox(p, 'Cam2');
    await ev(p, `(() => { const el = document.querySelector('.ov-pip'); el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true, cancelable: true })); })()`);
    assert.strictEqual(await ev(p, `window.__opens.length`), 1, `${L}: P opened the small player window`);
    assert.match(await ev(p, `window.__opens[0].url`), /^\/embed\/alex\?stream=900&source=222/, `${L}: the window plays this PiP's stream`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip').classList.contains('is-popped')`), true, `${L}: the box stepped aside`);
    const flvPopped = await ev(p, `window.__flvUrls.length`);
    const moved = `{ x: .12, y: .14, w: .3 }`;
    await push(p, 'pips-changed', { managed_id: 111 }, `[window.__pip({ title: 'DeskCam', defaults: ${moved} })]`);
    await waitBox(p, 'DeskCam');
    const pollsOff = await ev(p, `window.__polls`);
    await push(p, 'stream-ended', { managed_id: 222, stream_id: 900 }, `[window.__pip({ title: 'DeskCam', defaults: ${moved}, live: false, stream_id: null })]`);
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls`) > pollsOff, 'the ended source was re-read'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 150))`);   // the fetch resolves and syncs just after the counter moves
    assert.ok(await boxTitle(p), `${L}: a popped box whose source is briefly offline stays (its window follows the slot)`);
    assert.strictEqual(await ev(p, `window.__opens[0].closed`), false, `${L}: and its window stays open`);
    const pollsBack = await ev(p, `window.__polls`);
    await push(p, 'stream-live', { managed_id: 222, stream_id: 901 }, `[window.__pip({ title: 'DeskCam', defaults: ${moved}, stream_id: 901 })]`);
    await h.eventually(async () => assert.ok(await ev(p, `window.__polls`) > pollsBack, 'the new stream was re-read'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 150))`);
    assert.strictEqual(await ev(p, `window.__flvUrls.length`), flvPopped, `${L}: no session starts behind the open window`);
    await ev(p, `window.__opens[0].closed = true`);
    await h.eventually(async () => assert.strictEqual(await ev(p, `document.querySelector('.ov-pip').classList.contains('is-popped')`), false, 'box back'), { timeout: 9000, every: 50 });
    assert.deepStrictEqual(await ev(p, `window.__flvUrls.slice(${flvPopped})`).then((u) => u.map((x) => /(\d+)\.flv/.exec(x)[1])), ['901'], `${L}: closing the window resumes exactly one session, on the new stream`);
    await ev(p, `window.__floatOpts.onChange({ x: .55, y: .55, w: .25, mode: 'dock', tuck: null, muted: true, at: Date.now() });
        document.querySelector('.ov-pip').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))`);
    assert.strictEqual(await ev(p, `window.__geomNow().x`), 0.12, `${L}: Home still uses the streamer's current place after a pop-out`);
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
            await flow(p, width, url);
            assert.deepStrictEqual(p.state.errors.filter((e) => e.source === 'exception'), [], `${width}: no uncaught page exceptions`);
            await p.close();
            await context.dispose();
            console.log(`ok ${width}px`);
        }
        console.log('stream-pip-live-chrome: added appears, stale poll cannot resurrect, setup edit caught, untouched follows defaults / placed keeps theirs, restart+rename+remove+main-restart, pending-first-listing push, saved-local + late-account layers, Listen survives owner mute, Reset/Home current defaults + rename labels, pop-out window follows the feed: passed at 1280 and 390');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
