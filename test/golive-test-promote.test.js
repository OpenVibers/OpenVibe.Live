'use strict';

/**
 * Go live now from the private test keeps the test's Mic and Camera choices (plan 71; the owner, 12-11: go from the test
 * into the official stream "and then it doesn't have to lag and reload the whole controls").
 *
 * Before: a mic turned off in the test was turned back on by the live studio within a second (its own switch started
 * "on"), and a camera turned off there read as "no picture" to the readiness check, so Go live now refused.
 * Now:
 *   - the test keeps its own choices, held on whichever camera is open (Flip or Settings reopen it);
 *   - Go live now hands them to the studio (bcStudio.carry) for the test's slot and turns the tracks back on on this
 *     device only, so the readiness check sees the real camera;
 *   - going live in that slot makes them the new stream's own switches (bcStudio.keep, on its state) after that check
 *     and before the stream exists on the server, so nothing goes out with them on; a refusal keeps them for Try
 *     again, and the stream that starts uses them up;
 *   - another stream live from this browser keeps its own switches, and a replaced camera or microphone is handed on
 *     as the switch says (broadcast.js _bcHoldSwitches); with manual gain, Mute is on the track that goes out and the
 *     microphone behind it stays on, so Unmute is heard.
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

const track = (kind) => ({ kind, enabled: true, stop() { this.readyState = 'ended'; }, readyState: 'live', label: '', getSettings: () => ({}), getCapabilities: () => ({}), applyConstraints: async () => {} });
function streamOf(a, v) {
    const list = [a, v].filter(Boolean);
    return {
        getAudioTracks: () => list.filter((t) => t.kind === 'audio'), getVideoTracks: () => list.filter((t) => t.kind === 'video'), getTracks: () => list.slice(),
        addTrack: (t) => list.push(t), removeTrack: (t) => { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); },
    };
}
const classList = () => ({ _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } });
function fakeElement(tag) {
    const kids = [];
    return {
        tagName: String(tag).toUpperCase(), style: {}, dataset: {}, children: kids, className: '', textContent: '', classList: classList(),
        attrs: {}, listeners: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] ?? null; },
        addEventListener(type, fn) { this.listeners[type] = fn; }, append(...n) { kids.push(...n); }, replaceChildren(...n) { kids.splice(0, kids.length, ...n); },
        querySelector() { return null; }, querySelectorAll() { return []; }, remove() {}, before() {}, focus() {}, play: async () => {},
    };
}

/** The phone studio, loaded against whichever stream state `active()` gives (null: none of this browser's yet). */
function loadStudio(active) {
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
        getActiveStreamState: () => active(),
        toast: () => {}, _enumerateBroadcastVideoInputs: async () => [], _switchActiveCamera: async () => {}, syncBroadcastLiveButtonVisibility: () => {},
        _getCameraFacingHint: () => 'user',
    };
    // eslint-disable-next-line no-new-func
    new Function(...Object.keys(g), studioSrc)(...Object.values(g));
    return { api: g.window.bcStudio, tick: () => ticks.forEach((f) => f()) };
}
const stateOf = (stream) => ({ localStream: stream, streamData: { title: 'Test' } });
const enabled = (stream) => stream.getTracks().map((t) => t.enabled);

// 1. The studio takes the test's choices for its slot, applies them to the stream that goes live, holds them there.
{
    const ss = stateOf(streamOf(track('audio'), track('video')));
    let active = null;
    const s = loadStudio(() => active);
    assert.strictEqual(typeof s.api.carry, 'function', 'bcStudio.carry');
    assert.strictEqual(typeof s.api.keep, 'function', 'bcStudio.keep');
    s.api.carry({ micOff: true, camOff: false, slot: 5 });
    assert.strictEqual(s.api.keep(ss, '5'), true, 'going live in the test\'s slot takes its choices');
    assert.deepStrictEqual(enabled(ss.localStream), [false, true], 'the mic is off before the stream exists; the camera stays on');
    assert.deepStrictEqual([ss._micOff, ss._camOff], [true, false], 'they are that stream\'s own switches');
    active = ss;
    s.tick();
    s.tick();
    assert.deepStrictEqual(enabled(ss.localStream), [false, true], 'live, the studio keeps the mic off (it used to turn it back on)');
    assert.strictEqual(s.api._state.micOff, true, 'the studio shows Mic off');
    s.api.toggleMic();
    assert.deepStrictEqual([ss.localStream.getAudioTracks()[0].enabled, ss._micOff], [true, false], 'and its Mic button turns it on again');
}

// 1b. Retry: a refusal (or a failed start) keeps the choices; the next go-live in the slot takes them; the started one
//     uses them up, so a later ordinary Go Live keeps both on.
{
    const s = loadStudio(() => null);
    s.api.carry({ micOff: true, camOff: true, slot: 5 });
    const refused = stateOf(streamOf(track('audio'), track('video')));
    assert.strictEqual(s.api.keep(refused, 5), true);
    const retry = stateOf(streamOf(track('audio'), track('video')));
    assert.strictEqual(s.api.keep(retry, 5), true, 'Try again after a refusal still takes the test\'s choices');
    assert.deepStrictEqual(enabled(retry.localStream), [false, false], 'and goes out with both off');
    s.api.carry(null);   // createNewStream, once the stream exists
    const later = stateOf(streamOf(track('audio'), track('video')));
    assert.strictEqual(s.api.keep(later, 5), false, 'used up: an ordinary Go Live later');
    assert.deepStrictEqual(enabled(later.localStream), [true, true], 'keeps both on');
    assert.ok(!later._micOff && !later._camOff);
}

// 2. Scoped to their own broadcast: another live stream keeps its switches, another slot does not take them, and each
//    stream keeps its own Mic and Camera.
{
    const a = stateOf(streamOf(track('audio'), track('video')));
    let active = a;
    const s = loadStudio(() => active);
    s.tick();
    s.api.carry({ micOff: true, camOff: true, slot: 5 });
    s.tick();
    assert.deepStrictEqual(enabled(a.localStream), [true, true], 'the stream already live is not muted by the test\'s choices');
    assert.strictEqual(s.api._state.micOff, false, 'and its studio still shows Mic on');

    const elsewhere = stateOf(streamOf(track('audio'), track('video')));
    assert.strictEqual(s.api.keep(elsewhere, 6), false, 'a go-live in another slot does not take them');
    assert.deepStrictEqual(enabled(elsewhere.localStream), [true, true]);

    const b = stateOf(streamOf(track('audio'), track('video')));
    assert.strictEqual(s.api.keep(b, 5), true);
    s.api.carry(null);
    active = b;
    s.tick();
    assert.deepStrictEqual(enabled(b.localStream), [false, false], 'the new stream goes out as the test left it');
    assert.deepStrictEqual(enabled(a.localStream), [true, true], 'the other stream is untouched');
    s.api.toggleMic();
    assert.deepStrictEqual(enabled(b.localStream), [true, false], 'Unmute on the new stream');
    active = a;
    s.tick();
    assert.deepStrictEqual([s.api._state.micOff, s.api._state.camOff], [false, false], 'back on the first stream: its own switches');
    s.api.toggleCamera();
    assert.deepStrictEqual(enabled(a.localStream), [true, false]);
    active = b;
    s.tick();
    assert.deepStrictEqual(enabled(b.localStream), [true, false], 'turning the first stream\'s camera off left the second\'s as it was');
    assert.deepStrictEqual([a._camOff, b._camOff], [true, true]);
}

const wsFns = ['_glTestHold', '_glTestStudio', '_glTestGoLive', '_glPreviewStart'].map((n) => extract(workspaceSrc, n)).join('\n');

/** The private test and the card's preview camera, loaded together against fakes. */
function loadTest({ alreadyLive = false, starts = true } = {}) {
    const opened = [];
    const carried = [];
    const seen = {};
    const streams = new Map(alreadyLive ? [[1, {}]] : []);
    const bodyClass = classList();
    const body = { classList: bodyClass, append() {} };
    const el = (tag) => {
        if (tag === 'canvas') return { getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:' };
        const n = fakeElement(tag);
        n.querySelector = (sel) => {
            const walk = (x) => {
                for (const k of x.children || []) {
                    if (k && typeof k === 'object') {
                        if (sel === `.${String(k.attrs && k.attrs.class).split(' ').pop()}` || (k.attrs && sel === `[data-act="${k.attrs['data-act']}"]`)) return k;
                        const f = walk(k); if (f) return f;
                    }
                }
                return null;
            };
            if (sel === 'span') return (n.children || []).find((k) => k && k.tagName === 'SPAN') || { textContent: '' };
            return walk(n);
        };
        return n;
    };
    const state = { ended: 0, intervals: 0 };
    const g = {
        window: { bcStudio: { carry: (c) => carried.push(c) }, _glMediaWarm: true },
        document: { createElement: el, createTextNode: (t) => t, body, getElementById: () => null },
        MutationObserver: class { observe() {} disconnect() {} },
        setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => ++state.intervals, clearInterval: () => {},
        localStorage: { getItem: () => null },
        broadcastState: { streams },
        _glPv: { stream: null },
        _glT: {},
        _wsState: { selectedId: 5 },
        _GL_TEST_SECONDS: 30,
        OVCapture: { open: async () => { const st = streamOf(track('audio'), track('video')); opened.push(st); return st; } },
        _glPreviewStop: () => { g._glPv.stream = null; },
        _glCaptureSetup: () => {}, _glChosenFacing: () => null, _glPreviewWant: () => 'camera|default|default|720',
        _glPvMeter: () => {}, _glPvGuard: () => {}, _glPvLight: () => {}, _glPreviewSync: () => {},
        _glTestLabel: () => {}, _glPreviewControl: () => {}, _glCloseDeviceSheet: () => {},
        toast: () => {}, state,
    };
    g.goLiveFromWorkspace = async () => {
        const s = g._glPv.stream;
        seen.tracks = s ? enabled(s) : null;
        seen.carried = carried.slice();
        if (starts) { streams.set(9, {}); bodyClass.add('bc-studio-on'); }
    };
    // eslint-disable-next-line no-new-func
    const api = new Function(...Object.keys(g), `let _glTS = null;
        function _glTestStudioEnd() { state.ended++; if (_glTS) _glTS.root.remove(); _glTS = null; }
        ${wsFns}
        return { open: _glTestStudio, goLive: _glTestGoLive, reopen: () => _glPreviewStart('camera|default|default|720'), ts: () => _glTS };`)(...Object.values(g));
    const press = (act) => {
        const b = api.ts().root.querySelector(`[data-act="${act}"]`);
        assert.ok(b, `the test's ${act} button`);
        b.listeners.click({ currentTarget: b });
        return b;
    };
    return { api, g, opened, carried, seen, state, press };
}

// 3. Device replacement: Flip or Settings reopen the test's camera; its Mic and Camera choices hold on the new one.
(async () => {
    {
        const t = loadTest();
        await t.api.reopen();
        t.api.open();
        const mic = t.press('mic');
        assert.ok(mic.classList.contains('is-off'), 'the Mic button shows off');
        assert.deepStrictEqual(enabled(t.g._glPv.stream), [false, true], 'the mic is off in the test');
        await t.api.reopen();   // Flip: a new camera and microphone
        assert.strictEqual(t.opened.length, 2);
        assert.deepStrictEqual(enabled(t.g._glPv.stream), [false, true], 'the reopened microphone is off too (it came back on)');
        t.press('cam');
        await t.api.reopen();
        assert.deepStrictEqual(enabled(t.g._glPv.stream), [false, false], 'and so is a reopened camera turned off');
        await t.api.goLive();
        assert.deepStrictEqual(t.seen.carried, [null, { micOff: true, camOff: true, slot: 5 }], 'Go live now hands over what the test chose, after the reopen');
    }

    // 1 and 2 through Go live now: carried for the slot, tracks on for the readiness check, kept on a refusal, and
    // carried also when another stream from this browser is live.
    const goLiveNow = async ({ micOff, camOff, starts, alreadyLive = false }) => {
        const t = loadTest({ starts, alreadyLive });
        await t.api.reopen();
        t.api.open();
        if (micOff) t.press('mic');
        if (camOff) t.press('cam');
        await t.api.goLive();
        return { carried: t.carried.slice(1), seen: { ...t.seen, carried: t.seen.carried.slice(1) }, ended: t.state.ended };
    };
    const muted = await goLiveNow({ micOff: true, camOff: false, starts: true });
    assert.deepStrictEqual(muted.seen.carried, [{ micOff: true, camOff: false, slot: 5 }], 'the test\'s Mic off reaches the studio before going live');
    assert.deepStrictEqual(muted.seen.tracks, [true, true], 'the tracks are on (on this device) for the readiness check');
    assert.strictEqual(muted.carried.length, 1, 'went live: the stream itself uses the choice up (createNewStream)');

    const dark = await goLiveNow({ micOff: false, camOff: true, starts: true });
    assert.deepStrictEqual(dark.seen.carried, [{ micOff: false, camOff: true, slot: 5 }], 'Camera off is carried too');
    assert.deepStrictEqual(dark.seen.tracks, [true, true], 'a camera turned off in the test no longer reads as "no picture"');

    const refused = await goLiveNow({ micOff: true, camOff: true, starts: false });
    assert.deepStrictEqual(refused.carried, [{ micOff: true, camOff: true, slot: 5 }], 'nothing started: the choice stays for Try again');
    assert.strictEqual(refused.ended, 1, 'and the test gives way to the card');

    const busy = await goLiveNow({ micOff: true, camOff: false, starts: true, alreadyLive: true });
    assert.deepStrictEqual(busy.carried, [{ micOff: true, camOff: false, slot: 5 }], 'another stream is live: the new one still goes out with the test\'s Mic off');
    assert.strictEqual(busy.ended, 1, 'and the test gives way to the studio');
    const busyRefused = await goLiveNow({ micOff: true, camOff: false, starts: false, alreadyLive: true });
    assert.strictEqual(busyRefused.ended, 1, 'a refusal beside a live stream is a refusal too (back to the card at once)');

    // Going live takes the choices after the readiness check and before the stream exists on the server, in the slot
    // it is made in, and uses them up once the stream exists.
    const create = extract(bcSrc, 'createNewStream');
    const verdictAt = create.indexOf('_bcVerdictAccepted(verdict, accept)');
    const keepAt = create.indexOf("bcStudio.keep(pending, document.getElementById('bc-managed-stream')?.value || null)");
    const rowAt = create.indexOf("api('/streams', {");
    const setAt = create.indexOf('broadcastState.streams.set(streamData.id, ss)');
    const usedAt = create.indexOf('if (carried) bcStudio.carry(null)');
    assert.ok(verdictAt > 0 && keepAt > verdictAt && rowAt > keepAt, 'readiness check, then the switches, then the stream');
    assert.ok(setAt > rowAt && usedAt > setAt, 'the stream that exists uses the choices up; a failure before keeps them');

    // The test still sends nothing anywhere.
    assert.ok(!/\bapi\(|fetch\(|XMLHttpRequest|sendBeacon|WebSocket/.test(extract(workspaceSrc, '_glTestGoLive')), 'nothing is sent from the test');
    assert.ok(!/\bapi\(|fetch\(|XMLHttpRequest|sendBeacon|WebSocket/.test(extract(workspaceSrc, '_glTestHold')), 'nothing is sent from the test');

    // 3b. Live, a replaced camera or microphone is handed on as the stream's switch says, never on for a moment.
    {
        const oldCam = track('video');
        const mic = track('audio');
        const ss = { localStream: streamOf(mic, oldCam), _micOff: true, _camOff: true, _bcSwitchKeyframeBlip: true };
        mic.enabled = false; oldCam.enabled = false;
        ss.localStream.removeTrack(oldCam);
        const newCam = track('video');   // a flip: the new camera opens enabled
        ss.localStream.addTrack(newCam);
        const handed = [];
        const timers = [];
        const producer = (kind) => ({ replaceTrack: async ({ track: t }) => handed.push([kind, t.enabled]) });
        const g = {
            getStreamState: () => ss,
            _sfuProduceStates: new Map([[7, { active: true, videoProducer: producer('video'), audioProducer: producer('audio'), transport: {} }]]),
            sendBroadcastSignal: () => {}, setTimeout: (fn) => timers.push(fn), console: { log() {}, warn() {} },
        };
        // eslint-disable-next-line no-new-func
        const sync = new Function(...Object.keys(g), `${extract(bcSrc, '_bcHoldSwitches')}\n${extract(bcSrc, '_syncSfuProducerTracks')}\nreturn _syncSfuProducerTracks;`)(...Object.values(g));
        await sync(7);
        assert.deepStrictEqual(handed, [['video', false], ['audio', false]], 'the flipped camera goes to viewers off, as the switch says');
        timers.forEach((f) => f());
        assert.strictEqual(newCam.enabled, false, 'the keyframe blip does not turn a camera that is off back on');
        ss._camOff = false; ss._micOff = false;
        newCam.enabled = true;
        ss._bcSwitchKeyframeBlip = true;
        timers.length = 0;
        await sync(7);
        timers.forEach((f) => f());
        assert.strictEqual(newCam.enabled, true, 'a camera that is on comes back from the blip');

        const rs = extract(bcSrc, 'syncRobotStreamerTracks');
        assert.ok(rs.indexOf('_bcHoldSwitches(ss)') > 0 && rs.indexOf('_bcHoldSwitches(ss)') < rs.indexOf('getVideoTracks()'), 'RobotStreamer gets replaced tracks as the switches say');
        const sw = extract(bcSrc, '_switchActiveAudio');
        assert.ok(sw.indexOf('applyManualGain(streamId)') > 0 && sw.indexOf('applyManualGain(streamId)') < sw.indexOf('_replaceAllViewerTracks(streamId)'),
            'a switched microphone is handed on through its gain, so Mute (on the gain\'s output) is what viewers get');
    }

    // 4. Manual gain: Mic off goes on the track that is sent, the microphone behind it stays on, and Unmute is heard.
    {
        const raw = track('audio');
        const cam = track('video');
        const ss = stateOf(streamOf(raw, cam));
        const s = loadStudio(() => ss);
        s.api.carry({ micOff: true, slot: 5 });
        s.api.keep(ss, 5);
        assert.strictEqual(raw.enabled, false, 'the test\'s Mic off, before the stream exists');
        const outputs = [];
        class AudioContext {
            createMediaStreamSource(st) { return { from: st.getAudioTracks()[0], connect() {} }; }
            createGain() { return { gain: { value: 1 }, connect() {} }; }
            createMediaStreamDestination() { const out = track('audio'); outputs.push(out); return { stream: streamOf(out, null) }; }
        }
        class MediaStream { constructor(list) { return streamOf(list.find((t) => t.kind === 'audio'), list.find((t) => t.kind === 'video')); } }
        const g = { getStreamState: () => ss, broadcastState: { settings: { manualGainEnabled: true, manualGain: 150 } }, AudioContext, MediaStream, console };
        // eslint-disable-next-line no-new-func
        new Function(...Object.keys(g), `${extract(bcSrc, 'applyManualGain')}\napplyManualGain(7);`)(...Object.values(g));
        const out = outputs[0];
        assert.ok(out && ss.localStream.getAudioTracks()[0] === out, 'the gain\'s output is what goes out');
        assert.strictEqual(out.enabled, false, 'Mic off holds on it');
        assert.strictEqual(raw.enabled, true, 'the microphone behind the gain is on (its source)');
        s.tick();
        assert.strictEqual(out.enabled, false, 'live, still off');
        s.api.toggleMic();
        assert.deepStrictEqual([out.enabled, raw.enabled], [true, true], 'Unmute: the output and its source are both on, so viewers hear it');
        s.api.toggleMic();
        assert.deepStrictEqual([out.enabled, raw.enabled], [false, true], 'Mute again: silence goes out');
    }

    console.log('golive-test-promote: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
