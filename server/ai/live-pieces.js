'use strict';
/**
 * Live speech in pieces cut at a pause (plan-captions-1223 §2, §3, §5), behind LIVE_ASR_CUT=silence; off, each spooled
 * 10 s segment is decoded as it is, as before. On, the timeline job hands each segment here in order: the stream's
 * cutter (speech-pieces.js) makes pieces of 6 to 11.5 s (the most the shared node takes) that end at a pause, a
 * silent piece is answered with no decoder, the rest go to transcribe.js (the shared node first, its 7-day answer
 * cache in asr-run.js), and the words where two pieces overlap are kept once. Per stream it counts pieces, and of them
 * those sent, answered from a cache, silent and failed, and the delay from a word's sound ending to its words being
 * ready (p50, p95 of the last 500 words).
 *
 * Each piece's words come through openvibe-sdk/timed-pieces createPieceWords: kept 7 days by the sound's sha256, the
 * Parakeet weights and the language, so the same sound is decoded once, also when two streams carry it at once (one
 * run, the other waits for it), and whichever host decoded it, the node or this one. A decode that failed is never
 * kept: the next piece with that sound is decoded again. A decode with no answer in RUN_MS is a failed piece, and its
 * late answer is dropped. Lines with no timed words (whisper took the piece after Parakeet failed) are the piece's
 * lines, as before, and are not kept; nor is an answer with no words at all for a voiced piece.
 *
 *   live().take(streamId, seg, { language }) → { ok, segments }   segments: [{ start, end, text }] in stream seconds
 *   live().finish(streamId, { language })   → { ok, segments }   the stream ended: the rest of its sound (the same
 *                                                                  lines again until drop, so a failed write can retry)
 *   live().drop(streamId) / dropAll()                              forget it (written, or hearing turned off)
 *   live().stats(streamId) → { p50Ms, p95Ms, pieces, sent, cached, silent, failed }
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPieceWords } = require('openvibe-sdk/timed-pieces');
const { createCutter, createJoiner, voiced, wavPcm } = require('./speech-pieces');
const { wavBuffer } = require('./caption-sessions');

const DELAYS = 500;
// A piece's decode answers within transcribe.js's own 180 s, or it is a failed piece (its words lost, the next one asked).
const RUN_MS = 200000;
// The lines of a stream's last segments, by index, for a segment the job hands over again (its write failed): more than
// the spool keeps (stream-audio.js MAX_SPOOL_FILES, 40 by default).
const TAKEN = 64;
// The longest piece the shared node takes (asr-run.js MAX_WAV, 360 KB with the 44-byte header): 11.5 s of 16 kHz mono.
// A 14 s piece (448 KB) was refused before it was sent, so with LIVE_ASR_LOCAL_FALLBACK=off its words were lost and
// otherwise it was decoded on this host. Whole 20 ms frames, so the cutter's last frame never crosses the limit.
const MAX_PIECE_SEC = Math.min(14, Math.floor((require('./asr-run').MAX_WAV - 44) / 640) * 640 / 32000);

function enabled(env = process.env) { return /^silence$/i.test(String(env.LIVE_ASR_CUT || '').trim()); }

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);

function createLivePieces({ transcribe = () => require('./transcribe'), now = Date.now, tmpDir = os.tmpdir(), runMs = RUN_MS, cache = null } = {}) {
    const streams = new Map();
    let seq = 0;
    const of = (id) => {
        if (!streams.has(id)) streams.set(id, { id, cutter: createCutter({ maxSec: MAX_PIECE_SEC }), joiner: createJoiner(), delays: [], pieces: 0, sent: 0, cached: 0, silent: 0, failed: 0, taken: new Map(), lastIndex: -1 });
        return streams.get(id);
    };

    // The decoder behind the words cache: the piece's WAV to a file, transcribe.js on the live lane, its timed words on
    // the piece's own clock in ms. Anything but timed words throws, so a failure is never kept as "no words".
    async function decodeBytes(given, { language }) {
        given.seen.ran = true;
        const file = path.join(tmpDir, `ov-piece-${process.pid}-${++seq}.wav`);
        let tx;
        try {
            fs.writeFileSync(file, given.bytes);
            // streamKey: the stream's decodes take one turn at a time, shared with its Studio captions, beside other
            // streams' (transcribe.js); unnamed, every stream's pieces would queue behind one key.
            tx = await transcribe().transcribeWavDetailed(file, { offsetSec: 0, timeoutMs: 180000, live: true, streamKey: given.streamKey, language, words: true });
        } finally { try { fs.unlinkSync(file); } catch { /* */ } }
        if (!tx || !tx.ok) throw new Error((tx && tx.error) || 'no answer');
        // Lines with no timed words: whisper took the piece after Parakeet failed (transcribe.js _decode, "a failure must
        // not leave a hole"). They are this piece's words all the same and are used as lines, as before; thrown, so
        // they are never kept under the Parakeet weights' key and the next piece with this sound asks Parakeet again.
        if (!Array.isArray(tx.words)) throw Object.assign(new Error('the decoder gave lines, not timed words'), { lines: Array.isArray(tx.segments) ? tx.segments : [], cached: !!tx.cached });
        const ms = (sec) => Math.max(0, Math.round(Number(sec) * 1000));
        const words = tx.words.filter((w) => Number.isFinite(w.t0) && Number.isFinite(w.t1)).map((w) => ({ t0: ms(w.t0), t1: Math.max(ms(w.t0), ms(w.t1)), text: String(w.text) }));
        // No timed words for a voiced piece (silent ones never get here): Parakeet ran clean and heard nothing. Never
        // kept, or every later piece with this sound would be answered "no words" with no decode; its lines (none, as a
        // rule) are this piece's, as for whisper's, and the next piece with this sound asks again.
        if (!words.length) throw Object.assign(new Error('the decoder heard no words in a voiced piece'), { lines: Array.isArray(tx.segments) ? tx.segments : [], cached: !!tx.cached });
        given.seen.cached = !!tx.cached;
        return words;
    }
    const pieceWords = createPieceWords({ run: decodeBytes, cache, runMs, log: console });
    const model = () => { const t = transcribe(); return typeof t.parakeetModel === 'function' ? t.parakeetModel() : require('./transcribe').parakeetModel(); };

    async function decode(st, piece, language) {
        st.pieces++;
        if (!voiced(piece.pcm)) { st.silent++; st.joiner.take([], piece); return []; }
        // seen: whether this call ran the decoder itself (else another call's run or the cache answered it) and whether
        // the node answered from its own cache (asr-run.js).
        const seen = { ran: false, cached: false };
        let rel;
        try {
            rel = await pieceWords.of({ t0: 0, bytes: wavBuffer(piece.pcm), streamKey: st.id, seen }, { model: model(), language, options: { words: true } });
        } catch (e) {
            if (e && Array.isArray(e.lines)) return keep(st, piece, e.lines.map((x) => ({ t0: piece.at(x.start), t1: piece.at(x.end), text: x.text, ends: x.end })), !seen.ran || e.cached, false);
            // A failed piece keeps nothing, and the next piece keeps all of its own words (nobody else heard them).
            st.failed++; st.joiner.miss(); return [];
        }
        // Decoded on the piece's own clock, then each time is put on the stream's (piece.at) word by word.
        return keep(st, piece, rel.map((w) => ({ t0: piece.at(w.t0 / 1000), t1: piece.at(w.t1 / 1000), text: w.text, ends: w.t1 / 1000 })), !seen.ran || seen.cached, true);
    }

    // A piece's words (or lines) on the stream's clock: joined, timed from sound to text, and given back as lines.
    function keep(st, piece, words, cached, byWord) {
        if (cached) st.cached++; else st.sent++;
        const kept = st.joiner.take(words, piece);
        // A segment with no wall time (sound drained after its capture stopped) measures nothing.
        const at = now();
        for (const w of kept) { const said = piece.wallAt(w.ends); if (said != null) st.delays.push(at - said); }
        if (st.delays.length > DELAYS) st.delays.splice(0, st.delays.length - DELAYS);
        return byWord ? transcribe().phrasesOfWords(kept) : kept.map((w) => ({ start: w.t0, end: w.t1, text: w.text }));
    }

    async function run(st, pieces, language) {
        const segments = [];
        for (const p of pieces) segments.push(...await decode(st, p, language));
        return { ok: true, segments };
    }

    async function take(streamId, seg, { language = 'en' } = {}) {
        const st = of(streamId);
        // A segment taken already: the job keeps one whose lines it could not write and hands it over again next tick,
        // after the later ones of that tick. Its sound is in the cutter; pushed again it would read as a gap, decode
        // held sound twice and lose the lines of the pieces it had finished. Those lines are given back instead.
        const index = Number.isInteger(seg.index) ? seg.index : null;
        if (index != null && st.taken.size && index <= st.lastIndex) return { ok: true, segments: st.taken.get(index) || [], again: true };
        let pcm;
        try { pcm = wavPcm(fs.readFileSync(seg.path)); } catch (e) { return { ok: false, error: e.code || e.message, segments: [] }; }
        const out = await run(st, st.cutter.push(pcm, { index: seg.index, offsetSec: seg.offsetSec, endedAtMs: seg.endedAtMs }), language);
        if (index != null) {
            st.taken.set(index, out.segments);
            st.lastIndex = index;
            if (st.taken.size > TAKEN) st.taken.delete(st.taken.keys().next().value);
        }
        return out;
    }

    async function finish(streamId, { language = 'en' } = {}) {
        const st = streams.get(streamId);
        if (!st) return { ok: true, segments: [] };
        // Decoded once and kept until the job has written its lines and drops the stream: a write that failed is tried
        // again next tick with the same lines, as a segment file left on disk is.
        if (!st.final) st.final = await run(st, st.cutter.flush(), language);
        return st.final;
    }

    function stats(streamId) {
        const st = streams.get(streamId);
        if (!st) return null;
        const sorted = [...st.delays].sort((a, b) => a - b);
        return { p50Ms: pct(sorted, 0.5), p95Ms: pct(sorted, 0.95), pieces: st.pieces, sent: st.sent, cached: st.cached, silent: st.silent, failed: st.failed };
    }

    // ids(): the streams it holds now, for the admin page that shows each one's stats (GET /api/admin/ai/live-pieces).
    return { take, finish, stats, ids: () => [...streams.keys()], has: (id) => streams.has(id), drop: (id) => streams.delete(id), dropAll: () => streams.clear() };
}

let shared = null;
function live() { if (!shared) shared = createLivePieces(); return shared; }

module.exports = { enabled, createLivePieces, live, MAX_PIECE_SEC, RUN_MS };
