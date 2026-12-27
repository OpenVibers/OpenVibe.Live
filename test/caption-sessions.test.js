/* caption-sessions (M30 step 3): the server caption engine's windowing over the existing
 * transcribe.js runner (faked here). Asserts: segments accumulate into windows handed to the
 * runner as WAV files, cues carry window-relative stamps rebased to the stream, send order is
 * enforced, oversize/malformed segments are refused, a blocked runner drops the oldest queued
 * window instead of growing latency, end() flushes the partial window, and drill mode refuses. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCaptionSessions, wavBuffer, sanitizeCue, makeCueRateLimiter } = require('../server/ai/caption-sessions');

const tick = (ms) => new Promise((r) => setTimeout(r, ms || 30));
const seg320 = () => Buffer.alloc(10240, 7);   // 5120 samples = 320 ms at 16 kHz
// The decoder is reached only after the session's language is known (an awaited lookup), so a blocked
// runner's gate exists only once the event loop has turned: wait for it by turns, never by a clock.
const turn = () => new Promise((r) => setImmediate(r));
const untilGate = async (gates) => { for (let i = 0; i < 50 && !gates.length; i++) await turn(); return gates.length > 0; };
const settle = async () => { for (let i = 0; i < 20; i++) await turn(); };

(async () => {
    // WAV header sanity (the runner reads real WAV files).
    const wav = wavBuffer(Buffer.alloc(32000));
    assert.strictEqual(wav.subarray(0, 4).toString(), 'RIFF', 'wav magic');
    assert.strictEqual(wav.readUInt32LE(40), 32000, 'data size');
    assert.strictEqual(wav.readUInt32LE(24), 16000, 'sample rate');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-cap-test-'));

    // Fast runner: one window becomes one cue, stamps rebased by the window base.
    {
        const seenFiles = [];
        const sessions = createCaptionSessions({
            dir, log: { warn() {} },
            transcribeDetailed: async (file) => {
                seenFiles.push([file, fs.statSync(file).size]);
                return { ok: true, segments: [{ start: 0.1, end: 0.9, text: 'hello captions' }] };
            },
        });
        const cues = [];
        const onCue = (c) => cues.push(c);
        let seq = 0;
        const feedN = (n, t0) => { for (let i = 0; i < n; i++) assert.strictEqual(sessions.feed('s1', { seq: ++seq, t0_ms: t0 + i * 320, pcm16: seg320() }, onCue), true, 'segment accepted'); };
        feedN(6, 0);
        assert.strictEqual(cues.length, 0, 'no window before 2 s of audio');
        feedN(1, 1920);   // crosses the 2 s window
        await tick();
        assert.strictEqual(cues.length, 1, 'one cue from the first window');
        assert.deepEqual([cues[0].text, cues[0].engine], ['hello captions', 'server'], 'cue text and engine');
        assert.deepEqual([cues[0].t0_ms, cues[0].t1_ms], [100, 900], 'cue stamps rebased by the window base (0)');
        assert.ok(typeof cues[0].engineMs === 'number', 'latency measured');
        assert.strictEqual(seenFiles.length, 1, 'the runner saw one wav file');
        assert.ok(seenFiles[0][0].endsWith('.wav') && seenFiles[0][1] > 44, 'a real wav with audio reached the runner');
        assert.strictEqual(fs.readdirSync(dir).length, 0, 'the temp wav is deleted after the run');

        // Order and shape discipline.
        assert.strictEqual(sessions.feed('s1', { seq, t0_ms: 3000, pcm16: seg320() }, onCue), false, 'a duplicate sequence is refused');
        assert.strictEqual(sessions.feed('s1', { seq: seq + 1, t0_ms: 3000, pcm16: Buffer.alloc(300000) }, onCue), false, 'an oversize segment is refused');
        assert.strictEqual(sessions.feed('s1', { seq: seq + 1, t0_ms: 3000, pcm16: Buffer.alloc(3) }, onCue), false, 'an odd-length segment is refused');
        assert.strictEqual(sessions.feed('s1', { seq: seq + 1, t0_ms: -5, pcm16: seg320() }, onCue), false, 'a negative stamp is refused');

        // end() flushes the partial window with its own base.
        feedN(2, 2240);
        sessions.end('s1');
        await tick();
        assert.strictEqual(cues.length, 2, 'the flushed partial window produced a cue');
        assert.strictEqual(cues[1].t0_ms, 2240 + 100, 'the second window rebases on its own first segment');
        assert.strictEqual(sessions.stats('s1'), null, 'the session is forgotten after end');
    }

    // Blocked runner: the oldest queued window drops (counted), latency stays bounded.
    {
        const gates = [];
        const sessions = createCaptionSessions({
            dir, log: { warn() {} }, maxQueued: 2,
            transcribeDetailed: () => new Promise((resolve) => gates.push(() => resolve({ ok: true, segments: [{ start: 0, end: 1, text: 'w' }] }))),
        });
        const cues = [];
        const onCue = (c) => cues.push(c);
        let seq = 0;
        const windowOf = () => { for (let i = 0; i < 7; i++) sessions.feed('s2', { seq: ++seq, t0_ms: seq * 320, pcm16: seg320() }, onCue); };
        windowOf();            // starts running (blocked)
        windowOf(); windowOf(); windowOf(); windowOf();   // four more pile up behind it
        const st = sessions.stats('s2');
        assert.deepEqual([st.dropped, st.queued, st.running], [2, 2, true], 'the two oldest waiting windows dropped, two wait behind the running one');
        let released = 0;
        while (await untilGate(gates)) { gates.shift()(); released++; }
        const done = sessions.stats('s2');
        assert.strictEqual(released, 3, 'the running window and the two waiting ones each reached the decoder');
        assert.deepEqual([done.windowsDone, done.dropped, done.queued, done.running], [3, 2, 0, false], 'three decoded, two dropped, nothing left');
        assert.strictEqual(cues.length, 3, 'every completed window produced its cue');
        assert.strictEqual(done.dropped + done.windowsDone, 5, 'every window accounted for: done or dropped');
        sessions.end('s2');
    }

    // Drill mode: nothing is fed, nothing runs.
    {
        process.env.LIVE_DRILL = '1';
        const sessions = createCaptionSessions({ dir, log: { warn() {} }, transcribeDetailed: async () => ({ ok: true, segments: [] }) });
        assert.strictEqual(sessions.feed('s3', { seq: 1, t0_ms: 0, pcm16: seg320() }, () => {}), false, 'drill mode refuses segments');
        delete process.env.LIVE_DRILL;
    }

    // sanitizeCue: relay hygiene for studio-sent cues (M30 step 4).
    assert.deepEqual(sanitizeCue({ text: '  hello\n  there ', engine: 'webspeech', t0_ms: 100.4, t1_ms: 2000 }),
        { text: 'hello there', final: true, engine: 'webspeech', t0_ms: 100, t1_ms: 2000 }, 'collapsed whitespace, rounded stamps');
    assert.strictEqual(sanitizeCue({ text: 'x'.repeat(900) }).text.length, 500, 'text capped at 500');
    assert.strictEqual(sanitizeCue({ text: '   ' }), null, 'blank is nothing');
    assert.strictEqual(sanitizeCue(null), null, 'null is nothing');
    assert.deepEqual(sanitizeCue({ text: 'hi', t0_ms: -1, t1_ms: -1, engine: 'evil<script>' }),
        { text: 'hi', final: true, engine: 'browser', t0_ms: 0, t1_ms: 4000 }, 'bad stamps default, bad engine tag replaced');
    assert.strictEqual(sanitizeCue({ text: 'hi', t0_ms: 0, t1_ms: 999999 }).t1_ms, 30000, 'span capped at 30 s');
    // Plan 67 (AI-MEDIA-01): a browser cue keeps its language, checked, so viewers know what they read.
    assert.strictEqual(sanitizeCue({ text: 'hola', engine: 'webspeech', lang: 'ES-MX' }).lang, 'es-mx', 'a language tag is kept, lower-cased');
    assert.strictEqual(sanitizeCue({ text: 'bonjour', lang: 'fr' }).lang, 'fr', 'a bare language is kept');
    for (const ok of ['zh-Hant', 'es-419', 'de-1996', 'yue-HK']) assert.strictEqual(sanitizeCue({ text: 'hi', lang: ok }).lang, ok.toLowerCase(), `a well-formed two-part tag is kept (${ok})`);
    for (const junk of ['english', 'en_US', 'e', 'en-"><b', 'zh-hant-tw-x', 'en-12', 'en-1x', 7, null]) {
        assert.ok(!('lang' in sanitizeCue({ text: 'hi', lang: junk })), `a junk language is left off (${junk})`);
    }

    // Rate limiter: fixed window, forget on disconnect.
    const allow = makeCueRateLimiter({ max: 3, windowMs: 1000 });
    assert.deepEqual([allow('k', 0), allow('k', 1), allow('k', 2), allow('k', 3)], [true, true, true, false], 'three then cut');
    assert.strictEqual(allow('k', 1000), true, 'the window resets');
    allow.forget('k');
    assert.strictEqual(allow('k', 1001), true, 'forget clears the bucket');

    // Restart on the same stream (04:08): the ended session's queued/flushing work must
    // never deliver a late cue, and its temp files never collide with the new session's.
    {
        const gates = [];
        const files = [];
        const sessions = createCaptionSessions({
            dir, log: { warn() {} },
            transcribeDetailed: (file) => { files.push(file); return new Promise((resolve) => gates.push(() => resolve({ ok: true, segments: [{ start: 0, end: 1, text: 'late words' }] }))); },
        });
        const oldCues = [];
        const newCues = [];
        const seg = (seq, t0) => ({ seq, t0_ms: t0, pcm16: Buffer.alloc(10240, 7) });
        for (let i = 0; i < 7; i++) sessions.feed('s9', seg(i + 1, i * 320), (c) => oldCues.push(c));   // window queued
        assert.ok(await untilGate(gates), 'the old window is in the runner, blocked');
        sessions.end('s9');                                                                            // flush queued behind it
        for (let i = 0; i < 7; i++) sessions.feed('s9', seg(i + 1, i * 320), (c) => newCues.push(c));   // the restart
        while (await untilGate(gates)) gates.shift()();
        await settle();
        assert.strictEqual(oldCues.length, 0, 'the ended session delivers no late cue after the restart');
        assert.strictEqual(newCues.length, 1, 'the restarted session delivers its own cue');
        assert.strictEqual(new Set(files).size, files.length, 'every session wrote its own temp file (no shared path)');
        assert.ok(files.length >= 2, 'both sessions reached the runner');
    }

    // Discard on replacement (04:36): queued work of the replaced feed never
    // delivers, even after its runner unblocks.
    {
        const gates = [];
        const sessions = createCaptionSessions({
            dir, log: { warn() {} },
            transcribeDetailed: () => new Promise((resolve) => gates.push(() => resolve({ ok: true, segments: [{ start: 0, end: 1, text: 'stale words' }] }))),
        });
        const cues = [];
        const seg = (seq, t0) => ({ seq, t0_ms: t0, pcm16: Buffer.alloc(10240, 7) });
        for (let i = 0; i < 7; i++) sessions.feed('s10', seg(i + 1, i * 320), (c) => cues.push(c));
        assert.ok(await untilGate(gates), 'the window is in the runner, blocked');
        sessions.end('s10', { discard: true });
        while (await untilGate(gates)) gates.shift()();
        await settle();
        assert.strictEqual(cues.length, 0, 'discarded work on replacement delivers no cue');
    }

    console.log('caption-sessions: wav header, windowing + rebased cues, temp cleanup, order/shape refusal, blocked-runner drops, end flush, drill refusal');
})().catch((e) => { console.error(e); process.exit(1); });
