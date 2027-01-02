'use strict';
// A capture restarted with another segment length (server/ai/stream-audio.js: 4 s for a captioned stream, 10 s for the
// rest, timeline-job.js switching between them) numbers on, and each run's segments keep their own length: their
// offsets are stream time, and each says how long it is (segmentSec), which the captions' timing reads
// (encoder-captions.js). A run noted without a length is a 10 s one, as before; the plane's record of runs carries it.
//   node test/stream-audio-segment-lengths.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
delete process.env.AI_HEAR_SEGMENT_SEC;
delete process.env.AI_HEAR_CAPTION_SEGMENT_SEC;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-seglen-'));
console.log = () => {};

const audio = require('../server/ai/stream-audio');
assert.strictEqual(audio.SEGMENT_SEC, 10);
assert.strictEqual(audio.CAPTION_SEGMENT_SEC, 4, 'captioned streams get 4 s segments');

const sid = 7171;
const dir = audio.spoolDir(sid);
fs.mkdirSync(dir, { recursive: true });
for (const i of [0, 1, 2, 3, 4, 5, 6]) fs.writeFileSync(path.join(dir, `seg-${String(i).padStart(6, '0')}.wav`), '');
audio._noteRun(sid, 0, 5);            // 10 s segments from 5 s into the stream (no length given: the usual one)
audio._noteRun(sid, 3, 36.2, 4);      // captions on: restarted at 36.2 s with 4 s segments, numbering on from 3
audio._noteRun(sid, 6, 50, 10);       // captions off: 10 s again
const segs = audio.pendingSegments(sid, { includeLast: true });
assert.deepStrictEqual(segs.map((s) => [s.index, s.offsetSec, s.segmentSec]),
    [[0, 5, 10], [1, 15, 10], [2, 25, 10], [3, 36.2, 4], [4, 40.2, 4], [5, 44.2, 4], [6, 50, 10]],
    'each run\'s segments are placed by their own length');
assert.ok(segs.every((s) => s.endedAtMs === null), 'no capture runs here: no segment claims when it ended');
assert.strictEqual(audio.captureSegmentSec(sid), null, 'no capture, no length');
audio.purgeSpool(sid);

// A run with a nonsense length is a usual one.
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'seg-000001.wav'), '');
audio._noteRun(sid, 0, 0, 'x');
assert.deepStrictEqual(audio.pendingSegments(sid, { includeLast: true }).map((s) => [s.offsetSec, s.segmentSec]), [[10, 10]]);
audio.purgeSpool(sid);

// The capture's ffmpeg is told the length, and a plane's capture record keeps it (read in startContinuousCapture).
const code = fs.readFileSync(path.join(__dirname, '..', 'server', 'ai', 'stream-audio.js'), 'utf8');
assert.ok(code.includes("'-segment_time', String(segSec)"), 'ffmpeg cuts at the run\'s length');
assert.ok(/capture: \{[^}]*segmentSec: segSec/.test(code), 'the media plane\'s record of the capture carries its length');

fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
console.info('stream-audio-segment-lengths: ok');
