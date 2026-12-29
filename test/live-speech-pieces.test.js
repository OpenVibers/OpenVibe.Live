'use strict';
// Live speech in pieces cut at a pause (server/ai/speech-pieces.js, live-pieces.js; plan-captions-1223 §2–5): an hour
// of made-up talk goes through the real cutter, joiner and live-pieces as 10 s spooled segments, some of them missing
// their last 0.3 s (dropped packets). Each word is a burst whose loudness says which word it is, and a fake decoder
// hears only the piece it is given. Every word comes back exactly once, at its true stream time after an hour; pieces
// are 6 to 11.5 s (the most the shared node takes); silent pieces never reach the decoder; a failed piece costs only its own words; the delay from speech
// to words is measured per stream.
//   node test/live-speech-pieces.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCutter, createJoiner, voiced, wavPcm, RATE } = require('../server/ai/speech-pieces');
const { createLivePieces, enabled, MAX_PIECE_SEC } = require('../server/ai/live-pieces');
const { MAX_WAV } = require('../server/ai/asr-run');
const { phrasesOfWords } = require('../server/ai/transcribe');
const { wavBuffer } = require('../server/ai/caption-sessions');

let seed = 7;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const amp = (id) => 2000 + (id % 1000) * 25;               // word id in the loudness: 2000 … 26975
const idOf = (a) => Math.round((a - 2000) / 25);

/** An hour of talk: runs of words 0.12 s apart (no pause for up to 25 s), sentences apart by 0.6–2 s, one long quiet. */
function script(seconds) {
    const words = [];
    let t = 1, id = 0;
    while (t < seconds - 30) {
        if (t > 1800 && t < 1860) { t = 1860; continue; }   // a minute of silence mid-stream
        const run = rand() < 0.3 ? 25 : 2 + rand() * 8;
        const end = t + run;
        while (t < end) {
            const len = 0.15 + rand() * 0.25;
            words.push({ id: id++, t0: t, t1: t + len });
            t += len + 0.12;
        }
        words[words.length - 1].last = true;
        t += 0.6 + rand() * 1.4;
    }
    return words;
}

/** Segment k of the truth: stream time [10k, 10k + 10), less the last 0.3 s when that dropped. */
function segment(words, k, short) {
    const n = short ? Math.round(9.7 * RATE) : 10 * RATE;
    const pcm = Buffer.alloc(n * 2);
    const from = k * 10;
    for (const w of words) {
        if (w.t1 < from || w.t0 >= from + 10) continue;
        const a = Math.max(0, Math.round((w.t0 - from) * RATE)), b = Math.min(n, Math.round((w.t1 - from) * RATE));
        for (let i = a; i < b; i++) pcm.writeInt16LE(i % 2 ? amp(w.id) : -amp(w.id), i * 2);
    }
    return pcm;
}

/** The decoder: bursts in the piece it is given, as timed words; a word that ends a sentence carries a full stop. */
function fakeTranscribe({ failAt = -1, lasts }) {
    const seen = [];
    return {
        seen,
        phrasesOfWords,
        async transcribeWavDetailed(file, opts) {
            const pcm = wavPcm(fs.readFileSync(file));
            seen.push({ sec: pcm.length / 2 / RATE, bytes: fs.statSync(file).size, offsetSec: opts.offsetSec, words: opts.words, live: opts.live, streamKey: opts.streamKey });
            if (seen.length - 1 === failAt) return { ok: false, error: 'the node did not answer' };
            const words = [];
            let cur = null;
            for (let i = 0; i < pcm.length / 2; i++) {
                const a = Math.abs(pcm.readInt16LE(i * 2));
                if (a > 1000 && cur && a === cur.a) { cur.end = i + 1; continue; }
                if (cur) { words.push(cur); cur = null; }
                if (a > 1000) cur = { a, start: i, end: i + 1 };
            }
            if (cur) words.push(cur);
            return {
                ok: true, cached: false,
                words: words.map((w) => {
                    const id = idOf(w.a);
                    return { t0: opts.offsetSec + w.start / RATE, t1: opts.offsetSec + w.end / RATE, text: `w${id}${lasts.has(id) ? '.' : ''}` };
                }),
            };
        },
    };
}

(async () => {
    assert.strictEqual(enabled({}), false, 'off unless LIVE_ASR_CUT=silence');
    assert.strictEqual(enabled({ LIVE_ASR_CUT: 'silence' }), true);

    // ── An hour: no word lost or doubled at a cut, and the clock still true at the end ──────────────────────────────
    const HOUR = 3600;
    const words = script(HOUR);
    const lasts = new Set(words.filter((w) => w.last).map((w) => w.id % 1000));
    const tx = fakeTranscribe({ lasts });
    const T0 = Date.parse('2026-12-23T01:00:00Z');
    let clock = T0;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pieces-'));
    const lp = createLivePieces({ transcribe: () => tx, now: () => clock, tmpDir: tmp });
    const got = [];
    let shorts = 0;
    for (let k = 0; k < HOUR / 10; k++) {
        // A dropped tail only where the truth is quiet there, so no word is half missing from the sound itself.
        const short = k % 2 === 1 && !words.some((w) => w.t1 > k * 10 + 9.6 && w.t0 < k * 10 + 10.1);
        if (short) shorts++;
        const file = path.join(tmp, `seg-${String(k).padStart(6, '0')}.wav`);
        fs.writeFileSync(file, wavBuffer(segment(words, k, short)));
        clock = T0 + (k * 10 + 10) * 1000 + 1500;      // the segment is spooled at its end, decoded 1.5 s later
        const r = await lp.take(42, { path: file, index: k, offsetSec: k * 10, endedAtMs: T0 + (k * 10 + 10) * 1000 });
        assert.strictEqual(r.ok, true);
        got.push(...r.segments);
        fs.unlinkSync(file);
    }
    const stats = lp.stats(42);
    const decodedLive = tx.seen.length;
    const last = await lp.finish(42);
    got.push(...last.segments);
    const decodedAll = tx.seen.length;
    assert.deepStrictEqual(await lp.finish(42), last, 'the end again (its write failed): the same lines');
    assert.strictEqual(tx.seen.length, decodedAll, 'nothing decoded twice');
    // Each piece names its stream: its decodes take that stream's turn (transcribe.js), beside other streams', not one
    // shared unkeyed turn for every stream's pieces.
    assert.ok(tx.seen.every((x) => x.live === true && x.streamKey === 42), 'every piece decodes on the live lane as stream 42');
    lp.drop(42);
    assert.ok(shorts >= 10, `segments with a dropped tail: ${shorts}`);

    const heard = got.flatMap((s) => s.text.split(' ').map((w) => Number(w.replace(/\D/g, ''))));
    const want = words.map((w) => w.id % 1000);
    assert.strictEqual(heard.length, want.length, `words: ${heard.length} heard, ${want.length} said`);
    assert.deepStrictEqual(heard, want, 'every word once, in order');
    // Each line starts where its first word was said, at minute 59 as at minute 1 (a running sample count would be
    // seconds behind by now: every dropped tail moves it 0.3 s).
    let w = 0, worst = 0;
    for (const s of got) {
        worst = Math.max(worst, Math.abs(s.start - words[w].t0));
        w += s.text.split(' ').length;
    }
    assert.ok(worst <= 0.03, `the worst line start is ${worst.toFixed(3)} s off`);
    assert.ok(got[got.length - 1].start > HOUR - 60, 'the last line is in the last minute');

    // Pieces: 6 to 11.5 s, all by word, each within what the shared node takes (asr-run.js MAX_WAV); the silent minute
    // and quiet stretches never reached the decoder.
    assert.strictEqual(MAX_PIECE_SEC, 11.5);
    assert.ok(tx.seen.every((p) => p.words === true));
    assert.ok(tx.seen.every((p) => p.bytes <= MAX_WAV), 'every piece fits the node');
    const outside = tx.seen.slice(0, decodedLive).filter((p) => p.sec < 6 - 0.02 || p.sec > MAX_PIECE_SEC + 0.02);
    assert.deepStrictEqual(outside, [], 'every piece before the stream ended is 6 to 11.5 s');
    assert.ok(tx.seen.some((p) => p.sec > MAX_PIECE_SEC - 0.1), 'a long run without a pause is cut at 11.5 s');
    // A third of the script's runs go 25 s with no pause, so at 11.5 s (14 s did not fit the node) a little under half
    // of the pieces end at one: 175 of 366.
    const atPause = tx.seen.filter((p) => p.sec < MAX_PIECE_SEC - 0.1).length;
    assert.ok(atPause > tx.seen.length * 0.4, `many pieces end at a pause: ${atPause} of ${tx.seen.length}`);
    assert.ok(stats.silent >= 4, `silent pieces: ${stats.silent}`);
    assert.strictEqual(stats.sent, decodedLive, 'every decoded piece counted');
    assert.strictEqual(stats.failed, 0);
    // Speech to words: a word waits for its piece to end and the 1.5 s decode.
    assert.ok(stats.p50Ms >= 1500 && stats.p50Ms < 16000 && stats.p95Ms >= stats.p50Ms && stats.p95Ms <= 25000, JSON.stringify(stats));
    assert.strictEqual(lp.stats(42), null, 'a finished stream is forgotten');

    // ── A failed piece: its own words are gone, the next piece keeps every word it heard ───────────────────────────
    const talk = []; let t = 0.5;
    for (let id = 0; t < 39; id++) { talk.push({ id, t0: t, t1: t + 0.3 }); t += 0.42; }   // 40 s, no pause at all
    const tx2 = fakeTranscribe({ failAt: 1, lasts: new Set() });
    const lp2 = createLivePieces({ transcribe: () => tx2, tmpDir: tmp });
    const out2 = [];
    for (let k = 0; k < 4; k++) {
        const file = path.join(tmp, `f-${k}.wav`);
        fs.writeFileSync(file, wavBuffer(segment(talk, k, false)));
        out2.push(...(await lp2.take(7, { path: file, index: k, offsetSec: k * 10 })).segments);
    }
    out2.push(...(await lp2.finish(7)).segments);
    lp2.drop(7);
    const ids2 = out2.flatMap((s) => s.text.split(' ').map((x) => Number(x.replace(/\D/g, ''))));
    const lost = talk.map((x) => x.id).filter((id) => !ids2.includes(id));
    assert.strictEqual(new Set(ids2).size, ids2.length, 'nothing doubled');
    assert.deepStrictEqual(ids2, [...ids2].sort((a, b) => a - b));
    const second = talk.filter((x) => x.t0 >= MAX_PIECE_SEC - 0.5 && x.t1 <= 2 * MAX_PIECE_SEC - 0.5);  // the failed piece: 11 … 22.5 s
    assert.ok(lost.length > 0 && lost.every((id) => second.some((x) => x.id === id)), `lost only the failed piece's words: ${lost}`);
    assert.ok(ids2.includes(second[second.length - 1].id + 1), 'the next piece kept the first word after the failed one');
    assert.strictEqual(lp2.stats(7), null);
    // No wall time on those segments (drained after the capture stopped): no delay is made up.
    const tx3 = fakeTranscribe({ lasts: new Set() });
    const lp3 = createLivePieces({ transcribe: () => tx3, tmpDir: tmp, now: () => T0 });
    const f3 = path.join(tmp, 'n.wav');
    fs.writeFileSync(f3, wavBuffer(segment(talk, 1, false)));
    await lp3.take(8, { path: f3, index: 0, offsetSec: 0 });
    await lp3.take(8, { path: f3, index: 1, offsetSec: 10 });
    assert.deepStrictEqual([lp3.stats(8).sent, lp3.stats(8).p50Ms], [1, null]);

    // ── A long word across a hard cut is kept once; a gap in the segments is never glued over ─────────────────────
    const j = createJoiner();
    const a = j.take([{ t0: 12, t1: 12.8, text: 'a' }, { t0: 13.1, t1: 14, text: 'hello' }], { endSec: 14, atPause: false, overlapSec: 0 });
    const b = j.take([{ t0: 13.5, t1: 14.1, text: 'hello' }, { t0: 14.2, t1: 14.5, text: 'there' }], { endSec: 20, atPause: true, overlapSec: 0.5 });
    assert.deepStrictEqual([...a, ...b].map((x) => x.text), ['a', 'hello', 'there']);
    // A word said twice inside the overlap ("no, no", 0.23 s apart) is two words: the earlier piece keeps the first,
    // the later piece's own copy of it goes, and its second stays. Both pieces heard both.
    const twice = createJoiner();
    const nos = [{ t0: 11.04, t1: 11.15, text: 'no' }, { t0: 11.27, t1: 11.38, text: 'no' }];
    const n1 = twice.take([{ t0: 10.2, t1: 10.8, text: 'oh' }, ...nos], { endSec: 11.5, atPause: false, overlapSec: 0 });
    const n2 = twice.take([{ t0: 11.05, t1: 11.16, text: 'No,' }, nos[1], { t0: 11.6, t1: 11.9, text: 'way' }], { endSec: 18, atPause: true, overlapSec: 0.5 });
    assert.deepStrictEqual([...n1, ...n2].map((x) => [x.text, x.t0]), [['oh', 10.2], ['no', 11.04], ['no', 11.27], ['way', 11.6]], 'a repeated word is kept twice');
    // The later piece missed the first "no" (cut at its start) and heard only the second: that one is the earlier
    // piece's second "no" (the same time), not its first (the same text 0.23 s before), and stays.
    const missed = createJoiner();
    const m1 = missed.take([{ t0: 10.2, t1: 10.8, text: 'oh' }, ...nos], { endSec: 11.5, atPause: false, overlapSec: 0 });
    const m2 = missed.take([nos[1], { t0: 11.6, t1: 11.9, text: 'way' }], { endSec: 18, atPause: true, overlapSec: 0.5 });
    assert.deepStrictEqual([...m1, ...m2].map((x) => [x.text, x.t0]), [['oh', 10.2], ['no', 11.04], ['no', 11.27], ['way', 11.6]], 'the second "no" stays when only the later piece heard it alone');
    // A word the earlier piece heard past the middle (not kept) and the later piece timed just before it is kept once.
    const early = createJoiner();
    const e1 = early.take([{ t0: 11.2, t1: 11.4, text: 'yes' }], { endSec: 11.5, atPause: false, overlapSec: 0 });
    const e2 = early.take([{ t0: 11.1, t1: 11.35, text: 'yes' }], { endSec: 18, atPause: true, overlapSec: 0.5 });
    assert.deepStrictEqual([...e1, ...e2].map((x) => x.text), ['yes'], 'a word across the middle is never lost');
    // The same word timed across the middle by the two pieces is still kept once.
    const across = createJoiner();
    const h1 = across.take([{ t0: 11.1, t1: 11.35, text: 'hello' }], { endSec: 11.5, atPause: false, overlapSec: 0 });
    const h2 = across.take([{ t0: 11.15, t1: 11.4, text: 'hello' }, { t0: 11.6, t1: 11.9, text: 'there' }], { endSec: 18, atPause: true, overlapSec: 0.5 });
    assert.deepStrictEqual([...h1, ...h2].map((x) => x.text), ['hello', 'there']);
    const c = createCutter();
    const loud = Buffer.alloc(8 * RATE * 2);
    for (let i = 0; i < loud.length / 2; i++) loud.writeInt16LE(i % 2 ? 5000 : -5000, i * 2);
    assert.deepStrictEqual(c.push(loud, { index: 0, offsetSec: 0 }), []);
    const afterGap = c.push(loud, { index: 2, offsetSec: 20 });
    assert.deepStrictEqual(afterGap.map((p) => [p.offsetSec, p.endSec]), [[0, 8]], 'the sound before a missing segment ends there');
    assert.deepStrictEqual(c.flush().map((p) => [p.offsetSec, p.endSec]), [[20, 28]]);
    const restart = createCutter();
    restart.push(loud, { index: 5, offsetSec: 50 });
    assert.deepStrictEqual(restart.push(loud, { index: 6, offsetSec: 90 }).map((p) => [p.offsetSec, p.endSec]), [[50, 58]], 'a capture restart numbers on but jumps in time');
    assert.strictEqual(voiced(Buffer.alloc(RATE * 2)), false);
    assert.strictEqual(voiced(loud), true);

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('live-speech-pieces: ok');
})().catch((e) => { console.error(e); process.exit(1); });
