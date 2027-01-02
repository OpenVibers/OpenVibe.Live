'use strict';
// Captions for a stream from OBS or another encoder (server/ai/encoder-captions.js), driven through the real live
// transcript (server/ai/timeline-job.js tick), the real broadcast-server.js relay and the real captions-out.js, with
// the capture, the decoder and the database faked:
//  - one decode per segment, captions on or off: the captions are the transcript's own lines, never a second pass;
//  - off (the default) sends nothing; on, a line reaches a viewer's socket and OpenRestream with its language and the
//    time it was said; a line too late is dropped; a stream that ended, a silent segment, a switch turned off during
//    the decode, a connected studio or LIVE_CAPTIONS off send nothing.
//   node test/encoder-captions.test.js
const assert = require('assert');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

process.env.NODE_ENV = 'test';
process.env.LIVE_CAPTIONS_OUT = '1';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_ASR_CUT;
console.log = () => {};
console.warn = () => {};

const server = require('../server/streaming/broadcast-server');
const out = require('../server/openre/captions-out');
const config = require('../server/config');

const STREAM = 5151, OWNER = 77;
const c = { slot: { is_live: 1, user_id: OWNER, encoder_captions: false }, segments: [], decodes: 0, onDecode: null, reply: null };

const stub = (rel, exports) => { const id = require.resolve(rel); require.cache[id] = { id, filename: id, loaded: true, exports }; };
stub('../server/db/database', {
    async getSetting() { return 'true'; },
    async getListedStreams() { return [{ id: STREAM, user_id: OWNER, is_live: 1, is_nsfw: 0 }]; },
    async getTimelineVodId() { return null; },
    async isStreamUnlisted() { return false; },
    async addTimelineEvents(rows) { return rows.length; },
    async get(sql, params) { assert.deepStrictEqual(params, [STREAM]); return { ...c.slot }; },
    async all() { return []; },
});
stub('../server/ai/ai-analysis', { async transcriptionEnabled() { return true; } });
stub('../server/ai/stream-audio', {
    SEGMENT_SEC: 10,
    isCapturing() { return true; }, async startContinuousCapture() {}, spooledStreamIds() { return []; },
    pendingSegments() { return c.segments.splice(0); }, discardSegment() {}, purgeSpool() {}, stopContinuousCapture() {},
});
stub('../server/ai/transcribe', {
    multilingualModel() { return true; }, engineFor() { return 'whisper'; },
    async transcribeWavDetailed(file, opts) {
        c.decodes++;
        assert.strictEqual(opts.live, true, 'the live lane');
        assert.strictEqual(opts.streamKey, STREAM, 'the stream\'s own turn on it');
        if (c.onDecode) c.onDecode();
        return c.reply;
    },
});
stub('../server/i18n/translate', { async channelLanguage() { return 'es'; }, async translateLines(l) { return l.slice(); } });
stub('../server/ai/audio-events', { available() { return false; } });
stub('../server/streaming/recorder', { getActiveRecording() { return null; } });
stub('../server/streaming/audio-health', { drainPendingSettles() {}, noteSegment() {}, streamEnded() {} });
stub('../server/ai/vibe-voice', { onSpeech() { return Promise.resolve(); } });
stub('../server/streaming/auto-title-sources', { enabled() { return false; }, sounds() {} });
const job = require('../server/ai/timeline-job');

function fakeSocket() {
    const ws = new EventEmitter();
    Object.assign(ws, { readyState: WebSocket.OPEN, bufferedAmount: 0, sent: [], ping() {}, close() {} });
    ws.send = (m) => { ws.sent.push(JSON.parse(m)); };
    return ws;
}
const viewer = fakeSocket();
server.clients.set(viewer, { user: null, streamId: STREAM, role: 'viewer', peerId: 'p-v' });

const timers = [];
const put = [];
out._hooks({
    after: (ms, fn) => { const t = { fn, off: false }; timers.push(t); return () => { t.off = true; }; },
    sessionFor: async () => 'ses_obs',
    subjectOf: async (owner) => `usr_${owner}`,
    languageOf: async () => 'es',
    put: async (sessionId, lines, subject) => { put.push({ sessionId, lines, subject }); return { left_out: [] }; },
    log: () => {},
});
const flushOut = async () => {
    for (let round = 0; round < 3; round++) {
        for (const t of timers.splice(0)) if (!t.off) t.fn();
        for (let i = 0; i < 30; i++) await Promise.resolve();
        await new Promise((r) => setImmediate(r));
    }
};

const cues = () => viewer.sent.filter((m) => m.type === 'caption-cue');
/** One segment of stream time 20 to 30 s, whose sound ended `agoMs` ago, through one tick of the live transcript. */
async function segment({ agoMs = 2000, segments = [{ start: 20.5, end: 22, text: 'hola a todos' }], language = 'es' } = {}) {
    c.reply = { ok: true, segments, ...(language ? { language } : {}) };
    c.segments.push({ name: 'seg-000002.wav', path: '/nowhere/seg-000002.wav', index: 2, offsetSec: 20, endedAtMs: Date.now() - agoMs });
    const before = c.decodes;
    await job.tick();
    await job.drained();
    await flushOut();
    assert.strictEqual(c.decodes - before, 1, 'one decode for the segment, whatever the switch');
    return c.reply;
}

(async () => {
    config.captions.enabled = true;

    // Off, as every slot starts: the transcript runs, nothing goes to viewers or OpenRestream.
    await segment();
    assert.strictEqual(cues().length, 0, 'off: no caption reaches a viewer');
    assert.strictEqual(put.length, 0, 'off: nothing goes to the restreams');

    // On: the transcript's line goes to the viewer, in the language it was decoded in, with its stream times.
    c.slot.encoder_captions = true;
    const began = Date.now();
    await segment({ agoMs: 2000 });
    assert.strictEqual(cues().length, 1, 'on: the line reaches the viewer');
    const cue = cues()[0];
    assert.deepStrictEqual([cue.text, cue.final, cue.engine, cue.lang, cue.t0_ms, cue.t1_ms], ['hola a todos', true, 'server', 'es', 20500, 22000]);
    // And OpenRestream gets it with the wall-clock time it was said: 9.5 s before the segment's sound ended.
    assert.strictEqual(put.length, 1, 'on: the line goes on to the restreams');
    assert.strictEqual(put[0].sessionId, 'ses_obs');
    assert.strictEqual(put[0].subject, `usr_${OWNER}`, 'in the streamer\'s name, though no studio is connected');
    const line = put[0].lines[0];
    assert.strictEqual(line.text, 'hola a todos');
    assert.strictEqual(line.lang, 'es');
    const said = began - 2000 - 9500;
    assert.ok(Math.abs(line.at - said) < 1000, `said at ${said}, sent as ${line.at}`);

    // A line that is too old by the time it is decoded is dropped, not shown late.
    viewer.sent.length = 0; put.length = 0;
    await segment({ agoMs: 45000 });
    assert.strictEqual(cues().length, 0, 'a late line is dropped');
    assert.strictEqual(put.length, 0);

    // Silence or a muted encoder: the decoder hears no voice, nothing is sent.
    await segment({ segments: [] });
    await segment({ segments: [{ start: 21, end: 22, text: '   ' }] });
    assert.strictEqual(cues().length, 0, 'silence sends nothing');

    // Turned off while the segment is being decoded: its lines do not go.
    c.onDecode = () => { c.slot.encoder_captions = false; };
    await segment();
    c.onDecode = null;
    assert.strictEqual(cues().length, 0, 'off during the decode: nothing goes');
    c.slot.encoder_captions = true;

    // The stream has ended: nothing more.
    c.slot.is_live = 0;
    await segment();
    assert.strictEqual(cues().length, 0, 'an ended stream sends nothing');
    c.slot.is_live = 1;

    // A studio connected to the stream sends its own captions: the transcript's lines are not added to them.
    const studio = fakeSocket();
    server.rooms.set(STREAM, { streamId: STREAM, viewers: new Set([viewer]), broadcaster: studio });
    server.clients.set(studio, { user: { id: OWNER }, streamId: STREAM, role: 'broadcaster', peerId: 'p-s' });
    await segment();
    assert.strictEqual(cues().length, 0, 'a studio\'s stream is captioned by the studio');
    server.rooms.delete(STREAM); server.clients.delete(studio);

    // LIVE_CAPTIONS off: nothing, whatever the slot says.
    config.captions.enabled = false;
    await segment();
    assert.strictEqual(cues().length, 0, 'LIVE_CAPTIONS off sends nothing');
    config.captions.enabled = true;

    // And on again, a segment later: it works on the running stream, no restart.
    await segment();
    assert.strictEqual(cues().length, 1, 'on again: the next line goes');
    assert.strictEqual(put.length, 1);

    console.info('encoder-captions: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
