'use strict';
// Speech benchmark (plan-media-brain "Open"): WER scoring is exact on known cases (Unicode
// equivalence scores 0, distinct Hindi words do not), Parakeet's stderr token transcript is
// parsed the way production parses it, Whisper's missing/invalid JSON is a failure (never
// successful empty speech) and leaves no file, timeouts settle bounded, silence is reported
// separately from failures, incomplete corpus rows are rejected, and a missing engine is a
// skipped record with a reason — simulated by pointing the env at absent paths, never by
// invoking whatever Parakeet this machine happens to have installed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-bench-test-'));
const parakeetBin = path.join(dir, 'parakeet-cli');
const parakeetModel = path.join(dir, 'parakeet-model.bin');
const whisperBin = path.join(dir, 'whisper-cli');
const whisperModel = path.join(dir, 'whisper-model.bin');
// The module reads these env names once at load (the same names transcribe.js uses), so set
// them before requiring it: absence below is simulated by not writing the files yet.
process.env.PARAKEET_BIN = parakeetBin;
process.env.PARAKEET_MODEL = parakeetModel;
process.env.WHISPER_BIN = whisperBin;
process.env.WHISPER_MODEL = whisperModel;
process.env.TMPDIR = path.join(dir, 'tmp');
fs.mkdirSync(process.env.TMPDIR, { recursive: true });
fs.writeFileSync(whisperModel, 'fake model');
const executable = (p, body) => { fs.writeFileSync(p, `#!/usr/bin/env node\n${body}`); fs.chmodSync(p, 0o755); };
executable(whisperBin, `
const fs = require('fs');
const at = process.argv.indexOf('-of');
const base = at >= 0 ? process.argv[at + 1] : null;
const mode = process.env.FAKE_WHISPER_MODE || 'good';
if (mode === 'garbage' && base) fs.writeFileSync(base + '.json', 'not json at all');
if (mode === 'good' && base) fs.writeFileSync(base + '.json', JSON.stringify({ transcription: [{ text: ' the quick brown fox' }] }));
`);
const { normalizeWords, wer, bench, summarize, runClip, parseParakeetTokens, clipProblems } = require('../server/ai/speech-bench');

assert.deepStrictEqual(normalizeWords('Hello,  WORLD! It\'s 42.'), ['hello', 'world', 'it', 's', '42']);
// Canonically-equivalent spellings score identically...
assert.deepStrictEqual(normalizeWords('caf\u00e9'), ['cafe']);
assert.deepStrictEqual(normalizeWords('cafe\u0301'), ['cafe']);
assert.equal(wer('caf\u00e9 au lait', 'cafe au lait').wer, 0, 'precomposed vs combining acute: no error');
// ...while distinct Hindi words (differing only by a vowel sign) stay distinct.
const KI = '\u0915\u093f', KII = '\u0915\u0940', KITAB = '\u0915\u093f\u0924\u093e\u092c';
assert.notDeepStrictEqual(normalizeWords(KI), normalizeWords(KII), 'Hindi vowel signs are not stripped as accents');
assert.equal(wer(`${KI} ${KITAB}`, `${KII} ${KITAB}`).wer, 0.5, 'a distinct Hindi word is a real substitution');

assert.deepStrictEqual(wer('the quick brown fox', 'the quick brown fox'), { wer: 0, subs: 0, dels: 0, ins: 0, refWords: 4 });
assert.deepStrictEqual(wer('the quick brown fox', 'the slow brown fox jumps'), { wer: 0.5, subs: 1, dels: 0, ins: 1, refWords: 4 });
assert.deepStrictEqual(wer('one two three', 'one three'), { wer: 1 / 3, subs: 0, dels: 1, ins: 0, refWords: 3 });
assert.deepStrictEqual(wer('', ''), { wer: 0, subs: 0, dels: 0, ins: 0, refWords: 0 });
assert.deepStrictEqual(wer('', 'anything'), { wer: 1, subs: 0, dels: 0, ins: 1, refWords: 0 });

assert.equal(parseParakeetTokens('t0=0 t1=10 word_start=true "\u2581the"\nt0=10 t1=20 word_start=true "\u2581quick"\nnoise line\nt0=20 t1=30 word_start=true "<unk>"\nt0=30 t1=40 word_start=false "red"\n'), 'the quickred', 'token pieces join the way production joins them; control tokens drop');
assert.deepStrictEqual(clipProblems({}), ['audio is required', 'ref is required (use "" for a silence case)', 'audioSec must be a positive number']);
assert.deepStrictEqual(clipProblems({ audio: 'a.wav', ref: '', audioSec: 2 }), [], 'an empty ref is a valid silence case');

(async () => {
    try {
        const wav = path.join(dir, 'clip1.wav');
        fs.writeFileSync(wav, 'not really audio; the fake engines never read it');
        const clip = { audio: wav, ref: 'the quick brown fox', lang: 'en', audioSec: 2 };

        // Absence is simulated by the env pointing at files that do not exist yet.
        const absent = await runClip('parakeet', clip);
        assert.equal(absent.skipped, true, JSON.stringify(absent));
        assert.match(absent.reason, /not found/);

        // Parakeet's transcript arrives as token lines on stderr, not on stdout.
        executable(parakeetBin, `
process.stderr.write('t0=0 t1=10 word_start=true "\\u2581the"\\n');
process.stderr.write('t0=10 t1=20 word_start=true "\\u2581quick"\\n');
process.stderr.write('t0=20 t1=30 word_start=true "\\u2581red"\\n');
process.stderr.write('t0=30 t1=40 word_start=true "\\u2581fox"\\n');
`);
        fs.writeFileSync(parakeetModel, 'fake model');
        const pk = await runClip('parakeet', clip);
        assert.equal(pk.ok, true, JSON.stringify(pk));
        assert.equal(pk.transcript, 'the quick red fox', 'parakeet stderr tokens become the transcript');
        assert.equal(pk.wer, 0.25);

        // Whisper: exit 0 with missing or invalid JSON is a failure and leaves no file behind.
        for (const mode of ['nojson', 'garbage']) {
            process.env.FAKE_WHISPER_MODE = mode;
            const rec = await runClip('whisper', clip);
            assert.equal(rec.ok, false, `${mode}: ${JSON.stringify(rec)}`);
            assert.match(rec.error, /no valid JSON/, mode);
            assert.deepStrictEqual(fs.readdirSync(process.env.TMPDIR).filter((f) => f.endsWith('.json')), [], `${mode}: no output file survives`);
        }
        process.env.FAKE_WHISPER_MODE = 'good';
        const wh = await runClip('whisper', clip);
        assert.equal(wh.ok, true, JSON.stringify(wh));
        assert.equal(wh.transcript, 'the quick brown fox');
        assert.equal(wh.wer, 0);

        const fake = path.join(dir, 'fake-engine.js');
        fs.writeFileSync(fake, "process.stdout.write(process.env.FAKE_TRANSCRIPT !== undefined ? process.env.FAKE_TRANSCRIPT : 'the quick red fox\\n');\n");
        process.env.SPEECH_BENCH_ENGINE_FAKE = `${process.execPath} ${fake} {audio} {lang}`;

        // A 400 ms timeout settles bounded (killed + reported), never 1.5 s and never exit null.
        const slow = path.join(dir, 'slow-engine.js');
        fs.writeFileSync(slow, 'setTimeout(() => {}, 8000);\n');
        process.env.SPEECH_BENCH_ENGINE_SLOW = `${process.execPath} ${slow} {audio}`;
        const slowRec = await runClip('slow', clip, { timeoutMs: 400 });
        assert.equal(slowRec.ok, false, JSON.stringify(slowRec));
        assert.equal(slowRec.timedOut, true, 'the timeout is reported as a timeout');
        assert.match(slowRec.error, /timeout after 400ms/);
        assert.ok(slowRec.latencyMs < 1500, `settled bounded, took ${slowRec.latencyMs}ms`);

        // Silence is reported separately from speech WER and from failures.
        delete process.env.FAKE_TRANSCRIPT;
        const [speechHit] = await bench({ clips: [clip], engines: ['fake'] });
        process.env.FAKE_TRANSCRIPT = '';
        const [silenceHit] = await bench({ clips: [{ audio: wav, ref: '', lang: 'en', audioSec: 2 }], engines: ['fake'] });
        delete process.env.FAKE_TRANSCRIPT;
        assert.equal(speechHit.ok, true);
        assert.equal(silenceHit.caseKind, 'silence');
        const [sumFake] = summarize([speechHit, silenceHit]);
        assert.equal(sumFake.clips, 1, 'WER covers speech cases only');
        assert.equal(sumFake.wer, 0.25);
        assert.deepStrictEqual(sumFake.silence, { cases: 1, correctSilent: 1, falseSpeech: 0 });
        process.env.FAKE_TRANSCRIPT = 'hallucinated words\n';
        const [falseSilence] = await bench({ clips: [{ audio: wav, ref: '', lang: 'en', audioSec: 2 }], engines: ['fake'] });
        const [sumFalse] = summarize([falseSilence]);
        assert.deepStrictEqual(sumFalse.silence, { cases: 1, correctSilent: 0, falseSpeech: 1 }, 'speech on silence is false speech, not WER insertions');
        assert.equal(sumFalse.wer, null);
        delete process.env.FAKE_TRANSCRIPT;

        // A failed run carries its reason into the summary.
        process.env.FAKE_WHISPER_MODE = 'nojson';
        const failedW = await runClip('whisper', clip);
        const [sumW] = summarize([failedW]);
        assert.equal(sumW.failed, 1);
        assert.match(sumW.reasons.join('; '), /no valid JSON/);

        // The CLI rejects incomplete corpus rows before running anything, naming the line.
        const bad = path.join(dir, 'bad.jsonl');
        fs.writeFileSync(bad, `${JSON.stringify({ audio: 'a.wav', ref: 'ok', audioSec: 1 })}\n${JSON.stringify({ audio: 'b.wav', audioSec: 1 })}\n`);
        const cliBad = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'speech-bench.js'), '--manifest', bad], { encoding: 'utf8' });
        assert.equal(cliBad.status, 1, cliBad.stderr);
        assert.match(cliBad.stderr, /line 2: ref is required/);
        const good = path.join(dir, 'good.jsonl');
        fs.writeFileSync(good, `${JSON.stringify({ audio: 'clip1.wav', ref: 'the quick brown fox', lang: 'en', audioSec: 2 })}\n`);
        const cliGood = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'speech-bench.js'), '--manifest', good, '--engines', 'fake'], { encoding: 'utf8' });
        assert.equal(cliGood.status, 0, cliGood.stderr + cliGood.stdout);

        console.log('speech-bench: normalization, parakeet tokens, whisper JSON, bounded timeout, silence vs failure, corpus rejection');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
