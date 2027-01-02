'use strict';
// How late an OBS stream's captions reach a viewer's picture, measured with a fake runner (server/ai/encoder-captions.js
// through the real timeline tick, the real broadcast-server.js relay to a captions socket, the real offset maths), and
// the shorter segments that make it less:
//  - a captioned stream's capture starts again with CAPTION_SEGMENT_SEC (4 s) segments, and with the usual 10 s ones when
//    its captions go off (not sooner than 30 s after the last change): one decode per segment all along;
//  - a line said at a given moment of a segment reaches the captions socket after the rest of its segment, the tick's
//    wait (0 to 2 s) and the decode. The fake runner decodes at a quarter of real time (transcribe.js: a 10 s live
//    segment decodes in 2.5 s): that is 2.5 s for 10 s and 1 s for 4 s. The delays printed are what docs/broadcasting.md
//    says, and every 4 s delay is under the 4 s cutoff (lateMs(4), 12 s), so none is dropped;
//  - a runner too slow for 4 s segments (over half their length), or a live lane with decodes waiting, sends the stream
//    back to 10 s segments for SLOW_HOLD_MS, and a studio's stream never gets them.
//   node test/encoder-captions-delay.test.js
const assert = require('assert');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

process.env.NODE_ENV = 'test';
delete process.env.LIVE_ASR_CUT;
delete process.env.LIVE_CAPTIONS_OUT;
const info = console.info;
console.log = () => {};
console.warn = () => {};

// The fake clock: the timeline, the captions and the relay all read Date.now().
let clock = Date.parse('2027-01-02T12:00:00Z');
Date.now = () => clock;

const server = require('../server/streaming/broadcast-server');
const config = require('../server/config');
const ec = require('../server/ai/encoder-captions');

const STREAM = 6161, OWNER = 88;
const w = { captioned: true, capturing: 0, starts: [], stops: 0, segments: [], decodes: 0, decodeMs: 0, reply: null, queued: 0 };

const stub = (rel, exports) => { const id = require.resolve(rel); require.cache[id] = { id, filename: id, loaded: true, exports }; };
stub('../server/db/database', {
    async getSetting() { return 'true'; },
    async getListedStreams() { return [{ id: STREAM, user_id: OWNER, is_live: 1, is_nsfw: 0 }]; },
    async getTimelineVodId() { return null; },
    async isStreamUnlisted() { return false; },
    async addTimelineEvents(rows) { return rows.length; },
    async get() { return { is_live: 1, user_id: OWNER, encoder_captions: w.captioned }; },
    async all(sql, ids) { return w.captioned ? ids.map((id) => ({ id })) : []; },
});
stub('../server/ai/ai-analysis', { async transcriptionEnabled() { return true; } });
stub('../server/ai/stream-audio', {
    SEGMENT_SEC: 10, CAPTION_SEGMENT_SEC: 4,
    isCapturing() { return w.capturing > 0; },
    captureSegmentSec() { return w.capturing || null; },
    async startContinuousCapture(stream, opts) { w.capturing = (opts && opts.segmentSec) || 10; w.starts.push(w.capturing); return true; },
    stopContinuousCapture() { w.capturing = 0; w.stops++; return true; },
    spooledStreamIds() { return []; },
    pendingSegments() { return w.segments.splice(0); }, discardSegment() {}, purgeSpool() {},
});
stub('../server/ai/transcribe', {
    multilingualModel() { return false; }, engineFor() { return 'whisper'; },
    laneStatus() { return { live: { running: 1, queued: w.queued } }; },
    async transcribeWavDetailed() { w.decodes++; clock += w.decodeMs; return w.reply; },
});
stub('../server/i18n/translate', { async channelLanguage() { return 'en'; }, async translateLines(l) { return l.slice(); } });
stub('../server/ai/audio-events', { available() { return false; } });
stub('../server/streaming/recorder', { getActiveRecording() { return null; } });
stub('../server/streaming/audio-health', { drainPendingSettles() {}, noteSegment() {}, streamEnded() {} });
stub('../server/ai/vibe-voice', { onSpeech() { return Promise.resolve(); } });
stub('../server/streaming/auto-title-sources', { enabled() { return false; }, sounds() {} });
const job = require('../server/ai/timeline-job');

// A page watching over HLS: its captions socket, as broadcast-server.js keeps it (role captions, no room).
const page = new EventEmitter();
Object.assign(page, { readyState: WebSocket.OPEN, bufferedAmount: 0, got: [], ping() {}, close() {} });
page.send = (m) => { const msg = JSON.parse(m); if (msg.type === 'caption-cue') page.got.push({ at: clock, msg }); };
server.clients.set(page, { user: null, streamId: STREAM, role: 'captions', peerId: 'p-c' });

const tick = async () => { await job.tick(); await job.drained(); };

/**
 * One segment of `sec` seconds, starting `offsetSec` into the stream and ending now, with one line said `at` seconds
 * into it; the tick comes `wait` seconds after its end. Returns how long from the line being said to the captions socket.
 */
async function line({ sec, offsetSec, at, wait }) {
    const endedAtMs = clock;
    w.reply = { ok: true, language: 'en', segments: [{ start: offsetSec + at, end: offsetSec + Math.min(sec, at + 1.5), text: `line at ${at}` }] };
    w.segments.push({ name: 'seg-x.wav', path: '/nowhere/seg-x.wav', index: 1, offsetSec, segmentSec: sec, endedAtMs });
    clock += wait * 1000;
    const before = page.got.length, decodes = w.decodes;
    await tick();
    assert.strictEqual(w.decodes - decodes, 1, 'one decode for the segment');
    assert.strictEqual(page.got.length - before, 1, `the line said ${at}s into a ${sec}s segment reaches the page`);
    const said = endedAtMs - (sec - at) * 1000;
    return (page.got[page.got.length - 1].at - said) / 1000;
}

/** Delays for lines at every second of a segment, the tick coming 0, 0.5, 1 or 1.5 s after it ends. */
async function sweep(sec) {
    const out = [];
    let offsetSec = 100;
    for (const wait of [0, 0.5, 1, 1.5]) {
        for (let at = 0; at <= sec - 1.5; at += 1) {
            clock += 1000;
            out.push(await line({ sec, offsetSec, at, wait }));
            offsetSec += sec;
        }
    }
    return out.sort((a, b) => a - b);
}
const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];

(async () => {
    config.captions.enabled = true;
    assert.strictEqual(ec.lateMs(10), ec.LATE_MS, '10 s segments keep the 30 s cutoff');
    assert.strictEqual(ec.lateMs(4), 12000, '4 s segments drop a line 12 s late');

    // Captions on at the start: the capture starts with 4 s segments.
    await tick();
    assert.deepStrictEqual(w.starts, [4], 'a captioned stream\'s capture starts with 4 s segments');

    // Measured with 4 s segments and a runner that takes 1 s.
    w.decodeMs = 1000;
    const short = await sweep(4);
    // Captions off: back to 10 s at the next tick; on again at once is not a restart within 30 s of the last one.
    w.captioned = false;
    await tick();
    assert.deepStrictEqual(w.starts, [4, 10], 'captions off: the usual 10 s segments again');
    assert.strictEqual(w.stops, 1, 'the running capture was stopped for it');
    w.captioned = true;
    clock += 5000;
    await tick();
    assert.deepStrictEqual(w.starts, [4, 10], 'no change within 30 s of the last one');
    w.captioned = false;

    // The same lines with 10 s segments (captions on, segments as before: measured as the first PR shipped it).
    w.captioned = true;
    ec._hooks({ studio: () => false, captioned: async () => [], lane: () => w.queued });   // the capture stays at 10 s
    w.decodeMs = 2500;
    const long = await sweep(10);
    ec._hooks(null);

    const say = (xs) => `p50 ${pct(xs, 0.5).toFixed(1)} s, p95 ${pct(xs, 0.95).toFixed(1)} s, most ${xs[xs.length - 1].toFixed(1)} s`;
    info(`speech to screen, 4 s segments: ${say(short)}; 10 s segments: ${say(long)}`);
    assert.ok(short[short.length - 1] < pct(long, 0.5), '4 s segments: every line is in before half of the 10 s ones');
    assert.ok(short[short.length - 1] * 1000 < ec.lateMs(4), 'none of them is dropped as late');
    assert.ok(pct(short, 0.5) <= 5 && pct(long, 0.5) >= 8, `the figures docs/broadcasting.md gives (${pct(short, 0.5)}, ${pct(long, 0.5)})`);

    // Back on 4 s segments (30 s after the last change), then a runner too slow for them: back to 10 s, and it stays.
    clock += 31000;
    await tick();
    assert.deepStrictEqual(w.starts.slice(-1), [4], 'captions on again: 4 s segments');
    w.decodeMs = 2500;   // more than half of 4 s
    clock += 31000;
    await line({ sec: 4, offsetSec: 5000, at: 1, wait: 0.5 });
    await tick();
    assert.deepStrictEqual(w.starts.slice(-1), [10], 'a runner that does not keep up: back to 10 s segments');
    clock += 5 * 60 * 1000;
    await tick();
    assert.deepStrictEqual(w.starts.slice(-1), [10], 'and it stays there a while, no restart back and forth');
    clock += ec.SLOW_HOLD_MS;
    await tick();
    assert.deepStrictEqual(w.starts.slice(-1), [4], 'after SLOW_HOLD_MS it tries 4 s again');

    // A live lane with decodes waiting does not carry more of them either, however fast this one was.
    w.decodeMs = 500; w.queued = 2;
    clock += 31000;
    await line({ sec: 4, offsetSec: 6000, at: 1, wait: 0.5 });
    await tick();
    assert.deepStrictEqual(w.starts.slice(-1), [10], 'the lane has decodes waiting: back to 10 s');
    w.queued = 0;

    // A studio's stream is captioned from the studio's own sound: its capture keeps 10 s.
    ec._hooks({ studio: () => true });
    assert.strictEqual(ec.segmentSecFor(STREAM, true, 4), null, 'a studio\'s stream gets no short segments');
    ec._hooks(null);
    assert.strictEqual(ec.segmentSecFor(STREAM, false, 4), null, 'nor a stream without captions');

    info('encoder-captions-delay: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
