'use strict';
/**
 * Live speech in pieces cut at a pause (plan-captions-1223 §2, §3, §5), behind LIVE_ASR_CUT=silence; off, each spooled
 * 10 s segment is decoded as it is, as before. On, the timeline job hands each segment here in order: the stream's
 * cutter (speech-pieces.js) makes pieces of 6 to 11.5 s (the most the shared node takes) that end at a pause, a
 * silent piece is answered with no decoder, the rest go to transcribe.js (the shared node first, its 7-day answer
 * cache in asr-run.js), and the words where two pieces overlap are kept once. Per stream it counts pieces sent, answered from the cache, silent and failed, and the
 * delay from a word's sound ending to its words being ready (p50, p95 of the last 500 words).
 *
 *   live().take(streamId, seg, { language }) → { ok, segments }   segments: [{ start, end, text }] in stream seconds
 *   live().finish(streamId, { language })   → { ok, segments }   the stream ended: the rest of its sound (the same
 *                                                                  lines again until drop, so a failed write can retry)
 *   live().drop(streamId) / dropAll()                              forget it (written, or hearing turned off)
 *   live().stats(streamId) → { p50Ms, p95Ms, sent, cached, silent, failed }
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCutter, createJoiner, voiced, wavPcm } = require('./speech-pieces');
const { wavBuffer } = require('./caption-sessions');

const DELAYS = 500;
// The lines of a stream's last segments, by index, for a segment the job hands over again (its write failed): more than
// the spool keeps (stream-audio.js MAX_SPOOL_FILES, 40 by default).
const TAKEN = 64;
// The longest piece the shared node takes (asr-run.js MAX_WAV, 360 KB with the 44-byte header): 11.5 s of 16 kHz mono.
// A 14 s piece (448 KB) was refused before it was sent, so with LIVE_ASR_LOCAL_FALLBACK=off its words were lost and
// otherwise it was decoded on this host. Whole 20 ms frames, so the cutter's last frame never crosses the limit.
const MAX_PIECE_SEC = Math.min(14, Math.floor((require('./asr-run').MAX_WAV - 44) / 640) * 640 / 32000);

function enabled(env = process.env) { return /^silence$/i.test(String(env.LIVE_ASR_CUT || '').trim()); }

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);

function createLivePieces({ transcribe = () => require('./transcribe'), now = Date.now, tmpDir = os.tmpdir() } = {}) {
    const streams = new Map();
    let seq = 0;
    const of = (id) => {
        if (!streams.has(id)) streams.set(id, { id, cutter: createCutter({ maxSec: MAX_PIECE_SEC }), joiner: createJoiner(), delays: [], sent: 0, cached: 0, silent: 0, failed: 0, taken: new Map(), lastIndex: -1 });
        return streams.get(id);
    };

    async function decode(st, piece, language) {
        if (!voiced(piece.pcm)) { st.silent++; st.joiner.take([], piece); return []; }
        const file = path.join(tmpDir, `ov-piece-${process.pid}-${++seq}.wav`);
        let tx;
        try {
            fs.writeFileSync(file, wavBuffer(piece.pcm));
            // Decoded on the piece's own clock, then each time is put on the stream's (piece.at) word by word. streamKey:
            // the stream's decodes take one turn at a time, shared with its Studio captions, beside other streams'
            // (transcribe.js); unnamed, every stream's pieces would queue behind one key.
            tx = await transcribe().transcribeWavDetailed(file, { offsetSec: 0, timeoutMs: 180000, live: true, streamKey: st.id, language, words: true });
        } catch (e) { tx = { ok: false, error: e.message }; } finally { try { fs.unlinkSync(file); } catch { /* */ } }
        // A failed piece keeps nothing, and the next piece keeps all of its own words (nobody else heard them).
        if (!tx || !tx.ok) { st.failed++; st.joiner.miss(); return []; }
        if (tx.cached) st.cached++; else st.sent++;
        const byWord = Array.isArray(tx.words);
        const words = (byWord ? tx.words : (tx.segments || []).map((x) => ({ t0: x.start, t1: x.end, text: x.text })))
            .map((w) => ({ t0: piece.at(w.t0), t1: piece.at(w.t1), text: w.text, ends: w.t1 }));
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
        return { p50Ms: pct(sorted, 0.5), p95Ms: pct(sorted, 0.95), sent: st.sent, cached: st.cached, silent: st.silent, failed: st.failed };
    }

    // ids(): the streams it holds now, for the admin page that shows each one's stats (GET /api/admin/ai/live-pieces).
    return { take, finish, stats, ids: () => [...streams.keys()], has: (id) => streams.has(id), drop: (id) => streams.delete(id), dropAll: () => streams.clear() };
}

let shared = null;
function live() { if (!shared) shared = createLivePieces(); return shared; }

module.exports = { enabled, createLivePieces, live, MAX_PIECE_SEC };
