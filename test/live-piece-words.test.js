'use strict';
// Live pieces decode through openvibe-sdk/timed-pieces createPieceWords (server/ai/live-pieces.js): the same sound in
// two streams at once is decoded once and lands at each stream's own time; a failed decode is never kept, so the same
// sound is decoded again; a decode that never answers is a failed piece by runMs and its late answer changes nothing;
// the node's own cache counts as cached; an answer with lines but no timed words (whisper took the piece after Parakeet
// failed) gives those lines and is not kept, nor is a clean answer with no words for a voiced piece. stats() counts
// pieces, and of them sent, cached, silent and failed, per stream. The last parts run the real transcribe.js with a fake
// parakeet-cli that fails and a fake whisper-cli, then on the shared node (asr-run.js) whose first job hears nothing.
//   node test/live-piece-words.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The engines transcribe.js finds at load: a parakeet-cli that always fails, a whisper-cli that hears one line.
const engines = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-piece-engines-'));
const fakeParakeet = path.join(engines, 'parakeet-cli');
fs.writeFileSync(fakeParakeet, '#!/bin/sh\necho broken 1>&2\nexit 3\n');
const fakeWhisper = path.join(engines, 'whisper-cli');
fs.writeFileSync(fakeWhisper, '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "-of" ]; then out="$2"; fi; shift; done\n'
    + 'echo \'{"transcription":[{"offsets":{"from":1000,"to":3300},"text":" hello there friend."}]}\' > "$out.json"\n');
fs.chmodSync(fakeParakeet, 0o755); fs.chmodSync(fakeWhisper, 0o755);
for (const f of ['parakeet.bin', 'whisper.bin']) fs.writeFileSync(path.join(engines, f), 'x');
Object.assign(process.env, { PARAKEET_BIN: fakeParakeet, PARAKEET_MODEL: path.join(engines, 'parakeet.bin'), WHISPER_BIN: fakeWhisper, WHISPER_MODEL: path.join(engines, 'whisper.bin'), WHISPER_MODEL_LIVE: path.join(engines, 'whisper.bin'), WHISPER_VAD: '0' });
for (const k of ['ASR_RUN_URL', 'ASR_RUN_SUBJECT', 'ASR_RUN_PROJECT']) delete process.env[k];
const { createLivePieces } = require('../server/ai/live-pieces');
const { wavPcm, RATE } = require('../server/ai/speech-pieces');
const { wavBuffer } = require('../server/ai/caption-sessions');
const { phrasesOfWords } = require('../server/ai/transcribe');

const WORDS = [[1.0, 1.4, 'hello'], [2.0, 2.5, 'there'], [3.0, 3.3, 'friend.']];

/** 8 s of sound: three loud words (the amplitude says which), quiet around them. */
function sound({ silent = false, amp = 5000 } = {}) {
    const pcm = Buffer.alloc(8 * RATE * 2);
    if (!silent) WORDS.forEach(([a, b], i) => { for (let n = Math.round(a * RATE); n < Math.round(b * RATE); n++) pcm.writeInt16LE(n % 2 ? amp + i * 100 : -(amp + i * 100), n * 2); });
    return pcm;
}

/** A decoder that hears the words in what it is given; each answer can be held, failed, cached or wordless. */
function fakeTranscribe() {
    const t = {
        calls: 0, plan: [],
        phrasesOfWords,
        parakeetModel: () => 'parakeet/test.bin',
        async transcribeWavDetailed(file, opts) {
            t.calls++;
            const pcm = wavPcm(fs.readFileSync(file));
            assert.strictEqual(opts.live, true);
            const step = t.plan.shift() || {};
            if (step.wait) await step.wait;
            if (step.fail) return { ok: false, error: 'the node did not answer' };
            if (step.wordless) return { ok: true, segments: [{ start: 1, end: 3.3, text: 'hello there friend.' }] };
            if (step.empty) return { ok: true, segments: [], words: [] };
            const words = WORDS.filter(([a]) => Math.abs(pcm.readInt16LE(Math.round(a * RATE + 1) * 2)) > 1000).map(([t0, t1, text]) => ({ t0, t1, text }));
            return { ok: true, cached: !!step.nodeCached, words };
        },
    };
    return t;
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-piece-words-'));
    const segFile = (name, pcm) => { const f = path.join(tmp, name); fs.writeFileSync(f, wavBuffer(pcm)); return f; };
    // A stream's segment, then its end: the voiced piece is cut at the pause after 6 s, the quiet rest is a silent piece.
    const hear = async (lp, id, file, offsetSec) => {
        const out = [...(await lp.take(id, { path: file, index: 0, offsetSec })).segments, ...(await lp.finish(id)).segments];
        return out.map((s) => [s.start, s.text]);
    };

    // ── The same sound in two streams at once: one decode, each stream's own time ───────────────────────────────────
    const tx = fakeTranscribe();
    let release;
    tx.plan.push({ wait: new Promise((r) => { release = r; }) });
    const lp = createLivePieces({ transcribe: () => tx, tmpDir: tmp });
    const same = segFile('same.wav', sound());
    const both = Promise.all([hear(lp, 'a', same, 0), hear(lp, 'b', same, 100)]);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(tx.calls, 1, 'two streams carrying the same sound at once: decoded once');
    release();
    const [a, b] = await both;
    assert.strictEqual(tx.calls, 1);
    assert.deepStrictEqual(a, [[1, 'hello there friend.']]);
    assert.deepStrictEqual(b, [[101, 'hello there friend.']], 'the words land at the second stream\'s own time');
    assert.deepStrictEqual(lp.stats('a'), { p50Ms: null, p95Ms: null, pieces: 2, sent: 1, cached: 0, silent: 1, failed: 0 });
    assert.deepStrictEqual(lp.stats('b'), { p50Ms: null, p95Ms: null, pieces: 2, sent: 0, cached: 1, silent: 1, failed: 0 });
    // Later, a third stream with that sound: answered from the kept words, no decode.
    assert.deepStrictEqual(await hear(lp, 'c', same, 50), [[51, 'hello there friend.']]);
    assert.strictEqual(tx.calls, 1);
    assert.strictEqual(lp.stats('c').cached, 1);

    // ── A silent piece is a piece, never decoded ────────────────────────────────────────────────────────────────────
    assert.deepStrictEqual(await hear(lp, 's', segFile('quiet.wav', sound({ silent: true })), 0), []);
    assert.deepStrictEqual([lp.stats('s').pieces, lp.stats('s').silent, tx.calls], [2, 2, 1], 'two pieces of quiet, both silent');

    // ── A failed decode is never kept: the same sound is decoded again ──────────────────────────────────────────────
    const tx2 = fakeTranscribe();
    tx2.plan.push({ fail: true });
    const lp2 = createLivePieces({ transcribe: () => tx2, tmpDir: tmp });
    const other = segFile('other.wav', sound({ amp: 7000 }));
    assert.deepStrictEqual(await hear(lp2, 'f', other, 0), []);
    assert.deepStrictEqual([lp2.stats('f').pieces, lp2.stats('f').failed, lp2.stats('f').sent], [2, 1, 0]);
    assert.deepStrictEqual(await hear(lp2, 'g', other, 0), [[1, 'hello there friend.']], 'the failure was not remembered as "no words"');
    assert.deepStrictEqual([tx2.calls, lp2.stats('g').sent], [2, 1]);

    // ── Lines with no timed words (whisper after a Parakeet failure): the piece's lines, not kept ───────────────────
    const tx3 = fakeTranscribe();
    tx3.plan.push({ wordless: true }, { nodeCached: true });
    const lp3 = createLivePieces({ transcribe: () => tx3, tmpDir: tmp });
    assert.deepStrictEqual(await hear(lp3, 'w', other, 30), [[31, 'hello there friend.']], 'whisper\'s lines are this piece\'s lines, on the stream\'s clock');
    assert.deepStrictEqual([lp3.stats('w').sent, lp3.stats('w').failed], [1, 0]);
    // The node answered from its own cache (asr-run.js): cached here too, not sent.
    assert.deepStrictEqual(await hear(lp3, 'n', other, 0), [[1, 'hello there friend.']]);
    assert.deepStrictEqual([tx3.calls, lp3.stats('n').cached, lp3.stats('n').sent], [2, 1, 0]);

    // ── A voiced piece Parakeet answers with no words at all: not kept, the same sound is decoded again ─────────────
    const tx5 = fakeTranscribe();
    tx5.plan.push({ empty: true });
    const lp5 = createLivePieces({ transcribe: () => tx5, tmpDir: tmp });
    assert.deepStrictEqual(await hear(lp5, 'e', other, 0), [], 'nothing heard, nothing written');
    assert.deepStrictEqual([tx5.calls, lp5.stats('e').sent, lp5.stats('e').failed], [1, 1, 0]);
    assert.deepStrictEqual(await hear(lp5, 'e2', other, 0), [[1, 'hello there friend.']], 'the empty answer was not kept as the sound\'s words');
    assert.deepStrictEqual([tx5.calls, lp5.stats('e2').sent, lp5.stats('e2').cached], [2, 1, 0]);
    // Words now kept: a third stream with that sound is answered with no decode.
    assert.deepStrictEqual(await hear(lp5, 'e3', other, 0), [[1, 'hello there friend.']]);
    assert.deepStrictEqual([tx5.calls, lp5.stats('e3').cached], [2, 1]);

    // ── A decode that never answers: a failed piece by runMs; its late answer changes nothing ───────────────────────
    const tx4 = fakeTranscribe();
    let late;
    tx4.plan.push({ wait: new Promise((r) => { late = r; }) });
    const lp4 = createLivePieces({ transcribe: () => tx4, tmpDir: tmp, runMs: 50 });
    const t0 = Date.now();
    assert.deepStrictEqual(await hear(lp4, 'h', other, 0), []);
    assert.ok(Date.now() - t0 < 2000, 'not held past runMs');
    assert.deepStrictEqual([lp4.stats('h').failed, lp4.stats('h').sent], [1, 0]);
    late();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(lp4.stats('h'), { p50Ms: null, p95Ms: null, pieces: 2, sent: 0, cached: 0, silent: 1, failed: 1 }, 'the late answer counted nothing');
    assert.deepStrictEqual(await hear(lp4, 'i', other, 0), [[1, 'hello there friend.']], 'the next piece with that sound is decoded again');
    assert.strictEqual(tx4.calls, 2);

    // ── The real transcribe.js: Parakeet fails, whisper hears the piece, its line is written ─────────────────────────
    console.warn = () => {};
    const real = createLivePieces({ tmpDir: tmp });
    assert.deepStrictEqual(await hear(real, 'r', segFile('real.wav', sound()), 20), [[21, 'hello there friend.']], 'a Parakeet failure whisper covered leaves no hole');
    assert.deepStrictEqual([real.stats('r').sent, real.stats('r').failed], [1, 0]);

    // ── live-piece-words::node-empty-then-words: the real transcribe.js on the configured node (asr-run.js), a fake
    // Run that keeps a job per idempotency key, as Run does. The node's first job of a voiced piece ends clean with no
    // tokens, a new one hears it: the empty answer is neither kept nor reused, the next decode is a new job, and its
    // words are kept (a third stream: no job). A quiet piece sends no job.
    const ENV = { ASR_RUN_URL: 'http://127.0.0.1:4920', ASR_RUN_SUBJECT: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56', ASR_RUN_PROJECT: 'prj_01M7A6T4Y2ZNWTMM8VR6HW5T17' };
    const tok = (t0, t1, text) => `  [ 0] id=    1 frame=  0 dur_idx= 1 dur_val= 1 p=0.9 plog=-1 t0= ${t0} t1= ${t1} word_start=true "\u2581${text}"`;
    const node = { answers: ['model loaded\n', [tok(100, 140, 'hello'), tok(200, 250, 'there'), tok(300, 330, 'friend.')].join('\n')], jobs: new Map(), keys: [] };
    const fakeRunFetch = async (url, o = {}) => {
        if (o.method === 'POST' && url.endsWith('/api/v1/jobs')) {
            const key = JSON.parse(o.body).idempotency_key;
            node.keys.push(key);
            if (!node.jobs.has(key)) node.jobs.set(key, { id: `job_${node.jobs.size + 1}`, stderr: node.answers.shift() || '' });
            return { status: 201, json: async () => ({ job: { id: node.jobs.get(key).id, state: 'queued' } }) };
        }
        const job = [...node.jobs.values()].find((j) => url.endsWith(`/api/v1/jobs/${j.id}`));
        if (!job) return { status: 404, json: async () => ({}) };
        return { status: 200, json: async () => ({ id: job.id, state: 'succeeded', result: { code: 0, stderr: job.stderr } }) };
    };
    const asrRunPath = require.resolve('../server/ai/asr-run');
    const realAsrRun = require('../server/ai/asr-run');
    const onNode = realAsrRun.createAsrRun({ env: { ...ENV, LIVE_ASR_LOCAL_FALLBACK: 'off' }, fetchImpl: fakeRunFetch, tokens: { getToken: async () => 'tok', invalidate() {} }, sleep: async () => {}, log: { warn() {} } });
    require.cache[asrRunPath].exports = { ...realAsrRun, asrRun: () => onNode };
    const viaNode = createLivePieces({ tmpDir: tmp });
    const voicedOnce = segFile('node.wav', sound({ amp: 9000 }));
    assert.deepStrictEqual(await hear(viaNode, 'x1', voicedOnce, 0), [], 'the node heard nothing: nothing written');
    assert.deepStrictEqual([node.jobs.size, viaNode.stats('x1').failed], [1, 0]);
    assert.deepStrictEqual(await hear(viaNode, 'x2', voicedOnce, 0), [[1, 'hello there friend.']], 'the second decode hears hello: the empty answer was not reused');
    assert.strictEqual(node.jobs.size, 2, 'a new job, not the same completed one');
    assert.notStrictEqual(node.keys[0], node.keys[1], 'the retry asked Run with a new idempotency key');
    assert.deepStrictEqual(await hear(viaNode, 'x3', voicedOnce, 40), [[41, 'hello there friend.']]);
    assert.deepStrictEqual([node.jobs.size, node.keys.length, viaNode.stats('x3').cached], [2, 2, 1], 'the words were kept: no job');
    // Two good answers of one sound on the node (a restart of live pieces' own cache): one job, the second from the
    // node's cache.
    node.answers.push(tok(100, 140, 'hello'));
    const good = segFile('node-good.wav', sound({ amp: 9500 }));
    const first = await onNode.decode(good, { words: true });
    const second = await onNode.decode(good, { words: true });
    assert.deepStrictEqual([first.ok, first.cached, second.ok, second.cached, second.stderr], [true, false, true, true, first.stderr]);
    assert.deepStrictEqual([node.jobs.size, node.keys.length], [3, 3], 'two good answers, one job');
    assert.deepStrictEqual(await hear(viaNode, 'q', segFile('node-quiet.wav', sound({ silent: true })), 0), []);
    assert.deepStrictEqual([node.keys.length, viaNode.stats('q').silent], [3, 2], 'a quiet piece sends no job');
    require.cache[asrRunPath].exports = realAsrRun;

    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(engines, { recursive: true, force: true });
    console.log('live-piece-words: ok');
})().catch((e) => { console.error(e); process.exit(1); });
