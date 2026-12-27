'use strict';
/**
 * The microphone hears the room (12-26, @Maticus, an Android phone: "started a stream, audio had that gate/noise cancel
 * crap … when i went back to the browser and stream started again, it was the good mic mode"). The preview asked for plain
 * sound, which an Android browser takes as a phone call (a gate, echo and noise cancelling, narrow sound), and Go live kept
 * that microphone; only a microphone opened again by the studio said what it wanted.
 *   - every request for a microphone on the way to going live says how it should hear: the room as it is by default;
 *   - "Cut background noise" on the go-live card turns the three cleaners on together, and the preview reopens with them;
 *   - a retry with fewer wishes keeps this one.
 *   node test/golive-room-sound.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const broadcast = read('public/js/broadcast.js');
const workspace = read('public/js/broadcast-workspace.js');
const devices = read('public/js/broadcast-devices.js');
const core = fs.readFileSync(require.resolve('openvibe-shared/ov-capture'), 'utf8');
const fn = (src, name) => {
    const i = src.search(new RegExp(`(async )?function ${name}\\(`));
    const j = src.indexOf('\n}\n', i);
    assert.ok(i >= 0 && j > i, `found ${name}`);
    return src.slice(i, j + 3);
};
const ROOM = { autoGainControl: false, echoCancellation: false, noiseSuppression: false };
const CUT = { autoGainControl: true, echoCancellation: true, noiseSuppression: true };
const heard = ({ autoGainControl, echoCancellation, noiseSuppression }) => ({ autoGainControl, echoCancellation, noiseSuppression });

class Track { constructor(kind) { this.kind = kind; } stop() {} }
class Stream {
    constructor(t = []) { this.t = t; }
    getTracks() { return this.t; }
    getVideoTracks() { return this.t.filter((x) => x.kind === 'video'); }
    getAudioTracks() { return this.t.filter((x) => x.kind === 'audio'); }
    addTrack(x) { this.t.push(x); }
}

/** A phone whose browser refuses the first `refuse` requests, and a page with the go-live card's own code. */
function phone(refuse = 0, name = 'NotReadableError') {
    const calls = [];
    const boxes = {};
    let saves = 0;
    const gum = async (c) => {
        calls.push(JSON.parse(JSON.stringify(c)));
        if (calls.length <= refuse) throw Object.assign(new Error('no'), { name });
        return new Stream([...(c.video ? [new Track('video')] : []), ...(c.audio ? [new Track('audio')] : [])]);
    };
    const ctx = vm.createContext({
        navigator: { userAgent: 'Android Chrome', mediaDevices: { getUserMedia: gum, enumerateDevices: async () => [] } },
        MediaStream: Stream,
        DOMException: class extends Error { constructor(m, n) { super(m); this.name = n; } },
        setTimeout: (f, ms) => setTimeout(f, Math.min(ms, 20)), clearTimeout,
        console: { ...console, warn() {} },
        localStorage: { getItem: () => null, setItem() {} },
        document: { addEventListener() {}, getElementById: (id) => boxes[id] || null },
        broadcastState: { settings: { autoGain: false, echoCancellation: false, noiseSuppression: false } },
        saveBroadcastSettings: () => { saves++; },
        _withCameraZoom: (c) => c,
    });
    ctx.window = ctx;
    vm.runInContext(core, ctx);
    vm.runInContext([fn(broadcast, '_bcSoundWishes'), fn(broadcast, '_bcSetNoiseCut'), fn(broadcast, 'buildAudioConstraints'),
        fn(devices, '_getUserMediaWithTimeout'), fn(workspace, '_glCaptureSetup')].join('\n'), ctx);
    ctx._glCaptureSetup();
    return { ctx, calls, boxes, saves: () => saves };
}

/** The preview, whose microphone goes live: the room, on the first try and on every other way to open it. */
async function previewHearsTheRoom(refuse) {
    const t = phone(refuse);
    await t.ctx.OVCapture.open({ mode: 'camera', lens: 'b1', facing: 'environment', resolution: '720' }).catch(() => null);
    const asked = t.calls.filter((c) => c.audio);
    assert.ok(asked.length && t.calls.length > refuse, `a microphone was asked for (${refuse} refused)`);
    asked.forEach((c) => assert.deepStrictEqual(heard(c.audio), ROOM, `the room as it is (${refuse} refused)`));
}

/** A phone that cannot meet a wish is asked again with fewer: how to hear stays, as the caller said it. */
async function retryKeeps(want) {
    const t = phone(1, 'OverconstrainedError');
    await t.ctx._getUserMediaWithTimeout({ audio: { ...want, deviceId: { exact: 'gone' } }, video: false });
    assert.deepStrictEqual(t.calls[1].audio, want);
}

(async () => {
    await Promise.all([0, 1, 3, 4].map(previewHearsTheRoom));
    await Promise.all([ROOM, CUT].map(retryKeeps));

    // A chosen microphone stays chosen; no microphone wanted, none asked for.
    let t = phone();
    await t.ctx.OVCapture.open({ mode: 'mic_only', mic: 'usb1' });
    assert.deepStrictEqual(t.calls[0], { video: false, audio: { deviceId: { ideal: 'usb1' }, ...ROOM } });
    t = phone(3);
    await t.ctx.OVCapture.open({ mode: 'camera_only' }).catch(() => null);
    assert.ok(t.calls.length && t.calls.every((c) => !c.audio), 'camera only opens no microphone');

    // The switch: all three together, kept, the studio's own boxes follow, and both ways of opening hear it.
    t = phone();
    ['bc-autoGain', 'bc-echoCancellation', 'bc-noiseSuppression'].forEach((id) => { t.boxes[id] = { checked: false }; });
    t.ctx._bcSetNoiseCut(true);
    assert.strictEqual(t.saves(), 1, 'kept');
    assert.ok(Object.values(t.boxes).every((b) => b.checked === true), "the studio's boxes say the same");
    await t.ctx.OVCapture.open({ mode: 'camera' });
    assert.deepStrictEqual(heard(t.calls[0].audio), CUT);
    assert.deepStrictEqual(heard(t.ctx.buildAudioConstraints(t.ctx.broadcastState.settings, 'default')), CUT);
    t.ctx._bcSetNoiseCut(false);
    assert.deepStrictEqual({ ...t.ctx.buildAudioConstraints(t.ctx.broadcastState.settings, 'default') }, ROOM);

    // The preview opens again when the choice changes, and nothing on the way to going live asks for plain sound.
    assert.ok(/const sound = mic === '-' \? '' : Object\.values\(_bcSoundWishes\(\)\)/.test(workspace), "the preview's key holds the sound");
    Object.entries({ broadcast, devices, workspace }).forEach(([name, src]) => {
        const plain = src.split('\n').filter((l) => /(getUserMedia\w*|_getUserMediaWithTimeout)\(\{[^\n]*audio: true/.test(l));
        assert.deepStrictEqual(plain, [], `${name}: no request for plain sound`);
    });
    assert.ok(/id="gl-noise-cut" onchange="_bcSetNoiseCut\(this\.checked\)"/.test(workspace), 'the switch is on the card');
    assert.ok(!/echoCancellation: true/.test(read('public/whip-publisher.html')), 'the WHIP page hears the room too');
    console.log('golive-room-sound: the room by default on every way in, one switch for a noisy place, kept on every retry');
})().catch((e) => { console.error(e); process.exit(1); });
