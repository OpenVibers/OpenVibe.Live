'use strict';
/**
 * Speech pieces (plan-captions-1223 §2–4): live sound in, pieces cut at a pause out, and the timed words of those
 * pieces joined once. Pure, no I/O, 16 kHz mono s16le PCM. openvibe-sdk/timed-pieces has a cutter and a joiner too
 * (v0.246.0), on frame levels and one clock: they know no segment, so a dropped segment or a capture restart is not a
 * gap there and a piece has no wall time to measure delay from; these stay until it does. Its createPieceWords, the
 * words cache, is what live-pieces.js decodes through.
 *
 *   createCutter({ minSec: 6, maxSec: 14, overlapSec: 0.5 })
 *     .push(pcm, { index, offsetSec, endedAtMs }) → pieces   each spooled segment in order
 *     .flush() → pieces                                       the rest, when the stream ends
 *   piece = { pcm, offsetSec, endSec, wallEndMs, at(sec), wallAt(sec), atPause, overlapSec }   at: piece → stream seconds
 *     A piece ends in the middle of a pause once it is at least minSec long; with no pause by maxSec it is cut there
 *     and the next piece starts overlapSec earlier. Times come from the segment each sample is in (its offsetSec),
 *     never from a running count, so a dropped packet or a capture restart moves nothing after it.
 *   voiced(pcm) → is there enough sound above -45 dBFS to be worth a decoder?
 *   createJoiner({ overlapSec }).take(words, piece) → the words to keep; .miss() after a piece that failed
 *     Inside an overlap the earlier piece keeps the words whose middle lies before the overlap's middle and the later
 *     one the rest. Each word the later piece heard there is paired with at most one word the earlier piece heard
 *     there, kept or not: one covering the same time first, else the nearest repeating its text. A paired word stays
 *     where its partner was not kept, an unpaired one by the middle rule; so a word said twice stays twice even when
 *     the later piece missed the first of them.
 */
const RATE = 16000;
const FRAME = 320;                 // 20 ms
const VOICE_RMS = 183;             // -45 dBFS
const PAUSE_FRAMES = 15;           // 300 ms
const PAUSE_MAX_RMS = 580;         // -35 dBFS

function rmsFrames(pcm) {
    const n = Math.floor(pcm.length / 2 / FRAME);
    const out = new Float64Array(n);
    for (let f = 0; f < n; f++) {
        let s = 0;
        for (let i = 0; i < FRAME; i++) { const v = pcm.readInt16LE((f * FRAME + i) * 2); s += v * v; }
        out[f] = Math.sqrt(s / FRAME);
    }
    return out;
}

function voiced(pcm, { minSec = 0.3 } = {}) {
    let loud = 0;
    for (const r of rmsFrames(pcm)) if (r > VOICE_RMS) loud++;
    return loud * FRAME / RATE >= minSec;
}

/** The first pause (PAUSE_FRAMES quiet frames in a row) that ends between frame `from` and `to`; its middle frame. */
function findPause(rms, from, to) {
    const sorted = Array.from(rms).sort((a, b) => a - b);
    // Quiet: under -45 dBFS, or (loudnorm lifts a room's hum) 20 dB under the middle loudness of what is held, but never
    // over -35 dBFS: a cut inside a soft word would split it with no overlap to mend it.
    const quiet = Math.max(VOICE_RMS, Math.min(PAUSE_MAX_RMS, 0.1 * (sorted[sorted.length >> 1] || 0)));
    let run = 0;
    for (let f = Math.max(0, from - PAUSE_FRAMES); f < Math.min(rms.length, to); f++) {
        run = rms[f] <= quiet ? run + 1 : 0;
        if (run >= PAUSE_FRAMES && f - (PAUSE_FRAMES >> 1) >= from) return f - (PAUSE_FRAMES >> 1);
    }
    return -1;
}

function createCutter({ minSec = 6, maxSec = 14, overlapSec = 0.5 } = {}) {
    const minF = Math.round(minSec * RATE / FRAME), maxF = Math.round(maxSec * RATE / FRAME), lapF = Math.round(overlapSec * RATE / FRAME);
    let buf = Buffer.alloc(0), bufStart = 0, total = 0, anchors = [], lastIndex = null, lead = 0;

    // A piece's own seconds → stream seconds and wall time, through the segment each sample came from: a piece over a
    // segment that lost its tail has less sound than stream time, and its later words must not move early.
    function pieceOf(pcm, start, atPause) {
        const list = anchors.slice();
        const anchorOf = (sample) => { let a = list[0]; for (const x of list) if (x.sample <= sample) a = x; return a; };
        const sampleAt = (sec) => start + Math.max(0, Math.min(pcm.length / 2, Math.round(sec * RATE)));
        const at = (sec) => { const n = sampleAt(sec), a = anchorOf(n); return Math.round((a.offsetSec + (n - a.sample) / RATE) * 1000) / 1000; };
        const wallAt = (sec) => { const n = sampleAt(sec), a = anchorOf(n); return a.wallMs == null ? null : Math.round(a.wallMs + (n - a.sample) * 1000 / RATE); };
        const sec = pcm.length / 2 / RATE;
        return { pcm, offsetSec: at(0), endSec: at(sec), wallEndMs: wallAt(sec), at, wallAt, atPause, overlapSec: lead };
    }

    function cut(frames, atPause) {
        const bytes = frames * FRAME * 2;
        const end = bufStart + frames * FRAME;
        const piece = pieceOf(buf.subarray(0, bytes), bufStart, atPause);
        const back = atPause ? 0 : lapF;
        buf = buf.subarray(bytes - back * FRAME * 2);
        bufStart = end - back * FRAME;
        lead = back * FRAME / RATE;
        anchors = anchors.filter((a, i) => i === anchors.length - 1 || anchors[i + 1].sample > bufStart);
        return piece;
    }

    function drain(out) {
        for (;;) {
            const rms = rmsFrames(buf);
            if (rms.length < minF) return out;
            const at = findPause(rms, minF, maxF);
            if (at > 0) out.push(cut(at, true));
            else if (rms.length >= maxF) out.push(cut(maxF, false));
            else return out;
        }
    }

    function flush() {
        const out = [];
        if (buf.length >= FRAME * 2) out.push(pieceOf(buf, bufStart, true));
        buf = Buffer.alloc(0); bufStart = total; anchors = []; lead = 0; lastIndex = null;
        return out;
    }

    function push(pcm, { index = null, offsetSec, endedAtMs = null } = {}) {
        // A missing segment (dropped for overflow) or a jump in time (a capture restart numbers on) is a gap: what came
        // before is finished as it is, never glued to sound from after the gap.
        const prev = anchors[anchors.length - 1];
        const nextSec = prev ? prev.offsetSec + (total - prev.sample) / RATE : null;
        const gap = (lastIndex != null && index != null && index !== lastIndex + 1) || (nextSec != null && Math.abs((Number(offsetSec) || 0) - nextSec) > 1);
        const out = gap ? flush() : [];
        const even = pcm.subarray(0, pcm.length - (pcm.length % 2));
        const samples = even.length / 2;
        if (!buf.length) bufStart = total;
        anchors.push({ sample: total, offsetSec: Number(offsetSec) || 0, wallMs: Number.isFinite(endedAtMs) ? endedAtMs - samples * 1000 / RATE : null });
        buf = Buffer.concat([buf, even]);
        total += samples;
        lastIndex = index;
        return drain(out);
    }

    return { push, flush, pending: () => buf.length / 2 / RATE };
}

const norm = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');
const mid = (w) => (w.t0 + w.t1) / 2;

function createJoiner({ overlapSec = 0.5 } = {}) {
    let tail = [];          // [{ w, kept }]: every word the last piece heard in its overlap, and whether it kept it
    let lap = null;         // { from, split } of the overlap the next piece starts with
    function take(words, piece) {
        let keep = (words || []).filter((w) => Number.isFinite(w.t0) && Number.isFinite(w.t1));
        if (lap && piece.overlapSec > 0) {
            // One to one: each word of this piece stands for at most one word the earlier piece heard in the overlap,
            // a word sharing most of its time first, else the nearest with the same text. The earlier piece's own
            // words past the middle (heard, not kept) take part too: in "no, no" heard by the earlier piece and only
            // the second "no" by this one, this "no" is the earlier piece's second (same time), not its first (the
            // same text 0.23 s away), and stays.
            const pairs = [];
            for (const p of tail) {
                for (const w of keep) {
                    const shared = Math.min(p.w.t1, w.t1) - Math.max(p.w.t0, w.t0);
                    const timed = shared > 0.5 * Math.min(p.w.t1 - p.w.t0, w.t1 - w.t0);
                    const d = Math.abs(mid(p.w) - mid(w));
                    if (timed || (norm(p.w.text) === norm(w.text) && d < 0.3)) pairs.push({ p, w, timed, d });
                }
            }
            pairs.sort((x, y) => (y.timed - x.timed) || (x.d - y.d));
            const partner = new Map(), used = new Set();
            for (const { p, w } of pairs) if (!used.has(p) && !partner.has(w)) { used.add(p); partner.set(w, p); }
            keep = keep.filter((w) => (partner.has(w) ? !partner.get(w).kept : mid(w) >= lap.split));
        }
        if (!piece.atPause) {
            const from = piece.endSec - overlapSec, split = piece.endSec - overlapSec / 2;
            lap = { from, split };
            tail = keep.filter((w) => w.t1 > from).map((w) => ({ w, kept: mid(w) < split }));
            keep = keep.filter((w) => mid(w) < split);
        } else { lap = null; tail = []; }
        return keep;
    }
    function miss() { lap = null; tail = []; }
    return { take, miss };
}

/** A WAV file's PCM: the bytes of its data chunk (ffmpeg's header is not always 44 bytes long). */
function wavPcm(buf) {
    let at = 12;
    while (at + 8 <= buf.length) {
        const id = buf.toString('ascii', at, at + 4), size = buf.readUInt32LE(at + 4);
        if (id === 'data') return buf.subarray(at + 8, size && size !== 0xFFFFFFFF ? Math.min(buf.length, at + 8 + size) : buf.length);
        at += 8 + size + (size % 2);
    }
    return Buffer.alloc(0);
}

module.exports = { createCutter, createJoiner, voiced, wavPcm, RATE };
