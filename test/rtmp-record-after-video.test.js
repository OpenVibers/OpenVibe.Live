/**
 * An RTMP recording starts with the publisher's first video, not on a timer (server/streaming/rtmp-server.js
 * waitForVideo + startRecordingAtFirstVideo).
 * Media's ffmpeg maps only the streams it sees in its first seconds; it was asked 2 s after the publish, and an OBS
 * whose encoder starts late sends audio first, so 8 of iZoR_One's 13 recordings (2026-10-08..18) had no picture while
 * the live stream did (its live thumbnails were fine). The fixed 2 s wait and the 250 ms poll then cost the opening
 * 2-7 s of every RTMP stream (the X8 audit, 12-10..17: 17 of 17).
 *
 *   node test/rtmp-record-after-video.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'rtmp-server.js'), 'utf8');

/** The source of a top-level function declaration, braces matched (after its parameter list). */
function extract(name) {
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

const ctx = vm.createContext({ setTimeout, Date, Promise, RECORD_WAIT_VIDEO_MS: 20000 });
vm.runInContext(extract('waitForVideo'), ctx);
const waitForVideo = (nms, id, o) => vm.runInContext('waitForVideo', ctx)(nms, id, o);

(async () => {
    // Audio first, video 120 ms later: it waits for the video.
    const session = { videoCodec: 0 };
    const nms = { getSession: (id) => (id === 'p1' ? session : undefined) };
    setTimeout(() => { session.videoCodec = 12; }, 120);
    const t0 = Date.now();
    assert.strictEqual(await waitForVideo(nms, 'p1', { timeoutMs: 2000, stepMs: 20 }), 'video');
    assert.ok(Date.now() - t0 >= 100, 'it waited for the first video packet');

    // An audio-only stream still records, after the wait.
    assert.strictEqual(await waitForVideo({ getSession: () => ({ videoCodec: 0 }) }, 'p2', { timeoutMs: 80, stepMs: 20 }), 'timeout');
    // The publisher left: nothing to record.
    assert.strictEqual(await waitForVideo(nms, 'gone', { timeoutMs: 80, stepMs: 20 }), 'gone');

    // By default it polls finely (50 ms): the first video is noticed at once, not a quarter of a second later.
    const delays = [];
    const fine = vm.createContext({ Date, Promise, RECORD_WAIT_VIDEO_MS: 20000, setTimeout: (fn, ms) => { delays.push(ms); fn(); return 0; } });
    vm.runInContext(extract('waitForVideo'), fine);
    let looks = 0;
    const late = { getSession: () => ({ videoCodec: looks++ >= 2 ? 12 : 0 }) };
    assert.strictEqual(await vm.runInContext('waitForVideo', fine)(late, 'p3'), 'video');
    assert.ok(delays.length >= 1 && delays.every((d) => d <= 100), `the default step is fine (${delays})`);

    // startRecordingAtFirstVideo: the recorder is asked at the first video, with the stream's key and mode.
    const calls = []; const logs = [];
    const h = vm.createContext({
        Promise, RECORD_WAIT_VIDEO_MS: 20000,
        console: { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) },
        waitForVideo: async () => h.seen,
        db: { getStreamById: async (id) => ({ id }), resolveStreamRecordingMode: async () => h.mode },
        recorder: { startRecording: (...args) => { calls.push(args); return Promise.resolve(); } },
    });
    vm.runInContext(extract('startRecordingAtFirstVideo'), h);
    const start = (o) => vm.runInContext('startRecordingAtFirstVideo', h)(o);

    h.seen = 'video'; h.mode = 'vod';
    assert.strictEqual(await start({ nms: {}, sessionId: 's1', streamId: 3343, streamKey: 'key-1' }), 'video');
    // (the mode object is made inside the vm context: compare by value)
    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls)), [[3343, 'rtmp', { streamKey: 'key-1' }, { mode: 'vod' }]]);

    // An audio-only stream still records, after the wait, and says so.
    h.seen = 'timeout'; h.mode = 'clips';
    assert.strictEqual(await start({ nms: {}, sessionId: 's2', streamId: 3344, streamKey: 'key-2' }), 'timeout');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls[1])), [3344, 'rtmp', { streamKey: 'key-2' }, { mode: 'clips' }]);
    assert.ok(logs.some((l) => /No video from stream 3344 after 20 s/.test(l)), 'the audio-only wait is logged');

    // The publisher left before sending video, or recording is off: the recorder is not asked.
    h.seen = 'gone'; h.mode = 'vod';
    assert.strictEqual(await start({ nms: {}, sessionId: 's3', streamId: 3345, streamKey: 'key-3' }), 'gone');
    h.seen = 'video'; h.mode = 'none';
    assert.strictEqual(await start({ nms: {}, sessionId: 's4', streamId: 3346, streamKey: 'key-4' }), 'none');
    assert.strictEqual(calls.length, 2, 'nothing was started for a publisher that left or a stream with recording off');

    // A database that fails is a warning, never an unhandled rejection.
    h.db = { getStreamById: async () => { throw new Error('db down'); }, resolveStreamRecordingMode: async () => 'vod' };
    assert.strictEqual(await start({ nms: {}, sessionId: 's5', streamId: 3347, streamKey: 'key-5' }), 'failed');
    assert.ok(logs.some((l) => /recording start for stream 3347 failed: db down/.test(l)));

    // The publish handler starts it at once: no timer between the publish and the recording.
    const region = src.slice(src.indexOf('[RTMP] Stream started:'), src.indexOf("this.nms.on('donePublish'"));
    assert.ok(region.length > 0, 'the publish handler is there');
    assert.ok(!/setTimeout\(/.test(region), 'the publish handler does not wait on a timer before the recording');
    assert.ok(/^\s*startRecordingAtFirstVideo\(\{ nms: this\.nms, sessionId: id, streamId, streamKey \}\);$/m.test(region), 'and calls the start directly');
    console.log('rtmp record at first video: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
