'use strict';
// The timeline job with LIVE_ASR_CUT=silence (server/ai/timeline-job.js → live-pieces.js): sound that has not reached
// a pause yet is held, not written; turning hearing off forgets it (never decoded later); a stream that ends gets
// its held sound decoded and written at its stream time; with the switch off each segment is decoded as before. A
// write that failed is tried again with the same lines (never pushed into the cutter twice, never lost at the end),
// and a hearing setting that could not be read keeps the held sound (a readiness check that throws fails the tick, as
// before, and keeps it too).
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
const state = { hearing: 'true', live: [], spooled: [], pending: [], written: [], discarded: [], purged: [], unlisted: [], failWrite: 0, failSetting: 0, failReady: 0 };
stub('../server/db/database', {
    getSetting: async () => { if (state.failSetting) { state.failSetting--; throw new Error('pool timeout'); } return state.hearing; },
    getListedStreams: async () => state.live, isStreamUnlisted: async (id) => state.unlisted.includes(id), getTimelineVodId: async () => null,
    // As database.js does: a transaction that rolled back answers 0 rows, it does not throw.
    addTimelineEvents: async (events) => { if (state.failWrite) { state.failWrite--; return 0; } state.written.push(...events); return events.length; },
});
stub('../server/ai/ai-analysis', { transcriptionEnabled: async () => { if (state.failReady) { state.failReady--; throw new Error('readiness failed'); } return true; } });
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
const talk10 = Buffer.alloc(10 * 16000 * 2);
for (let i = 0; i < talk10.length / 2; i++) talk10.writeInt16LE(i % 2 ? 5000 : -5000, i * 2);
function seg10(index) {
    const name = `seg-${String(index).padStart(6, '0')}.wav`;
    const file = path.join(dir, `${++n}-${name}`);
    fs.writeFileSync(file, wavBuffer(talk10));
    return { name, path: file, index, offsetSec: index * 10, endedAtMs: Date.now() };
}

(async () => {
    const job = require('../server/ai/timeline-job');
    const pieces = require('../server/ai/live-pieces').live();
    const stream = { id: 5, user_id: 9, is_live: 1 };
    state.live = [stream];
    console.log = () => {};
    // A tick starts each stream's drain and returns; the drains run beside it (one per stream).
    const tick = async () => { await job.tick(); await job.drained(); };

    // 8 s of talk with no pause yet: held for the next pause, nothing written, the segment file is done with.
    state.pending = [seg(0)];
    await tick();
    assert.deepStrictEqual(state.written, []);
    assert.deepStrictEqual(state.discarded, ['seg-000000.wav']);
    assert.strictEqual(pieces.has(5), true);

    // Hearing turned off: what was held is forgotten, so it is never decoded or written later.
    state.hearing = 'false';
    await tick();
    assert.strictEqual(pieces.has(5), false);

    // Hearing turned off while a drain started before is still decoding: that drain goes on with the segments it had,
    // but the sound it holds when it ends is forgotten too, never decoded once hearing is back.
    state.hearing = 'true';
    state.pending = [seg(10), seg(11)];
    await job.tick();                          // the drain starts and runs on
    state.hearing = 'false';
    await job.tick();                          // Off while it decodes
    await job.drained();
    assert.strictEqual(pieces.has(5), false, 'held sound of a drain running at Off is forgotten when it ends');
    state.written = []; state.discarded = [];

    // On again; the stream ends: its held sound is decoded and written at its stream time, then the spool goes.
    state.hearing = 'true';
    state.pending = [seg(1)];
    await tick();
    assert.deepStrictEqual(state.written, []);
    state.live = [];
    state.spooled = [5];
    await tick();
    assert.deepStrictEqual(state.written.map((e) => [e.stream_id, e.kind, e.start_sec, e.text]), [[5, 'speech', 11, 'Hello.']]);
    assert.deepStrictEqual(state.purged, [5]);
    assert.strictEqual(pieces.has(5), false);

    // The database fails writing a piece's lines: the job keeps that segment, goes on with the next one, and hands the
    // kept one over again next tick. Its sound is not pushed into the cutter twice (that read as a gap: 0 … 11.5 s was
    // lost and 22 … 30 s decoded twice); its lines come back and are written once. 30 s with no pause: pieces
    // 0 … 11.5 s, 11 … 22.5 s and, at the end, 22 … 30 s.
    const s6 = { id: 6, user_id: 9, is_live: 1 };
    const starts = () => state.written.map((e) => e.start_sec);
    Object.assign(state, { written: [], spooled: [], purged: [], discarded: [], live: [s6] });
    const a = seg10(0), b = seg10(1), c = seg10(2);
    state.pending = [a];
    await tick();
    state.pending = [b, c]; state.failWrite = 1;
    await tick();
    assert.deepStrictEqual([starts(), state.discarded], [[12], [a.name, c.name]], 'the segment whose lines failed stays on disk');
    state.pending = [b];
    await tick();
    assert.deepStrictEqual(starts(), [12, 1], 'the retried segment\'s lines, once');
    assert.deepStrictEqual(state.discarded, [a.name, c.name, b.name]);
    // A hearing setting that could not be read is not "off": nothing held is forgotten.
    state.failSetting = 1;
    await tick();
    assert.strictEqual(pieces.has(6), true, 'held sound kept over a settings read that failed');
    // A readiness check that throws fails the tick, as before this switch, and forgets nothing held either.
    state.failReady = 1;
    await assert.rejects(() => job.tick(), /readiness failed/);
    assert.strictEqual(pieces.has(6), true, 'held sound kept over a readiness check that threw');
    // The stream ends and the write of its held sound fails: the spool stays, and the next tick writes the same lines.
    state.live = []; state.spooled = [6]; state.failWrite = 1;
    await tick();
    assert.deepStrictEqual([starts(), state.purged, pieces.has(6)], [[12, 1], [], true], 'not purged while its last lines are unwritten');
    await tick();
    assert.deepStrictEqual(starts(), [12, 1, 23], 'every second once, at its stream time');
    assert.deepStrictEqual([state.purged, pieces.has(6)], [[6], false]);

    // Unlisted on air: the spool is purged and the held sound goes with it. Relisted, the same stream's capture numbers
    // from 0 again: those segments are fresh sound, decoded and written at their own time, never answered with the
    // lines the old segments 0 and 1 had (stream 7 wrote 1 s before; its fresh sound starts at 200 s).
    const s7 = { id: 7, user_id: 9, is_live: 1 };
    Object.assign(state, { written: [], spooled: [], purged: [], discarded: [], live: [s7] });
    state.pending = [seg10(0)];
    await tick();
    state.pending = [seg10(1)];
    await tick();
    assert.deepStrictEqual(starts(), [1]);
    state.live = []; state.spooled = [7]; state.unlisted = [7];
    await tick();
    assert.deepStrictEqual([state.purged, pieces.has(7)], [[7], false], 'unlisting forgets the held sound');
    state.spooled = []; state.unlisted = []; state.live = [s7];
    state.pending = [Object.assign(seg10(0), { offsetSec: 200 })];
    await tick();
    state.pending = [Object.assign(seg10(1), { offsetSec: 210 })];
    await tick();
    assert.deepStrictEqual(starts(), [1, 201], 'relisted: fresh sound gets its own lines');
    pieces.drop(7);

    // Switch off: each segment is decoded as it comes, as before.
    delete process.env.LIVE_ASR_CUT;
    state.written = []; state.spooled = []; state.live = [stream];
    state.pending = [seg(2)];
    await tick();
    assert.deepStrictEqual(state.written.map((e) => [e.start_sec, e.text]), [[21, 'Hello.']]);
    assert.strictEqual(pieces.has(5), false);

    process.stdout.write('timeline-pieces: ok\n');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
