/**
 * Flipping the camera while live from a phone (owner, 2026-10-17: "When flipping cameras it doesn't have the correct
 * aspect ratio, also seems to bug out and ends/restarts your streams as if you lost connection sometimes").
 *
 * - The frame watchdog (startTrackKeepalive, public/js/broadcast-state.js) follows the stream's current video track.
 *   A switch replaces the track inside the same MediaStream; the watchdog kept watching the stopped one, called the
 *   camera dead 8 s later, and its media recovery restarted the stream (new capture, signaling, restreams).
 * - _switchActiveCamera asks the next camera in landscape terms, as going live does. A phone held upright reports its
 *   track turned (720×1280), and asking for that made Chrome crop a tall slice and turn it sideways.
 * - A browser recording closes its segment before the switch and starts the next after it: MediaRecorder stops when
 *   its stream's tracks change.
 *
 * - (12-17, stream 3407) A flip opens the new camera before the old one stops (stop-and-retry where the phone
 *   refuses a second camera), swaps only once the new track delivers frames, queues a switch asked for
 *   mid-switch (latest wins), asks the server for a keyframe after replaceTrack (blipping the encoder when the
 *   size changed), re-produces a dead producer in place, and resets the frame watchdog for the new track.
 *
 *   node test/broadcast-camera-flip.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const bc = read('public/js/broadcast.js');
const state = read('public/js/broadcast-state.js');

/** The source of a top-level function declaration, braces matched (after its parameter list). */
function extract(src, name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

/** startTrackKeepalive and what it uses, run in `ctx` (a context object). */
function liftWatchdog(ctx) {
    vm.createContext(ctx);
    const consts = ['KEEPALIVE_INTERVAL_MS', 'WATCHDOG_DEAD_THRESHOLD_MS', 'WATCHDOG_ENDED_THRESHOLD_MS', 'MOBILE_GRAB_EVERY_TICKS']
        .map((n) => new RegExp(`const ${n} = [^;]+;`).exec(state)[0]).join('\n');
    const fns = ['isMobileBroadcaster', '_trackFrameCount', 'startTrackKeepalive', 'stopTrackKeepalive'].map((n) => extract(state, n)).join('\n');
    vm.runInContext(`${consts}\n${fns}`, ctx);
}

function fakeTrack(kind, settings = {}) {
    return { kind, readyState: 'live', enabled: true, label: '', getSettings: () => settings, stop() { this.readyState = 'ended'; }, addEventListener() {} };
}
function fakeStream(tracks) {
    const list = [...tracks];
    return {
        getTracks: () => [...list], getVideoTracks: () => list.filter((t) => t.kind === 'video'), getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
        addTrack: (t) => list.push(t), removeTrack: (t) => { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); },
    };
}

(async () => {
    // ── The watchdog follows a replaced track ──
    {
        let now = 1_000_000;
        let tick = null;
        const recoveries = [];
        const ss = { localStream: null };
        const ctx = {
            console: { log() {}, warn() {} },
            Date: { now: () => now },
            setInterval: (fn) => { tick = fn; return 1; },
            clearInterval: () => { tick = null; },
            getStreamState: () => ss,
            scheduleMediaRecovery: (id, reason) => recoveries.push(reason),
            // A frame comes from a live track; a stopped one has none.
            ImageCapture: function (t) { this.grabFrame = () => (t.readyState === 'live' ? Promise.resolve({ close() {} }) : Promise.reject(new Error('ended'))); },
        };
        liftWatchdog(ctx);

        const front = fakeTrack('video');
        ss.localStream = fakeStream([front, fakeTrack('audio')]);
        ctx.startTrackKeepalive(7);
        assert.ok(tick, 'the watchdog ticks');
        const run = async (seconds) => { for (let i = 0; i < seconds; i++) { now += 1000; tick(); await new Promise((r) => setImmediate(r)); } };
        await run(3);

        // The flip: the front track stops and leaves the stream, the back camera's track joins it.
        front.stop();
        ss.localStream.removeTrack(front);
        const back = fakeTrack('video');
        ss.localStream.addTrack(back);
        await run(30);
        assert.deepStrictEqual(recoveries, [], 'a flipped camera is not a dead camera');

        // The watchdog still works on the new track: when it really dies, recovery follows.
        back.stop();
        await run(10);
        assert.deepStrictEqual(recoveries, ['video track dead (watchdog)']);
        console.log('  ✓ the frame watchdog follows the track a camera switch puts in the stream');
    }

    // ── On a phone: frame counts instead of a frame copy every second ──
    // Copying a whole camera frame (ImageCapture.grabFrame) every second costs a phone battery: it reads the track's
    // delivered frames (MediaStreamTrack stats) instead, or grabs a frame every 5 s where those are missing.
    {
        const phone = { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36', maxTouchPoints: 5 };
        const setup = (track) => {
            let now = 1_000_000, tick = null, grabs = 0;
            const recoveries = [];
            const ss = { localStream: fakeStream([track, fakeTrack('audio')]) };
            const ctx = {
                console: { log() {}, warn() {} }, navigator: phone,
                Date: { now: () => now },
                setInterval: (fn) => { tick = fn; return 1; },
                clearInterval: () => { tick = null; },
                getStreamState: () => ss,
                scheduleMediaRecovery: (id, reason) => recoveries.push(reason),
                ImageCapture: function () { this.grabFrame = () => { grabs++; return Promise.resolve({ close() {} }); }; },
            };
            liftWatchdog(ctx);
            ctx.startTrackKeepalive(7);
            const run = async (seconds, each) => { for (let i = 0; i < seconds; i++) { now += 1000; if (each) each(); tick(); await new Promise((r) => setImmediate(r)); } };
            return { run, recoveries, grabs: () => grabs, stream: ss.localStream };
        };

        // Frames flowing: no copies, no recovery.
        const cam = fakeTrack('video');
        cam.stats = { totalFrames: 0 };
        let w = setup(cam);
        await w.run(30, () => { cam.stats.totalFrames += 30; });
        assert.deepStrictEqual([w.grabs(), w.recoveries], [0, []], 'a phone reads frame counts, never copies a frame');
        // The camera stops delivering (the count stands still): recovery after 15 s.
        await w.run(16);
        assert.deepStrictEqual(w.recoveries, ['no camera frames (watchdog)']);

        // A camera the streamer turned off sends nothing on purpose.
        const off = fakeTrack('video');
        off.stats = { totalFrames: 100 };
        off.enabled = false;
        w = setup(off);
        await w.run(40);
        assert.deepStrictEqual(w.recoveries, [], 'a camera turned off is not a dead camera');

        // A browser without track stats: one frame copy every 5 s.
        w = setup(fakeTrack('video'));
        await w.run(30);
        assert.strictEqual(w.grabs(), 6, 'a frame every 5 s, not every second');
        assert.deepStrictEqual(w.recoveries, []);

        // A flip to a camera whose counter stands where the old one's stopped: the new track must not be judged
        // by the old one's last count (the swap resets it), nor recover on the strength of frames before it.
        const camA = fakeTrack('video');
        camA.stats = { totalFrames: 900 };
        w = setup(camA);
        await w.run(3, () => { camA.stats.totalFrames += 30; });   // camA stops at 990
        const camB = fakeTrack('video');
        camB.stats = { totalFrames: 990 };
        w.stream.removeTrack(camA);
        w.stream.addTrack(camB);
        await w.run(15);
        assert.deepStrictEqual(w.recoveries, [], 'a flipped-to camera is not judged by the old camera’s last count');
        console.log('  ✓ on a phone the watchdog counts frames (or copies one every 5 s), and a camera turned off is left alone');
    }

    // ── The switch asks in landscape terms and keeps the browser recording going ──
    {
        const order = [];
        const asked = [];
        const front = fakeTrack('video', { deviceId: 'front', facingMode: 'user', width: 720, height: 1280, frameRate: 30 });
        const ss = { localStream: fakeStream([front, fakeTrack('audio')]), vodRecorder: { state: 'recording' } };
        const origStop = front.stop.bind(front);
        front.stop = () => { order.push('old track stopped'); origStop(); };
        const ctx = {
            console: { log() {}, warn() {}, error() {} },
            setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
            _trackFrameCount: () => null,
            broadcastState: { activeStreamId: 7, settings: { screenShare: false } },
            getActiveStreamState: () => ss, getStreamState: () => ss,
            toast: () => {},
            _enumerateBroadcastVideoInputs: async () => [{ deviceId: 'front', label: 'camera2 1, facing front' }, { deviceId: 'back', label: 'camera2 0, facing back' }],
            _getCameraFacingHint: (d) => (d && /front/.test(d.label) ? 'user' : 'environment'),
            getBroadcastFrameRate: () => 30,
            _getUserMediaWithTimeout: async (c) => { asked.push(c); order.push('new camera opened'); return fakeStream([fakeTrack('video', { deviceId: 'back', width: 720, height: 1280 })]); },
            syncRobotStreamerTracks: async () => {}, _syncSfuProducerTracks: async () => {},
            document: { getElementById: () => null },
            _detectBroadcastVerticalPreview: () => {}, attachLocalStreamRecoveryHandlers: () => {}, _warnDeviceMismatch: () => {}, _syncCameraSelectionUI: () => {},
            uploadVodRecording: async (id, opts) => { order.push(`segment closed (${id}, finalize ${opts.finalizeStream})`); ss.vodRecorder = null; },
            startVodRecording: (id) => order.push(`next segment (${id})`),
            // The camera report and the light watch (12-14, studio-freeze-heal): the watch lets go before the old camera stops.
            _bcCamDiag: () => {}, _stopBroadcastLight: () => order.push('light watch stopped'),
        };
        vm.createContext(ctx);
        vm.runInContext([extract(bc, '_holdVodInput'), extract(bc, '_bcWaitTrackFrames'), extract(bc, '_switchActiveCamera'), extract(bc, '_switchActiveCameraNow'), extract(bc, '_bcHoldSwitches')].join('\n'), ctx);
        await ctx._switchActiveCamera('back');

        const v = asked[0].video;
        assert.deepStrictEqual([v.width.ideal, v.height.ideal], [1280, 720], 'landscape terms, whatever way the phone is held');
        assert.strictEqual(v.deviceId.exact, 'back');
        assert.deepStrictEqual(order, ['new camera opened', 'segment closed (7, finalize false)', 'light watch stopped', 'old track stopped', 'next segment (7)'], 'the new camera opens before the old one stops: viewers keep the last frame through the flip');
        assert.strictEqual(ss.localStream.getVideoTracks()[0].getSettings().deviceId, 'back');
        console.log('  ✓ the switch asks the next camera for 1280×720 and closes and reopens the browser recording around it');

        // Nothing recording (the server records SFU streams): no segment work.
        order.length = 0;
        ss.vodRecorder = null;
        ctx._enumerateBroadcastVideoInputs = async () => [{ deviceId: 'back', label: 'camera2 0, facing back' }, { deviceId: 'front', label: 'camera2 1, facing front' }];
        ctx._getUserMediaWithTimeout = async (c) => { asked.push(c); order.push('new camera opened'); return fakeStream([fakeTrack('video', { deviceId: 'front' })]); };
        const current = ss.localStream.getVideoTracks()[0];
        const currentStop = current.stop.bind(current);
        current.stop = () => { order.push('old track stopped'); currentStop(); };
        await ctx._switchActiveCamera('front');
        assert.deepStrictEqual(order, ['new camera opened', 'light watch stopped', 'old track stopped']);
    }
    // ── The switch's queue, keyframe ask and watchdog reset (12-17) ──
    {
        const sync = extract(bc, '_syncSfuProducerTracks');
        assert.ok(sync.includes("type: 'sfu-track-replaced'"), 'a replaced video track asks the server for a keyframe');
        assert.ok(sync.includes('_bcSwitchKeyframeBlip'), 'a size-changing switch blips the encoder');
        assert.ok(sync.includes('Video producer recreated after replaceTrack failure'), 'a dead producer is produced again in place');
        const wrapper = extract(bc, '_switchActiveCamera');
        assert.ok(wrapper.includes('_cameraSwitchPending'), 'a switch asked for mid-switch is queued, latest wins');
        const nowFn = extract(bc, '_switchActiveCameraNow');
        assert.ok(nowFn.indexOf('tryOpen(3000)') < nowFn.indexOf('videoTrack.stop()'), 'the new camera is tried before the old one stops');
        assert.ok(nowFn.indexOf('_bcWaitTrackFrames(newTrack)') < nowFn.indexOf('ss.localStream.addTrack(newTrack)'), 'the swap waits for the new camera’s first frames');
        assert.strictEqual((nowFn.match(/_watchdogResetRequested = true/g) || []).length, 2, 'both swap paths reset the frame watchdog');
        const devices = read('public/js/broadcast-devices.js');
        assert.ok(!devices.includes('!_switchingCamera'), 'the device pick no longer drops a switch asked for mid-switch');
        console.log('  ✓ switches queue latest-wins, ask for a keyframe, blip on a size change, and reset the watchdog');
    }

    // ── The server answers sfu-track-replaced with a keyframe ask (12-17) ──
    {
        const sfu = require('../server/streaming/webrtc-sfu');
        const server = require('../server/streaming/broadcast-server');
        const timers = [];
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; };
        global.clearTimeout = (t) => { if (t) t.cleared = true; };
        try {
            const asked = [];
            const consumer = (id, producerId, kind = 'video', closed = false) => ({ id, kind, closed, producerId, requestKeyFrame: async () => { asked.push(id); } });
            if (!sfu.rooms) sfu.rooms = new Map();
            sfu.rooms.set('stream-3407', {
                producers: new Map([
                    ['vp', { producer: { id: 'vp', kind: 'video', closed: false }, peerId: 'sfu-peer-6', transportId: 't6' }],
                    ['ap', { producer: { id: 'ap', kind: 'audio', closed: false }, peerId: 'sfu-peer-6', transportId: 't6' }],
                    ['vo', { producer: { id: 'vo', kind: 'video', closed: false }, peerId: 'sfu-peer-9', transportId: 't9' }],
                ]),
                consumers: new Map([
                    ['c1', { consumer: consumer('c1', 'vp'), peerId: 'v1', transportId: 'tv1' }],
                    ['c2', { consumer: consumer('c2', 'vp', 'video', true), peerId: 'v2', transportId: 'tv2' }],
                    ['c3', { consumer: consumer('c3', 'ap', 'audio'), peerId: 'v3', transportId: 'tv3' }],
                    ['c4', { consumer: consumer('c4', 'vo'), peerId: 'v4', transportId: 'tv4' }],
                ]),
                transports: new Map(),
            });
            const client = { role: 'broadcaster', streamId: 3407, peerId: 'peer-6' };
            server._handleSfuTrackReplaced(client, { kind: 'video' });
            assert.deepStrictEqual(asked, ['c1'], 'every live viewer of the replaced producer is asked for a keyframe — and nobody else');
            const t = timers.filter((x) => !x.cleared).pop();
            assert.ok(t && t.ms === 2500, 'a second ask waits out the 2 s PLI throttle');
            t.cleared = true; t.fn();
            assert.deepStrictEqual(asked, ['c1', 'c1'], 'the second ask lands past the throttle');
            server._handleSfuTrackReplaced(client, { kind: 'audio' });
            server._handleSfuTrackReplaced({ role: 'broadcaster', streamId: 9999, peerId: 'ghost' }, { kind: 'video' });
            assert.deepStrictEqual(asked, ['c1', 'c1'], 'audio and unknown rooms ask nothing');
            console.log('  ✓ sfu-track-replaced asks only that producer’s live video consumers, twice');
        } finally {
            global.setTimeout = realSetTimeout;
        }
    }

    console.log('broadcast camera flip: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
