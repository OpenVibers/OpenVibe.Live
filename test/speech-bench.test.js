'use strict';
// Speech benchmark (plan-media-brain "Open"): WER scoring is exact on known cases, a fake
// engine measured through the real runner lands in the summary, and a missing engine is a
// skipped record with a reason — never a crash. Real-engine numbers belong on the GPU node.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeWords, wer, bench, summarize } = require('../server/ai/speech-bench');

assert.deepStrictEqual(normalizeWords('Hello,  WORLD! It\'s 42.'), ['hello', 'world', 'it', 's', '42']);

assert.deepStrictEqual(wer('the quick brown fox', 'the quick brown fox'), { wer: 0, subs: 0, dels: 0, ins: 0, refWords: 4 });
assert.deepStrictEqual(wer('the quick brown fox', 'the slow brown fox jumps'), { wer: 0.5, subs: 1, dels: 0, ins: 1, refWords: 4 });
assert.deepStrictEqual(wer('one two three', 'one three'), { wer: 1 / 3, subs: 0, dels: 1, ins: 0, refWords: 3 });
assert.deepStrictEqual(wer('', ''), { wer: 0, subs: 0, dels: 0, ins: 0, refWords: 0 });
assert.deepStrictEqual(wer('', 'anything'), { wer: 1, subs: 0, dels: 0, ins: 1, refWords: 0 });

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-bench-test-'));
    try {
        const wav = path.join(dir, 'clip1.wav');
        fs.writeFileSync(wav, 'not really audio; the fake engine never reads it');
        const fake = path.join(dir, 'fake-engine.js');
        fs.writeFileSync(fake, "process.stdout.write('the quick red fox\\n');\n");
        process.env.SPEECH_BENCH_ENGINE_FAKE = `${process.execPath} ${fake} {audio} {lang}`;

        const records = await bench({
            clips: [{ audio: wav, ref: 'the quick brown fox', lang: 'en', audioSec: 2 }],
            engines: ['fake', 'parakeet'],
        });
        const [hit, skipped] = records;
        assert.equal(hit.ok, true, JSON.stringify(hit));
        assert.equal(hit.transcript, 'the quick red fox');
        assert.equal(hit.wer, 0.25, 'one substitution in four words');
        assert.ok(hit.latencyMs >= 0);
        assert.equal(skipped.skipped, true, 'parakeet is absent here and says so');
        assert.match(skipped.reason, /not found/);

        const [sumFake, sumPara] = summarize(records);
        assert.equal(sumFake.engine, 'fake');
        assert.equal(sumFake.clips, 1);
        assert.equal(sumFake.wer, 0.25);
        assert.ok(Number.isFinite(sumFake.secondsPerAudioSecond));
        assert.equal(sumPara.clips, 0);
        assert.equal(sumPara.skipped, 1);
        console.log('speech-bench: WER exact, fake engine measured, missing engine skipped with reason');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
