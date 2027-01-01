'use strict';
// Speech benchmark (plan-media-brain "Open"): WER scoring is exact on known cases (Unicode
// equivalence scores 0, distinct Hindi words do not), Parakeet's stderr token transcript is
// parsed the way production parses it, Whisper's missing/invalid JSON is a failure (never
// successful empty speech) and leaves no file, timeouts settle bounded, silence is reported
// separately from failures, incomplete corpus rows are rejected, and a missing engine is a
// skipped record with a reason — simulated by pointing the env at absent paths, never by
// invoking whatever Parakeet this machine happens to have installed.
// Review round on 5c1c76c0, one block per point: (1) output split mid-character stays intact,
// (2) Whisper's segments, model and resolved language are validated, (3) durations must be
// positive numbers and speed is measured over matching cases, (4) silence-only runs complete
// with exit 0 and their own report line, (5) a timed-out engine is reaped before the run
// settles, its output cannot come back, and a bad timeout is refused before anything runs.
// Review round on 2dcec6b8: auto-requires-resolved-language (an "auto" decode whose language
// label is unresolved or blank is unknown, never proven silence) and
// timeout-status-on-cleanup-error (a kill that fails during timeout cleanup keeps the record
// timedOut, adds the failure to its error and still settles only after the engine exits).
// Review round on a451b3b5: wer-linear-memory (an hour of words scores inside a 64 MB heap, the
// same counts as the full table), report-survives-a-dead-run (the report is on disk after each
// clip x engine), flag-equals-value (--out=… and --timeout-ms=… are read; unknown or valueless
// flags refused), parakeet-languages-and-threads (production's language gate and lane threads),
// missing-audio-is-a-corpus-problem (rejected before dispatch, never an engine failure).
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
const whisperMulti = path.join(dir, 'whisper-multi.bin');
const whisperMark = path.join(dir, 'whisper-ran.log');
// The module reads these env names once at load (the same names transcribe.js uses), so set
// them before requiring it: absence below is simulated by not writing the files yet.
process.env.PARAKEET_BIN = parakeetBin;
process.env.PARAKEET_MODEL = parakeetModel;
process.env.WHISPER_BIN = whisperBin;
process.env.WHISPER_MODEL = whisperModel;
process.env.WHISPER_MODEL_MULTI = whisperMulti;
process.env.FAKE_WHISPER_MARK = whisperMark;
// Production's thread count for the batch lane (transcribe.js reads it once at load).
process.env.WHISPER_THREADS = '6';
process.env.TMPDIR = path.join(dir, 'tmp');
fs.mkdirSync(process.env.TMPDIR, { recursive: true });
fs.writeFileSync(whisperModel, 'fake model');
fs.writeFileSync(whisperMulti, 'fake multilingual model');
const executable = (p, body) => { fs.writeFileSync(p, `#!/usr/bin/env node\n${body}`); fs.chmodSync(p, 0o755); };
// whisper.cpp's -oj shape: model.multilingual, params, result.language (what it decoded in;
// an English-only model forces "en"), transcription[].text.
executable(whisperBin, `
const fs = require('fs');
const val = (flag) => { const at = process.argv.indexOf(flag); return at >= 0 ? process.argv[at + 1] : null; };
const base = val('-of'), lang = val('-l'), model = val('-m');
const mode = process.env.FAKE_WHISPER_MODE || 'good';
if (process.env.FAKE_WHISPER_MARK) fs.appendFileSync(process.env.FAKE_WHISPER_MARK, model + '\\n');
const multilingual = !/\\.en\\.bin$/.test(model);
const doc = (transcription, extra = {}) => JSON.stringify({ model: { type: 'base', multilingual }, params: { model, language: lang },
    result: { language: multilingual ? lang : 'en' }, transcription, ...extra });
if (mode === 'garbage' && base) fs.writeFileSync(base + '.json', 'not json at all');
if (mode === 'good' && base) fs.writeFileSync(base + '.json', doc([{ text: ' the quick brown fox' }]));
if (mode === 'badseg' && base) fs.writeFileSync(base + '.json', doc([{ text: ' the quick brown fox' }, { offsets: { from: 0, to: 10 } }]));
if (mode === 'englishonly' && base) fs.writeFileSync(base + '.json', doc([{ text: ' the quick brown fox' }], { model: { type: 'base', multilingual: false }, result: { language: 'en' } }));
if (mode === 'nolang' && base) fs.writeFileSync(base + '.json', doc([{ text: ' the quick brown fox' }], { result: undefined }));
if (mode === 'silent' && base) {
    // FAKE_WHISPER_LANG sets result.language verbatim ('' and padded labels too); "absent" drops it.
    const label = process.env.FAKE_WHISPER_LANG;
    const result = label === 'absent' ? {} : { language: label === undefined ? lang : label };
    fs.writeFileSync(base + '.json', doc(process.env.FAKE_WHISPER_TEXT ? [{ text: process.env.FAKE_WHISPER_TEXT }] : [], { result }));
}
if (mode === 'hang') { fs.writeFileSync(process.env.FAKE_WHISPER_INFO, JSON.stringify({ pid: process.pid, base })); setInterval(() => {}, 1000); }
`);
const ran = () => (fs.existsSync(whisperMark) ? fs.readFileSync(whisperMark, 'utf8').split('\n').filter(Boolean) : []);
const clearRan = () => fs.rmSync(whisperMark, { force: true });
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
if (process.env.FAKE_PARAKEET_ARGS) require('fs').appendFileSync(process.env.FAKE_PARAKEET_ARGS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.FAKE_PARAKEET_WORDS) {
    process.stderr.write(Array.from({ length: Number(process.env.FAKE_PARAKEET_WORDS) }, () => 't0=0 t1=10 word_start=true "\\u2581' + process.env.FAKE_PARAKEET_WORD + '"\\n').join(''));
} else {
    process.stderr.write('t0=0 t1=10 word_start=true "\\u2581the"\\n');
    process.stderr.write('t0=10 t1=20 word_start=true "\\u2581quick"\\n');
    process.stderr.write('t0=20 t1=30 word_start=true "\\u2581red"\\n');
    process.stderr.write('t0=30 t1=40 word_start=true "\\u2581fox"\\n');
}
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
            assert.deepStrictEqual(fs.readdirSync(process.env.TMPDIR).filter((f) => f.endsWith('.json') || f.startsWith('speech-bench-')), [], `${mode}: no output file survives`);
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

        const cli = path.join(__dirname, '..', 'scripts', 'speech-bench.js');
        const manifest = (name, rows) => { const p = path.join(dir, name); fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); return p; };
        const failures = [];
        const point = async (name, fn) => { try { await fn(); } catch (e) { failures.push(`${name}: ${e.message}`); } };

        await point('(1) UTF-8 split across reads', async () => {
            // Far more than one 64 KiB pipe read: 19-byte words put read boundaries inside a
            // 3-byte Devanagari character, which per-chunk decoding turned into U+FFFD.
            const WORD = '\u0928\u092e\u0938\u094d\u0924\u0947';
            const expected = Array.from({ length: 50000 }, () => WORD).join(' ');
            const big = path.join(dir, 'big-engine.js');
            fs.writeFileSync(big, `process.stdout.write(Array.from({ length: 50000 }, () => '${WORD}').join(' '));\n`);
            process.env.SPEECH_BENCH_ENGINE_BIG = `${process.execPath} ${big} {audio}`;
            const hiClip = { audio: wav, ref: WORD, lang: 'hi', audioSec: 2 };
            const custom = await runClip('big', hiClip);
            assert.equal(custom.ok, true, custom.error);
            assert.ok(!custom.transcript.includes('\ufffd'), 'custom engine stdout has no replacement characters');
            assert.ok(custom.transcript === expected, `custom engine stdout intact (${custom.transcript.length} of ${expected.length} chars)`);
            assert.equal(custom.subs, 0);
            process.env.FAKE_PARAKEET_WORDS = '50000';
            process.env.FAKE_PARAKEET_WORD = WORD;
            try {
                // The bytes are the point here, not the language: Parakeet does not decode Hindi
                // (production sends it to whisper), so the clip is labelled with one it decodes.
                const pkBig = await runClip('parakeet', { ...hiClip, lang: 'en' });
                assert.equal(pkBig.ok, true, pkBig.error);
                assert.ok(!pkBig.transcript.includes('\ufffd'), 'parakeet stderr has no replacement characters');
                assert.ok(pkBig.transcript === expected, `parakeet stderr tokens intact (${pkBig.transcript.length} of ${expected.length} chars)`);
            } finally { delete process.env.FAKE_PARAKEET_WORDS; delete process.env.FAKE_PARAKEET_WORD; }
        });

        await point('(2) Whisper response shape, model and language', async () => {
            const hiClip = { audio: wav, ref: 'the quick brown fox', lang: 'hi', audioSec: 2 };
            for (const [mode, c, re] of [['badseg', clip, /segment 1 is malformed/], ['nolang', clip, /no resolved language/], ['englishonly', hiClip, /English-only model for "hi"/]]) {
                process.env.FAKE_WHISPER_MODE = mode;
                const rec = await runClip('whisper', c);
                assert.equal(rec.ok, false, `${mode}: ${JSON.stringify(rec)}`);
                assert.match(String(rec.error), re, mode);
                assert.equal(rec.transcript, '', `${mode}: no transcript scored`);
                assert.deepStrictEqual(summarize([rec])[0].silence.cases, 0, `${mode}: not counted as silence`);
            }
            // Hindi decodes with the multilingual model, as production does, and must come back as "hi".
            process.env.FAKE_WHISPER_MODE = 'good';
            clearRan();
            const hi = await runClip('whisper', hiClip);
            assert.equal(hi.ok, true, hi.error);
            assert.deepStrictEqual(ran(), [whisperMulti], 'non-English clip runs WHISPER_MODEL_MULTI');
            // An English-only multilingual setting is refused before dispatch, and the CLI reports it.
            const enOnly = path.join(dir, 'ggml-tiny.en.bin');
            fs.writeFileSync(enOnly, 'fake english-only model');
            const out = path.join(dir, 'en-only-report.json');
            clearRan();
            const r = spawnSync(process.execPath, [cli, '--manifest', manifest('hi.jsonl', [{ audio: 'clip1.wav', ref: 'x', lang: 'hi', audioSec: 2 }]), '--engines', 'whisper', '--out', out],
                { encoding: 'utf8', env: { ...process.env, WHISPER_MODEL_MULTI: enOnly } });
            assert.equal(r.status, 2, r.stderr + r.stdout);
            const [rec] = JSON.parse(fs.readFileSync(out, 'utf8')).records;
            assert.equal(rec.skipped, true, JSON.stringify(rec));
            assert.match(rec.reason, /English-only/);
            assert.deepStrictEqual(ran(), [], 'the English-only model never ran on Hindi');
        });

        await point('(3) durations are positive numbers; speed over matching cases', async () => {
            for (const audioSec of ['2', true, [3], Infinity, 0, -1, null]) {
                assert.deepStrictEqual(clipProblems({ audio: 'a.wav', ref: 'x', audioSec }), ['audioSec must be a positive number'], `audioSec ${JSON.stringify(audioSec)}`);
            }
            const sp = (latencyMs, audioSec) => ({ engine: 'x', ok: true, caseKind: 'speech', refWords: 4, subs: 1, dels: 0, ins: 0, transcript: 'a b c d', latencyMs, audioSec });
            const [mixed] = summarize([sp(1000, 2), sp(3000, null)]);
            assert.equal(mixed.secondsPerAudioSecond, 0.5, 'latency without a duration stays out of the speed ratio');
            assert.equal(mixed.meanLatencyMs, 2000);
            assert.equal(mixed.speedCases, 1);
            const [strings] = summarize([sp(1000, '2'), sp(1000, '3')]);
            assert.equal(strings.secondsPerAudioSecond, null, 'string durations are not concatenated into a duration');
            const [nanLatency] = summarize([sp(Number.NaN, 2), sp(1000, 2)]);
            assert.equal(nanLatency.secondsPerAudioSecond, 0.5);
            assert.equal(nanLatency.meanLatencyMs, 1000);
            delete process.env.FAKE_TRANSCRIPT;
            const rec = await runClip('fake', { ...clip, audioSec: '2' });
            assert.equal(rec.audioSec, null, 'a non-number duration is not carried into the record');
        });

        await point('(4) silence-only runs complete and report correct vs false speech', async () => {
            const silent = manifest('silence.jsonl', [{ audio: 'clip1.wav', ref: '', lang: 'en', audioSec: 2 }, { audio: 'clip1.wav', ref: '', lang: 'en', audioSec: 3 }]);
            const quiet = spawnSync(process.execPath, [cli, '--manifest', silent, '--engines', 'fake'], { encoding: 'utf8', env: { ...process.env, FAKE_TRANSCRIPT: '' } });
            assert.equal(quiet.status, 0, quiet.stderr + quiet.stdout);
            assert.match(quiet.stdout, /fake: silence=2 correctSilent=2 falseSpeech=0/);
            assert.doesNotMatch(quiet.stdout, /failed|skipped/);
            const noisy = spawnSync(process.execPath, [cli, '--manifest', silent, '--engines', 'fake'], { encoding: 'utf8', env: { ...process.env, FAKE_TRANSCRIPT: 'hallucinated words' } });
            assert.equal(noisy.status, 0, noisy.stderr + noisy.stdout);
            assert.match(noisy.stdout, /fake: silence=2 correctSilent=0 falseSpeech=2/);
            const none = spawnSync(process.execPath, [cli, '--manifest', silent, '--engines', 'nope'], { encoding: 'utf8' });
            assert.equal(none.status, 2, 'nothing completed is still exit 2');
            assert.match(none.stdout, /nope: failed=0 skipped=2/);
        });

        await point('(5) timeout cleanup is owned and bounded; bad timeouts refused', async () => {
            const info = path.join(dir, 'hang.json');
            process.env.FAKE_WHISPER_MODE = 'hang';
            process.env.FAKE_WHISPER_INFO = info;
            // The engine the timeout killed, as kill() was called on it (see timeout-status-on-cleanup-error): the file the
            // fake engine writes once started may never come, on a machine where its start outlasts the timeout.
            const { ChildProcess } = require('node:child_process');
            const realKill = ChildProcess.prototype.kill;
            let killed = null;
            ChildProcess.prototype.kill = function (signal) {
                killed = killed || { pid: this.pid, base: this.spawnargs[this.spawnargs.indexOf('-of') + 1] };
                return realKill.call(this, signal);
            };
            try {
                let rec;
                try { rec = await runClip('whisper', clip, { timeoutMs: 400 }); } finally { ChildProcess.prototype.kill = realKill; }
                assert.equal(rec.timedOut, true, JSON.stringify(rec));
                // Bounded: the engine never ends by itself, so the record settled because the timeout killed it, and on
                // its exit, not on the 2 s grace after SIGKILL (which says "not reaped"). Not a number of milliseconds:
                // 1,500 of them was a clock a busy machine outran (1,585 ms, 12-31).
                assert.equal(rec.error, 'timeout after 400ms', `settled on the engine's exit after the timeout: ${rec.error} (${rec.latencyMs} ms)`);
                assert.ok(killed && killed.pid > 0 && killed.base, 'the timeout killed the engine');
                const { pid, base } = killed;
                assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the timed-out engine is dead and reaped when the run settles');
                // A late writer (anything the engine left behind) cannot recreate the output.
                assert.throws(() => fs.writeFileSync(`${base}.json`, '{"transcription":[]}'), { code: 'ENOENT' }, 'the output location is gone');
                assert.deepStrictEqual(fs.readdirSync(process.env.TMPDIR), [], 'nothing left in the temp dir');
            } finally { process.env.FAKE_WHISPER_MODE = 'good'; delete process.env.FAKE_WHISPER_INFO; }
            clearRan();
            for (const timeoutMs of [-5, 0, 1.5, Number.NaN, Infinity, '400', 2 ** 31]) {
                const rec = await runClip('whisper', clip, { timeoutMs });
                assert.equal(rec.ok, false, `timeoutMs ${String(timeoutMs)}`);
                assert.match(String(rec.error), /invalid timeoutMs/, `timeoutMs ${String(timeoutMs)}`);
            }
            assert.deepStrictEqual(ran(), [], 'no engine dispatched with a bad timeout');
            for (const flag of [['--timeout-ms', 'abc'], ['--timeout-ms', '-5'], ['--timeout-ms', '0'], ['--timeout-ms']]) {
                const r = spawnSync(process.execPath, [cli, '--manifest', good, '--engines', 'whisper', ...flag], { encoding: 'utf8' });
                assert.equal(r.status, 1, `${flag.join(' ')}: ${r.stderr}${r.stdout}`);
                assert.match(r.stderr, /--timeout-ms .*nothing ran/, flag.join(' '));
            }
            assert.deepStrictEqual(ran(), [], 'the CLI dispatched nothing with a bad --timeout-ms');
            const ok = spawnSync(process.execPath, [cli, '--manifest', good, '--engines', 'whisper', '--timeout-ms', '60000'], { encoding: 'utf8' });
            assert.equal(ok.status, 0, ok.stderr + ok.stdout);
        });

        await point('auto-requires-resolved-language', async () => {
            const autoSilence = { audio: wav, ref: '', lang: 'auto', audioSec: 2 };
            process.env.FAKE_WHISPER_MODE = 'silent';
            try {
                for (const label of ['auto', '', ' ', '  hi', 'hi ', 'unknown', 'absent']) {
                    process.env.FAKE_WHISPER_LANG = label;
                    const rec = await runClip('whisper', autoSilence);
                    assert.equal(rec.ok, false, `label ${JSON.stringify(label)}: ${JSON.stringify(rec)}`);
                    assert.match(String(rec.error), /no resolved language/, `label ${JSON.stringify(label)}`);
                    assert.equal(rec.decodedLang, 'unknown', `label ${JSON.stringify(label)}`);
                    const [sum] = summarize([rec]);
                    assert.deepStrictEqual(sum.silence, { cases: 0, correctSilent: 0, falseSpeech: 0 }, `label ${JSON.stringify(label)}: not proven silence`);
                    assert.equal(sum.failed, 1, `label ${JSON.stringify(label)}: reported as a failed run`);
                }
                // The CLI does not call an unresolved silence-only run complete.
                const r = spawnSync(process.execPath, [cli, '--manifest', manifest('auto.jsonl', [{ audio: 'clip1.wav', ref: '', lang: 'auto', audioSec: 2 }]), '--engines', 'whisper'],
                    { encoding: 'utf8', env: { ...process.env, FAKE_WHISPER_LANG: 'auto' } });
                assert.equal(r.status, 2, r.stderr + r.stdout);
                assert.doesNotMatch(r.stdout, /correctSilent/);
                // A resolved language makes the same empty decode real silence, and speech scores.
                process.env.FAKE_WHISPER_LANG = 'hi';
                const silent = await runClip('whisper', autoSilence);
                assert.equal(silent.ok, true, silent.error);
                assert.equal(silent.decodedLang, 'hi');
                assert.deepStrictEqual(summarize([silent])[0].silence, { cases: 1, correctSilent: 1, falseSpeech: 0 });
                process.env.FAKE_WHISPER_TEXT = ' the quick brown fox';
                const spoken = await runClip('whisper', { ...autoSilence, ref: 'the quick brown fox' });
                assert.equal(spoken.ok, true, spoken.error);
                assert.equal(spoken.wer, 0);
                // An explicit language still has to be the one decoded.
                const wrong = await runClip('whisper', { ...autoSilence, lang: 'es' });
                assert.equal(wrong.ok, false);
                assert.match(String(wrong.error), /decoded "hi", asked for "es"/);
            } finally { process.env.FAKE_WHISPER_MODE = 'good'; delete process.env.FAKE_WHISPER_LANG; delete process.env.FAKE_WHISPER_TEXT; }
        });

        await point('timeout-status-on-cleanup-error', async () => {
            // kill() failing the way Node reports EPERM: an 'error' event on the child. The old
            // error handler settled on it as a plain failure (timedOut false) while the engine
            // could still run and write; the record must stay a timeout and wait for the exit.
            const { ChildProcess } = require('node:child_process');
            const realKill = ChildProcess.prototype.kill;
            const info = path.join(dir, 'hang-cleanup.json');
            // The engine's pid is the one kill() was called on. It used to be read from the file the fake engine writes
            // once its node has started, and on a busy machine that start took longer than the 400 ms timeout: the
            // engine was killed before it wrote the file (ENOENT, seen 12-31).
            let killed = null;
            const runWith = async (fakeKill) => {
                ChildProcess.prototype.kill = function (signal) { killed = this.pid; return fakeKill.call(this, signal); };
                try { return await runClip('whisper', clip, { timeoutMs: 400 }); }
                finally { ChildProcess.prototype.kill = realKill; }
            };
            process.env.FAKE_WHISPER_MODE = 'hang';
            process.env.FAKE_WHISPER_INFO = info;
            try {
                const emitted = await runWith(function (signal) {
                    this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' }));
                    return realKill.call(this, signal);
                });
                assert.equal(emitted.timedOut, true, JSON.stringify(emitted));
                assert.equal(emitted.ok, false);
                assert.match(String(emitted.error), /^timeout after 400ms; cleanup error: kill EPERM/);
                const pid = killed;
                assert.ok(pid > 0, 'the timeout killed the engine');
                assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'settled only after the engine was gone');
                assert.deepStrictEqual(fs.readdirSync(process.env.TMPDIR), [], 'nothing left in the temp dir');
                // kill() throwing is recorded the same way; the child is then killed for real.
                const thrown = await runWith(function (signal) {
                    realKill.call(this, signal);
                    throw Object.assign(new Error('kill EINVAL'), { code: 'EINVAL' });
                });
                assert.equal(thrown.timedOut, true, JSON.stringify(thrown));
                assert.match(String(thrown.error), /^timeout after 400ms; SIGKILL failed: kill EINVAL/);
            } finally { process.env.FAKE_WHISPER_MODE = 'good'; delete process.env.FAKE_WHISPER_INFO; }
        });

        await point('wer-linear-memory', async () => {
            // The old full (n+1)x(m+1) table needed ~600 MB for 8,000 words and died past the heap
            // for a 4-5 h stream. 5,000 vs 5,000 words inside a 64 MB heap: the old table cannot.
            const code = `const { wer } = require(${JSON.stringify(path.join(__dirname, '..', 'server', 'ai', 'speech-bench'))});
const words = (k, s) => Array.from({ length: k }, (_, i) => 'w' + ((i * s) % 997)).join(' ');
process.stdout.write(JSON.stringify(wer(words(5000, 7), words(5000, 11))));`;
            const r = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', code], { encoding: 'utf8', env: process.env });
            assert.equal(r.status, 0, `scoring 5,000 words in a 64 MB heap: ${r.stderr.split('\n').slice(0, 3).join(' ')}`);
            assert.deepStrictEqual(JSON.parse(r.stdout), { wer: 0.9988, subs: 4994, dels: 0, ins: 0, refWords: 5000 });
            // Same counts as the full-table alignment with its backtrack (the old code, verbatim).
            const fullTable = (a, b) => {
                const ref = normalizeWords(a), hyp = normalizeWords(b), n = ref.length, m = hyp.length;
                if (n === 0) return { wer: m === 0 ? 0 : 1, subs: 0, dels: 0, ins: m, refWords: 0 };
                const dp = Array.from({ length: n + 1 }, (_, i) => { const row = new Array(m + 1).fill(0); row[0] = i; return row; });
                for (let j = 0; j <= m; j++) dp[0][j] = j;
                for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
                let subs = 0, dels = 0, ins = 0, i = n, j = m;
                while (i > 0 || j > 0) {
                    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) { if (ref[i - 1] !== hyp[j - 1]) subs++; i--; j--; }
                    else if (j > 0 && dp[i][j] === dp[i][j - 1] + 1) { ins++; j--; } else { dels++; i--; }
                }
                return { wer: (subs + dels + ins) / n, subs, dels, ins, refWords: n };
            };
            let seed = 7;
            const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % k; };
            for (let t = 0; t < 2000; t++) {
                const vocab = 1 + rnd(5);
                const text = (len) => Array.from({ length: len }, () => `w${rnd(vocab)}`).join(' ');
                const a = text(rnd(12)), b = text(rnd(12));
                assert.deepStrictEqual(wer(a, b), fullTable(a, b), `${a} | ${b}`);
            }
        });

        await point('report-survives-a-dead-run', async () => {
            // The second engine run kills the bench itself (the way an out-of-memory death ends
            // it): the first clip's record must already be in the report.
            const killer = path.join(dir, 'killer-engine.js');
            const seen = path.join(dir, 'killer-seen');
            fs.rmSync(seen, { force: true });
            fs.writeFileSync(killer, `const fs = require('fs');
if (fs.existsSync(${JSON.stringify(seen)})) process.kill(process.ppid, 'SIGKILL');
else { fs.writeFileSync(${JSON.stringify(seen)}, '1'); process.stdout.write('the quick brown fox'); }
`);
            const out = path.join(dir, 'dead-run.json');
            fs.rmSync(out, { force: true });
            const rows = [{ audio: 'clip1.wav', ref: 'the quick brown fox', lang: 'en', audioSec: 2 }, { audio: 'clip1.wav', ref: 'the quick brown fox', lang: 'en', audioSec: 2 }];
            const r = spawnSync(process.execPath, [cli, '--manifest', manifest('dead.jsonl', rows), '--engines', 'killer', '--out', out],
                { encoding: 'utf8', env: { ...process.env, SPEECH_BENCH_ENGINE_KILLER: `${process.execPath} ${killer} {audio}` } });
            assert.equal(r.signal, 'SIGKILL', `the bench died part-way: ${r.status} ${r.stderr}`);
            assert.ok(fs.existsSync(out), 'the report is on disk although the run died');
            const report = JSON.parse(fs.readFileSync(out, 'utf8'));
            assert.equal(report.complete, false);
            assert.equal(report.records_done, 1);
            assert.equal(report.records_total, 2);
            assert.equal(report.records[0].ok, true, JSON.stringify(report.records[0]));
            assert.equal(report.engines[0].wer, 0);
            assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp report left behind');
            // bench() hands every finished record to onRecord as it goes.
            delete process.env.FAKE_TRANSCRIPT;
            const counts = [];
            await bench({ clips: [clip, clip], engines: ['fake'], onRecord: (recs) => counts.push(recs.length) });
            assert.deepStrictEqual(counts, [1, 2]);
        });

        await point('flag-equals-value', async () => {
            const out = path.join(dir, 'eq-report.json');
            fs.rmSync(out, { force: true });
            delete process.env.FAKE_TRANSCRIPT;
            const r = spawnSync(process.execPath, [cli, `--manifest=${good}`, '--engines=fake', `--out=${out}`], { encoding: 'utf8' });
            assert.equal(r.status, 0, r.stderr + r.stdout);
            assert.ok(fs.existsSync(out), '--out=… writes the report');
            assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).records[0].engine, 'fake');
            const t0 = Date.now();
            const slowRun = spawnSync(process.execPath, [cli, '--manifest', good, '--engines', 'slow', '--timeout-ms=300'], { encoding: 'utf8' });
            assert.equal(slowRun.status, 2, slowRun.stderr + slowRun.stdout);
            assert.match(slowRun.stdout, /timeout after 300ms/, '--timeout-ms=300 is the bound, not the 600 s default');
            assert.ok(Date.now() - t0 < 6000, `bounded by 300 ms, took ${Date.now() - t0}ms`);
            clearRan();
            for (const argv of [['--ouput', out], ['--out'], ['--out='], ['--engines', 'fake'], ['stray'], ['--timeout-ms=abc'], ['--lane', 'fast']]) {
                const bad = spawnSync(process.execPath, [cli, '--manifest', good, '--engines', 'whisper', ...argv], { encoding: 'utf8' });
                assert.equal(bad.status, 1, `${argv.join(' ')}: ${bad.stderr}${bad.stdout}`);
                assert.match(bad.stderr, /nothing ran/, argv.join(' '));
            }
            assert.deepStrictEqual(ran(), [], 'a refused flag dispatched nothing');
        });

        await point('parakeet-languages-and-threads', async () => {
            const argsLog = path.join(dir, 'parakeet-args.log');
            const calls = () => (fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
            process.env.FAKE_PARAKEET_ARGS = argsLog;
            try {
                for (const lang of ['hi', 'ja', 'auto']) {
                    const rec = await runClip('parakeet', { ...clip, lang });
                    assert.equal(rec.skipped, true, `${lang}: ${JSON.stringify(rec)}`);
                    assert.match(rec.reason, /does not decode/, lang);
                }
                assert.deepStrictEqual(calls(), [], 'Parakeet never ran on a language production sends to whisper');
                const fr = await runClip('parakeet', { ...clip, lang: 'fr' });
                assert.equal(fr.ok, true, fr.error);
                // Threads as production gives them: WHISPER_THREADS on the batch lane, 2 live.
                const batch = await runClip('parakeet', clip);
                const live = await runClip('parakeet', clip, { lane: 'live' });
                const threads = calls().map((argv) => argv[argv.indexOf('-t') + 1]);
                assert.deepStrictEqual(threads, ['6', '6', '2'], 'parakeet -t follows the lane');
                assert.deepStrictEqual([batch.lane, batch.threads, live.lane, live.threads], ['batch', 6, 'live', 2]);
            } finally { delete process.env.FAKE_PARAKEET_ARGS; }
            const { threadsFor } = require('../server/ai/transcribe');
            assert.equal(threadsFor(false), 6);
            assert.equal(threadsFor(true), 2);
            const bad = await runClip('parakeet', clip, { lane: 'fast' });
            assert.match(String(bad.error), /invalid lane/);
        });

        await point('missing-audio-is-a-corpus-problem', async () => {
            clearRan();
            const r = spawnSync(process.execPath, [cli, '--manifest', manifest('missing.jsonl', [{ audio: 'clip1.wav', ref: 'x', audioSec: 2 }, { audio: 'gone.wav', ref: 'x', audioSec: 2 }]), '--engines', 'whisper'], { encoding: 'utf8' });
            assert.equal(r.status, 1, r.stderr + r.stdout);
            assert.match(r.stderr, /line 2: audio file not found: .*gone\.wav/);
            assert.match(r.stderr, /nothing ran/);
            assert.deepStrictEqual(ran(), [], 'no engine ran on a corpus with a missing file');
            const rec = await runClip('whisper', { ...clip, audio: path.join(dir, 'gone.wav') });
            assert.equal(rec.skipped, true, JSON.stringify(rec));
            assert.equal(rec.inputMissing, true);
            assert.match(rec.reason, /audio file not found/);
            assert.deepStrictEqual(ran(), [], 'runClip dispatched nothing either');
            assert.equal(summarize([rec])[0].failed, 0, 'not counted as an engine failure');
        });

        if (failures.length) throw new Error(`review points failing:\n  ${failures.join('\n  ')}`);
        console.log('speech-bench: normalization, parakeet tokens, whisper JSON, bounded timeout, silence vs failure, corpus rejection, review points 1-5, auto-requires-resolved-language, timeout-status-on-cleanup-error, wer-linear-memory, report-survives-a-dead-run, flag-equals-value, parakeet-languages-and-threads, missing-audio-is-a-corpus-problem');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
