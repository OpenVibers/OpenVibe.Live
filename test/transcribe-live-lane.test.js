'use strict';
// 12-19 (the owner's AI viewers fell minutes behind a rival chat bot: the live transcriber ran 60-190 s behind and dropped
// audio with two streams live; one 10 s segment took 13 s to decode at nice 15 on the loaded host). Through the real
// callers (the timeline job's tick, the Studio caption sessions, the media backfill), with fake decoder processes that
// close only when the test lets them (no timers):
//   - two live streams decode side by side; each stream's segments decode one at a time, oldest first
//   - ended streams' spool tails drain side by side too
//   - the timeline and the Studio captions of ONE stream share that stream's turn: never two decodes for it at once
//   - local decodes run at normal priority on the live lane (Parakeet and Whisper alike), backfill stays at nice 15,
//     one at a time, and never holds up a live decode
//   - segments the shared node (OpenVibe.Run) decodes take no local slot: four streams decode there at once, one per
//     stream; when the node fails, the segment decodes here at normal priority
//   - with the timeline off, the stream-memory job's own audio chunk is live audio too (12-21): it decodes on the live
//     lane while a backfill runs, and takes its stream's turn, so never beside that stream's Studio captions
//   - a look the AI viewers pay for asks its gate once that turn is held, right before the decode (review of #1612 on
//     93a58326): a Pause landing while its chunk waited decodes nothing, here or on the shared node
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-lane-'));
const touch = (name, body = 'x', mode) => { const p = path.join(dir, name); fs.writeFileSync(p, body, mode ? { mode } : undefined); return p; };
const parakeetBin = touch('parakeet-cli', '#!/bin/sh\n', 0o755);
const whisperBin = touch('whisper-cli', '#!/bin/sh\n', 0o755);
process.env.PARAKEET_BIN = parakeetBin;
process.env.PARAKEET_MODEL = touch('parakeet.bin');
process.env.WHISPER_BIN = whisperBin;
process.env.WHISPER_MODEL = touch('ggml-base.en.bin');
process.env.WHISPER_MODEL_MULTI = touch('ggml-base.bin');
process.env.WHISPER_VAD = '0';
delete process.env.ASR_ENGINE;
delete process.env.AI_HEAR_LIVE_LANES;
delete process.env.WHISPER_MAX_CONCURRENT;
for (const k of ['ASR_RUN_URL', 'ASR_RUN_SUBJECT', 'ASR_RUN_PROJECT', 'LIVE_ASR_LOCAL_FALLBACK']) delete process.env[k];

// A real 2 s, 16 kHz mono 16-bit tone (a header-only file reads as silence and never reaches a decoder).
function toneWav(seconds = 2, rate = 16000) {
    const n = seconds * rate, data = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * 220 * i / rate)), i * 2);
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
    return Buffer.concat([h, data]);
}
const TONE = toneWav();

// ── Fake decoder processes ─────────────────────────────────────────────────
// Each decode is a process that stays open until the test closes it. `streamOf` names the stream a file belongs to:
// timeline segments are tl-<stream>-<n>.wav, Studio caption windows <stream>-s<session>-<n>.wav, backfill bf-*.
function streamOf(file) {
    const b = path.basename(String(file || ''));
    let m = /^tl-(\d+)-(\d+)\.wav$/.exec(b); if (m) return { stream: m[1], n: Number(m[2]), kind: 'timeline' };
    m = /^(\d+)-s\d+-(\d+)\.wav$/.exec(b); if (m) return { stream: m[1], n: Number(m[2]), kind: 'caption' };
    m = /^mem-(\d+)-(\d+)\.wav$/.exec(b); if (m) return { stream: m[1], n: Number(m[2]), kind: 'memory' };
    if (/^openvibe-tx-/.test(b)) return { stream: 'backfill', n: 0, kind: 'backfill' };
    return { stream: '?', n: 0, kind: '?' };
}
const open = new Set();
let log = [];                 // every decode: { exe, nice, stream, n, kind, on }
let maxOpen = 0, maxLiveOpen = 0;
const openPer = new Map(), maxPer = new Map();
function opened(rec) {
    open.add(rec);
    log.push(rec);
    maxOpen = Math.max(maxOpen, open.size);
    if (rec.kind !== 'backfill') maxLiveOpen = Math.max(maxLiveOpen, [...open].filter((r) => r.kind !== 'backfill').length);
    const n = (openPer.get(rec.stream) || 0) + 1;
    openPer.set(rec.stream, n);
    maxPer.set(rec.stream, Math.max(maxPer.get(rec.stream) || 0, n));
}
function closed(rec) { open.delete(rec); openPer.set(rec.stream, openPer.get(rec.stream) - 1); }
function resetStats() { log = []; maxOpen = 0; maxLiveOpen = 0; openPer.clear(); maxPer.clear(); }

const cp = require('child_process');
cp.spawn = (cmd, args) => {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    const isNice = cmd === 'nice';
    const exe = isNice ? args[2] : cmd;
    const rest = isNice ? args.slice(3) : args;
    if (exe === 'ffmpeg') {                     // the backfill's audio extraction: write the WAV it asked for
        fs.writeFileSync(rest[rest.length - 1], TONE);
        setImmediate(() => proc.emit('close', 0));
        return proc;
    }
    const file = rest[rest.indexOf('-f') + 1];
    const rec = { exe: exe === parakeetBin ? 'parakeet' : exe === whisperBin ? 'whisper' : exe, nice: isNice ? args[1] : null, on: 'local', ...streamOf(file) };
    if (rec.exe === 'whisper') fs.writeFileSync(`${rest[rest.indexOf('-of') + 1]}.json`, '{"transcription":[]}');
    rec.finish = () => { closed(rec); proc.emit('close', 0); };
    opened(rec);
    return proc;
};

// ── The shared node (OpenVibe.Run), replaced for the Run cases ─────────────
const asrRunPath = require.resolve('../server/ai/asr-run');
const realAsrRun = require('../server/ai/asr-run');
const node = { on: false, fail: false };
const fakeRun = {
    configured: () => node.on,
    localFallback: () => true,
    decode(wavPath) {
        const rec = { exe: 'parakeet', nice: null, on: 'node', ...streamOf(wavPath) };
        opened(rec);
        return new Promise((resolve) => { rec.finish = () => { closed(rec); resolve(node.fail ? { ok: false, error: 'down' } : { ok: true, stderr: '' }); }; });
    },
};
require.cache[asrRunPath].exports = { ...realAsrRun, asrRun: () => fakeRun };

// ── The timeline job's collaborators (its decoder is the real transcribe.js) ─
const stub = (rel, exports) => { const id = require.resolve(rel); require.cache[id] = { id, filename: id, loaded: true, exports }; };
const world = { live: [], spool: new Map(), lang: 'en', timeline: true, published: new Map() };    // spool: stream id → [{ name, path, offsetSec }]
// parts: stream id → the live part the stream-memory job reads before it captures (#1655: getCurrentSceneStream)
world.parts = new Map();
stub('../server/db/database', {
    async getSetting(k) { return k === 'ai_timeline_enabled' ? String(world.timeline) : undefined; },
    async getLiveStreams() { return world.live; },
    // The AI jobs read only listed streams since main's #1884 (migration 0078); every stream here is listed.
    async getListedStreams() { return world.live; },
    async isStreamUnlisted() { return false; },
    async getTimelineVodId() { return null; },
    async addTimelineEvents(rows) { return rows.length; },
    // The stream-memory job reads the current part before it captures, and writes (case 8).
    async getCurrentSceneStream(id) { return world.parts.get(Number(id)) || null; },
    async addStreamMemory() { return { changes: 1, lastInsertRowid: 1 }; },
    // A memory capture needs its stream's current publication (stream-memory-job): cases 8 and 9 publish theirs.
    async getCurrentPublishedBroadcast(id) { return world.published.get(Number(id)) || null; },
    async getStreamMemories() { return []; },
    async updateStreamAiOverview() {},
    async inferStreamContentLabels() {},
    getDb() { return null; },
});
stub('../server/ai/ai-analysis', {
    async transcriptionEnabled() { return true; },
    async streamMemoryEnabled() { return true; },
    async captureIntervalSec() { return 120; },
    async analyzeStreamFrame() { return { description: 'a kitchen', tags: [] }; },
    async summarizeStreamMemories() { return null; },
});
stub('../server/ai/stream-vision', { async captureFrame() { return null; } });
// Media says each stream's recording is public now: its live frames may go (main's #1894).
stub('../server/ai/frame-visibility', { async streamNow() { return 'public'; }, async itemNow() { return 'public'; }, stateOf() { return 'public'; } });
stub('../server/media-proxy/live-thumbs', { async getStreamThumbnailState() { return { filePath: touch('thumb.jpg') }; } });
stub('../server/ai/stream-audio', {
    isCapturing() { return true; },
    async startContinuousCapture() {},
    spooledStreamIds() { return [...world.spool.keys()]; },
    stopContinuousCapture() {},
    pendingSegments(id) { return (world.spool.get(id) || []).slice(); },
    discardSegment(id, name) { const l = world.spool.get(id); if (l) { const i = l.findIndex((s) => s.name === name); if (i >= 0) l.splice(i, 1); } },
    purgeSpool(id) { world.spool.delete(id); },
    async stopAllCaptures() { return 0; },
    async captureAudioChunk(stream) { return touch(`mem-${stream.id}-1.wav`, TONE); },
});
stub('../server/streaming/auto-title-sources', { enabled() { return false; } });
stub('../server/i18n/translate', { async channelLanguage() { return world.lang; }, async translateLines(l) { return l; } });
stub('../server/ai/audio-events', { available() { return false; } });
stub('../server/streaming/recorder', { getActiveRecording() { return null; } });
stub('../server/streaming/audio-health', { drainPendingSettles() {}, noteSegment() {}, streamEnded() {} });
stub('../server/ai/vibe-voice', { onSpeech() { return Promise.resolve(); } });

function spoolFor(streamId, count) {
    const segs = [];
    for (let n = 1; n <= count; n++) {
        const name = `tl-${streamId}-${n}.wav`;
        segs.push({ name, path: touch(name, TONE), offsetSec: n * 10, endedAtMs: 0 });
    }
    world.spool.set(streamId, segs);
}

// Let everything that can start start, then close every open decode; repeat until `p` settles.
const turn = () => new Promise((r) => setImmediate(r));
async function runUntil(p) {
    let done = false;
    p.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 400 && !done; i++) {
        for (let k = 0; k < 25; k++) await turn();
        for (const rec of [...open]) rec.finish();
    }
    assert.ok(done, 'the work finished');
    return await p;
}
// One timeline pass: the tick and every drain it started (drained() waits for those).
const pass = () => timeline.tick().then(() => (typeof timeline.drained === 'function' ? timeline.drained() : undefined));
const settleTimeline = () => runUntil(pass());
const order = (stream) => log.filter((r) => r.stream === String(stream) && r.kind === 'timeline').map((r) => r.n);

const transcribe = require('../server/ai/transcribe');
const timeline = require('../server/ai/timeline-job');
const { createCaptionSessions } = require('../server/ai/caption-sessions');

(async () => {
    // 1. Two live streams, three segments each, decoded locally.
    resetStats();
    world.live = [{ id: 11, user_id: 1, is_live: 1 }, { id: 12, user_id: 2, is_live: 1 }];
    spoolFor(11, 3); spoolFor(12, 3);
    await settleTimeline();
    assert.strictEqual(log.length, 6, 'every segment of both streams was decoded');
    assert.ok(maxOpen >= 2, `two live streams decode side by side (max ${maxOpen} at once)`);
    assert.strictEqual(maxPer.get('11'), 1, 'one decode at a time for stream 11');
    assert.strictEqual(maxPer.get('12'), 1, 'one decode at a time for stream 12');
    assert.deepStrictEqual(order(11), [1, 2, 3], 'stream 11 oldest first');
    assert.deepStrictEqual(order(12), [1, 2, 3], 'stream 12 oldest first');
    for (const r of log) assert.deepStrictEqual([r.exe, r.nice], ['parakeet', '0'], 'a live segment decodes at normal priority');

    // 2. Ended streams' spool tails drain side by side, each in order.
    resetStats();
    world.live = [];
    spoolFor(21, 2); spoolFor(22, 2);
    await settleTimeline();
    assert.ok(maxOpen >= 2, `ended backlogs drain side by side (max ${maxOpen})`);
    assert.deepStrictEqual([order(21), order(22)], [[1, 2], [1, 2]], 'each ended tail oldest first');
    assert.ok(maxPer.get('21') === 1 && maxPer.get('22') === 1, 'one decode at a time per ended stream');
    await timeline.tick();
    assert.ok(!world.spool.has(21) && !world.spool.has(22), 'drained spools are purged on the next tick');

    // 3. One stream's timeline and its Studio captions share that stream's turn; another stream's captions run beside.
    resetStats();
    world.live = [{ id: 31, user_id: 3, is_live: 1 }];
    spoolFor(31, 2);
    const captions = createCaptionSessions({ dir: path.join(dir, 'cap'), log: { warn() {} } });
    const cues = [];
    const pcm = TONE.subarray(44);                // one full 2 s window per feed
    const tl3 = pass();
    assert.ok(captions.feed('31', { seq: 1, t0_ms: 0, pcm16: pcm }, (c) => cues.push(c)), 'stream 31 caption window accepted');
    assert.ok(captions.feed('32', { seq: 1, t0_ms: 0, pcm16: pcm }, (c) => cues.push(c)), 'stream 32 caption window accepted');
    const captionsDone = (async () => { while (['31', '32'].some((k) => { const s = captions.stats(k); return s && (s.running || s.queued); })) await turn(); })();
    await runUntil(Promise.all([tl3, captionsDone]));
    assert.strictEqual(log.filter((r) => r.stream === '31').length, 3, 'stream 31: two timeline segments and one caption window');
    assert.strictEqual(maxPer.get('31'), 1, 'the timeline and the Studio captions of one stream never decode at once');
    assert.ok(maxOpen >= 2, 'another stream\'s captions decode beside it');

    // 4. Whisper (a language Parakeet does not decode) also runs at normal priority on the live lane.
    resetStats();
    world.lang = 'ja';
    world.live = [{ id: 41, user_id: 4, is_live: 1 }];
    spoolFor(41, 1);
    await settleTimeline();
    world.lang = 'en';
    assert.deepStrictEqual(log.map((r) => [r.exe, r.nice]), [['whisper', '0']], 'a live Whisper decode runs at normal priority');

    // 5. Backfill: nice 15, one at a time, and a live segment never waits behind it.
    resetStats();
    const src = touch('vod.mp4');
    world.live = [{ id: 51, user_id: 5, is_live: 1 }];
    spoolFor(51, 1);
    const backfills = Promise.all([transcribe.transcribeMediaDetailed(src, { timeoutMs: 60000 }), transcribe.transcribeMediaDetailed(src, { timeoutMs: 60000 })]);
    for (let k = 0; k < 25; k++) await turn();
    assert.strictEqual(open.size, 1, 'one backfill decode at a time');
    const tl5 = pass();
    for (let k = 0; k < 25; k++) await turn();
    assert.ok([...open].some((r) => r.stream === '51'), 'the live segment decodes while a backfill is running');
    await runUntil(Promise.all([backfills, tl5]));
    const bf = log.filter((r) => r.kind === 'backfill');
    assert.strictEqual(bf.length, 2, 'both backfills ran');
    for (const r of bf) assert.strictEqual(r.nice, '15', 'backfill stays niced');
    assert.strictEqual(log.find((r) => r.stream === '51').nice, '0');

    // 6. The shared node: four live streams (more than the three local slots) decode there at once, one per stream.
    resetStats();
    node.on = true;
    world.live = [61, 62, 63, 64].map((id) => ({ id, user_id: id, is_live: 1 }));
    for (const s of world.live) spoolFor(s.id, 2);
    await settleTimeline();
    assert.strictEqual(log.length, 8);
    assert.ok(log.every((r) => r.on === 'node'), 'every segment went to the shared node');
    assert.strictEqual(maxOpen, 4, 'the node decodes four streams at once: a remote decode holds no local slot');
    for (const s of world.live) {
        assert.strictEqual(maxPer.get(String(s.id)), 1, `one decode at a time for stream ${s.id}`);
        assert.deepStrictEqual(order(s.id), [1, 2]);
    }

    // 7. The node fails: the segment decodes here, at normal priority, on a live slot.
    resetStats();
    node.fail = true;
    world.live = [{ id: 71, user_id: 7, is_live: 1 }];
    spoolFor(71, 1);
    await settleTimeline();
    assert.deepStrictEqual(log.map((r) => [r.on, r.nice]), [['node', null], ['local', '0']], 'node first, then a local decode at nice 0');
    node.on = false; node.fail = false;

    // 8. Timeline off: the stream-memory job transcribes its own 12 s chunk. It is live audio: the live lane (a backfill
    //    running does not hold it up) and its stream's turn (it waits for that stream's Studio captions, never beside).
    resetStats();
    world.timeline = false;
    world.live = [];
    const backfill8 = transcribe.transcribeMediaDetailed(touch('vod8.mp4'), { timeoutMs: 60000 });
    const captions8 = createCaptionSessions({ dir: path.join(dir, 'cap8'), log: { warn() {} } });
    assert.ok(captions8.feed('81', { seq: 1, t0_ms: 0, pcm16: TONE.subarray(44) }, () => {}), 'stream 81 caption window accepted');
    for (let k = 0; k < 25; k++) await turn();
    assert.ok([...open].some((r) => r.kind === 'backfill') && [...open].some((r) => r.kind === 'caption' && r.stream === '81'), 'a backfill and stream 81\'s captions are decoding');
    const memoryJob = require('../server/ai/stream-memory-job');
    const started = new Date(Date.now() - 600000).toISOString().replace('T', ' ').slice(0, 19);
    const s81 = { id: 81, user_id: 8, is_live: 1, started_at: started };
    world.published.set(81, s81);
    world.parts.set(81, { id: 81, user_id: 8, is_live: 1, ended_at: null, started_at: started, managed_stream_id: null, broadcast_id: 81,
        ai_derivation_enabled: 1, ai_derivation_generation: 1, unlisted: false });
    const memory8 = memoryJob.captureMemoryNow(s81, { reason: 'periodic' });
    for (let k = 0; k < 25; k++) await turn();
    assert.ok(![...open].some((r) => r.kind === 'memory'), 'the memory chunk waits for its stream\'s caption decode');
    for (const rec of [...open]) if (rec.kind === 'caption') rec.finish();
    for (let k = 0; k < 25; k++) await turn();
    const mem = [...open].find((r) => r.kind === 'memory');
    assert.ok(mem && [...open].some((r) => r.kind === 'backfill'), 'the memory chunk decodes while the backfill is still running (the live lane)');
    assert.deepStrictEqual([mem.stream, mem.nice], ['81', '0'], 'on its stream\'s turn, at normal priority');
    const captions8Done = (async () => { while ((() => { const st = captions8.stats('81'); return st && (st.running || st.queued); })()) await turn(); })();
    await runUntil(Promise.all([backfill8, memory8, captions8Done]));
    assert.strictEqual(maxPer.get('81'), 1, 'stream 81 never held two decodes at once');
    world.timeline = true;

    // 9. A look the AI viewers pay for: its audio chunk waits for its stream's turn (behind that stream's captions), and
    //    a Pause lands meanwhile. Its gate is asked once the turn is held: nothing decodes, locally or on the node.
    for (const onNode of [false, true]) {
        resetStats();
        node.on = onNode;
        world.timeline = false;
        const captions9 = createCaptionSessions({ dir: path.join(dir, `cap9-${onNode ? 'node' : 'local'}`), log: { warn() {} } });
        assert.ok(captions9.feed('91', { seq: 1, t0_ms: 0, pcm16: TONE.subarray(44) }, () => {}), 'stream 91 caption window accepted');
        for (let k = 0; k < 25; k++) await turn();
        assert.ok([...open].some((r) => r.kind === 'caption' && r.stream === '91'), 'stream 91\'s captions are decoding');
        let admitted = true;
        const gate = async () => admitted;
        const meter = { ownerUserId: 9, source: 'ai_viewers', guard: gate, hears: gate, reserve: async () => ({ begin: () => ({ settle() {} }), close() {} }) };
        const s91 = { id: 91, user_id: 9, is_live: 1, started_at: started };
        world.published.set(91, s91);
        const look9 = memoryJob.captureMemoryNow(s91, { reason: 'ai-viewers', meter });
        for (let k = 0; k < 25; k++) await turn();
        assert.ok(![...open].some((r) => r.kind === 'memory'), 'the look\'s chunk waits for its stream\'s caption decode');
        admitted = false;                                     // Pause, while the chunk waits for its turn
        const captions9Done = (async () => { while ((() => { const st = captions9.stats('91'); return st && (st.running || st.queued); })()) await turn(); })();
        await runUntil(Promise.all([look9, captions9Done]));
        assert.deepStrictEqual(log.filter((r) => r.kind === 'memory').map((r) => r.on), [], `paused while it waited: no decode ${onNode ? 'on the node' : 'here'}`);
    }
    node.on = false;
    world.timeline = true;

    const lanes = transcribe.laneStatus();
    assert.deepStrictEqual([lanes.live.running, lanes.live.queued, lanes.live.streams, lanes.batch.running], [0, 0, 0, 0], 'every slot and turn was released');
    console.log('transcribe-live-lane: streams side by side, one decode per stream in order (timeline + captions), ended tails in parallel, live at nice 0 (Parakeet and Whisper), backfill niced and apart, Run decodes take no local slot');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
