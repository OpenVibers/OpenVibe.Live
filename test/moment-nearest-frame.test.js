'use strict';
/**
 * A picked AI moment is described by the frame captured near its second (plan card 69, AI-MEDIA-03), never by a scene
 * minutes away: within 90 s (the boundary counts), the earlier frame on a tie, frames with no description or no second
 * skipped, none near → none. The picker reads every capture for this, not the 45-frame sample it chooses from, and a
 * fallback candidate with no frame near it gives way to the next one. Inert fixtures, no database, no AI.
 *
 *   node test/moment-nearest-frame.test.js
 */
const assert = require('assert');
console.warn = () => {};
console.log = () => {};

const db = require('../server/db/database');
const ai = require('../server/ai/ai-analysis');
const lookups = require('../server/media-proxy/lookups');
const registry = require('../server/ai/moment-registry');
const history = require('../server/streaming/stream-history');
const moments = require('../server/ai/ai-moments-job');
const { nearestFrame, NEAR_FRAME_SEC } = moments._internals;

const f = (t, description = `scene at ${t}`) => ({ offset_seconds: t, description });

// ── The frame for one second ──────────────────────────────────────────
assert.strictEqual(NEAR_FRAME_SEC, 90);
assert.strictEqual(nearestFrame([f(100), f(220)], 100).offset_seconds, 100, 'a frame at the very second');
assert.strictEqual(nearestFrame([f(100), f(220)], 200).offset_seconds, 220, 'the nearer of two');
assert.strictEqual(nearestFrame([], 100), null, 'no frames: none');
assert.strictEqual(nearestFrame(undefined, 100), null);
assert.strictEqual(nearestFrame([f(600)], 3000), null, 'a scene 40 minutes away does not describe this moment');
assert.strictEqual(nearestFrame([f(100)], 190).offset_seconds, 100, '90 s away still counts');
assert.strictEqual(nearestFrame([f(100)], 190.5), null, 'past 90 s does not');
assert.strictEqual(nearestFrame([f(100)], 10).offset_seconds, 100, 'the boundary counts before the frame too');
assert.strictEqual(nearestFrame([f(100)], 9), null);
assert.strictEqual(nearestFrame([f(100), f(140)], 120).offset_seconds, 100, 'a tie goes to the earlier frame');
assert.strictEqual(nearestFrame([f(140), f(100)], 120).offset_seconds, 100, 'whatever order they come in');
assert.strictEqual(nearestFrame([f(100, ''), f(150)], 100).offset_seconds, 150, 'a frame with no description is skipped');
assert.strictEqual(nearestFrame([f(100, '   ')], 100), null);
assert.strictEqual(nearestFrame([f(null), f('x'), f(undefined)], 0), null, 'a frame with no second is not at 0');
assert.strictEqual(nearestFrame([f('130')], 100).offset_seconds, '130', 'a numeric string second is a second');
assert.strictEqual(nearestFrame([f(100)], NaN), null, 'no moment second: none');
assert.strictEqual(nearestFrame([f(100)], 150, 30), null, 'a caller may ask for a tighter window');

// ── Through the picker (no AI: the objective signals) ─────────────────
ai.isEnabled = async () => false;
db.getStreamTranscriptSegments = async () => [];
db.getTimeline = async () => [];
db.get = async () => null;   // no stream row (no chat spikes), no recorded part
history.partForVod = async () => null;
registry.usedOffsets = async () => [];
let frames = [];
db.getStreamMemories = async () => frames;
let clipTimes = [];
lookups.clipStartTimes = async () => clipTimes;
const vod = { vod_id: 7, stream_id: 7, title: 'Fixture stream', duration: 7200 };

(async () => {
    // 61 captures 120 s apart: the 45-frame sample leaves out the one at 360 s, where a person clipped (365 s).
    frames = Array.from({ length: 61 }, (_, i) => f(i * 120, `Scene number ${i} on the board`));
    clipTimes = [365];
    const pick = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.ok(pick, 'a moment is picked');
    assert.strictEqual(pick.offset, 365);
    assert.strictEqual(pick.desc, 'Scene number 3 on the board', 'the frame at 360 s describes it, not the sampled one at 480 s');
    assert.ok(pick.lines.timeline.some((l) => l.t === 360), 'the verifier sees the frame at 360 s too');

    // Captures stop at 600 s; people clipped at 3000 s. That second has no frame near it, so the richest scene note is
    // the moment instead of the clip being described by a scene 40 minutes earlier.
    frames = [f(0, 'A short note'), f(300, 'A long and detailed note about the whiteboard drawing'), f(600, 'Another note')];
    clipTimes = [3000];
    const moved = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.ok(moved, 'the next candidate with a frame is used');
    assert.strictEqual(moved.offset, 300);
    assert.strictEqual(moved.desc, 'A long and detailed note about the whiteboard drawing');

    process.stdout.write('moment-nearest-frame: ok\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e && e.stack || e}\n`); process.exit(1); });
