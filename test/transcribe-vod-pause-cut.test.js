'use strict';
// VOD_ASR_CUT=silence (server/ai/transcribe.js _parakeetAtPauses): audio over 45 s goes to Parakeet in pieces cut where
// the speaker pauses (speech-pieces.js, 20 to 30 s) instead of every 30 s. A stand-in parakeet-cli says one word 0.2 s
// into whatever piece it is given and one 0.3 s before its end, each named after the piece file.
//   1. sound with a pause at 24-25 s and 50-51 s: each cut lies inside a pause, and every word is kept;
//   2. sound with no pause: cuts every 30 s with 0.5 s overlap, and the word both pieces heard there is kept once;
//   3. two windows at once, a piece that fails, a gate that closes, and unset (the 30 s ffmpeg cut, as before).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pk-pauses-'));
const bin = path.join(dir, 'parakeet-cli');
const calls = path.join(dir, 'calls.log');
const failFlag = path.join(dir, 'fail');
// The last argument is the WAV (-f <wav>); its length in centiseconds is (bytes - 44) / 320.
fs.writeFileSync(bin, `#!/bin/sh
for a; do f="$a"; done
[ -e ${failFlag} ] && exit 3
n=$(basename "$f" .wav)
d=$(( ($(wc -c < "$f") - 44) / 320 ))
echo "$n $d" >> ${calls}
echo '  [ 0] id=    1 frame=  0 dur_idx= 1 dur_val= 1 p=0.9 plog=-1 t0= 20 t1= 40 word_start=true "\u2581Start'$n'."' 1>&2
echo '  [ 1] id=    2 frame=  0 dur_idx= 1 dur_val= 1 p=0.9 plog=-1 t0= '$((d - 30))' t1= '$((d - 10))' word_start=true "\u2581End'$n'."' 1>&2
`);
fs.chmodSync(bin, 0o755);
const model = path.join(dir, 'model.bin');
fs.writeFileSync(model, 'x');
process.env.PARAKEET_BIN = bin;
process.env.PARAKEET_MODEL = model;
delete process.env.VOD_ASR_CUT;
const t = require('../server/ai/transcribe');

let ffmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }
const wavOf = (name, expr) => {
    const f = path.join(dir, name);
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', `aevalsrc=${expr}:s=16000:d=70`, '-ac', '1', '-c:a', 'pcm_s16le', f]);
    return f;
};
const runs = () => { try { return fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
const starts = (r) => r.segments.map((s) => [s.start, s.text]);

(async () => {
    assert.strictEqual(t.engineFor('en'), 'parakeet');
    if (!ffmpeg) { console.log('transcribe-vod-pause-cut: ffmpeg not installed here, not exercised'); return; }
    const paused = wavOf('paused.wav', "'0.5*sin(2*PI*440*t)*not(between(t\\,24\\,25))*not(between(t\\,50\\,51))'");
    const steady = wavOf('steady.wav', "'0.5*sin(2*PI*440*t)'");

    process.env.VOD_ASR_CUT = 'silence';
    // 1. Cut inside the pauses; no overlap at a pause, so both words of every piece stay.
    const a = await t.transcribeWavDetailed(paused, { offsetSec: 100, timeoutMs: 60000 });
    assert.ok(a.ok, a.error);
    const cuts = a.segments.filter((s) => s.text.startsWith('Start')).map((s) => Math.round((s.start - 100 - 0.2) * 100) / 100);
    assert.strictEqual(cuts.length, 3, `three pieces: ${JSON.stringify(starts(a))}`);
    assert.strictEqual(cuts[0], 0);
    assert.ok(cuts[1] > 24 && cuts[1] < 25, `the first cut is in the pause at 24-25 s, not at ${cuts[1]}`);
    assert.ok(cuts[2] > 50 && cuts[2] < 51, `the second cut is in the pause at 50-51 s, not at ${cuts[2]}`);
    assert.strictEqual(a.segments.length, 6, 'every word of every piece is kept');
    assert.strictEqual(runs().length, 3, 'three pieces, three runs');

    // 2. No pause: 30 s pieces that overlap by 0.5 s. Each piece's last word lies in the overlap, where the next one's
    // first word was heard at the same time: one of the two stays (the later piece's), never both.
    fs.rmSync(calls, { force: true });
    const b = await t.transcribeWavDetailed(steady, { offsetSec: 100, timeoutMs: 60000 });
    assert.ok(b.ok, b.error);
    assert.deepStrictEqual(starts(b), [[100.2, 'Startp0000.'], [129.7, 'Startp0001.'], [159.2, 'Startp0002.'], [169.7, 'Endp0002.']]);
    assert.deepStrictEqual(runs(), ['p0000 3000', 'p0001 3000', 'p0002 1100'], 'pieces of 30, 30 and 11 s');
    assert.strictEqual(b.text, 'Startp0000. Startp0001. Startp0002. Endp0002.');

    // 3a. Two windows at once: each keeps its own cutter and joiner.
    const [c1, c2] = await Promise.all([
        t.transcribeWavDetailed(steady, { offsetSec: 0, timeoutMs: 60000 }),
        t.transcribeWavDetailed(paused, { offsetSec: 1000, timeoutMs: 60000 }),
    ]);
    assert.deepStrictEqual(starts(c1), starts(b).map(([s, x]) => [Math.round((s - 100) * 100) / 100, x]));
    assert.deepStrictEqual(starts(c2), starts(a).map(([s, x]) => [Math.round((s + 900) * 100) / 100, x]));

    // 3b. A piece that fails fails the window (whisper is not installed here, so the failure is the answer): no
    // transcript with a hole in it.
    const w = t.describe();
    if (!(w.bin && w.modelExists)) {
        fs.writeFileSync(failFlag, '');
        const d = await t.transcribeWavDetailed(steady, { offsetSec: 0, timeoutMs: 60000 });
        assert.deepStrictEqual([d.ok, d.segments.length], [false, 0], 'a failed piece is a failure, not silence');
        fs.rmSync(failFlag);
    }

    // 3c. A gate that closes after the first piece: nothing more is decoded and the window says revoked.
    fs.rmSync(calls, { force: true });
    let asked = 0;
    const e = await t.transcribeWavDetailed(steady, { offsetSec: 0, timeoutMs: 60000, gate: async () => ++asked <= 2 });
    assert.deepStrictEqual([e.ok, e.revoked], [false, true]);
    assert.strictEqual(runs().length, 1, 'one piece decoded before the gate closed');

    // 3d. A timeout already spent decodes nothing.
    fs.rmSync(calls, { force: true });
    const realNow = Date.now;
    let calls0 = 0;
    Date.now = () => realNow() + (++calls0 > 1 ? 120000 : 0);
    let f;
    try { f = await t.transcribeWavDetailed(steady, { offsetSec: 0, timeoutMs: 60000 }); } finally { Date.now = realNow; }
    assert.deepStrictEqual([f.ok, f.error, runs().length], [false, 'timeout', 0]);

    // 3e. Unset: the 30 s ffmpeg cut, as before (no overlap, nothing joined).
    delete process.env.VOD_ASR_CUT;
    fs.rmSync(calls, { force: true });
    const g = await t.transcribeWavDetailed(steady, { offsetSec: 100, timeoutMs: 60000 });
    assert.ok(g.ok, g.error);
    // (ffmpeg's -c copy cuts land within a few hundredths of 30 s.)
    assert.deepStrictEqual(g.segments.filter((s) => s.text.startsWith('Start')).map((s) => s.start), [100.2, 130.2, 160.2]);
    assert.strictEqual(g.segments.length, 6, 'unset, both pieces keep the words around each cut');

    assert.ok(!fs.readdirSync(os.tmpdir()).some((n) => n.startsWith('openvibe-pk-') && fs.readdirSync(path.join(os.tmpdir(), n)).some((x) => /^p\d{4}\.wav$/.test(x))), 'pieces are cleaned up');
    console.log('transcribe-vod-pause-cut: ok');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
