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
 *     microphone behind it stays on, so Unmute is heard;
 *   - the press keeps its slot and its choice through the waits (a save, the camera): read once (bcStudio.pick), the
 *     stream made in that slot; a slot chosen during the save stops the press. A failure after the stream's row was
 *     made (rolled back) keeps the choice for Try again; only a full start retires it (bcStudio.retire);
 *   - a recovered camera and microphone (with or without manual gain), a switched camera and every recording or
 *     sending start follow the stream's own switches, on the stream they belong to.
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
    // Past the parameters first (a default `opts = {}` is not the body).
    let i = m.index + m[0].length;
    for (let p = 1; p > 0; i++) { if (src[i] === '(') p++; else if (src[i] === ')') p--; }
    i = src.indexOf('{', i);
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
    assert.strictEqual(typeof s.api.pick, 'function', 'bcStudio.pick');
    assert.strictEqual(typeof s.api.retire, 'function', 'bcStudio.retire');
    s.api.carry({ micOff: true, camOff: false, slot: 5 });
    assert.strictEqual(s.api.keep(ss, s.api.pick('5')), true, 'going live in the test\'s slot takes its choices');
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
    const held = s.api.carry({ micOff: true, camOff: true, slot: 5 });
    const refused = stateOf(streamOf(track('audio'), track('video')));
    assert.strictEqual(s.api.keep(refused, s.api.pick(5)), true);
    const retry = stateOf(streamOf(track('audio'), track('video')));
    assert.strictEqual(s.api.keep(retry, s.api.pick(5)), true, 'Try again after a refusal still takes the test\'s choices');
    assert.deepStrictEqual(enabled(retry.localStream), [false, false], 'and goes out with both off');
    s.api.retire(held);   // createNewStream, once the stream has fully started
    const later = stateOf(streamOf(track('audio'), track('video')));
    assert.strictEqual(s.api.keep(later, s.api.pick(5)), false, 'used up: an ordinary Go Live later');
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
    assert.strictEqual(s.api.pick(6), null, 'a go-live in another slot finds none');
    assert.strictEqual(s.api.keep(elsewhere, s.api.pick(6)), false, 'and does not take them');
    assert.deepStrictEqual(enabled(elsewhere.localStream), [true, true]);

    const b = stateOf(streamOf(track('audio'), track('video')));
    const forB = s.api.pick(5);
    assert.strictEqual(s.api.keep(b, forB), true);
    s.api.retire(forB);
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

// _glTestCarry is the test's hand-over, shared by Go live now and any other go-live while a test is open; taken when it
// is there, so the checks below fail on what goes out rather than on a missing name.
const hasFn = (src, n) => new RegExp(`function ${n}\\(`).test(src);
const wsFns = ['_glTestHold', '_glTestCarry', '_glTestStudio', '_glTestNoCamera', '_glTestGoLive', '_glPreviewStart'].filter((n) => !['_glTestCarry', '_glTestNoCamera'].includes(n) || hasFn(workspaceSrc, n)).map((n) => extract(workspaceSrc, n)).join('\n');

/** The private test and the card's preview camera, loaded together against fakes. */
function loadTest({ alreadyLive = false, starts = true, during = null } = {}) {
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
        if (during) await during();   // what happens while going live waits (a save, the camera)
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

    // While Go live now waits, the choices are already carried: the dimmed rail still takes a key or a screen reader's
    // press, which showed Mic off while the stream went out with the mic on; and a camera that finished opening then
    // (a Flip just before the press) was turned off again, so the readiness check read it as "no picture".
    {
        let t = null;
        let mic = null;
        t = loadTest({ during: async () => { mic = t.press('mic'); } });
        await t.api.reopen();
        t.api.open();
        await t.api.goLive();
        assert.deepStrictEqual(t.carried.slice(1), [{ micOff: false, camOff: false, slot: 5 }], 'Go live now carried the mic on');
        assert.ok(!mic.classList.contains('is-off'), 'a Mic press while going live does not show Mic off over a stream that goes out with it on');
        assert.deepStrictEqual(t.seen.tracks, [true, true], 'and does not turn the camera\'s microphone off behind the carried choice');
    }
    {
        let t = null;
        t = loadTest({ during: async () => { await t.api.reopen(); } });
        await t.api.reopen();
        t.api.open();
        t.press('cam');
        await t.api.goLive();
        assert.strictEqual(t.opened.length, 2, 'a camera opened while going live waited');
        assert.deepStrictEqual(t.carried.slice(1), [{ micOff: false, camOff: true, slot: 5 }], 'Camera off is carried');
        assert.deepStrictEqual(t.seen.tracks, [true, true], 'the camera opened meanwhile stays on for the readiness check (going live turns it off)');
    }

    // Going live takes the choices after the readiness check and before the stream exists on the server, in the slot
    // it is made in, and uses them up once the stream exists.
    const create = extract(bcSrc, 'createNewStream');
    const verdictAt = create.indexOf('_bcVerdictAccepted(verdict, accept)');
    const keepAt = create.indexOf('bcStudio.keep(pending, choice)');
    const rowAt = create.indexOf("api('/streams', {");
    assert.ok(verdictAt > 0 && keepAt > verdictAt && rowAt > keepAt, 'readiness check, then the switches, then the stream');
    assert.ok(!/bcStudio\.carry\(null\)/.test(create), 'going live never forgets the choices outright; only a full start retires them (below)');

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
        s.api.keep(ss, s.api.pick(5));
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

    /**
     * Runs top-level functions of `src` against `globals`; any other name they use is a no-op function (the page's
     * many helpers that do not matter here). Names Node itself has (Promise, Map, JSON …) stay Node's own.
     */
    const runIn = (src, names, globals) => {
        const noop = () => undefined;
        const scope = new Proxy(globals, {
            has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)),
            get: (t, k) => (k === Symbol.unscopables ? undefined : (k in t ? t[k] : noop)),
            set: (t, k, v) => { t[k] = v; return true; },
        });
        // eslint-disable-next-line no-new-func
        return new Function('__scope', `with (__scope) { ${names.map((n) => extract(src, n)).join('\n')}\nreturn { ${names.join(', ')} }; }`)(scope);
    };

    /** createNewStream for a browser camera, the real studio behind bcStudio; `during` runs while the camera opens. */
    const goLiveRig = (studio) => {
        const posts = [];
        const pendings = [];
        const slotEl = { value: '5' };
        const rig = { posts, pendings, slotEl, during: null, tabsFail: 0, toasts: [] };
        const bc = { pick: (x) => studio.api.pick(x), keep: (a, b) => studio.api.keep(a, b), retire: (c) => studio.api.retire(c), carry: (c) => studio.api.carry(c), celebrate: () => true };
        const els = { 'bc-title': { value: 'Live' }, 'bc-description': { value: '' }, 'bc-managed-stream': slotEl };
        let nextId = 100;
        rig.g = {
            window: { bcStudio: bc, location: { href: 'https://openvibe.live/broadcast' } }, bcStudio: bc, _bcPressedFor: new Set(),
            document: { getElementById: (id) => els[id] || null },
            localStorage: { setItem() {}, getItem: () => null }, navigator: { userAgent: 'test' },
            fetch: () => Promise.resolve(), setTimeout: () => 0, console: { log() {}, warn() {}, error() {} },
            broadcastState: { selectedMethod: 'webrtc', selectedWebRTCSub: 'browser', selectedBrowserSource: 'camera', settings: {}, streams: new Map() },
            createStreamState: () => ({}),
            captureMediaInto: async (ss) => { ss.localStream = streamOf(track('audio'), track('video')); pendings.push(ss); if (rig.during) rig.during(); },
            _bcMediaVerdict: async () => ({ ok: true }), _bcVerdictAccepted: () => true, _goLiveCaptureMode: () => 'camera',
            api: async (url, opts) => {
                if (opts && opts.method === 'POST') { posts.push(opts.body); return { stream: { id: nextId++, managed_stream_id: opts.body.managed_stream_id } }; }
                return {};
            },
            buildBroadcastTabs: async () => { if (rig.tabsFail > 0) { rig.tabsFail--; throw new Error('tabs failed'); } },
            toast: (m) => rig.toasts.push(m),
        };
        rig.create = runIn(bcSrc, ['createNewStream'], rig.g).createNewStream;
        return rig;
    };

    // 5. A stable originating slot: the choice and the stream stay on the slot the press was for, through the waits.
    {
        const studio = loadStudio(() => null);
        studio.api.carry({ micOff: true, camOff: true, slot: 5 });
        const rig = goLiveRig(studio);
        rig.during = () => { rig.slotEl.value = '6'; };   // another slot chosen while the camera opens
        await rig.create();
        assert.deepStrictEqual(enabled(rig.pendings[0].localStream), [false, false], 'a slot chosen while the camera opened does not lose the test\'s Mic and Camera off');
        assert.strictEqual(rig.posts[0].managed_stream_id, 5, 'and the stream is made in the slot the press was for');

        // A new test opened, or nothing carried any more, while the camera opens: the press keeps what it was given.
        const studio2 = loadStudio(() => null);
        studio2.api.carry({ micOff: true, camOff: false, slot: 5 });
        const rig2 = goLiveRig(studio2);
        rig2.during = () => studio2.api.carry(null);
        await rig2.create();
        assert.deepStrictEqual(enabled(rig2.pendings[0].localStream), [false, true], 'the choice read at the press is the one that goes out');

        // Same and different slot, inert: an ordinary Go Live in another slot goes out as it was.
        const studio3 = loadStudio(() => null);
        studio3.api.carry({ micOff: true, camOff: true, slot: 5 });
        const rig3 = goLiveRig(studio3);
        rig3.slotEl.value = '6';
        await rig3.create();
        assert.deepStrictEqual(enabled(rig3.pendings[0].localStream), [true, true], 'another slot does not take the test\'s choices');
        assert.ok(studio3.api.pick(5), 'and they stay for the test\'s own slot');

        // The workspace's press: a slot chosen while the title saved stops this press (its settings, its camera and the
        // test's choices belong to the slot it left).
        const runWs = async (switchDuringSave) => {
            const calls = [];
            const ws = { selectedId: 5, selectedMs: { id: 5, streaming_method: 'browser', browser_mode: 'camera' }, profile: {} };
            const toasts = [];
            const g = {
                _wsState: ws, window: { _glCameraAllowed: true }, document: { getElementById: () => null }, setTimeout: () => 0,
                _glPv: { stream: null }, broadcastState: { settings: {} }, toast: (m) => toasts.push(m),
                _wsFlushSave: async () => { if (switchDuringSave) { ws.selectedId = 6; ws.selectedMs = { id: 6, streaming_method: 'browser', browser_mode: 'camera' }; } },
                createNewStream: async (accept) => { calls.push(accept); },
            };
            await runIn(workspaceSrc, ['startGoLiveFromWorkspace'], g).startGoLiveFromWorkspace();
            return { calls, toasts };
        };
        assert.strictEqual((await runWs(false)).calls.length, 1, 'an ordinary press goes live');
        const moved = await runWs(true);
        assert.strictEqual(moved.calls.length, 0, 'a slot chosen during the save: nothing goes live from the slot it left');
        assert.ok(moved.toasts.some((m) => /Go live again/.test(m)), 'and the person is told to press again');
    }

    // 6. Post-row rollback: a failure after the stream's row was made keeps the choice for Try again; only a full start
    //    retires it, and only that same choice.
    {
        const studio = loadStudio(() => null);
        studio.api.carry({ micOff: true, camOff: true, slot: 5 });
        const rig = goLiveRig(studio);
        rig.tabsFail = 1;
        await rig.create();
        assert.strictEqual(rig.posts.length, 1, 'the row was made, then setup failed (rolled back)');
        assert.ok(studio.api.pick(5), 'the rolled-back start keeps the test\'s choices');
        await rig.create();   // Try again
        assert.deepStrictEqual(enabled(rig.pendings[1].localStream), [false, false], 'Try again after the rollback goes out with both off');
        assert.deepStrictEqual([rig.pendings[1]._micOff, rig.pendings[1]._camOff], [true, true]);
        assert.strictEqual(studio.api.pick(5), null, 'started in full: the choice is used up');

        // A newer test's choice carried while an older go-live finishes is not retired by it.
        const studio2 = loadStudio(() => null);
        studio2.api.carry({ micOff: false, camOff: true, slot: 5 });
        const rig2 = goLiveRig(studio2);
        let newer = null;
        rig2.during = () => { newer = studio2.api.carry({ micOff: true, camOff: false, slot: 5 }); };
        await rig2.create();
        assert.strictEqual(studio2.api.pick(5), newer, 'the newer choice stays');
    }

    /** Fakes for the gain: an AudioContext whose destination makes a new track, and a MediaStream of given tracks. */
    const gainFakes = () => {
        const outputs = [];
        const sources = [];
        class AudioContext {
            createMediaStreamSource(st) { sources.push(st.getAudioTracks()[0]); return { connect() {} }; }
            createGain() { return { gain: { value: 1 }, connect() {} }; }
            createMediaStreamDestination() { const out = track('audio'); outputs.push(out); return { stream: streamOf(out, null) }; }
        }
        class MediaStream { constructor(list) { return streamOf(list.find((t) => t.kind === 'audio'), list.find((t) => t.kind === 'video')); } }
        return { outputs, sources, AudioContext, MediaStream };
    };

    // 7. Muted recapture, with and without manual gain: a recovery opens the camera and microphone again (on); they are
    //    recorded and sent as the stream's switches say, and with gain the microphone behind it stays on for Unmute.
    for (const gainOn of [true, false]) {
        const ss = { localStream: streamOf(track('audio'), track('video')), _micOff: true, _camOff: true, vodAsk: 'done', vodDevice: true, mediaRecoveryAttempts: 0 };
        const fresh = [];
        const recorded = [];
        const f = gainFakes();
        const g = {
            getStreamState: () => ss, broadcastState: { activeStreamId: 7, settings: { manualGainEnabled: gainOn, manualGain: 150 }, streams: new Map([[7, ss]]) },
            document: { getElementById: () => null }, setTimeout: () => 0, console: { log() {}, warn() {} },
            uploadVodRecording: async () => {},
            captureMediaInto: async (s) => { const a = track('audio'); const v = track('video'); fresh.push(a, v); s.localStream = streamOf(a, v); },
            MediaRecorder: Object.assign(class { constructor(st) { recorded.push(st.getTracks().map((t) => [t.kind, t.enabled])); } start() {} }, { isTypeSupported: () => true }),
            AudioContext: f.AudioContext, MediaStream: f.MediaStream,
        };
        const fns = runIn(bcSrc, ['recoverStreamMedia', 'startMediaCapture', 'wireMediaCapture', 'applyManualGain', 'startVodRecording', '_bcHoldSwitches'], g);
        await fns.recoverStreamMedia(7, 'test');
        const sent = ss.localStream.getTracks().map((t) => [t.kind, t.enabled]);
        assert.ok(sent.every(([, on]) => on === false), `recovered${gainOn ? ' (manual gain)' : ''}: the new camera and microphone are off, as the switches say`);
        assert.strictEqual(recorded.length, 1, 'the recording starts again');
        assert.ok(recorded[0].every(([, on]) => on === false), `recovered${gainOn ? ' (manual gain)' : ''}: the recording starts with Mic and Camera off`);
        if (gainOn) {
            assert.strictEqual(f.outputs.length, 1, 'the gain is built on the new microphone');
            assert.strictEqual(ss.localStream.getAudioTracks()[0], f.outputs[0], 'the gain\'s output is what goes out');
            assert.strictEqual(f.sources[0].enabled, true, 'the microphone behind the gain stays on, so Unmute is heard');
        }
        const studio = loadStudio(() => ss);
        studio.tick();
        assert.ok(ss.localStream.getTracks().every((t) => !t.enabled), 'the studio keeps them off');
        studio.api.toggleMic();
        assert.strictEqual(ss.localStream.getAudioTracks()[0].enabled, true, 'Unmute after the recovery turns what goes out on');
    }

    // 7b. Every other recording or sending start holds the switches first.
    {
        const before = (fn, hold, at) => { const src = extract(bcSrc, fn); const h = src.indexOf(hold); const a = src.indexOf(at); assert.ok(h > 0 && a > h, `${fn}: ${hold} before ${at}`); };
        before('startVodRecording', '_bcHoldSwitches(ss)', 'new MediaRecorder(');
        before('_handleSfuProduceRequest', '_bcHoldSwitches(', 'transport.produce(');
        before('_replaceAllViewerTracks', '_bcHoldSwitches(ss)', '_syncSfuProducerTracks(');
        before('_republishAudioTrack', '_bcHoldSwitches(ss)', 'replaceTrack(');
    }

    // 8. Replacement on the originating stream: a camera switched while another stream is made active goes out off on
    //    its own stream (Camera off there), and that stream's outputs are the ones synced.
    {
        const oldCam = Object.assign(track('video'), { getSettings: () => ({ deviceId: 'a', width: 1280, height: 720 }) });
        oldCam.enabled = false;
        const ss = { localStream: streamOf(null, oldCam), _camOff: true };
        const other = { localStream: streamOf(null, track('video')), _camOff: false };
        const synced = [];
        const newCam = track('video');
        const bs = { activeStreamId: 7, settings: { screenShare: false }, streams: new Map([[7, ss], [8, other]]) };
        const g = {
            broadcastState: bs, getActiveStreamState: () => bs.streams.get(bs.activeStreamId), setTimeout: () => 0, clearTimeout: () => {},
            document: { getElementById: () => null }, console: { log() {}, warn() {}, error() {} },
            _enumerateBroadcastVideoInputs: async () => [],
            _getUserMediaWithTimeout: async () => { bs.activeStreamId = 8; return streamOf(null, newCam); },   // another tab made active meanwhile
            _bcWaitTrackFrames: async () => true,
            _syncSfuProducerTracks: async (id) => { synced.push(['sfu', id]); },
            attachLocalStreamRecoveryHandlers: (id) => synced.push(['handlers', id]),
        };
        const fns = runIn(bcSrc, ['_switchActiveCameraNow', '_bcHoldSwitches'], g);
        await fns._switchActiveCameraNow('b', { quiet: true });
        assert.ok(ss.localStream.getVideoTracks()[0] === newCam, 'the new camera is in the stream it was switched on');
        assert.strictEqual(newCam.enabled, false, 'and goes out off there, as that stream\'s Camera switch says');
        assert.deepStrictEqual(synced, [['sfu', 7], ['handlers', 7]], 'that stream\'s outputs are synced, not the tab made active meanwhile');
        assert.strictEqual(other.localStream.getVideoTracks()[0].enabled, true, 'the other stream is untouched');
    }

    // 9. The twin entry: a go-live that is not the test's own Go live now (the card's Go Live behind the open test, reached
    //    by a key; a guide's Go live; a press made before the test was opened, still waiting on the save) hands over the
    //    test's camera too. It used to carry nothing: the studio's switches started on and its first tick turned the
    //    test's muted mic back on for viewers, while the test still showed Mic off; a camera turned off there read as
    //    "no picture". Now it carries the open test's choices as Go live now does, and the test gives way.
    {
        const findAct = (n, act) => {
            for (const k of n.children || []) {
                if (k && typeof k === 'object') { if (k.attrs && k.attrs['data-act'] === act) return k; const f = findAct(k, act); if (f) return f; }
            }
            return null;
        };
        /** The workspace's go-live, the private test, createNewStream and the studio, all real, on fakes for the page. */
        const twinRig = () => {
            const bs = { selectedMethod: 'webrtc', selectedWebRTCSub: 'browser', selectedBrowserSource: 'camera', settings: {}, streams: new Map(), activeStreamId: null };
            const studio = loadStudio(() => bs.streams.get(bs.activeStreamId) || null);
            const bc = Object.assign({}, studio.api, { celebrate: () => true });
            const preview = streamOf(track('audio'), track('video'));
            const els = { 'bc-title': { value: 'Live' }, 'bc-description': { value: '' }, 'bc-managed-stream': { value: '5' } };
            const r = { studio, bs, preview, problems: [], posts: [], duringSave: null, fresh: [] };
            const g = {
                window: { bcStudio: bc, _glCameraAllowed: true, location: { href: 'https://openvibe.live/broadcast' } }, bcStudio: bc, _bcPressedFor: new Set(),
                document: {
                    getElementById: (id) => els[id] || null, createTextNode: (t) => t, body: { classList: classList(), append() {} },
                    createElement: (t) => (t === 'canvas' ? { getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:' } : fakeElement(t)),
                },
                MutationObserver: class { observe() {} disconnect() {} },
                localStorage: { setItem() {}, getItem: () => null }, navigator: { userAgent: 'test' }, performance: { now: () => 0 },
                fetch: () => Promise.resolve(), setTimeout: () => 0, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
                console: { log() {}, warn() {}, error() {} }, toast: () => {},
                broadcastState: bs, _glPv: { stream: preview }, _glT: {}, _GL_TEST_SECONDS: 30, _glTS: null, _goLiveRunning: false,
                _wsState: { selectedId: 5, selectedMs: { id: 5, streaming_method: 'browser', browser_mode: 'camera' }, profile: {} },
                _wsFlushSave: async () => { if (r.duringSave) { const f = r.duringSave; r.duringSave = null; await f(); } },
                createStreamState: () => ({}),
                // The camera go-live takes the preview's open camera when it is live, through the real
                // _takeGoLiveHandoff; an ended one is let go and a fresh camera and microphone open (r.fresh).
                captureMediaInto: async (ss) => {
                    const handed = take({ forceCamera: null, forceAudio: null, hasExplicitCamera: false, hasExplicitAudio: false });
                    if (handed) ss.localStream = handed;
                    else { ss.localStream = streamOf(track('audio'), track('video')); r.fresh.push(ss.localStream); }
                },
                // A disabled camera gives the readiness check nothing.
                _bcMediaVerdict: async (ss) => ({ ok: ss.localStream.getVideoTracks()[0].enabled }), _bcVerdictAccepted: (v) => v.ok,
                _goLiveCaptureMode: () => 'camera', _goLiveMediaProblem: (x) => r.problems.push(x),
                api: async (url, opts) => { if (opts && opts.method === 'POST') { r.posts.push(opts.body); return { stream: { id: 100, managed_stream_id: 5 } }; } return {}; },
                buildBroadcastTabs: async () => {},
            };
            r.g = g;
            const take = runIn(bcSrc, ['_takeGoLiveHandoff'], g)._takeGoLiveHandoff;
            r.ws = runIn(workspaceSrc, ['_glTestHold', '_glTestCarry', '_glTestStudio', '_glTestNoCamera', '_glTestGoLive', '_glTestStudioEnd', 'goLiveFromWorkspace', 'startGoLiveFromWorkspace'].filter((n) => !['_glTestCarry', '_glTestNoCamera'].includes(n) || hasFn(workspaceSrc, n)), g);
            g.createNewStream = runIn(bcSrc, ['createNewStream'], g).createNewStream;
            r.open = () => r.ws._glTestStudio();
            r.press = (act) => { const b = findAct(g._glTS.root, act); assert.ok(b, `the test's ${act} button`); b.listeners.click({ currentTarget: b }); return b; };
            r.live = () => bs.streams.get(100) || null;
            r.card = () => {
                const walk = (n) => {
                    for (const k of n.children || []) {
                        if (k && typeof k === 'object') { if (String(k.attrs && k.attrs.class).split(' ').includes('bcs-test-none')) return k; const f = walk(k); if (f) return f; }
                    }
                    return null;
                };
                const words = (n) => (n.children.length ? n.children.map((k) => (typeof k === 'object' ? words(k) : String(k))).join(' ') : n.textContent).replace(/\s+/g, ' ').trim();
                const box = g._glTS && walk(g._glTS.root);
                return box && !box.hidden ? words(box) : null;
            };
            return r;
        };

        // The card's Go Live while the test is open with Mic off.
        const a = twinRig();
        a.open();
        assert.ok(a.press('mic').classList.contains('is-off'), 'the test shows Mic off');
        await a.ws.goLiveFromWorkspace();
        assert.ok(a.live(), 'the stream started');
        assert.strictEqual(a.live().localStream, a.preview, 'with the test\'s own camera and microphone');
        a.studio.tick();
        a.studio.tick();
        assert.deepStrictEqual(enabled(a.live().localStream), [false, true], 'Go Live from behind the test: the mic turned off in the test stays off once live (the studio turned it on)');
        assert.deepStrictEqual([a.live()._micOff, a.live()._camOff], [true, false], 'they are the stream\'s own switches');
        assert.strictEqual(a.g._glTS, null, 'and the test gives way, not left over the studio showing Mic off');
        assert.strictEqual(a.studio.api.pick(5), null, 'started in full: the choice is used up');

        // The same with Camera off: not refused as "no picture", and it goes out dark.
        const b = twinRig();
        b.open();
        b.press('cam');
        await b.ws.goLiveFromWorkspace();
        assert.deepStrictEqual(b.problems, [], 'a camera turned off in the test does not block a Go Live from behind it');
        assert.ok(b.live(), 'the stream started');
        b.studio.tick();
        assert.deepStrictEqual(enabled(b.live().localStream), [true, false], 'and goes out with the camera off');

        // A press made before the test was opened, still waiting on the save: the test opened meanwhile is what goes live.
        const c = twinRig();
        c.duringSave = async () => { c.open(); c.press('mic'); };
        await c.ws.goLiveFromWorkspace();
        assert.ok(c.live(), 'the stream started');
        c.studio.tick();
        assert.deepStrictEqual(enabled(c.live().localStream), [false, true], 'a test opened during the save: its Mic off holds once live');

        // Go live now itself is unchanged: carried once at its press, the rail fixed from then on.
        const d = twinRig();
        d.open();
        d.press('mic');
        await d.ws._glTestGoLive();
        assert.ok(d.live(), 'Go live now started the stream');
        d.studio.tick();
        assert.deepStrictEqual(enabled(d.live().localStream), [false, true], 'Go live now: Mic off holds');

        // ended-camera-reopen: the test's camera ends with Mic off. The ended camera is not handed over, so going live
        // opens a fresh one and sends its picture with the Mic still off: the card said "Viewers get nothing until you
        // turn Mic back on" (and unmuted, "Viewers will only hear you"). It now says what the preview has and that Go
        // live may turn the camera back on; with Camera turned off in the test, the fresh camera goes out off.
        {
            const m = twinRig();
            m.open();
            m.preview.getVideoTracks()[0].stop();
            m.press('mic');
            assert.strictEqual(m.card(), 'No camera, microphone muted Go live now may turn your camera back on.', 'the card: the preview\'s state and the camera retry, no promise to viewers');
            m.press('mic');
            assert.strictEqual(m.card(), 'No camera, microphone on Go live now may turn your camera back on.', 'unmuted: no audio-only promise either');
            m.press('mic');
            await m.ws._glTestGoLive();
            assert.ok(m.live(), 'the stream started');
            assert.strictEqual(m.fresh.length, 1, 'the ended camera was not taken: a fresh camera and microphone opened');
            assert.strictEqual(m.live().localStream, m.fresh[0], 'and that is what goes live');
            assert.deepStrictEqual(m.preview.getTracks().map((t) => t.readyState), ['ended', 'ended'], 'the preview\'s microphone is let go');
            m.studio.tick();
            assert.deepStrictEqual(enabled(m.live().localStream), [false, true], 'video goes out with Mic still off: the card did not promise otherwise');

            const k = twinRig();
            k.open();
            k.press('cam');
            k.preview.getVideoTracks()[0].stop();
            k.press('mic');
            assert.strictEqual(k.card(), 'No camera, microphone muted Go live now opens your camera again, kept off as you set it.', 'Camera off in the test: the card says the reopened camera stays off');
            await k.ws._glTestGoLive();
            assert.deepStrictEqual(k.problems, [], 'Camera off is not refused as "no picture"');
            assert.ok(k.live() && k.live().localStream === k.fresh[0], 'a fresh camera went live');
            k.studio.tick();
            assert.deepStrictEqual(enabled(k.live().localStream), [false, false], 'Camera explicitly off: the fresh video is disabled, and the Mic stays off');
            assert.deepStrictEqual([k.live()._micOff, k.live()._camOff], [true, true], 'as the stream\'s own switches');
        }

        // No test open: an ordinary Go Live carries nothing and goes out as it was.
        const e = twinRig();
        await e.ws.goLiveFromWorkspace();
        e.studio.tick();
        assert.deepStrictEqual(enabled(e.live().localStream), [true, true], 'an ordinary Go Live keeps both on');
    }

    console.log('golive-test-promote: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
