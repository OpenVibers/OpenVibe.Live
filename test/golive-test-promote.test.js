'use strict';

/**
 * Go live now from the private test keeps the test's Mic and Camera choices (plan 71; the owner, 12-11: go from the test
 * into the official stream "and then it doesn't have to lag and reload the whole controls").
 *
 * Before: a mic turned off in the test was turned back on by the live studio within a second (its own switch started
 * "on"), and a camera turned off there read as "no picture" to the readiness check, so Go live now refused.
 * Now:
 *   - the test hands its choices to the studio (bcStudio.carry) and turns the tracks back on on this device only, so the
 *     readiness check sees the real camera;
 *   - going live applies the studio's switches to the opened camera (bcStudio.keep) after that check and before the
 *     stream exists on the server, so nothing goes out with them on;
 *   - the studio then holds them every second; a refusal forgets them, so the card is as it was.
 *
 *   node test/golive-test-promote.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const studioSrc = read('public/js/broadcast-studio.js');
const workspaceSrc = read('public/js/broadcast-workspace.js');
const bcSrc = read('public/js/broadcast.js');

/** The source of a top-level function declaration, braces matched. */
function extract(src, name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = src.indexOf('{', m.index);
    let depth = 0;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

const track = (kind) => ({ kind, enabled: true, readyState: 'live', label: '', getSettings: () => ({}), getCapabilities: () => ({}), applyConstraints: async () => {} });
const streamOf = (a, v) => ({ getAudioTracks: () => (a ? [a] : []), getVideoTracks: () => (v ? [v] : []), getTracks: () => [a, v].filter(Boolean) });
const classList = () => ({ _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } });
function fakeElement(tag) {
    const kids = [];
    return {
        tagName: String(tag).toUpperCase(), style: {}, dataset: {}, children: kids, className: '', textContent: '', classList: classList(),
        setAttribute() {}, getAttribute() { return null; }, addEventListener() {}, append(...n) { kids.push(...n); }, replaceChildren(...n) { kids.splice(0, kids.length, ...n); },
        querySelector() { return null; }, querySelectorAll() { return []; }, remove() {}, before() {}, focus() {},
    };
}

/** The phone studio, loaded against one live stream; `active()` says whether that stream is this browser's yet. */
function loadStudio(stream, active) {
    const ticks = [];
    const g = {
        window: { matchMedia: () => ({ matches: true, addEventListener() {} }), addEventListener() {}, innerHeight: 900 },
        document: {
            getElementById: () => null, createElement: fakeElement, createComment: () => fakeElement('#comment'),
            querySelector: () => null, addEventListener() {}, activeElement: null, body: { classList: classList(), append() {} },
        },
        setInterval: (fn) => { ticks.push(fn); return 1; },
        navigator: {}, location: { origin: 'https://openvibe.live' },
        broadcastState: { activeStreamId: 7, settings: { screenShare: false } },
        getActiveStreamState: () => (active() ? { localStream: stream, streamData: { title: 'Test' } } : null),
        toast: () => {}, _enumerateBroadcastVideoInputs: async () => [], _switchActiveCamera: async () => {}, syncBroadcastLiveButtonVisibility: () => {},
        _getCameraFacingHint: () => 'user',
    };
    // eslint-disable-next-line no-new-func
    new Function(...Object.keys(g), studioSrc)(...Object.values(g));
    return { api: g.window.bcStudio, tick: () => ticks.forEach((f) => f()) };
}

// 1. The studio takes the test's choices, applies them to a stream that is not the active one yet, and holds them.
{
    const mic = track('audio');
    const cam = track('video');
    const stream = streamOf(mic, cam);
    let live = false;
    const s = loadStudio(stream, () => live);
    assert.strictEqual(typeof s.api.carry, 'function', 'bcStudio.carry');
    assert.strictEqual(typeof s.api.keep, 'function', 'bcStudio.keep');
    s.api.carry({ micOff: true, camOff: false });
    s.api.keep(stream);
    assert.deepStrictEqual([mic.enabled, cam.enabled], [false, true], 'the mic is off before the stream exists; the camera stays on');
    live = true;
    s.tick();
    s.tick();
    assert.deepStrictEqual([mic.enabled, cam.enabled], [false, true], 'live, the studio keeps the mic off (it used to turn it back on)');
    assert.strictEqual(s.api._state.micOff, true, 'the studio shows Mic off');
    s.api.toggleMic();
    assert.strictEqual(mic.enabled, true, 'and its Mic button turns it on again');

    const other = streamOf(track('audio'), track('video'));
    s.api.carry(null);
    s.api.keep(other);
    assert.deepStrictEqual(other.getTracks().map((t) => t.enabled), [true, true], 'forgotten: an ordinary Go Live keeps both on');
}

// 2. Go live now: what the test turned off is carried, the tracks are on for the readiness check, a refusal forgets it.
async function goLiveNow({ micOff, camOff, starts, alreadyLive = false }) {
    const mic = track('audio');
    const cam = track('video');
    mic.enabled = !micOff;
    cam.enabled = !camOff;
    const carried = [];
    const seen = {};
    const streams = new Map(alreadyLive ? [[1, {}]] : []);
    const bodyClass = classList();
    const g = {
        window: { bcStudio: { carry: (c) => carried.push(c) } },
        document: { createElement: () => ({ getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:' }), createTextNode: (t) => t, body: { classList: bodyClass } },
        MutationObserver: class { observe() {} disconnect() {} },
        setTimeout: () => 0, clearTimeout: () => {}, clearInterval: () => {},
        broadcastState: { streams },
        _glPv: { stream: streamOf(mic, cam) },
        state: { ended: 0 },
    };
    g.goLiveFromWorkspace = async () => {
        seen.tracks = [mic.enabled, cam.enabled];
        seen.carried = carried.slice();
        if (starts) { streams.set(9, {}); bodyClass.add('bc-studio-on'); }
    };
    const pill = fakeElement('span');
    const button = fakeElement('button');
    button.querySelector = () => ({ textContent: '' });
    const ts = {
        timer: 1, poll: 2, video: { videoWidth: 0, videoHeight: 0, srcObject: {} },
        root: { classList: classList(), querySelector: (sel) => (sel === '.bcs-test-pill' ? pill : sel === '.bcs-test-go' ? button : null) },
    };
    const src = extract(workspaceSrc, '_glTestGoLive');
    // eslint-disable-next-line no-new-func
    const run = new Function(...Object.keys(g), '__ts', `let _glTS = __ts; function _glTestStudioEnd() { state.ended++; _glTS = null; } ${src}; return _glTestGoLive();`);
    await run(...Object.values(g), ts);
    return { carried, seen, ended: g.state.ended };
}

(async () => {
    const muted = await goLiveNow({ micOff: true, camOff: false, starts: true });
    assert.deepStrictEqual(muted.seen.carried, [{ micOff: true, camOff: false }], 'the test\'s Mic off reaches the studio before going live');
    assert.deepStrictEqual(muted.seen.tracks, [true, true], 'the tracks are on (on this device) for the readiness check');
    assert.strictEqual(muted.carried.length, 1, 'went live: the choice stays');

    const dark = await goLiveNow({ micOff: false, camOff: true, starts: true });
    assert.deepStrictEqual(dark.seen.carried, [{ micOff: false, camOff: true }], 'Camera off is carried too');
    assert.deepStrictEqual(dark.seen.tracks, [true, true], 'a camera turned off in the test no longer reads as "no picture"');

    const refused = await goLiveNow({ micOff: true, camOff: true, starts: false });
    assert.deepStrictEqual(refused.carried, [{ micOff: true, camOff: true }, null], 'nothing started: the choice is forgotten');
    assert.strictEqual(refused.ended, 1, 'and the test gives way to the card');

    const busy = await goLiveNow({ micOff: true, camOff: false, starts: true, alreadyLive: true });
    assert.deepStrictEqual(busy.carried, [], 'another stream from this browser is live: its switches are left alone');

    // 3. Going live applies the switches after the readiness check and before the stream exists on the server.
    const create = extract(bcSrc, 'createNewStream');
    const verdictAt = create.indexOf('_bcVerdictAccepted(verdict, accept)');
    const keepAt = create.indexOf('bcStudio.keep(pending.localStream)');
    const rowAt = create.indexOf("api('/streams', {");
    assert.ok(verdictAt > 0 && keepAt > verdictAt && rowAt > keepAt, 'readiness check, then the switches, then the stream');

    // The test still sends nothing anywhere.
    assert.ok(!/\bapi\(|fetch\(|XMLHttpRequest|sendBeacon|WebSocket/.test(extract(workspaceSrc, '_glTestGoLive')), 'nothing is sent from the test');

    console.log('golive-test-promote: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
