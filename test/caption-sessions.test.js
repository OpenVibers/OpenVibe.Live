/* caption-sessions (M30 step 3): the server caption engine's windowing over the existing
 * transcribe.js runner (faked here). Asserts: segments accumulate into windows handed to the
 * runner as WAV files, cues carry window-relative stamps rebased to the stream, send order is
 * enforced, oversize/malformed segments are refused, a blocked runner drops the oldest queued
 * window instead of growing latency, end() flushes the partial window, and drill mode refuses. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCaptionSessions, wavBuffer, sanitizeCue, makeCueRateLimiter, partialMsFrom } = require('../server/ai/caption-sessions');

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

    // Partial lines (plan 67, AI-MEDIA-01): off by default; when on, one `final: false` line per
    // window goes out before that window's finals, stamped at the window start.
    {
        assert.deepEqual([undefined, '', 'x', 0, 100, 640, '640', 1999, 2000, 640.5].map((v) => partialMsFrom(v, 2000)),
            [0, 0, 0, 0, 0, 640, 640, 1999, 0, 0], 'the switch: off unless a whole number from 320 up to below the window');

        // invalid-config-is-off: the documented contract is strict. A value that is not a whole
        // number in full is off, both where config.js reads the env and where the sessions read
        // config -- never cut down to its leading digits (parseInt made '640.5' and '640junk' 640).
        assert.deepEqual(['640.5', '640junk', ' 640', '640 ', '0x280', '6.4e2', '+640', '-640', [640], true].map((v) => partialMsFrom(v, 2000)),
            [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'invalid-config-is-off: only plain digits are a threshold');
        {
            const CONFIG_PATH = require.resolve('../server/config');
            const had = Object.prototype.hasOwnProperty.call(process.env, 'LIVE_CAPTION_PARTIAL_MS');
            const before = process.env.LIVE_CAPTION_PARTIAL_MS;
            const configWith = (v) => {
                delete require.cache[CONFIG_PATH];
                if (v === undefined) delete process.env.LIVE_CAPTION_PARTIAL_MS; else process.env.LIVE_CAPTION_PARTIAL_MS = v;
                return require('../server/config').captions.partialMs;
            };
            try {
                const got = ['640.5', '640junk', ' 640', '0x280', '6.4e2', '', 'x', undefined, '320', '640', '2000'].map(configWith);
                assert.deepEqual(got, [0, 0, 0, 0, 0, 0, 0, 0, 320, 640, 2000],
                    `invalid-config-is-off: config.js keeps only a whole number, never a truncated one (${got})`);
                // End to end: what config produces is what the sessions use, so a bad value is off.
                assert.deepEqual(['640.5', '640junk', '640', '2000'].map((v) => partialMsFrom(configWith(v), 2000)), [0, 0, 640, 0],
                    'invalid-config-is-off: a bad env value turns partial lines off');
            } finally {
                if (had) process.env.LIVE_CAPTION_PARTIAL_MS = before; else delete process.env.LIVE_CAPTION_PARTIAL_MS;
                delete require.cache[CONFIG_PATH];
            }
        }

        const runs = [];   // [kind, release(result), wav size, language asked] in the order the runner was asked
        const sessionsWith = (partialMs, extra) => createCaptionSessions({
            dir, log: { warn() {} }, partialMs, ...(extra || {}),
            transcribeDetailed: (file, t) => new Promise((resolve) => runs.push([/-partial\.wav$/.test(file) ? 'partial' : 'final', resolve, fs.statSync(file).size, t && t.language])),
        });
        const feeder = (sessions, key, onCue, owner) => { let seq = 0; return (n, t0) => { for (let i = 0; i < n; i++) sessions.feed(key, { seq: ++seq, t0_ms: t0 + i * 320, pcm16: seg320(), owner }, onCue); }; };

        // Off (no option): a window's first 1.6 s never reaches the runner.
        {
            const sessions = sessionsWith(undefined);
            feeder(sessions, 'p0', () => {})(5, 0);
            await settle();
            assert.strictEqual(runs.length, 0, 'partial lines are off by default');
            sessions.end('p0', { discard: true });
        }

        // On: the partial line, then the final one, stamps in order.
        {
            runs.length = 0;
            const sessions = sessionsWith(640);
            const cues = [];
            const feed = feeder(sessions, 'p1', (c) => cues.push(c));
            feed(1, 5000);
            await settle();
            assert.strictEqual(runs.length, 0, 'not before 640 ms are heard');
            feed(1, 5320);
            await settle();
            assert.deepEqual(runs.map((r) => r[0]), ['partial'], 'the window so far goes to the runner once 640 ms are heard');
            assert.strictEqual(runs[0][2], 44 + 2 * 10240, 'the partial hears the audio so far');
            feed(5, 5640);   // the window fills while the partial still runs: its final waits behind it
            await settle();
            assert.deepEqual(runs.map((r) => r[0]), ['partial'], 'the final waits for the running partial (one runner)');
            runs[0][1]({ ok: true, segments: [{ start: 0.2, end: 0.5, text: 'hello' }, { start: 0.5, end: 9, text: ' every' }] });
            await settle();
            assert.strictEqual(cues.length, 1, 'the partial line went out');
            assert.deepEqual(cues[0], { text: 'hello every', final: false, engine: 'server', t0_ms: 5000, t1_ms: 5640, engineMs: cues[0].engineMs },
                'one partial line: joined text, window-start stamp, end clamped to what was heard');
            assert.deepEqual(runs.map((r) => r[0]), ['partial', 'final'], 'then the final ran');
            runs[1][1]({ ok: true, segments: [{ start: 0.1, end: 0.6, text: 'hello' }, { start: 0.6, end: 1.9, text: 'everyone here' }] });
            await settle();
            assert.deepEqual(cues.map((c) => [c.final, c.text]), [[false, 'hello every'], [true, 'hello'], [true, 'everyone here']], 'partial first, then the finals');
            const t0s = cues.map((c) => c.t0_ms);
            assert.deepEqual(t0s, [...t0s].sort((x, y) => x - y), `timing stamps in the same order as the cues (${t0s})`);

            // The next window gets its own single partial, never a second one for the same window.
            feed(2, 7240);
            await settle();
            assert.deepEqual(runs.map((r) => r[0]), ['partial', 'final', 'partial'], 'the next window has its own partial');
            runs[2][1]({ ok: true, segments: [{ start: 0, end: 0.6, text: 'next' }] });
            await settle();
            feed(3, 7880);
            await settle();
            assert.strictEqual(runs.length, 3, 'one partial per window, however long it fills');
            assert.strictEqual(cues[3].t0_ms, 7240, 'the next partial is stamped at its window start');
            assert.ok(cues[3].t0_ms >= cues[2].t0_ms, 'and not before the last final');
            const st = sessions.stats('p1');
            assert.deepEqual([st.partials, st.failures, st.dropped], [2, 0, 0], 'partials counted apart from windows');
            sessions.end('p1', { discard: true });
        }

        // Busy runner: no partial queues behind a final; a failed partial is no failed window.
        {
            runs.length = 0;
            const sessions = sessionsWith(640);
            const cues = [];
            const feed = feeder(sessions, 'p2', (c) => cues.push(c));
            feed(2, 0);                         // window 0's partial runs (held)
            feed(5, 640);                       // window 0 fills: its final waits
            feed(3, 2240);                      // 960 ms of window 1 heard while busy
            await settle();
            assert.deepEqual(runs.map((r) => r[0]), ['partial'], 'no partial for window 1 while the runner is busy');
            assert.strictEqual(sessions.stats('p2').queued, 1, 'only the final waits in the queue');
            runs[0][1]({ ok: false, error: 'engine down' });   // window 0's partial fails
            await settle();
            assert.deepEqual(runs.map((r) => r[0]), ['partial', 'final'], 'the final still runs after a failed partial');
            runs[1][1]({ ok: true, segments: [{ start: 0, end: 1, text: 'one' }] });
            await settle();
            feed(1, 3200);                      // idle now: window 1 gets its partial
            await settle();
            assert.deepEqual(runs.map((r) => r[0]), ['partial', 'final', 'partial'], 'the partial once the runner is idle');
            runs[2][1]({ ok: true, segments: [{ start: 0, end: 1, text: 'tw' }] });
            await settle();
            feed(3, 3520);                      // window 1 fills
            await settle();
            runs[3][1]({ ok: true, segments: [{ start: 0, end: 1, text: 'two' }] });
            await settle();
            assert.deepEqual(cues.map((c) => [c.final, c.text]), [[true, 'one'], [false, 'tw'], [true, 'two']], 'a failed partial sends nothing and the final still lands');
            const st = sessions.stats('p2');
            assert.deepEqual([st.failures, st.partials, st.partialsSkipped, st.dropped], [0, 1, 1, 0], 'a failed partial is not a failed window');
            sessions.end('p2', { discard: true });
        }

        // Late: a partial that answers after Off (discard) or after a restart sends nothing.
        {
            runs.length = 0;
            const sessions = sessionsWith(640);
            const cues = [];
            feeder(sessions, 'p3', (c) => cues.push(c))(2, 0);
            assert.ok(await untilGate(runs), 'the partial is in the runner');
            sessions.end('p3', { discard: true });
            const fresh = [];
            feeder(sessions, 'p3', (c) => fresh.push(c))(1, 0);
            runs[0][1]({ ok: true, segments: [{ start: 0, end: 0.5, text: 'too late' }] });
            await settle();
            assert.deepEqual([cues.length, fresh.length], [0, 0], 'a late partial reaches neither the old nor the new session');
            sessions.end('p3', { discard: true });
        }

        // The switch is read per segment: turned off mid-stream, no more partials.
        {
            runs.length = 0;
            let ms = 640;
            const sessions = sessionsWith(() => ms);
            const feed = feeder(sessions, 'p4', () => {});
            ms = 0;
            feed(4, 0);
            await settle();
            assert.strictEqual(runs.length, 0, 'switched off: no partial');
            sessions.end('p4', { discard: true });
        }
        // Main's language rule holds for partials (plan 67, merged with #1711): a partial decodes in the
        // channel's language and says the one the runner decoded in; while the lookup is out nothing is
        // written, and captions off during that wait sends the partial nowhere, decoded or not.
        {
            runs.length = 0;
            const sessions = sessionsWith(640, { languageFor: async () => 'es' });
            const cues = [];
            const feed = feeder(sessions, 'p5', (c) => cues.push(c), 11);
            feed(2, 0);
            assert.ok(await untilGate(runs), 'the partial reaches the runner once the lookup is back');
            assert.deepEqual([runs[0][0], runs[0][3]], ['partial', 'es'], 'the partial decodes in the channel language');
            runs[0][1]({ ok: true, language: 'es', segments: [{ start: 0, end: 0.5, text: 'hola' }] });
            await settle();
            assert.deepEqual(cues.map((c) => [c.final, c.text, c.lang]), [[false, 'hola', 'es']], 'the partial says the language it was decoded in');
            feed(5, 640);
            await settle();
            assert.strictEqual(runs.length, 2, 'then the final');
            assert.deepEqual([runs[1][0], runs[1][3]], ['final', 'es'], 'its final decodes in the same language');
            runs[1][1]({ ok: true, segments: [{ start: 0, end: 1, text: 'hola a todos' }] });
            await settle();
            assert.deepEqual(cues.map((c) => [c.final, c.lang]), [[false, 'es'], [true, undefined]], 'a runner that says nothing leaves lang off');
            sessions.end('p5', { discard: true });

            runs.length = 0;
            let answer;
            const held = sessionsWith(640, { languageFor: () => new Promise((r) => { answer = r; }), after: () => () => {} });
            const late = [];
            feeder(held, 'p6', (c) => late.push(c), 12)(2, 0);
            await settle();
            assert.deepEqual([runs.length, fs.readdirSync(dir).length], [0, 0], 'while the lookup is out, the partial is neither decoded nor on disk');
            held.end('p6', { discard: true });
            answer('es');
            await settle();
            assert.deepEqual([runs.length, late.length, fs.readdirSync(dir).length], [0, 0, 0], 'captions off during the wait: nothing decoded, sent or written');
        }
        assert.strictEqual(fs.readdirSync(dir).length, 0, 'partial temp files are deleted too');
    }

    console.log('caption-sessions: wav header, windowing + rebased cues, temp cleanup, order/shape refusal, blocked-runner drops, end flush, drill refusal, partial then final lines');
})().catch((e) => { console.error(e); process.exit(1); });
