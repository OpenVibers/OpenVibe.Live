'use strict';
// A camera, screen or microphone that fails while live is said in the shared plain words (OVCapture.explain, the Go
// live help's), never the browser's "NotReadableError: Could not start video source" (the owner, 12-18: errors "better
// and cleaner and smooth and seamless"). Runs broadcast.js's _deviceProblemWords against the real openvibe-shared
// ov-capture.js, and checks the four old raw toasts are gone.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
for (const raw of ["toast('Could not switch camera: ' +", "toast('Failed to switch: ' +", "toast('Failed to toggle camera overlay: ' +", "toast('Could not access microphone: ' +"]) {
    assert.ok(!src.includes(raw), `no raw toast left: ${raw}`);
}
// A microphone error re-thrown inside startMediaCapture keeps the browser's name, so the words can say why.
assert.strictEqual((src.match(/Could not access microphone: ' \+ (soft)?[eE]rr(\.message)?\), \{ name: (soft)?[eE]rr\.name/g) || []).length, 2, 'the re-thrown microphone errors keep their name');
function functionOf(name) {
    const from = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
    assert.ok(from >= 0, `found ${name}`);
    return src.slice(from, src.indexOf('\n}\n', from) + 3);
}
const fn = functionOf('_deviceProblemWords');

function wordsWith(ua, withCapture = true) {
    const win = { navigator: { userAgent: ua, maxTouchPoints: 0, mediaDevices: {} }, DOMException: class extends Error { constructor(m, n) { super(m); this.name = n; } } };
    win.window = win;
    const ctx = vm.createContext({ window: win, navigator: win.navigator, console: { warn() {}, log() {} }, setTimeout, clearTimeout });
    if (withCapture) vm.runInContext(fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-capture.js'), 'utf8'), ctx);
    if (withCapture && !win.OVCapture && ctx.OVCapture) win.OVCapture = ctx.OVCapture;
    vm.runInContext(`var OVCapture = window.OVCapture; ${fn}; this.words = _deviceProblemWords;`, ctx);
    return ctx.words;
}
const chrome = wordsWith('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36');
const err = (name) => Object.assign(new Error(name === 'NotReadableError' ? 'Could not start video source' : 'Permission denied'), { name });

const busy = chrome(err('NotReadableError'), 'camera_only');
assert.ok(/^Another app is using your camera\. Close apps that use the camera/.test(busy), busy);
const mic = chrome(err('NotAllowedError'), 'mic_only');
assert.ok(/^Your browser said no to the microphone\. /.test(mic), mic);
const screen = chrome(err('NotAllowedError'), 'screen');
assert.ok(/^Screen sharing was stopped\. /.test(screen), screen);
for (const w of [busy, mic, screen]) assert.ok(!/NotReadableError|NotAllowedError|Could not start video source|Permission denied/.test(w), `no browser error text: ${w}`);

// Without the shared core (an old page cache), still plain words.
const bare = wordsWith('x', false);
assert.strictEqual(bare(err('NotReadableError'), 'camera_only'), 'Your camera did not start. Try again.');
assert.strictEqual(bare(null, 'mic_only'), 'Your microphone did not start. Press it again to retry.');

// Execute the actual in-stream handlers with synthetic tracks and an actual shared formatter.
// The fake devices only stand in for OS/browser prompts and transport, never read a real device.
class FakeTrack {
    constructor(kind) { this.kind = kind; this.readyState = 'live'; }
    stop() { this.readyState = 'ended'; }
}
class FakeStream {
    constructor(tracks) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
    getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
    getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
}

function liveControls(opts = {}) {
    const toasts = [], counts = { camera: 0, mic: 0, picker: 0, wire: 0, replace: 0, roll: 0 };
    const screenTrack = new FakeTrack('video'), audio = new FakeTrack('audio');
    const initial = new FakeStream([screenTrack, audio]);
    const settings = { screenShare: true };
    const stream = { _screenStream: new FakeStream([screenTrack]), localStream: initial, _cameraOverlayEnabled: false, streamData: { id: 99 } };
    let live = true, on = false;
    const busy = new Map();
    const button = {
        setAttribute: (k, v) => busy.set(k, v), removeAttribute: (k) => busy.delete(k),
        classList: { toggle: (_c, v) => { on = v; } },
    };
    const win = {
        OVCamPip: opts.pip,
    };
    // Use the actual pinned formatter, not Live's wrapper, inside each flow.
    const realWin = { navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140 Safari/537.36', mediaDevices: {}, maxTouchPoints: 0 } };
    realWin.window = realWin;
    const shared = vm.createContext({ window: realWin, navigator: realWin.navigator, console: { warn() {}, log() {} }, setTimeout, clearTimeout });
    vm.runInContext(fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-capture.js'), 'utf8'), shared);
    win.OVCapture = realWin.OVCapture || shared.OVCapture;
    const ctx = vm.createContext({
        window: win, OVCapture: win.OVCapture, MediaStream: FakeStream,
        broadcastState: { activeStreamId: 99, settings },
        BROADCAST_RES_SIZES: { 720: { w: 1280, h: 720 } }, getBroadcastResolution: () => '720', getBroadcastFrameRate: () => 30,
        getActiveStreamState: () => live ? stream : null, getStreamState: () => live ? stream : null,
        document: { getElementById: () => button },
        console: { warn() {}, log() {} }, cancelAnimationFrame() {},
        _mixOutputTrack: () => audio, _warnDeviceMismatch() {}, buildAudioConstraints: () => true,
        _syncScreenShareLiveControls: () => button.classList.toggle('camera', stream._cameraOverlayEnabled),
        _getUserMediaWithTimeout: async (what) => {
            if (what.video === false) { counts.mic++; throw err('NotReadableError'); }
            counts.camera++;
            if (opts.acquire) return await opts.acquire();
            throw err('NotAllowedError');
        },
        // Old overlay code would restart capture through this path instead of using the running screen.
        startMediaCapture: async () => { counts.picker++; throw err('NotAllowedError'); },
        _startPipComposite: (ss, _screen, _track, _cam, audioTrack) => {
            ss._compositeCanvas = {}; ss.localStream = new FakeStream([new FakeTrack('video'), audioTrack]);
        },
        _replaceAllViewerTracks: async () => { counts.replace++; },
        wireMediaCapture: () => { counts.wire++; },
        uploadVodRecording: async () => {},
        startVodRecording: () => { counts.roll++; },
        toast: (message, kind) => { toasts.push({ message, kind }); },
    });
    vm.runInContext(['_deviceProblemWords', 'captureScreenCameraOverlay', '_cleanupCameraOverlay', 'toggleCameraOverlay',
        'toggleScreenShareMic'].map(functionOf).join('\n'), ctx);
    return { ctx, screenTrack, audio, initial, stream, counts, toasts, end: () => { live = false; }, busy, overlayOn: () => on };
}

(async () => {
    {
        const a = liveControls();
        await a.ctx.toggleCameraOverlay();
        assert.deepStrictEqual(a.counts, { camera: 1, mic: 0, picker: 0, wire: 0, replace: 0, roll: 0 });
        assert.equal(a.stream.localStream, a.initial);
        assert.equal(a.screenTrack.readyState, 'live');
        assert.equal(a.audio.readyState, 'live');
        assert.equal(a.overlayOn(), false);
        assert.equal(a.toasts.length, 1, 'no contradictory success after a denied camera');
        assert.match(a.toasts[0].message, /browser said no to the camera.*screen share is still live/);
        await a.ctx.toggleScreenShareMic();
        assert.match(a.toasts[1].message, /microphone could not be opened/);
        assert.doesNotMatch(a.toasts[1].message, /camera/i);
    }
    {
        const cam = new FakeTrack('video');
        const a = liveControls({ acquire: () => new FakeStream([cam]) });
        await a.ctx.toggleCameraOverlay();
        assert.equal(a.overlayOn(), true);
        assert.equal(a.stream.localStream.getAudioTracks()[0], a.audio, 'same broadcast audio track');
        assert.equal(a.toasts.at(-1).message, 'Camera overlay on');
        const composite = a.stream.localStream.getVideoTracks()[0];
        assert.notEqual(composite, a.screenTrack);
        await a.ctx.toggleCameraOverlay();
        assert.equal(a.overlayOn(), false);
        assert.equal(a.stream.localStream.getVideoTracks()[0], a.screenTrack, 'back to the same screen, not a new picker');
        assert.equal(a.stream.localStream.getAudioTracks()[0], a.audio);
        assert.equal(cam.readyState, 'ended');
        assert.equal(composite.readyState, 'ended');
        assert.equal(a.screenTrack.readyState, 'live');
        assert.equal(a.counts.picker, 0);
        assert.equal(a.counts.roll, 2);
    }
    {
        const cam = new FakeTrack('video');
        const a = liveControls({
            acquire: () => new FakeStream([cam]),
            pip: { wanted: () => true, prepare: async () => true, start: async () => false, stop() {} },
        });
        await a.ctx.toggleCameraOverlay();
        assert.equal(a.overlayOn(), false);
        assert.equal(a.stream.localStream, a.initial);
        assert.equal(cam.readyState, 'ended');
        assert.deepEqual(a.toasts.map(t => t.kind), ['warning'], 'an unconfirmed separate publication is not displayed as enabled');
    }
    {
        const cam = new FakeTrack('video');
        let stops = 0;
        const a = liveControls({
            acquire: () => new FakeStream([cam]),
            pip: {
                wanted: () => true, prepare: async () => true, start: async () => true,
                stop: () => { stops++; cam.stop(); },
            },
        });
        await a.ctx.toggleCameraOverlay();
        assert.equal(a.overlayOn(), true);
        assert.equal(a.stream.localStream, a.initial, 'separate PiP keeps the exact screen output');
        await a.ctx.toggleCameraOverlay();
        assert.equal(a.overlayOn(), false);
        assert.equal(a.stream.localStream, a.initial);
        assert.equal(stops, 1);
        assert.equal(a.counts.roll, 0, 'no reason to roll the screen recording');
        assert.equal(a.counts.picker, 0);
    }
    {
        const cam = new FakeTrack('video');
        let finish;
        const a = liveControls({ acquire: () => new Promise(resolve => { finish = resolve; }) });
        const pending = a.ctx.toggleCameraOverlay();
        assert.equal(a.busy.get('aria-busy'), 'true');
        await a.ctx.toggleCameraOverlay();
        assert.equal(a.counts.camera, 1, 'double press does not open a second camera');
        a.end();
        finish(new FakeStream([cam]));
        await pending;
        assert.equal(cam.readyState, 'ended', 'a late camera opens after End, so release it rather than republishing it');
        assert.equal(a.counts.replace, 0);
        assert.deepEqual(a.toasts, []);
    }
    console.log('device-problem-words: actual controls preserve the existing screen/audio, refuse false successes, and label camera and mic failures');
})().catch(err => { console.error(err); process.exitCode = 1; });
