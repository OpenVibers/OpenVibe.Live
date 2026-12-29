'use strict';
// transcribe-language-report (plan 67, reviews of Live #1711): transcribeWavDetailed says the language the decoder
// itself reports it decoded in, never the one a caller asked for, so a caption never claims Spanish for words decoded
// in English. Stand-in engines (shell scripts, no model, no network): a parakeet-cli that fails until told to work,
// and a whisper-cli that logs the -l it was given and writes its JSON with result.language = that -l, or what a
// `report` file says (a detected language for -l auto, a contradicting one, or "-" for no result at all).
// Forced: Spanish with Parakeet failing and no multilingual whisper decodes -l en and says en; with a multilingual
// model -l es says es; Japanese (no Parakeet) with no multilingual model says en; a forced run whose JSON names
// another language, or names none, says nothing. Auto: -l auto says the detected language, and nothing when whisper
// reports none or "auto". A Parakeet success says nothing (it is given no language); an empty segment says nothing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-tx-lang-'));
const log = path.join(dir, 'whisper.log');
const parakeetWorks = path.join(dir, 'parakeet-works');
const report = path.join(dir, 'report');   // what the stand-in whisper says it decoded in, when present
const parakeet = path.join(dir, 'parakeet-cli');
fs.writeFileSync(parakeet, `#!/bin/sh\n[ -f ${parakeetWorks} ] || exit 1\necho '  [ 0] id=    1 frame=  0 dur_idx= 1 dur_val= 1 p=0.9 plog=-1 t0= 10 t1= 50 word_start=true "\u2581Hola."' 1>&2\n`);
const whisper = path.join(dir, 'whisper-cli');
fs.writeFileSync(whisper, [
    '#!/bin/sh',
    'of=""; lang=""',
    'while [ $# -gt 0 ]; do case "$1" in -of) of="$2"; shift;; -l) lang="$2"; shift;; esac; shift; done',
    `echo "$lang" >> ${log}`,
    `said="$lang"; [ -f ${report} ] && said="$(cat ${report})"`,
    'if [ "$said" = "-" ]; then res=""; else res=",\\"result\\":{\\"language\\":\\"$said\\"}"; fi',
    'printf \'{"transcription":[{"offsets":{"from":0,"to":1000},"text":"words from the stand-in"}]%s}\' "$res" > "$of.json"',
    '',
].join('\n'));
fs.chmodSync(parakeet, 0o755);
fs.chmodSync(whisper, 0o755);
const model = path.join(dir, 'model.bin');
fs.writeFileSync(model, 'x');
const multi = path.join(dir, 'multi.bin');   // absent until a case installs it
Object.assign(process.env, {
    PARAKEET_BIN: parakeet, PARAKEET_MODEL: model, WHISPER_BIN: whisper, WHISPER_MODEL: model,
    WHISPER_MODEL_MULTI: multi, WHISPER_VAD: '0',
});
delete process.env.ASR_ENGINE;
delete process.env.WHISPER_MODEL_LIVE;
const t = require('../server/ai/transcribe');
const { wavBuffer } = require('../server/ai/caption-sessions');

const warn = console.warn;
(async () => {
    console.warn = () => {};   // the "parakeet failed, whisper takes this audio" and no-multilingual-model lines
    const wav = path.join(dir, 'w.wav');
    fs.writeFileSync(wav, wavBuffer(Buffer.alloc(32000)));   // 1 s of 16 kHz mono
    const lastL = () => fs.readFileSync(log, 'utf8').trim().split('\n').pop();

    let r = await t.transcribeWavDetailed(wav, { language: 'es' });
    assert.ok(r.ok, r.error);
    assert.deepStrictEqual([lastL(), r.language], ['en', 'en'], 'Spanish, Parakeet failed, no multilingual whisper: decoded in English and says so');

    fs.writeFileSync(multi, 'x');
    r = await t.transcribeWavDetailed(wav, { language: 'es' });
    assert.deepStrictEqual([lastL(), r.language], ['es', 'es'], 'with a multilingual model whisper decodes Spanish and says es');

    // Forced, but whisper's own report disagrees or is missing: the request is not proof, so nothing is claimed.
    fs.writeFileSync(report, 'fr');
    r = await t.transcribeWavDetailed(wav, { language: 'es' });
    assert.deepStrictEqual([lastL(), r.ok, 'language' in r], ['es', true, false], 'forced es, whisper says fr: unknown, never the requested es');
    fs.writeFileSync(report, '-');
    r = await t.transcribeWavDetailed(wav, { language: 'es' });
    assert.deepStrictEqual([lastL(), r.ok, 'language' in r], ['es', true, false], 'forced es, whisper says nothing: unknown');

    // Auto: the language whisper detected is what it decoded in.
    fs.writeFileSync(report, 'DE');
    r = await t.transcribeWavDetailed(wav, { language: 'auto' });
    assert.deepStrictEqual([lastL(), r.language], ['auto', 'de'], 'auto: whisper detected German and the result says de');
    fs.writeFileSync(report, 'auto');
    r = await t.transcribeWavDetailed(wav, { language: 'auto' });
    assert.deepStrictEqual([lastL(), 'language' in r], ['auto', false], 'auto with "auto" reported: unknown, "auto" is no language');
    fs.writeFileSync(report, '-');
    r = await t.transcribeWavDetailed(wav, { language: 'auto' });
    assert.deepStrictEqual([lastL(), 'language' in r], ['auto', false], 'auto with no report: unknown');
    fs.unlinkSync(report);
    fs.unlinkSync(multi);

    r = await t.transcribeWavDetailed(wav, { language: 'ja' });
    assert.strictEqual(t.engineFor('ja'), 'whisper', 'Parakeet has no Japanese');
    assert.deepStrictEqual([lastL(), r.language], ['en', 'en'], 'Japanese with no multilingual model: decoded in English, says en');

    fs.writeFileSync(parakeetWorks, '');
    const runs = fs.readFileSync(log, 'utf8').split('\n').length;
    r = await t.transcribeWavDetailed(wav, { language: 'ES' });
    assert.deepStrictEqual([r.engine, r.text, 'language' in r], ['parakeet', 'Hola.', false], 'a Parakeet success claims no language: it was given none and does not say which it decoded in');
    assert.strictEqual(fs.readFileSync(log, 'utf8').split('\n').length, runs, 'and whisper never ran');

    const empty = path.join(dir, 'empty.wav');
    fs.writeFileSync(empty, Buffer.alloc(44));
    r = await t.transcribeWavDetailed(empty, { language: 'es' });
    assert.deepStrictEqual([r.ok, r.empty, 'language' in r], [true, true, false], 'silence decodes nothing and claims no language');

    console.log('transcribe-language-report: forced and auto decodes say the language whisper reports, Parakeet and silence say none');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
    console.warn = warn;
    fs.rmSync(dir, { recursive: true, force: true });
});
