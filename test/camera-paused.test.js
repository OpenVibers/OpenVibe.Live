'use strict';
/**
 * The owner on a phone (12-11): "freezes on first frame anytime I try and go live". Android stops a browser tab's camera
 * while the streamer is in another app and keeps its microphone: streams 3293 and 3294 sent sound with no video for 18,
 * 24 and 45 s at a time, exactly while he switched apps, and viewers sat on a frozen picture with no word why. The
 * server's ingest check now tells viewers the camera paused (and when it is back), a viewer joining mid-pause is told at
 * once, the studio's read-aloud starts over after another app, and a phone's encoder gets at most one keyframe request
 * every 2 s.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const sfu = require('../server/streaming/webrtc-sfu');
const server = require('../server/streaming/broadcast-server');

(async () => {
    // The SFU's readings, in order: video and sound, then sound only (another app), then both again.
    let bytes = { video: 0, audio: 0 };
    let videoFlows = true;
    sfu.ingestHealth = async () => {
        bytes = { video: bytes.video + (videoFlows ? 600000 : 0), audio: bytes.audio + 20000 };
        return { video: { present: true, bytes: bytes.video, score: 10 }, audio: { present: true, bytes: bytes.audio, score: 10 } };
    };
    const ws = () => { const sent = []; return { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)), sent }; };
    const broadcaster = ws();
    const viewer = ws();
    const room = { broadcaster, viewers: new Map([['peer-1', viewer]]) };

    // Run the ticker by hand: capture the interval's callback.
    const realSetInterval = global.setInterval;
    let tick = null;
    global.setInterval = (fn) => { tick = fn; return { unref() {} }; };
    try { server._startIngestHealth(3294, room); } finally { global.setInterval = realSetInterval; }
    const log = console.log;
    console.log = () => {};
    try {
        await tick();                        // the first reading: no rate yet
        await tick();                        // video and sound
        assert.deepStrictEqual(viewer.sent.filter((m) => m.type === 'video-paused'), [], 'nothing said while both flow');
        videoFlows = false;
        await tick();                        // sound only: the camera paused
        await tick();                        // still paused: said once
        assert.deepStrictEqual(viewer.sent.filter((m) => m.type === 'video-paused'), [{ type: 'video-paused', paused: true }]);
        assert.strictEqual(room._videoPaused, true);
        videoFlows = true;
        await tick();
        assert.deepStrictEqual(viewer.sent.filter((m) => m.type === 'video-paused').map((m) => m.paused), [true, false], 'and when it is back');
    } finally {
        console.log = log;
        server._stopIngestHealth(room);
    }

    // The joining viewer, the player's note, the studio's speech reset, the keyframe pace (in the code).
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    assert.ok(read('server/streaming/broadcast-server.js').includes("this.safeSend(ws, { type: 'video-paused', paused: !!room._videoPaused });"), 'a viewer joining (or joining again) is told either way');
    const player = read('public/js/stream-player.js');
    assert.ok(/case 'video-paused':/.test(player) && /function _showCameraPausedNote/.test(player));
    assert.ok(/textContent = 'Camera paused/.test(player), 'the note is text, never markup');
    const studio = read('public/js/broadcast.js');
    assert.ok(/if \(away\) _bcResetSpeech\(\)/.test(studio), 'read-aloud starts over after another app');
    assert.ok(/keyFrameRequestDelay: 2000/.test(read('server/streaming/webrtc-sfu.js')));
    assert.ok(/keyFrameRequestDelay: 2000/.test(read('server/streaming/whip-handler.js')));
    console.log('camera paused: viewers told, late joiners too, read-aloud restarts, keyframes paced');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
