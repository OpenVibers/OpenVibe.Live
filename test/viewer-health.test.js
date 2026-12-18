'use strict';
/**
 * Viewer health (plan L23, 2026-10-31).
 *
 * The owner watched stream 2833 and the picture froze a few seconds in; a reload played fine.
 * Without a number, "it froze" is a story. These are the numbers and the ladder:
 *
 *   A. The recovery ladder, driven by a fake clock: ask for a keyframe, then restart the
 *      transport, then rebuild the session — in that order, and never a page reload.
 *   B. A frame that arrives puts the ladder back to zero and closes the freeze.
 *   C. The telemetry message: the decoder's own numbers, cleaned up.
 *   D. The debug report the viewer copies: the stream, the time, the browser, the codec, the
 *      decoder, the last sample and the steps — and nothing that identifies the viewer.
 *   E. The server: a freeze is one log line and one count, and the count reaches the metric.
 *   F. The server's keyframe asks: one per consumer every 1.5 s, what it answers when there is nothing to ask,
 *      how it reads the source, and what happens when a producer goes.
 *   G. The server's telemetry handler: one line per freeze, not one per sample, and the line says which browser froze.
 *   H. Behind another app: the ladder waits.
 *   I. A picture stuck on screen while frames decode.
 *   J. The source, not the viewer (12-16): a paused camera, a dead producer or a source that sends nothing is waited
 *      for, not recovered from.
 *   K. Repeated restarts slow the ladder down; a viewer far behind live gets a fresh transport — measured on the
 *      frames since the previous sample, and with one cooldown for as long as the viewer stays on.
 *   L. The player keeps one monitor for as long as the viewer session lives.
 *   M. A transport that has not shown a frame yet is starting, not frozen (12-17): its first frame has its own
 *      grace, the telemetry says so while it runs and the server's own rule does not count it, and a freeze
 *      that begins before it is tagged, on the player and in the server's line.
 *
 *   node test/viewer-health.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ── the player's own module, in a sandbox ────────────────────────────────────────────────────────
const playerSrc = fs.readFileSync(path.join(__dirname, '../public/js/ov-viewer-health.js'), 'utf8');
const sandbox = {
    window: {},
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Object, Array, String, Number, isFinite, parseInt,
};
sandbox.window.window = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(playerSrc, sandbox, { filename: 'ov-viewer-health.js' });
const VH = sandbox.window.OVViewerHealth;
assert.ok(VH, 'ov-viewer-health.js must expose window.OVViewerHealth');

let failures = 0;
function check(name, fn) {
    try { fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.message); }
}

// ── A: the ladder, with a fake clock ────────────────────────────────────────────────────────────
check('A1 the ladder asks for a keyframe after 1.5 s of a still picture', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    ladder.markFrame();      // the picture was moving before it stood still
    ladder.markPackets();   // video packets keep arriving: a still picture is a decoder stall
    assert.equal(ladder.tick().action, 'none', 'a moving picture asks for nothing');
    t += 1600;
    const step = ladder.tick();
    assert.equal(step.action, 'keyframe', 'a still picture asks for a keyframe');
    assert.equal(ladder.stage, 1);
});

check('A2 the ladder asks three times, then restarts the transport, then rebuilds', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    ladder.markFrame();      // the picture was moving before it stood still
    ladder.markPackets();   // video packets keep arriving: a still picture is a decoder stall
    t += 1600;
    assert.equal(ladder.tick().action, 'keyframe');
    t += 2000;
    assert.equal(ladder.tick().action, 'keyframe');
    assert.equal(ladder.keyframeAsks, 2);
    t += 2000;
    assert.equal(ladder.tick().action, 'keyframe');
    assert.equal(ladder.keyframeAsks, 3);
    t += 2000;
    const restart = ladder.tick();
    assert.equal(restart.action, 'restart-transport', 'three keyframe asks and the transport is restarted');
    assert.equal(ladder.stage, 2);
    t += 8000;
    const rebuild = ladder.tick();
    assert.equal(rebuild.action, 'rebuild', 'a restarted transport that stays frozen rebuilds the session');
    assert.equal(ladder.stage, 3);
});

check('A3 the ladder restarts the transport after 8 s of asking, even with fewer asks', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    ladder.markFrame();      // the picture was moving before it stood still
    ladder.markPackets();   // video packets keep arriving: a still picture is a decoder stall
    t += 1600;
    assert.equal(ladder.tick().action, 'keyframe');
    // The player asks again only every 2 s, so the asks are few: the 8 s rule must still fire.
    t += 8000;
    const step = ladder.tick();
    assert.equal(step.action, 'restart-transport');
});

check('A4 the ladder asks again no more often than every 2 s', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    ladder.markFrame();      // the picture was moving before it stood still
    ladder.markPackets();   // video packets keep arriving: a still picture is a decoder stall
    t += 1600;
    assert.equal(ladder.tick().action, 'keyframe');
    t += 500;                       // too soon for another ask
    assert.equal(ladder.tick().action, 'wait');
    assert.equal(ladder.keyframeAsks, 1);
    t += 1500;
    assert.equal(ladder.tick().action, 'keyframe');
    assert.equal(ladder.keyframeAsks, 2);
});

check('A5 a transport that is not connected never escalates', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    // Not connected: the ladder has nothing to say.
    t += 60000;
    assert.equal(ladder.tick().action, 'none');
    ladder.setConnected(true);
    ladder.markFrame();      // the picture was moving before it stood still
    ladder.markPackets();   // video packets keep arriving: a still picture is a decoder stall
    t += 1600;
    assert.equal(ladder.tick().action, 'keyframe');
});

check('A6 a transport restarted by the ladder starts at the rebuild step', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t, startStage: 2 });
    ladder.setConnected(true);
    ladder.markPackets();   // video packets keep arriving, but no frame has come yet
    t += 1600;
    assert.equal(ladder.tick().action, 'none', 'the fresh transport is still starting: its first frame has its own grace');
    assert.equal(ladder.tick().reason, 'starting');
    t += 4000;
    assert.equal(ladder.tick().action, 'wait', 'the keyframe asks were already spent on the old transport');
    assert.equal(ladder.freezeCount, 1, 'a picture that never came is still one freeze');
    assert.equal(ladder.lastFreezeFresh, true);
    t += 3000;
    assert.equal(ladder.tick().action, 'rebuild', 'a restarted transport that stays frozen rebuilds the session');
    assert.equal(ladder.stage, 3);
    // A frame that arrives after all that puts the ladder back to zero.
    ladder.markFrame();
    assert.equal(ladder.stage, 0);
});

check('A10 a held source stops the ladder: nothing is asked, restarted or rebuilt, and the freeze is still counted', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    t += 500;
    ladder.markFrame();
    ladder.setSourceHold(true, 'source-paused');
    for (let i = 0; i < 40; i++) {
        t += 1000;
        ladder.markPackets();
        const step = ladder.tick();
        assert.equal(step.action, 'none');
        assert.equal(step.reason, 'source-held');
    }
    assert.equal(ladder.stage, 0, 'the ladder never left its first step');
    assert.equal(ladder.holdReason, 'source-paused');
    assert.equal(ladder.freezeCount, 1, 'a picture that stands still while the source is paused is still one freeze');
    assert.ok(ladder.freezeMs >= 39000, 'and its time keeps counting');
    // The source is back: the usual grace for a first frame, then the ladder as before.
    ladder.setSourceHold(false);
    assert.equal(ladder.tick().action, 'none');
    t += 1600;
    ladder.markPackets();
    assert.equal(ladder.tick().action, 'keyframe');
});

check('A11 a session that already needed restarts gets more asks and more time before the next one', () => {
    const run = (restarts) => {
        let t = 10000;
        const ladder = VH.createLadder({ now: () => t, restarts });
        ladder.setConnected(true);
        ladder.markFrame();      // the picture was moving before it stood still
        const at = { asks: 0, restart: null, rebuild: null };
        for (let i = 0; i < 400 && at.rebuild === null; i++) {
            t += 500;
            ladder.markPackets();
            const step = ladder.tick();
            if (step.action === 'keyframe') at.asks++;
            if (step.action === 'restart-transport') at.restart = t - 10000;
            if (step.action === 'rebuild') at.rebuild = t - 10000;
        }
        return at;
    };
    const first = run(0);
    const second = run(1);
    const third = run(2);
    const capped = run(9);
    assert.deepEqual([first.asks, second.asks, third.asks, capped.asks], [3, 6, 12, 12],
        'twice the asks after one restart, four times after two, never more');
    assert.ok(second.restart > first.restart && third.restart > second.restart, 'and more time before the next restart');
    assert.ok(second.rebuild > first.rebuild && third.rebuild > second.rebuild, 'and before the rebuild');
});

check('A12 a transport that has not shown a frame is starting, not frozen', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    t += 1000;
    ladder.markPackets();   // video packets arrive; the first frame has not
    for (let i = 0; i < 4; i++) {
        t += 1000;
        const step = ladder.tick();
        assert.equal(step.action, 'none', 'nothing is asked, restarted or rebuilt while the transport starts');
        assert.equal(step.reason, 'starting');
    }
    assert.equal(ladder.freezeCount, 0, 'and a start-up is not a freeze');
    assert.equal(ladder.stage, 0);
    t += 1000;   // five seconds after the first packet
    assert.equal(ladder.tick().action, 'keyframe', 'then the ladder treats it as it always did');
    assert.equal(ladder.freezeCount, 1);
    assert.equal(ladder.lastFreezeFresh, true, 'and the freeze is tagged: it began before the transport showed a frame');
    assert.ok(ladder.freezeMs >= 5000, 'its time is measured from the moment the transport started');
});

check('A13 a first frame inside the grace ends the start-up; a later still picture is an ordinary freeze', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    t += 1000;
    ladder.markPackets();
    t += 3000;
    assert.equal(ladder.tick().reason, 'starting');
    ladder.markFrame();   // three seconds after the first packet the first frame decodes
    assert.equal(ladder.freezeCount, 0, 'no freeze was ever counted');
    ladder.markPackets();   // video packets keep arriving: a still picture is a decoder stall
    t += 1600;
    assert.equal(ladder.tick().action, 'keyframe', 'a picture that stood still after it played is the same as before');
    assert.equal(ladder.lastFreezeFresh, false, 'and it is not tagged');
});

check('A14 a fresh transport starts the grace again, and never delays its rebuild', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    ladder.markFrame();
    t += 5000;
    ladder.freshTransport(2);   // the ladder restarted the transport: the keyframe asks were spent on the old one
    ladder.setConnected(true);
    t += 500;
    ladder.markPackets();
    t += 1600;
    assert.equal(ladder.tick().reason, 'starting', 'the fresh transport gets its own first-frame grace');
    assert.equal(ladder.freezeCount, 0);
    t += 3500;
    assert.equal(ladder.tick().action, 'wait', 'after it, a restarted transport is still at the rebuild step');
    assert.equal(ladder.lastFreezeFresh, true);
    t += 2500;
    assert.equal(ladder.tick().action, 'rebuild', 'and the rebuild comes 8 s after the restart, as before');

    // A first packet can arrive late. Its startup grace cannot move an existing stage-2 deadline.
    ladder.freshTransport(2);
    ladder.setConnected(true);
    t += 6000;
    ladder.markPackets();
    t += 1999;
    assert.equal(ladder.tick().reason, 'starting');
    assert.equal(ladder.starting, true, 'telemetry agrees while the restart still has time');
    assert.equal(ladder.freezeCount, 0);
    t += 1;
    assert.equal(ladder.tick().action, 'rebuild', 'first RTP at 6 s must not postpone the 8 s rebuild to 11 s');
    assert.equal(ladder.starting, false, 'telemetry must not suppress the freeze after rebuild');
    assert.equal(ladder.lastFreezeFresh, true);
});

// ── B: a frame that arrives ──────────────────────────────────────────────────────────────────────

check('A7 a quiet sender is not a freeze: no packets and no frames for a while asks for nothing', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    t += 5000;
    assert.equal(ladder.tick().action, 'none', 'a static screen share sends nothing until something changes');
    t += 10000;
    assert.equal(ladder.tick().action, 'none', 'still nothing at 15 s');
    assert.equal(ladder.stage, 0);
});

check('A8 twenty seconds with no initial frame or packets still probes startup', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    t += 20500;
    assert.equal(ladder.tick().action, 'keyframe');
});

check('A9 packets after a frame, then no frame: the stall is caught from the packets', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    t += 500; ladder.markFrame();
    t += 300; ladder.markPackets();
    t += 1600;
    assert.equal(ladder.tick().action, 'keyframe', 'packets arrived and nothing decoded');
});

check('B1 a new frame puts the ladder back to zero and closes the freeze', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    ladder.markFrame();      // the picture was moving before it stood still
    ladder.markPackets();   // video packets keep arriving: a still picture is a decoder stall
    t += 1600;
    ladder.tick();
    assert.equal(ladder.stage, 1);
    assert.equal(ladder.freezeCount, 1, 'one freeze so far');
    t += 1000;
    ladder.markFrame();
    assert.equal(ladder.stage, 0, 'the picture moved: the ladder is back to zero');
    assert.ok(ladder.freezeMs >= 1000, 'the freeze duration is counted');
    ladder.markPackets();
    t += 1600;
    ladder.tick();
    assert.equal(ladder.freezeCount, 2, 'a second freeze is a second freeze');
});

check('B2 the duration counts the freeze that is still running', () => {
    let t = 10000;
    const ladder = VH.createLadder({ now: () => t });
    ladder.setConnected(true);
    ladder.markFrame();      // the picture was moving before it stood still
    ladder.markPackets();   // video packets keep arriving: a still picture is a decoder stall
    t += 1600;
    ladder.tick();
    assert.ok(ladder.freezeMs >= 1600, 'the running freeze is already part of the total');
    t += 2000;
    assert.ok(ladder.freezeMs >= 3600, 'and it keeps growing until a frame arrives');
    ladder.markFrame();
    t += 1000;
    assert.ok(ladder.freezeMs >= 3600, 'a frame closes it without losing the time');
});

// ── C: the telemetry message ────────────────────────────────────────────────────────────────────
check('C1 the telemetry carries the decoder numbers and nothing else', () => {
    const stats = VH.readStats({
        framesDecoded: 120, framesDropped: 3, packetsReceived: 900, packetsLost: 2,
        jitter: 0.01, jitterBufferDelay: 0.05, decoderImplementation: 'FFmpegVideoDecoder',
        codecId: 'H264', somethingElse: 'ignored', framesDecodedX: 'nope',
    });
    assert.equal(stats.framesDecoded, 120);
    assert.equal(stats.decoderImplementation, 'FFmpegVideoDecoder');
    assert.equal(stats.somethingElse, undefined, 'an unknown field is not carried over');
    const msg = VH.buildTelemetry({ streamId: 2833, stats, freezeCount: 1, freezeMs: 2500, codec: 'video/H264' });
    assert.equal(msg.type, 'sfu-viewer-telemetry');
    assert.equal(msg.streamId, '2833');
    assert.equal(msg.data.codec, 'video/H264');
    assert.equal(msg.data.decoder, 'FFmpegVideoDecoder');
    assert.equal(msg.data.freezeCount, 1);
    assert.equal(msg.data.freezeMs, 2500);
    assert.ok(msg.data.at > 0);
});

check('C2 a browser that reports nothing still sends a usable message', () => {
    const msg = VH.buildTelemetry({ streamId: '7', stats: {} });
    assert.equal(msg.type, 'sfu-viewer-telemetry');
    assert.equal(msg.data.framesDecoded, null);
    assert.equal(msg.data.freezeCount, 0);
    assert.equal(msg.data.codec, '');
    assert.equal(msg.data.fresh, false, 'a picture that never froze is not a start-up');
    assert.equal(VH.buildTelemetry({ streamId: '7', stats: {}, fresh: true }).data.fresh, true,
        'a freeze that began before the first frame says so');
    assert.equal(msg.data.starting, false, 'a transport that is not starting does not say so');
    assert.equal(VH.buildTelemetry({ streamId: '7', stats: {}, starting: true }).data.starting, true,
        'a transport inside its first-frame grace says so');
});

check('C3 how far behind live: the jitter-buffer sum over the frames it was counted for', () => {
    assert.equal(Math.round(VH.bufferMs({ jitterBufferDelay: 24.43, jitterBufferEmittedCount: 668 })), 37,
        '24 s over 668 frames is 37 ms a frame, not 24 s late');
    assert.equal(Math.round(VH.bufferMs({ jitterBufferDelay: 5542, jitterBufferEmittedCount: 13972 })), 397);
    assert.equal(VH.bufferMs({ jitterBufferDelay: 24.43 }), null, 'the sum alone says nothing');
    assert.equal(VH.bufferMs({ jitterBufferDelay: 5, jitterBufferEmittedCount: 0 }), null);
    const stats = VH.readStats({
        framesReceived: 700, framesDiscarded: 2, keyFramesDecoded: 5, jitterBufferEmittedCount: 668,
        frameWidth: 1280, frameHeight: 720, path: 'udp/relay', rttMs: 85, somethingElse: 'ignored',
    });
    assert.equal(stats.path, 'udp/relay');
    assert.equal(stats.rttMs, 85);
    assert.equal(stats.keyFramesDecoded, 5);
    assert.equal(stats.somethingElse, undefined);
    const msg = VH.buildTelemetry({ streamId: 1, stats, hold: 'source-paused' });
    assert.equal(msg.data.hold, 'source-paused');
    assert.equal(msg.data.jitterBufferEmittedCount, 668);
});

check('C4 how far behind live now: the frames since the previous sample, not the average since the stream started', () => {
    const before = { jitterBufferDelay: 24.31, jitterBufferEmittedCount: 638 };
    assert.equal(Math.round(VH.delayMs({ jitterBufferDelay: 24.43, jitterBufferEmittedCount: 668 }, before)), 4,
        '0.12 s more over 30 frames is 4 ms a frame');
    // An hour at 30 ms a frame, then one second at 3 s: the average says 31 ms, the last second says 3,000.
    const hour = { jitterBufferDelay: 3240, jitterBufferEmittedCount: 108000 };
    const now = { jitterBufferDelay: 3240 + 90, jitterBufferEmittedCount: 108000 + 30 };
    assert.equal(Math.round(VH.bufferMs(now)), 31);
    assert.equal(Math.round(VH.delayMs(now, hour)), 3000);
    assert.equal(VH.delayMs(now, null), null, 'the first sample has nothing to compare with');
    assert.equal(VH.delayMs(now, now), null, 'no frame emitted since: nothing to measure');
    assert.equal(VH.delayMs(hour, now), null, 'the sums went down: a new receiver counts from zero');
    assert.equal(VH.delayMs({ jitterBufferDelay: 24.43 }, before), null, 'the sum alone says nothing');
    assert.equal(VH.buildTelemetry({ streamId: 1, stats: {}, delayMs: 3000 }).data.delayMs, 3000, 'the telemetry carries what was measured');
    assert.equal(VH.buildTelemetry({ streamId: 1, stats: {} }).data.delayMs, null);
});

// ── D: the report the viewer copies ─────────────────────────────────────────────────────────────
check('D1 the report names the stream, the codec, the decoder, the sample and the steps', () => {
    const text = VH.buildDebugReport({
        streamId: 2833,
        codec: 'video/H264',
        decoder: 'VideoToolboxVideoDecoder',
        telemetry: { framesDecoded: 10, packetsLost: 1, freezeCount: 1, freezeMs: 900 },
        steps: ['asked for a keyframe', 'restarted the receive transport'],
        browser: 'TestBrowser/1.0',
        at: Date.UTC(2026, 9, 31, 4, 6, 22),
    });
    assert.ok(text.includes('stream_id=2833'));
    assert.ok(text.includes('browser=TestBrowser/1.0'));
    assert.ok(text.includes('codec=video/H264'));
    assert.ok(text.includes('decoder=VideoToolboxVideoDecoder'));
    assert.ok(text.includes('framesDecoded=10'));
    assert.ok(text.includes('freezeCount=1'));
    assert.ok(text.includes('asked for a keyframe'));
    assert.ok(text.includes('restarted the receive transport'));
    assert.ok(text.includes('2026-10-31T04:06:22'), 'the time of the freeze is in the report');
});

check('D2 the report carries no token, no cookie and no personal data', () => {
    const text = VH.buildDebugReport({
        streamId: 2833, codec: 'video/H264', decoder: 'x', telemetry: {}, steps: [], browser: 'UA',
    });
    for (const forbidden of ['token', 'cookie', 'Bearer', 'authorization', 'password']) {
        assert.ok(!text.toLowerCase().includes(forbidden.toLowerCase()), `the report must not mention ${forbidden}`);
    }
});

// ── E: the server's freeze detection and its metric ─────────────────────────────────────────────
const viewerHealth = require('../server/streaming/viewer-health');

check('E1 a moving picture is not a freeze', () => {
    const tracker = new viewerHealth.ViewerTracker();
    let seen = tracker.observe({ framesDecoded: 10, packetsReceived: 100, codec: 'video/H264' }, 1000);
    assert.equal(seen.freeze, false);
    seen = tracker.observe({ framesDecoded: 40, packetsReceived: 400, codec: 'video/H264' }, 6000);
    assert.equal(seen.freeze, false);
});

check('E2 no new frame for 2 s while packets arrive is a freeze, logged once', () => {
    const tracker = new viewerHealth.ViewerTracker();
    tracker.observe({ framesDecoded: 40, packetsReceived: 400, codec: 'video/H264' }, 1000);
    // The frames stop but the packets keep coming: the media flows, the picture is stuck.
    let seen = tracker.observe({ framesDecoded: 40, packetsReceived: 500, codec: 'video/H264' }, 2000);
    assert.equal(seen.freeze, false, 'one second of silence is not yet a freeze');
    seen = tracker.observe({ framesDecoded: 40, packetsReceived: 600, codec: 'video/H264' }, 3500);
    assert.equal(seen.freeze, true, '2.5 s without a frame while packets arrive is a freeze');
    assert.equal(seen.first, true, 'the freeze is logged the first time it is seen');
    assert.ok(seen.reason.includes('no new frame'));
    // The next sample is the same freeze: it is not logged again.
    seen = tracker.observe({ framesDecoded: 40, packetsReceived: 700, codec: 'video/H264' }, 5000);
    assert.equal(seen.freeze, true);
    assert.equal(seen.first, false, 'the same freeze is not logged twice');
});

check('E3 a picture that moves again ends the freeze', () => {
    const tracker = new viewerHealth.ViewerTracker();
    tracker.observe({ framesDecoded: 40, packetsReceived: 400 }, 1000);
    tracker.observe({ framesDecoded: 40, packetsReceived: 500 }, 3500);
    tracker.observe({ framesDecoded: 90, packetsReceived: 900 }, 4000);
    const seen = tracker.observe({ framesDecoded: 130, packetsReceived: 950 }, 9000);
    assert.equal(seen.freeze, false, 'the picture kept moving: no freeze');
});

check('E4 the player saying it saw a freeze is a freeze too', () => {
    const tracker = new viewerHealth.ViewerTracker();
    tracker.observe({ framesDecoded: 40, packetsReceived: 400, freezeCount: 0 }, 1000);
    const seen = tracker.observe({ framesDecoded: 40, packetsReceived: 500, freezeCount: 1 }, 6000);
    assert.equal(seen.freeze, true);
    assert.ok(seen.reason.includes('player'));
});

check('E5 a freeze is counted per stream and reaches the metric', () => {
    viewerHealth.reset();
    const series = [];
    const registry = {
        counter(opts) {
            const s = {};
            const c = {
                name: opts.name,
                inc(labels) {
                    const key = JSON.stringify(labels || {});
                    s[key] = (s[key] || 0) + 1;
                    series.push({ key, count: s[key] });
                },
            };
            return c;
        },
    };
    viewerHealth.attachCounter(registry);
    const total = viewerHealth.noteFreeze({ streamId: 2833, peerId: 'peer-4', codec: 'video/H264', reason: 'no new frame', detail: 'framesDecoded=40' });
    assert.equal(total, 1);
    assert.equal(viewerHealth.streamFreezes(2833), 1);
    assert.equal(viewerHealth.streamFreezes(9999), 0);
    assert.equal(series.length, 1);
    assert.equal(series[0].key, JSON.stringify({ codec: 'video/H264', hold: 'none' }), 'the metric says whether the source was the cause');
    assert.equal(series[0].count, 1);
    viewerHealth.noteFreeze({ streamId: 2833, peerId: 'peer-5', codec: 'video/H264' });
    assert.equal(viewerHealth.streamFreezes(2833), 2);
    // A freeze while the source was paused is counted too, and says so.
    viewerHealth.noteFreeze({ streamId: 2833, peerId: 'peer-6', codec: 'video/H264', hold: 'source-paused' });
    assert.equal(viewerHealth.streamFreezes(2833), 3);
    assert.equal(series[series.length - 1].key, JSON.stringify({ codec: 'video/H264', hold: 'source-paused' }));
    viewerHealth.reset();
    assert.equal(viewerHealth.streamFreezes(2833), 0);
});

check('E6 a telemetry payload from the browser is cleaned up before it is counted', () => {
    const s = viewerHealth.normalize({ framesDecoded: 'many', packetsLost: 3, codec: 'x'.repeat(200), freezeCount: null });
    assert.equal(s.framesDecoded, null, 'a number that is not a number is dropped');
    assert.equal(s.packetsLost, 3);
    assert.equal(s.codec.length, 32, 'a long codec name is cut');
    assert.equal(s.freezeCount, null);
    assert.equal(s.starting, false, 'only a real true says a transport is starting');
    assert.equal(viewerHealth.normalize({ starting: 'yes' }).starting, false);
    assert.equal(viewerHealth.normalize({ starting: true }).starting, true);
});

check('E7 the server reads the same number, and a freeze says why the player was waiting', () => {
    assert.equal(viewerHealth.bufferMs({ jitterBufferDelay: 24.43, jitterBufferEmittedCount: 668 }), 37);
    assert.equal(viewerHealth.bufferMs({ jitterBufferDelay: 5542, jitterBufferEmittedCount: 13972 }), 397);
    assert.equal(viewerHealth.bufferMs({ jitterBufferDelay: 24.43 }), null);
    const tracker = new viewerHealth.ViewerTracker();
    const seen = tracker.observe({
        framesDecoded: 40, packetsReceived: 400, freezeCount: 1, hold: 'source-gone',
        jitterBufferDelay: 2, jitterBufferEmittedCount: 100, path: 'udp/relay', rttMs: 85,
    }, 6000);
    assert.equal(seen.hold, 'source-gone');
    assert.equal(seen.bufferMs, 20);
    assert.equal(seen.delayMs, null, 'a player that did not measure it sends nothing');
    assert.ok(seen.detail.includes('bufferMs=20'));
    assert.ok(seen.detail.includes('path=udp/relay'));
    assert.ok(seen.detail.includes('rttMs=85'));
    // The player's own measurement (the frames since its previous sample) is what the log line shows as the delay.
    const measured = tracker.observe({
        framesDecoded: 40, packetsReceived: 450, jitterBufferDelay: 2, jitterBufferEmittedCount: 100, delayMs: 3000,
    }, 11000);
    assert.equal(measured.delayMs, 3000);
    assert.ok(measured.detail.includes('delayMs=3000'), measured.detail);
    assert.ok(measured.detail.includes('bufferMs=20'), 'next to the average since the stream started');
});

check('E8 a transport that is starting is not frozen: not the packet-free sample, not the first RTP without a frame', () => {
    const tracker = new viewerHealth.ViewerTracker();
    // A viewer joins: one sample before any video packet has arrived, then its first RTP with nothing decoded yet.
    let seen = tracker.observe({ framesDecoded: 0, packetsReceived: 0, codec: 'video/H264', starting: false }, 1000);
    assert.equal(seen.freeze, false, 'no packets yet: nothing to judge');
    seen = tracker.observe({ framesDecoded: 0, packetsReceived: 40, codec: 'video/H264', starting: true }, 6000);
    assert.equal(seen.freeze, false, 'the first packet-bearing sample is a start-up, not a freeze');
    assert.equal(seen.first, false);
    // Five seconds later nothing has been decoded and the player says its grace is over: now it is a freeze.
    seen = tracker.observe({ framesDecoded: 0, packetsReceived: 80, codec: 'video/H264', starting: false }, 11000);
    assert.equal(seen.freeze, true, 'a transport that never showed a frame is frozen once the grace is over');
    assert.equal(seen.first, true);
    assert.ok(seen.reason.includes('no new frame'));
    // The frame arrives: the picture moves again and the freeze is over.
    seen = tracker.observe({ framesDecoded: 30, packetsReceived: 120, codec: 'video/H264', starting: false }, 12000);
    assert.equal(seen.freeze, false);

    // A start-up that gets its frame inside the grace is never a freeze.
    const quick = new viewerHealth.ViewerTracker();
    quick.observe({ framesDecoded: 0, packetsReceived: 0, starting: false }, 1000);
    assert.equal(quick.observe({ framesDecoded: 0, packetsReceived: 40, starting: true }, 6000).freeze, false);
    assert.equal(quick.observe({ framesDecoded: 30, packetsReceived: 90, starting: false }, 8000).freeze, false, 'the first frame arrived');
    assert.equal(quick.observe({ framesDecoded: 60, packetsReceived: 140, starting: false }, 13000).freeze, false);

    // A player whose script predates the grace says nothing, and is judged as it always was (it counts the freeze itself).
    const old = new viewerHealth.ViewerTracker();
    old.observe({ framesDecoded: 0, packetsReceived: 0 }, 1000);
    assert.equal(old.observe({ framesDecoded: 0, packetsReceived: 40 }, 6000).freeze, true);
});

check('E9 a later inferred freeze cannot inherit the client\'s startup marker', () => {
    const tracker = new viewerHealth.ViewerTracker();
    const startup = tracker.observe({ framesDecoded: 0, packetsReceived: 40, freezeCount: 1, fresh: true }, 1000);
    assert.equal(startup.first, true);
    assert.equal(startup.fresh, true, 'a new freeze reported by the client retains its startup marker');

    const playing = tracker.observe({ framesDecoded: 30, packetsReceived: 120, freezeCount: 1, fresh: true }, 6000);
    assert.equal(playing.freeze, false, 'decoded frames clear the prior freeze');
    const later = tracker.observe({ framesDecoded: 30, packetsReceived: 180, freezeCount: 1, fresh: true }, 11000);
    assert.equal(later.first, true, 'packets without new frames are a different, inferred freeze');
    assert.match(later.reason, /no new frame/);
    assert.equal(later.fresh, false, 'the unchanged client counter makes fresh describe an older freeze');
});

// ── F: the server's keyframe asks, and what it answers when there is nothing to ask ────────
// (The handler answers after a moment, so these checks run in the async part below.)
const broadcastServer = require('../server/streaming/broadcast-server');
const webrtcSFU = require('../server/streaming/webrtc-sfu');
const { WebSocket } = require('ws');

(async () => {
    await checkAsync('F1 one keyframe ask per consumer every 1.5 s, and the answer says what the source is doing', async () => {
        const asked = [];
        const room = { consumers: new Map(), transports: new Map(), producers: new Map() };
        room.consumers.set('c-video', {
            consumer: { kind: 'video', closed: false, requestKeyFrame: async () => { asked.push('c-video'); } },
        });
        room.consumers.set('c-audio', {
            consumer: { kind: 'audio', closed: false, requestKeyFrame: async () => { asked.push('c-audio'); } },
        });
        webrtcSFU.rooms.set('stream-4242', room);
        const sent = [];
        const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (raw) => sent.push(JSON.parse(raw)) };
        const client = {
            role: 'viewer', peerId: 'peer-test', streamId: 4242,
            _sfuViewerRoomId: 'stream-4242', _sfuViewerConsumerIds: ['c-video', 'c-audio'],
        };

        await broadcastServer._handleSfuViewerKeyframe(ws, client);
        assert.deepEqual(asked, ['c-video'], 'only the video consumer is asked, and only once');
        assert.equal(sent.length, 1);
        assert.equal(sent[0].asked, 1);
        assert.equal(sent[0].source, 'unknown', 'nothing has been read from the source yet');

        // Straight away: the rate limit holds.
        await broadcastServer._handleSfuViewerKeyframe(ws, client);
        assert.deepEqual(asked, ['c-video'], 'a second ask inside the window is throttled');
        assert.equal(sent.length, 2);
        assert.equal(sent[1].throttled, 1, 'the viewer is told the ask was throttled');

        // Inside the window (1.3 s after the last ask) and after it (1.7 s).
        const last = client._lastKeyframeAskAt.get('c-video');
        client._lastKeyframeAskAt.set('c-video', last - 1300);
        await broadcastServer._handleSfuViewerKeyframe(ws, client);
        assert.deepEqual(asked, ['c-video'], '1.3 s after the last ask is still throttled');
        client._lastKeyframeAskAt.set('c-video', last - 1700);
        await broadcastServer._handleSfuViewerKeyframe(ws, client);
        assert.deepEqual(asked, ['c-video', 'c-video'], '1.7 s after it the ask goes through');
        webrtcSFU.rooms.delete('stream-4242');
    });

    await checkAsync('F2 a keyframe ask with nothing to ask says why: watch the current producer, or the source is gone', async () => {
        const room = { consumers: new Map(), transports: new Map(), producers: new Map() };
        // The viewer's video consumer was closed when its producer went; the stream has a new one.
        room.consumers.set('c-video', { consumer: { kind: 'video', closed: true, producerId: 'p-old' } });
        room.producers.set('p-new', { producer: { kind: 'video', closed: false }, peerId: 'bc', transportId: 't1' });
        webrtcSFU.rooms.set('stream-4243', room);
        const sent = [];
        const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (raw) => sent.push(JSON.parse(raw)) };
        const client = {
            role: 'viewer', peerId: 'peer-test', streamId: 4243,
            _sfuViewerRoomId: 'stream-4243', _sfuViewerConsumerIds: ['c-video'], _sfuViewerTransportId: 'vt1',
        };
        const of = (type) => sent.filter((m) => m.type === type);
        await broadcastServer._handleSfuViewerKeyframe(ws, client);
        assert.equal(of('sfu-keyframe-requested').length, 1);
        assert.equal(of('sfu-keyframe-requested')[0].asked, 0);
        assert.equal(of('sfu-keyframe-requested')[0].throttled, 0);
        assert.equal(of('sfu-keyframe-requested')[0].source, 'moved', 'nothing to ask: the viewer is told to watch the current producer');
        assert.equal(of('sfu-source-moved').length, 1);

        // No producer at all: the source is gone. (One answer per viewer per second, so the debounce is cleared.)
        room.producers.clear();
        client._lastSourceResolvedAt = 0;
        await broadcastServer._handleSfuViewerKeyframe(ws, client);
        assert.equal(of('sfu-keyframe-requested')[1].source, 'gone');
        assert.equal(of('sfu-source-unavailable').length, 1);
        assert.equal(of('sfu-source-unavailable')[0].reason, 'producer_removed');
        webrtcSFU.rooms.delete('stream-4243');
    });

    await checkAsync('F3 is the source sending? rising bytes say sending, level bytes say silent, a stale reading says unknown', async () => {
        let bytes = 1000;
        const room = { producers: new Map([['p', { producer: { kind: 'video', closed: false, getStats: async () => [{ byteCount: bytes }] } }]]) };
        webrtcSFU.rooms.set('stream-4244', room);
        const state = (id) => broadcastServer._sourceState(id);
        broadcastServer._sourceReadings = new Map();
        assert.equal(await state('stream-4244'), 'unknown', 'the first reading has nothing to compare with');
        const first = broadcastServer._sourceReadings.get('stream-4244');
        assert.equal(await state('stream-4244'), 'unknown', 'a second ask inside the same second is answered from the first reading');
        assert.equal(broadcastServer._sourceReadings.get('stream-4244'), first, '…and takes no new one');
        broadcastServer._sourceReadings.set('stream-4244', { at: Date.now() - 2000, bytes: 1000, state: 'unknown' });
        bytes = 1500;
        assert.equal(await state('stream-4244'), 'sending', 'the source has sent more since');
        broadcastServer._sourceReadings.set('stream-4244', { at: Date.now() - 2000, bytes: 1500, state: 'sending' });
        assert.equal(await state('stream-4244'), 'silent', 'nothing has arrived: a paused camera, a stalled phone, a still screen share');
        broadcastServer._sourceReadings.set('stream-4244', { at: Date.now() - 6000, bytes: 1500, state: 'silent' });
        assert.equal(await state('stream-4244'), 'unknown', 'a reading from six seconds ago says nothing about now');
        webrtcSFU.rooms.delete('stream-4244');
        broadcastServer._sourceReadings = new Map();
    });

    check('F4 a viewer whose consumers were all closed is on a dead producer — one still setting up is not', () => {
        const room = { consumers: new Map(), transports: new Map(), producers: new Map() };
        room.producers.set('p-new', { producer: { kind: 'video', closed: false }, peerId: 'bc', transportId: 't1' });
        room.consumers.set('c-video', { consumer: { kind: 'video', closed: true, producerId: 'p-old' } });
        webrtcSFU.rooms.set('stream-4245', room);
        const client = { _sfuViewerRoomId: 'stream-4245', _sfuViewerConsumerIds: ['c-video'], _sfuViewerHadConsumers: true };
        assert.equal(broadcastServer._viewerOnStaleProducers(client), true, 'every consumer it had is closed and the stream has a producer: it must watch again');
        client._sfuViewerHadConsumers = false;
        assert.equal(broadcastServer._viewerOnStaleProducers(client), false, 'still setting up: nothing to move');
        client._sfuViewerHadConsumers = true;
        room.producers.clear();
        assert.equal(broadcastServer._viewerOnStaleProducers(client), false, 'no producer at all: there is nothing to watch');
        room.producers.set('p-new', { producer: { kind: 'video', closed: false }, peerId: 'bc', transportId: 't1' });
        room.consumers.set('c-video', { consumer: { kind: 'video', closed: false, producerId: 'p-new' } });
        assert.equal(broadcastServer._viewerOnStaleProducers(client), false, 'on the current producer: left alone');
        room.consumers.get('c-video').consumer.producerId = 'p-old';
        assert.equal(broadcastServer._viewerOnStaleProducers(client), true, 'on an older one: moved');
        webrtcSFU.rooms.delete('stream-4245');
    });

    check('F6 the sound going while the picture goes on says nothing; a new sound producer asks the viewer to watch again', () => {
        const room = { consumers: new Map(), transports: new Map(), producers: new Map() };
        room.producers.set('p-video', { producer: { kind: 'video', closed: false }, peerId: 'bc', transportId: 't1' });
        room.consumers.set('c-audio', { consumer: { kind: 'audio', closed: true, producerId: 'a-old' } });
        webrtcSFU.rooms.set('stream-4247', room);
        const sent = [];
        const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (raw) => sent.push(JSON.parse(raw)) };
        const client = {
            role: 'viewer', peerId: 'peer-test', streamId: 4247,
            _sfuViewerRoomId: 'stream-4247', _sfuViewerConsumerIds: ['c-audio'], _sfuViewerTransportId: 'vt1',
        };
        assert.equal(broadcastServer._resolveViewerSource(ws, client, 'audio'), null);
        assert.equal(sent.length, 0, 'no source-unavailable over a moving picture');
        room.producers.set('p-audio', { producer: { kind: 'audio', closed: false }, peerId: 'bc', transportId: 't1' });
        assert.equal(broadcastServer._resolveViewerSource(ws, client, 'audio'), 'moved');
        assert.deepEqual(sent.map((m) => m.type), ['sfu-source-moved']);
        webrtcSFU.rooms.delete('stream-4247');
    });

    await checkAsync('F5 when a producer goes, its viewers are told within a moment — without waiting for the ladder', async () => {
        broadcastServer._bindSfuEvents();
        const room = { consumers: new Map(), transports: new Map(), producers: new Map() };
        room.producers.set('p-new', { producer: { kind: 'video', closed: false }, peerId: 'bc', transportId: 't1' });
        room.consumers.set('c-video', { consumer: { kind: 'video', closed: true, producerId: 'p-old' } });
        webrtcSFU.rooms.set('stream-4246', room);
        const sent = [];
        const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (raw) => sent.push(JSON.parse(raw)) };
        const client = {
            role: 'viewer', peerId: 'peer-7', streamId: 4246,
            _sfuViewerRoomId: 'stream-4246', _sfuViewerConsumerIds: ['c-video'], _sfuViewerTransportId: 'vt1',
        };
        broadcastServer.clients.set(ws, client);
        webrtcSFU.emit('consumer-closed', { roomId: 'stream-4246', consumerId: 'c-video', peerId: 'peer-7', kind: 'video' });
        assert.equal(sent.length, 0, 'not at once: a replacement producer may be a few milliseconds behind');
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.deepEqual(sent.map((m) => m.type), ['sfu-source-moved']);

        // A viewer that was not consuming that consumer hears nothing.
        const sentOther = [];
        const wsOther = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (raw) => sentOther.push(JSON.parse(raw)) };
        broadcastServer.clients.set(wsOther, {
            role: 'viewer', peerId: 'peer-8', streamId: 4246,
            _sfuViewerRoomId: 'stream-4246', _sfuViewerConsumerIds: [], _sfuViewerTransportId: 'vt2',
        });
        webrtcSFU.emit('consumer-closed', { roomId: 'stream-4246', consumerId: 'c-video', peerId: 'peer-8', kind: 'video' });
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(sentOther.length, 0, 'another viewer is left alone');

        broadcastServer.clients.delete(ws);
        broadcastServer.clients.delete(wsOther);
        webrtcSFU.rooms.delete('stream-4246');
        for (const ev of ['producer-added', 'whip-ice-connected', 'producer-removed', 'consumer-closed']) webrtcSFU.removeAllListeners(ev);
        broadcastServer._sfuEventsBound = false;
    });

    // ── G: the server's telemetry handler ───────────────────────────────────────────────────────────
    check('G1 the server logs one line per freeze and counts it', () => {
        viewerHealth.reset();
        const logged = [];
        const realLog = console.log;
        console.log = (...args) => { logged.push(args.join(' ')); };
        try {
            const sent = [];
            const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (raw) => sent.push(JSON.parse(raw)) };
            const client = { role: 'viewer', peerId: 'peer-4', streamId: 2833 };
            broadcastServer._handleSfuViewerTelemetry(ws, client, { data: { framesDecoded: 40, packetsReceived: 400, codec: 'video/H264' } }, 1000);
            // Three seconds later the frames stop but the packets keep coming.
            broadcastServer._handleSfuViewerTelemetry(ws, client, { data: { framesDecoded: 40, packetsReceived: 500, codec: 'video/H264' } }, 4000);
            broadcastServer._handleSfuViewerTelemetry(ws, client, { data: { framesDecoded: 40, packetsReceived: 600, codec: 'video/H264' } }, 7000);

            const freezeLines = logged.filter((l) => l.includes('froze on stream 2833'));
            assert.equal(freezeLines.length, 1, 'the freeze is logged once, not once per sample');
            assert.ok(freezeLines[0].includes('peer-4'));
            assert.ok(freezeLines[0].includes('video/H264'));
            assert.ok(freezeLines[0].includes('hold=none'), 'a freeze the viewer can fix says so');
            assert.ok(freezeLines[0].includes('browser=unknown'), 'a client the server never saw connect has no browser to name');
            assert.equal(viewerHealth.streamFreezes(2833), 1);
        } finally {
            console.log = realLog;
            viewerHealth.reset();
        }
    });

    check('G1b a socket is named by its browser family and version, never by its whole User-Agent', () => {
        const { socketBrowser } = viewerHealth;
        assert.equal(socketBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), 'chrome/131');
        assert.equal(socketBrowser('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36'), 'chrome-android/157');
        assert.equal(socketBrowser('Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0'), 'firefox/146');
        assert.equal(socketBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1'), 'safari-ios/26');
        assert.equal(socketBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15'), 'safari/17');
        assert.equal(socketBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0'), 'edge/157');
        assert.equal(socketBrowser('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36 EdgA/157.0.3810.82'), 'edge-android/157', 'Edge on Android is not Chrome');
        assert.equal(socketBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 EdgiOS/157.0.3810.82 Mobile/15E148 Safari/605.1.15'), 'edge-ios/157', 'Edge on iOS is not Safari');
        assert.equal(socketBrowser('node'), 'other', 'a client that is not a browser');
        assert.equal(socketBrowser(''), 'none');
        assert.equal(socketBrowser('   '), 'none');
        assert.equal(socketBrowser(undefined), 'none', 'a socket that sends no User-Agent');
    });

    await checkAsync('G1c a viewer\'s socket says which browser it is, and its freeze line carries it', async () => {
        const { EventEmitter } = require('events');
        const db = require('../server/db/database');
        const realGet = db.getStreamById;
        const realLog = console.log;
        const realWarn = console.warn;
        const logged = [];
        const sockets = [];
        console.log = (...args) => { logged.push(args.join(' ')); };
        console.warn = () => {};
        try {
            db.getStreamById = async (id) => ({ id, is_live: 1, user_id: 1, managed_stream_id: null });
            const connect = async (streamId, ua) => {
                const ws = new EventEmitter();
                ws.readyState = WebSocket.OPEN;
                ws.bufferedAmount = 0;
                ws.send = () => {};
                ws.ping = () => {};
                ws.close = () => { ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
                sockets.push(ws);
                const headers = ua ? { 'user-agent': ua } : {};
                await broadcastServer.handleConnection(ws, {
                    url: `/ws/broadcast?streamId=${streamId}&role=viewer`,
                    headers,
                    socket: { remoteAddress: '203.0.113.9' },
                });
                return ws;
            };
            const chrome = await connect(9101, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
            const client = broadcastServer.clients.get(chrome);
            assert.equal(client.browser, 'chrome/131', 'the socket is remembered by its browser family, not its whole User-Agent');
            // Its picture freezes: the one line the server writes says which browser.
            broadcastServer._handleSfuViewerTelemetry(chrome, client, { data: { framesDecoded: 40, packetsReceived: 400, codec: 'video/H264' } }, 1000);
            broadcastServer._handleSfuViewerTelemetry(chrome, client, { data: { framesDecoded: 40, packetsReceived: 500, codec: 'video/H264' } }, 4000);
            const lines = logged.filter((l) => l.includes('froze on stream 9101'));
            assert.equal(lines.length, 1);
            assert.ok(lines[0].includes('browser=chrome/131'), lines[0]);
            assert.ok(!/Windows NT|AppleWebKit/.test(lines[0]), 'and not the whole User-Agent');
            chrome.close();
            // A socket that sends no User-Agent (an automated one) says so.
            const script = await connect(9102, '');
            const scriptClient = broadcastServer.clients.get(script);
            assert.equal(scriptClient.browser, 'none');
            broadcastServer._handleSfuViewerTelemetry(script, scriptClient, { data: { framesDecoded: 40, packetsReceived: 400, codec: 'video/H264' } }, 1000);
            broadcastServer._handleSfuViewerTelemetry(script, scriptClient, { data: { framesDecoded: 40, packetsReceived: 500, codec: 'video/H264' } }, 4000);
            const scriptLines = logged.filter((l) => l.includes('froze on stream 9102'));
            assert.equal(scriptLines.length, 1);
            assert.ok(scriptLines[0].includes('browser=none'), scriptLines[0]);
        } finally {
            for (const ws of sockets) { try { ws.close(); } catch { /* already closed */ } }
            broadcastServer.rooms.delete(9101);
            broadcastServer.rooms.delete(9102);
            db.getStreamById = realGet;
            console.log = realLog;
            console.warn = realWarn;
            viewerHealth.reset();
        }
    });

    check('G2 a telemetry message that arrives too fast is ignored', () => {
        viewerHealth.reset();
        const logged = [];
        const realLog = console.log;
        console.log = (...args) => { logged.push(args.join(' ')); };
        try {
            const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: () => {} };
            const client = { role: 'viewer', peerId: 'peer-5', streamId: 2834 };
            broadcastServer._handleSfuViewerTelemetry(ws, client, { data: { framesDecoded: 1, packetsReceived: 1, codec: 'video/VP8' } }, 1000);
            broadcastServer._handleSfuViewerTelemetry(ws, client, { data: { framesDecoded: 1, packetsReceived: 2, codec: 'video/VP8' } }, 1500);
            const freezeLines = logged.filter((l) => l.includes('froze on stream 2834'));
            assert.equal(freezeLines.length, 0, 'a flood of telemetry does not invent freezes');
        } finally {
            console.log = realLog;
            viewerHealth.reset();
        }
    });

    check('G3 a freeze that began before the transport showed a frame is logged as one', () => {
        viewerHealth.reset();
        const logged = [];
        const realLog = console.log;
        console.log = (...args) => { logged.push(args.join(' ')); };
        try {
            const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: () => {} };
            const client = { role: 'viewer', peerId: 'peer-6', streamId: 2835 };
            broadcastServer._handleSfuViewerTelemetry(ws, client, { data: { framesDecoded: 0, packetsReceived: 400, codec: 'video/H264', freezeCount: 1, freezeMs: 5200, fresh: true } }, 1000);
            const lines = logged.filter((l) => l.includes('froze on stream 2835'));
            assert.equal(lines.length, 1, 'the freeze is logged');
            assert.ok(lines[0].includes('before this transport showed a frame'), 'the line says it was a start-up');
            assert.ok(lines[0].includes('fresh=1'));
            assert.equal(viewerHealth.streamFreezes(2835), 1);
            // The next freeze, after the picture had played, is an ordinary one.
            broadcastServer._handleSfuViewerTelemetry(ws, client, { data: { framesDecoded: 300, packetsReceived: 900, codec: 'video/H264', freezeCount: 2, freezeMs: 3000, fresh: false } }, 6000);
            const after = logged.filter((l) => l.includes('froze on stream 2835'));
            assert.equal(after.length, 2);
            assert.ok(after[1].includes('— the player saw the picture freeze |'), 'a freeze after the first frame is an ordinary one');
            assert.ok(after[1].includes('fresh=0'));
        } finally {
            console.log = realLog;
            viewerHealth.reset();
        }
    });

    check('G4 a viewer whose transport is still starting is neither logged nor counted', () => {
        viewerHealth.reset();
        const logged = [];
        const realLog = console.log;
        console.log = (...args) => { logged.push(args.join(' ')); };
        try {
            const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: () => {} };
            const client = { role: 'viewer', peerId: 'peer-7', streamId: 2836 };
            const data = (packetsReceived, starting) => ({ data: { framesDecoded: 0, packetsReceived, codec: 'video/H264', starting } });
            broadcastServer._handleSfuViewerTelemetry(ws, client, data(0, false), 1000);
            broadcastServer._handleSfuViewerTelemetry(ws, client, data(40, true), 6000);
            broadcastServer._handleSfuViewerTelemetry(ws, client, data(80, true), 11000);
            assert.equal(logged.filter((l) => l.includes('froze on stream 2836')).length, 0, 'a start-up is not a freeze');
            assert.equal(viewerHealth.streamFreezes(2836), 0);
            // The grace is over and the first frame never came: now it is logged, once.
            broadcastServer._handleSfuViewerTelemetry(ws, client, data(120, false), 16000);
            assert.equal(logged.filter((l) => l.includes('froze on stream 2836')).length, 1);
            assert.equal(viewerHealth.streamFreezes(2836), 1);
        } finally {
            console.log = realLog;
            viewerHealth.reset();
        }
    });

    // ── H. Behind another app (12-10, the owner: "often never recovers … especially if you switch apps") ──
    // A phone stops decoding a hidden page's video while packets keep arriving: the ladder must wait, not climb to a rebuild
    // that cannot finish in the background.
    async function checkAsync(name, fn) {
        try { await fn(); console.log('  ✓', name); }
        catch (e) { failures++; console.log('  ✗', name, '\n     ', e.message); }
    }
    function hiddenRig({ framesMove }) {
        const rig = { t: 0, hidden: false, packets: 0, frames: 10, sent: [], restarts: 0, rebuilds: 0 };
        rig.mon = VH.createMonitor({
            now: () => rig.t,
            isHidden: () => rig.hidden,
            getReceiver: () => ({ getStats: async () => new Map([['v', { type: 'inbound-rtp', kind: 'video', packetsReceived: rig.packets, framesDecoded: rig.frames, framesReceived: rig.packets / 50 }]]) }),
            send: (m) => rig.sent.push(m),
            restartTransport: () => { rig.restarts++; },
            rebuild: () => { rig.rebuilds++; },
        });
        rig.step = async (ms) => { rig.t += ms; rig.packets += 50; if (framesMove && !rig.hidden) rig.frames += 30; await rig.mon.poll(); };
        rig.asks = () => rig.sent.filter((m) => m && m.type === 'sfu-viewer-keyframe').length;
        return rig;
    }
// ── H. Behind another app (12-10, the owner: "often never recovers … especially if you switch apps") ──
// A phone stops decoding a hidden page's video while packets keep arriving: the ladder must wait, not climb to a rebuild
// that cannot finish in the background.
async function checkAsync(name, fn) {
    try { await fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.message); }
}
function hiddenRig({ framesMove }) {
    const rig = { t: 0, hidden: false, packets: 0, frames: 10, sent: [], restarts: 0, rebuilds: 0 };
    rig.mon = VH.createMonitor({
        now: () => rig.t,
        isHidden: () => rig.hidden,
        getReceiver: () => ({ getStats: async () => new Map([['v', { type: 'inbound-rtp', kind: 'video', packetsReceived: rig.packets, framesDecoded: rig.frames, framesReceived: rig.packets / 50 }]]) }),
        send: (m) => rig.sent.push(m),
        restartTransport: () => { rig.restarts++; },
        rebuild: () => { rig.rebuilds++; },
    });
    rig.step = async (ms) => { rig.t += ms; rig.packets += 50; if (framesMove && !rig.hidden) rig.frames += 30; await rig.mon.poll(); };
    rig.asks = () => rig.sent.filter((m) => m && m.type === 'sfu-viewer-keyframe').length;
    return rig;
}
    await checkAsync('H1 behind another app the ladder waits: 30 s of packets with no frames asks for nothing', async () => {
        const r = hiddenRig({ framesMove: false });
        r.mon.connected();
        await r.step(0);
        r.hidden = true;
        for (let i = 0; i < 30; i++) await r.step(1000);
        assert.equal(r.mon.away, true, 'the monitor knows the page is away');
        assert.equal(r.asks(), 0, 'no keyframe asks while hidden');
        assert.equal(r.restarts + r.rebuilds, 0, 'no restart and no rebuild while hidden');
        r.hidden = false;
        await r.step(500);
        assert.equal(r.mon.away, false, 'back in front');
        assert.equal(r.asks(), 0, 'back in front: the usual grace before the first ask');
        await r.step(1600);
        assert.equal(r.asks(), 1, 'still frozen after the grace: one keyframe ask (a resumed decoder needs one)');
        assert.equal(r.restarts + r.rebuilds, 0, 'no restart yet');
    });
    await checkAsync('H2 a picture that comes back with the page asks for nothing', async () => {
        const r = hiddenRig({ framesMove: true });
        r.mon.connected();
        await r.step(0);
        r.hidden = true;
        for (let i = 0; i < 20; i++) await r.step(1000);
        r.hidden = false;
        for (let i = 0; i < 10; i++) await r.step(1000);
        assert.equal(r.asks() + r.restarts + r.rebuilds, 0, 'frames moving after the return: no recovery at all');
    });
    // ── I. A picture stuck on screen while frames decode (12-10, the owner's phone: a still frame while the stream ran
    // for everyone else, and the monitor saw nothing because the decoder's count kept rising).
    const stuckRig = (over = {}) => {
        const r = { t: 0, hidden: false, packets: 0, frames: 10, sent: [], restarts: 0, rebuilds: 0, repaints: 0, onScreen: true, resumes: 0, paused: false };
        r.mon = VH.createMonitor(Object.assign({
            now: () => r.t,
            isHidden: () => r.hidden,
            getReceiver: () => ({ getStats: async () => new Map([['v', { type: 'inbound-rtp', kind: 'video', packetsReceived: r.packets, framesDecoded: r.frames }]]) }),
            send: (m) => r.sent.push(m),
            restartTransport: () => { r.restarts++; },
            rebuild: () => { r.rebuilds++; },
            repaint: () => { r.repaints++; },
            onScreen: () => r.onScreen,
            ensurePlaying: () => { if (!r.paused) return false; r.resumes++; r.paused = false; return true; },
        }, over));
        r.step = async (ms, presented) => { r.t += ms; r.packets += 50; if (!r.hidden) r.frames += 30; if (presented) r.mon.markPresented(); await r.mon.poll(); };
        return r;
    };
    await checkAsync('I1 frames decode, none reach the screen: re-attached after 4 s, again after 4 more, then rebuilt', async () => {
        const r = stuckRig();
        r.mon.connected();
        await r.step(0, true);
        await r.step(1000, true);
        for (let i = 0; i < 3; i++) await r.step(1000, false);
        assert.equal(r.repaints, 0, 'not before 4 s');
        await r.step(1000, false);
        assert.equal(r.repaints, 1, 'a stuck picture is attached again');
        for (let i = 0; i < 4; i++) await r.step(1000, false);
        assert.equal(r.repaints, 2, 'once more after another 4 s');
        for (let i = 0; i < 4; i++) await r.step(1000, false);
        assert.equal(r.rebuilds, 1, 'the third time rebuilds the session');
        assert.equal(r.repaints, 2);
        assert.equal(r.sent.filter((m) => m && m.type === 'sfu-viewer-keyframe').length, 0, 'the decoder was fine: no keyframe asks');
    });
    await checkAsync('I2 a picture that moves again resets the count', async () => {
        const r = stuckRig();
        r.mon.connected();
        await r.step(0, true);
        for (let i = 0; i < 4; i++) await r.step(1000, false);
        assert.equal(r.repaints, 1);
        for (let i = 0; i < 10; i++) await r.step(1000, true);
        for (let i = 0; i < 4; i++) await r.step(1000, false);
        assert.equal(r.repaints, 2, 'a new stuck spell starts from one');
        assert.equal(r.rebuilds, 0);
    });
    await checkAsync('I3 off screen, hidden, or without the frame signal: nothing', async () => {
        const off = stuckRig();
        off.mon.connected();
        await off.step(0, true);
        off.onScreen = false;
        for (let i = 0; i < 12; i++) await off.step(1000, false);
        off.onScreen = true;
        await off.step(1000, false);
        assert.equal(off.repaints, 0, 'scrolled away or paused: frames are not presented, and that is fine');
        const hid = stuckRig();
        hid.mon.connected();
        await hid.step(0, true);
        hid.hidden = true;
        for (let i = 0; i < 12; i++) await hid.step(1000, false);
        hid.hidden = false;
        await hid.step(1000, false);
        assert.equal(hid.repaints, 0, 'back from another app: the count starts again');
        const none = stuckRig();
        none.mon.connected();
        for (let i = 0; i < 12; i++) await none.step(1000, false);
        assert.equal(none.repaints, 0, 'a browser without requestVideoFrameCallback never presents: not judged');
    });
    await checkAsync('I4 a picture the browser paused plays again', async () => {
        const r = stuckRig();
        r.mon.connected();
        await r.step(0, true);
        r.paused = true;
        await r.step(1000, true);
        assert.equal(r.resumes, 1);
        assert.ok(r.mon.steps.some((x) => /paused the picture/.test(x)), 'noted for the report');
    });
    // ── J. The source, not the viewer (12-16: most freezes in two days were the streamer's camera paused, a producer
    // that died under the viewer, or a source that sent nothing — and the viewer spent the time restarting transports
    // and rebuilding its session for nothing) ──
    const sourceRig = (over = {}) => {
        const r = { t: 0, packets: 0, frames: 10, sent: [], restarts: 0, rebuilds: 0, catchUps: 0, sample: {}, jitter: { delay: 0, count: 0 } };
        r.mon = VH.createMonitor(Object.assign({
            now: () => r.t,
            isHidden: () => false,
            getReceiver: () => ({ getStats: async () => new Map([['v', Object.assign({
                type: 'inbound-rtp', kind: 'video', packetsReceived: r.packets, framesDecoded: r.frames,
                jitterBufferDelay: r.jitter.delay, jitterBufferEmittedCount: r.jitter.count,
            }, r.sample)]]) }),
            send: (m) => r.sent.push(m),
            restartTransport: () => { r.restarts++; },
            rebuild: () => { r.rebuilds++; },
            catchUp: () => { r.catchUps++; },
        }, over));
        // behindMs: how long the frames of this step waited in the jitter buffer (what the browser's sums grow by).
        r.step = async (ms, { packets = 50, frames = 0, behindMs = 0 } = {}) => {
            r.t += ms; r.packets += packets; r.frames += frames;
            r.jitter.count += frames; r.jitter.delay += frames * behindMs / 1000;
            await r.mon.poll();
        };
        // What the player does when the server hands it a fresh transport: the same monitor, its receiver's sums from zero.
        r.freshTransport = (opts) => { r.packets = 0; r.frames = 0; r.jitter = { delay: 0, count: 0 }; return r.mon.retarget(opts); };
        r.asks = () => r.sent.filter((m) => m && m.type === 'sfu-viewer-keyframe').length;
        r.telemetry = () => r.sent.filter((m) => m && m.type === 'sfu-viewer-telemetry').pop();
        return r;
    };
    await checkAsync('J1 the source is paused: a minute of a still picture asks for nothing and restarts nothing', async () => {
        const r = sourceRig();
        r.mon.connected();
        await r.step(0, { frames: 30 });
        await r.step(1000, { frames: 30 });
        r.mon.hold(true, 'source-paused');
        for (let i = 0; i < 60; i++) await r.step(1000);
        assert.equal(r.asks(), 0, 'no keyframe asks');
        assert.equal(r.restarts + r.rebuilds, 0, 'no restart and no rebuild (stream 3363 spent 27 s on both)');
        assert.equal(r.mon.held, true);
        assert.equal(r.mon.holdReason, 'source-paused');
        assert.equal(r.mon.ladder.freezeCount, 1, 'a still picture is still counted, so the outage is visible');
        assert.equal(r.telemetry().data.hold, 'source-paused', 'and the server is told why');
        // The camera is back: frames decode, the wait is over.
        await r.step(1000, { frames: 30 });
        assert.equal(r.mon.held, false);
        assert.equal(r.asks() + r.restarts + r.rebuilds, 0);
    });
    await checkAsync('J2 the server says the source sends nothing: the ask is not repeated, and packets end the wait', async () => {
        const r = sourceRig();
        r.mon.connected();
        r.frames = 0;
        await r.step(0, { packets: 0 });
        // Neither an initial frame nor packets arrive: probe startup after 20 s.
        for (let i = 0; i < 19; i++) await r.step(1000, { packets: 0 });
        assert.equal(r.asks(), 0, 'a quiet sender is not a freeze for the first 20 s');
        await r.step(1000, { packets: 0 });
        assert.equal(r.asks(), 1, '20 s with nothing at all: one keyframe ask');
        r.mon.sourceStatus('silent');   // what the server answers
        for (let i = 0; i < 60; i++) await r.step(1000, { packets: 0 });
        assert.equal(r.asks(), 1, 'no further asks while the source sends nothing');
        assert.equal(r.restarts + r.rebuilds, 0, 'no restart and no rebuild');
        assert.equal(r.mon.holdReason, 'source-silent');
        // Packets arrive again: the source is back and the wait is over. This transport never showed a frame, so its
        // first frame gets the start-up grace: nothing is asked for five seconds after the first packet, then one ask.
        await r.step(1000, { packets: 50 });
        assert.equal(r.mon.held, false);
        await r.step(1600, { packets: 50 });
        assert.equal(r.asks(), 1, 'a transport that never showed a frame is starting again, not frozen');
        for (let i = 0; i < 4; i++) await r.step(1000, { packets: 50 });
        assert.equal(r.asks(), 1, 'still inside the five seconds');
        await r.step(1000, { packets: 50 });
        assert.equal(r.asks(), 2, 'five seconds after its first packet the ladder asks as it always did');
        assert.equal(r.mon.ladder.lastFreezeFresh, true, 'and that freeze is tagged: it began before the transport showed a frame');
    });
    await checkAsync('D25 a low-FPS screen keeps its transport: 75 s of silence or padding between decoded frames', async () => {
        const r = sourceRig();
        r.frames = 1;
        r.sample.framesReceived = 1;
        r.mon.connected();
        await r.step(0, { packets: 1 });
        for (const padding of [0, 1, 0]) {
            for (let i = 0; i < 75; i++) await r.step(1000, { packets: padding });
            r.sample.framesReceived++;
            await r.step(1000, { frames: 1, packets: 8 });
        }
        assert.deepEqual([r.asks(), r.restarts, r.rebuilds, r.mon.ladder.freezeCount], [0, 0, 0, 0]);
    });
    await checkAsync('D25 without framesReceived, padding is quiet and emitted frames still trigger recovery', async () => {
        const r = sourceRig();
        r.mon.connected();
        await r.step(0);
        for (let i = 0; i < 75; i++) await r.step(1000, { packets: 5 });
        assert.deepEqual([r.asks(), r.restarts, r.rebuilds, r.mon.ladder.freezeCount], [0, 0, 0, 0]);
        await r.step(1000, { frames: 1, packets: 8 });
        for (let i = 0; i < 20; i++) {
            r.jitter.count++;
            await r.step(1000);
        }
        assert.deepEqual([r.asks(), r.restarts, r.rebuilds], [3, 1, 1]);
    });
    await checkAsync('D25 without either frame counter, packet growth alone never rebuilds playing video', async () => {
        const r = sourceRig();
        r.sample.jitterBufferEmittedCount = undefined;
        r.mon.connected();
        await r.step(0);
        for (let i = 0; i < 75; i++) await r.step(1000);
        assert.deepEqual([r.asks(), r.restarts, r.rebuilds, r.mon.ladder.freezeCount], [0, 0, 0, 0]);
    });
    await checkAsync('D25 complete video frames without a decode still recover after startup', async () => {
        const r = sourceRig();
        r.sample.framesReceived = r.frames;
        r.mon.connected();
        await r.step(0);
        for (let i = 0; i < 20; i++) {
            r.sample.framesReceived++;
            await r.step(1000);
        }
        assert.deepEqual([r.asks(), r.restarts, r.rebuilds], [3, 1, 1]);
    });
    await checkAsync('J3 a source that is gone is waited for, and any frame that decodes ends the wait', async () => {
        const r = sourceRig();
        r.mon.connected();
        await r.step(0, { frames: 30 });
        r.mon.sourceStatus('gone');
        for (let i = 0; i < 30; i++) await r.step(1000);
        assert.equal(r.asks() + r.restarts + r.rebuilds, 0);
        assert.equal(r.mon.holdReason, 'source-gone');
        await r.step(1000, { frames: 30 });
        assert.equal(r.mon.held, false);
        assert.ok(r.mon.steps.some((s) => /source is back/.test(s)), 'noted for the report');
    });
    await checkAsync('J4 the source is sending and the decoder is stuck: the ladder is unchanged — ask, restart, rebuild', async () => {
        const r = sourceRig();
        r.mon.connected();
        await r.step(0, { frames: 30 });
        for (let i = 0; i < 40; i++) {
            r.jitter.count += 30; // complete frames leave the buffer but the decoder produces none
            await r.step(1000);
            r.mon.sourceStatus('sending');   // what the server answers each ask
        }
        assert.equal(r.asks(), 3);
        assert.equal(r.restarts, 1);
        assert.equal(r.rebuilds, 1);
        assert.equal(r.mon.held, false, 'a source that sends is never waited for');
    });
    // ── K. Repeated restarts, and a viewer far behind live ──
    await checkAsync('K1 far behind live while the picture moves: one fresh transport, and not again for two minutes', async () => {
        const r = sourceRig();
        r.mon.connected();
        for (let i = 0; i < 10; i++) await r.step(1000, { frames: 30, behindMs: 300 });
        assert.equal(r.catchUps, 0, '300 ms behind is not far');
        for (let i = 0; i < 2; i++) await r.step(1000, { frames: 30, behindMs: 4000 });
        assert.equal(r.catchUps, 0, 'two samples are not yet a pattern');
        await r.step(1000, { frames: 30, behindMs: 4000 });
        assert.equal(r.catchUps, 0, 'three samples in a row are still telemetry, not a live-edge trigger');
        assert.equal(r.restarts, 0, '…and it is not counted as a failed recovery');
        for (let i = 0; i < 10; i++) await r.step(1000, { frames: 30, behindMs: 4000 });
        assert.equal(r.catchUps, 0, 'and still no catch-up from jitter');
        for (let i = 0; i < 115; i++) await r.step(1000, { frames: 30, behindMs: 4000 });
        assert.equal(r.catchUps, 0, 'no amount of jitter telemetry restarts the transport');
        assert.equal(r.asks() + r.restarts + r.rebuilds, 0, 'a moving picture never climbs the ladder');
    });
    await checkAsync('K2 a session that kept needing restarts gets more time before the next one (stream 3393: four in a minute)', async () => {
        const run = async (restarts) => {
            const r = sourceRig({ restarts });
            r.mon.connected();
            let firstRestartAt = null;
            for (let i = 0; i < 60 && firstRestartAt === null; i++) {
                r.jitter.count += 30;
                await r.step(1000);
                if (r.restarts) firstRestartAt = r.t;
            }
            return { asks: r.asks(), firstRestartAt };
        };
        const first = await run(0);
        const again = await run(2);
        assert.equal(first.asks, 3);
        assert.equal(again.asks, 12, 'four times the asks after two restarts');
        assert.ok(again.firstRestartAt > first.firstRestartAt, 'and the restart comes later');
    });
    await checkAsync('K3 a restarted transport goes straight to the rebuild step: its first sample is not a frame', async () => {
        const r = sourceRig({ startStage: 2 });
        r.mon.connected();
        for (let i = 0; i < 7; i++) await r.step(1000);
        assert.equal(r.asks(), 0, 'the keyframe asks were spent on the old transport');
        assert.equal(r.restarts, 0, 'no second restart');
        assert.equal(r.rebuilds, 0, 'not before 8 s');
        await r.step(1000);
        assert.equal(r.rebuilds, 1, '8 s of a still picture on a restarted transport rebuilds the session');
    });
    await checkAsync('K4 the average since the stream started is not the delay: an hour at 30 ms, then 3 s', async () => {
        const r = sourceRig();
        r.mon.connected();
        r.jitter = { delay: 3240, count: 108000 };   // an hour at 30 ms a frame
        await r.step(0);
        for (let i = 0; i < 10; i++) await r.step(1000, { frames: 30, behindMs: 30 });
        assert.equal(r.catchUps, 0);
        for (let i = 0; i < 3; i++) await r.step(1000, { frames: 30, behindMs: 3000 });
        const average = VH.bufferMs({ jitterBufferDelay: r.jitter.delay, jitterBufferEmittedCount: r.jitter.count });
        assert.ok(average < 100, `the session average is still ${Math.round(average)} ms`);
        assert.equal(r.catchUps, 0, 'jitter-buffer residence is telemetry, not a live-edge trigger');
        assert.equal(r.mon.delayMs, 3000, 'and the monitor says what it measured');
        for (let i = 0; i < 2; i++) await r.step(1000, { frames: 30, behindMs: 3000 });   // the telemetry goes out every 5 s
        assert.equal(r.catchUps, 0, 'no transport restart from jitter telemetry');
        assert.equal(r.telemetry().data.delayMs, 3000, 'and the measurement goes to the server');
    });
    await checkAsync('K5 jitter telemetry never restarts the transport, even across a fresh one', async () => {
        const r = sourceRig();
        r.mon.connected();
        for (let i = 0; i < 5; i++) await r.step(1000, { frames: 30, behindMs: 4000 });
        assert.equal(r.catchUps, 0, 'buffer residence does not trigger a catch-up');
        assert.equal(r.freshTransport({ startStage: 0 }), true);
        for (let i = 0; i < 60; i++) await r.step(1000, { frames: 30, behindMs: 4000 });
        assert.equal(r.catchUps, 0, 'still no catch-up from telemetry');
    });
    await checkAsync('K6 a fresh transport starts its ladder where a new monitor\'s would, and the steps are kept', async () => {
        const r = sourceRig();
        r.mon.connected();
        await r.step(0, { frames: 30 });
        for (let i = 0; i < 40; i++) {
            r.jitter.count += 30;
            await r.step(1000);   // frozen: three asks, a restart, a rebuild
        }
        assert.deepEqual([r.asks(), r.restarts, r.rebuilds], [3, 1, 1]);
        // The ladder asked for the restart: the fresh transport goes straight to the rebuild step.
        r.freshTransport({ startStage: 2, restarts: 0 });
        assert.equal(r.mon.ladder.connected, false, 'nothing is judged until its stats arrive');
        await r.step(0);
        for (let i = 0; i < 7; i++) await r.step(1000);
        assert.equal(r.asks(), 3, 'no keyframe asks: they were spent on the old transport');
        assert.equal(r.rebuilds, 1, 'not before 8 s');
        await r.step(1000);
        assert.equal(r.rebuilds, 2, '8 s of a still picture on the fresh transport rebuilds the session');
        assert.ok(r.mon.steps.some((s) => /rebuilt the viewer session/.test(s)), 'the steps of the transport before are still in the report');
        // A viewer that keeps needing restarts gets more time on the next fresh transport.
        r.freshTransport({ startStage: 2, restarts: 2 });
        await r.step(0);
        for (let i = 0; i < 31; i++) await r.step(1000);
        assert.equal(r.rebuilds, 2, 'two restarts lately: 32 s before the next rebuild, not 8');
        await r.step(1000);
        assert.equal(r.rebuilds, 3);
    });
    await checkAsync('K7 a fresh transport after jitter telemetry starts the ladder from its first step', async () => {
        const r = sourceRig();
        r.mon.connected();
        for (let i = 0; i < 5; i++) await r.step(1000, { frames: 30, behindMs: 4000 });
        assert.equal(r.catchUps, 0);
        r.freshTransport({ startStage: 0 });
        await r.step(0, { packets: 0 });   // baseline before the first RTP arrives
        for (let i = 0; i < 5; i++) await r.step(1000);
        assert.equal(r.asks(), 0, 'the fresh transport is still starting: its first frame has its own grace');
        assert.equal(r.mon.ladder.freezeCount, 0, 'and a start-up is not a freeze');
        for (let i = 0; i < 5; i++) await r.step(1000);
        assert.equal(r.asks(), 3, 'a picture that does not arrive on the fresh transport is asked for a keyframe first');
        assert.equal(r.mon.ladder.lastFreezeFresh, true, 'and that freeze is tagged as one that began before the first frame');
        assert.equal(r.restarts, 0, 'and only then is it restarted');
        await r.step(1000);
        assert.equal(r.restarts, 1);
    });
    await checkAsync('K8 a sample still being read from the transport that was just replaced is not used', async () => {
        const r = sourceRig();
        r.mon.connected();
        await r.step(0, { frames: 30 });
        r.packets += 50; r.frames += 30;
        const pending = r.mon.poll();   // its getStats has not answered yet
        r.freshTransport({ startStage: 0 });
        await pending;
        assert.equal(r.mon.lastStats, null, 'the replaced transport\'s sample is dropped');
        assert.equal(r.mon.ladder.connected, false, 'and it does not connect the ladder');
        await r.step(0);
        assert.equal(r.mon.ladder.connected, true, 'the fresh transport\'s first sample does');
        r.mon.stop();
        assert.equal(r.mon.retarget({}), false, 'a stopped monitor is not pointed at a transport');
        assert.equal(r.mon.stopped, true);
    });

    await checkAsync('K9 a fresh transport gets its first-frame grace; a freeze that begins on it is tagged', async () => {
        const r = sourceRig();
        r.mon.connected();
        for (let i = 0; i < 6; i++) await r.step(1000, { frames: 30 });
        assert.equal(r.telemetry().data.fresh, false, 'a picture that was playing is not a start-up');
        r.freshTransport({ startStage: 0 });
        await r.step(0, { packets: 0 });   // baseline before the first RTP arrives
        for (let i = 0; i < 5; i++) await r.step(1000);
        assert.deepEqual([r.asks(), r.restarts, r.rebuilds, r.mon.ladder.freezeCount], [0, 0, 0, 0],
            'packets and no frame on the fresh transport: starting, not frozen');
        await r.step(1000);
        assert.equal(r.mon.ladder.freezeCount, 1, 'five seconds after its first packet it is a freeze like any other');
        for (let i = 0; i < 5; i++) await r.step(1000);
        assert.equal(r.telemetry().data.freezeCount, 1);
        assert.equal(r.telemetry().data.fresh, true, 'and the server is told it began before the transport showed a frame');
        await r.step(1000, { frames: 30 });   // the first frame arrives at last
        for (let i = 0; i < 6; i++) {
            r.jitter.count += 30;   // complete frames leave the buffer but the decoder produces none
            await r.step(1000);
        }
        assert.equal(r.mon.ladder.freezeCount, 2, 'the picture stops again');
        assert.equal(r.mon.ladder.lastFreezeFresh, false, 'and a freeze after the first frame is an ordinary one');
    });

    await checkAsync('K10 the telemetry tells the server while a transport is still starting', async () => {
        const r = sourceRig();
        r.mon.connected();
        r.frames = 0;
        for (let i = 0; i < 5; i++) await r.step(1000, { packets: 0 });
        assert.equal(r.telemetry().data.starting, false, 'no video packet yet: there is nothing to start');
        await r.step(1000, { packets: 50 });                    // its first packets
        for (let i = 0; i < 4; i++) await r.step(1000, { packets: 50 });
        assert.equal(r.mon.ladder.freezeCount, 0, 'still inside the first-frame grace');
        assert.equal(r.telemetry().data.starting, true, 'the server is told this transport has not shown a frame yet');
        await r.step(1000, { packets: 50 });                    // five seconds after its first packet
        assert.equal(r.mon.ladder.freezeCount, 1);
        assert.equal(r.mon.ladder.starting, false);
        for (let i = 0; i < 4; i++) await r.step(1000, { packets: 50 });
        assert.equal(r.telemetry().data.starting, false, 'the grace is over: the server judges it as it always did');
    });

    await checkAsync('K11 the first receiver sample can be the only RTP before the rebuild deadline', async () => {
        for (const connectedFirst of [true, false]) {
            const r = sourceRig();
            r.mon.connected();
            await r.step(0, { frames: 30 });
            assert.equal(r.freshTransport({ startStage: 2, restarts: 0 }), true);
            if (connectedFirst) r.mon.connected();

            // No earlier sample: the receiver only appears at +6 s. Its cumulative first burst is already positive.
            await r.step(6000, { packets: 50 });
            assert.equal(r.mon.ladder.starting, true, 'positive first stats start the grace in either connection order');
            await r.step(1999, { packets: 0 });
            assert.equal(r.rebuilds, 0, 'not before the deadline');
            assert.equal(r.mon.ladder.freezeCount, 0);
            await r.step(1, { packets: 0 });
            assert.equal(r.rebuilds, 1, 'no further RTP is needed for the +8 s rebuild');
            assert.equal(r.mon.ladder.lastFreezeFresh, true);
            assert.equal(r.mon.ladder.starting, false);
        }

        // A first report of zero is just a baseline: with no packets the longer silence watchdog still applies.
        const quiet = sourceRig();
        quiet.freshTransport({ startStage: 2, restarts: 0 });
        quiet.mon.connected();
        await quiet.step(6000, { packets: 0 });
        assert.equal(quiet.mon.ladder.starting, false);
        await quiet.step(2000, { packets: 0 });
        assert.equal(quiet.rebuilds, 0, 'zero-packet silence must not be mistaken for a startup burst');
    });

    await checkAsync('K12 unchanged initial receiver packets do not renew the first-frame grace', async () => {
        const r = sourceRig();
        r.frames = 0;
        await r.step(1000, { packets: 50 });
        assert.equal(r.mon.ladder.starting, true);
        for (let i = 0; i < 4; i++) await r.step(1000, { packets: 0 });
        assert.equal(r.mon.ladder.freezeCount, 0);
        await r.step(1000, { packets: 0 });
        assert.equal(r.mon.ladder.starting, false, 'the grace is measured only from the first positive sample');
        assert.equal(r.asks(), 1, 'the receiver was not silent; probe when the first-frame grace expires');
    });

    // ── L. The player: one monitor for as long as the viewer session lives (12-17) ──
    const playerSrc = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
    const playerFn = (name) => {
        const at = playerSrc.search(new RegExp(`\\n(async )?function ${name}\\(`));
        assert.ok(at >= 0, `${name} is there`);
        let i = playerSrc.indexOf(') {', at) + 2, depth = 0;   // the body's brace (a parameter may default to {})
        for (; i < playerSrc.length; i++) { if (playerSrc[i] === '{') depth++; else if (playerSrc[i] === '}' && --depth === 0) break; }
        return playerSrc.slice(at, i + 1);
    };
    check('L1 the player keeps one monitor across transports', () => {
        const created = [];
        const ctx = {
            window: { OVViewerHealth: { createMonitor: (options) => {
                created.push(options);
                return { started: 0, retargets: [], stopped: false, start() { this.started++; }, retarget(o) { this.retargets.push(o); return true; } };
            } } },
            player: null,
        };
        vm.createContext(ctx);
        vm.runInContext(`${playerFn('_monitorForTransport')}\nthis._monitorForTransport = _monitorForTransport;`, ctx);
        const t1 = { id: 1 }, t2 = { id: 2 };
        ctx.player = { _sfuRecvTransport: t1 };
        const first = ctx._monitorForTransport(t1, () => ({ startStage: 0, restarts: 0 }));
        assert.ok(first, 'the first transport gets a monitor');
        assert.equal(created.length, 1);
        assert.equal(first.started, 1, 'and it is started');
        assert.equal(ctx._monitorForTransport(t1, () => ({})), null, 'the same transport again: nothing to do');
        assert.equal(ctx._monitorForTransport(t2, () => ({})), null, 'a transport that is not the player\'s current one is not watched');
        ctx.player._sfuRecvTransport = t2;
        const second = ctx._monitorForTransport(t2, () => ({ startStage: 2, restarts: 1 }));
        assert.strictEqual(second, first, 'a fresh transport is pointed out to the monitor that is already watching');
        assert.equal(created.length, 1, 'no second monitor');
        assert.deepEqual(first.retargets, [{ startStage: 2, restarts: 1 }]);
        // A session whose monitor was stopped (the viewer left) starts a new one.
        first.stopped = true;
        ctx.player._sfuRecvTransport = { id: 3 };
        const third = ctx._monitorForTransport(ctx.player._sfuRecvTransport, () => ({ startStage: 0 }));
        assert.notStrictEqual(third, first);
        assert.equal(created.length, 2);
    });
    check('L2 a fresh transport does not stop the monitor; a rebuilt session does', () => {
        const ready = playerFn('handleSfuViewerReady');
        assert.ok(!/if \(player\._viewerHealth\) \{ try \{ player\._viewerHealth\.stop\(\)/.test(ready), 'the monitor of the previous transport stays');
        assert.ok(/_monitorForTransport\(recvTransport, \(\) => \(\{/.test(ready), 'the fresh transport is pointed out to it');
        assert.ok(/rebuild: \(\) => \{[\s\S]{0,300}?_viewerHealth\?\.stop\(\)/.test(ready), 'a rebuilt session stops the monitor that watched the old one');
    });

    if (failures) {
        console.log(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log('\nviewer health: all checks passed');
})();
