'use strict';
// The timeline job with LIVE_ASR_CUT=silence (server/ai/timeline-job.js → live-pieces.js): sound that has not reached
// a pause yet is held, not written; turning hearing off forgets it (never decoded later); a stream that ends gets
// its held sound decoded and written at its stream time; with the switch off each segment is decoded as before.
// The database, the capture and the other neighbours are stubs; transcribe.js is real, with a fake parakeet-cli.
//   node test/timeline-pieces.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-tl-pieces-'));
const bin = path.join(dir, 'parakeet-cli');
fs.writeFileSync(bin, '#!/bin/sh\necho \'  [ 0] id=    1 frame=  0 dur_idx= 1 dur_val= 1 p=0.9 plog=-1 t0= 100 t1= 150 word_start=true "▁Hello."\' 1>&2\n');
fs.chmodSync(bin, 0o755);
fs.writeFileSync(path.join(dir, 'model.bin'), 'x');
Object.assign(process.env, { PARAKEET_BIN: bin, PARAKEET_MODEL: path.join(dir, 'model.bin'), LIVE_ASR_CUT: 'silence' });
for (const k of ['ASR_RUN_URL', 'ASR_RUN_SUBJECT', 'ASR_RUN_PROJECT']) delete process.env[k];

const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
const state = { hearing: 'true', live: [], spooled: [], pending: [], written: [], discarded: [], purged: [] };
stub('../server/db/database', {
    getSetting: async () => state.hearing, getLiveStreams: async () => state.live, getTimelineVodId: async () => null,
    addTimelineEvents: async (events) => { state.written.push(...events); },
});
stub('../server/ai/ai-analysis', { transcriptionEnabled: async () => true });
stub('../server/ai/stream-audio', {
    isCapturing: () => true, startContinuousCapture: async () => true, stopContinuousCapture: () => true,
    spooledStreamIds: () => state.spooled, pendingSegments: () => state.pending.splice(0),
    discardSegment: (id, name) => { state.discarded.push(name); }, purgeSpool: (id) => { state.purged.push(id); },
});
stub('../server/streaming/auto-title-sources', { enabled: () => false });
stub('../server/streaming/audio-health', { drainPendingSettles() {}, noteSegment() {}, streamEnded() {} });
stub('../server/streaming/recorder', { getActiveRecording: () => null });
stub('../server/i18n/translate', { channelLanguage: async () => 'en' });
stub('../server/ai/audio-events', { available: () => false });
stub('../server/ai/vibe-voice', { onSpeech: async () => {} });

const { wavBuffer } = require('../server/ai/caption-sessions');
const loud = Buffer.alloc(8 * 16000 * 2);
for (let i = 0; i < loud.length / 2; i++) loud.writeInt16LE(i % 2 ? 5000 : -5000, i * 2);
let n = 0;
function seg(index) {
    const name = `seg-${String(index).padStart(6, '0')}.wav`;
    const file = path.join(dir, `${++n}-${name}`);
    fs.writeFileSync(file, wavBuffer(loud));
    return { name, path: file, index, offsetSec: index * 10, endedAtMs: Date.now() };
}

(async () => {
    const job = require('../server/ai/timeline-job');
    const pieces = require('../server/ai/live-pieces').live();
    const stream = { id: 5, user_id: 9, is_live: 1 };
    state.live = [stream];
    console.log = () => {};

    // 8 s of talk with no pause yet: held for the next pause, nothing written, the segment file is done with.
    state.pending = [seg(0)];
    await job.tick();
    assert.deepStrictEqual(state.written, []);
    assert.deepStrictEqual(state.discarded, ['seg-000000.wav']);
    assert.strictEqual(pieces.has(5), true);

    // Hearing turned off: what was held is forgotten, so it is never decoded or written later.
    state.hearing = 'false';
    await job.tick();
    assert.strictEqual(pieces.has(5), false);

    // On again; the stream ends: its held sound is decoded and written at its stream time, then the spool goes.
    state.hearing = 'true';
    state.pending = [seg(1)];
    await job.tick();
    assert.deepStrictEqual(state.written, []);
    state.live = [];
    state.spooled = [5];
    await job.tick();
    assert.deepStrictEqual(state.written.map((e) => [e.stream_id, e.kind, e.start_sec, e.text]), [[5, 'speech', 11, 'Hello.']]);
    assert.deepStrictEqual(state.purged, [5]);
    assert.strictEqual(pieces.has(5), false);

    // Switch off: each segment is decoded as it comes, as before.
    delete process.env.LIVE_ASR_CUT;
    state.written = []; state.spooled = []; state.live = [stream];
    state.pending = [seg(2)];
    await job.tick();
    assert.deepStrictEqual(state.written.map((e) => [e.start_sec, e.text]), [[21, 'Hello.']]);
    assert.strictEqual(pieces.has(5), false);

    process.stdout.write('timeline-pieces: ok\n');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
