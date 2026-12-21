/**
 * AI viewers — highlight moment source (plan-ai-viewers-1219 §1: "the highlight/auto-clip detector's salience").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." The auto-clip detector already scores how clip-worthy a moment is with
 * server/ai/clip-score.js (0..1, verdict skip/unlisted/public). This adapter turns a kept score into the highlight
 * moment event moments.js classifies as source 'highlight', kind 'salient':
 *   { source: 'highlight', kind: 'salient', streamId, at, salience }
 * `consider(stream, evidence)` runs clip-score over the detector's evidence; `fromRated(stream, rated)` accepts an
 * already-computed verdict. Scores must be finite numbers (`typeof score === 'number'`); booleans, arrays, objects
 * and numeric strings are invalid, as are non-positive/non-finite values. Skipped/weak/invalid scores are quiet.
 * At most one highlight moment is accepted per stream per timestamp: once a result is accepted at timestamp T,
 * later calls for that stream with `at <= T` (older out-of-order results, same-time duplicates and same-time
 * rescores, including A→B→A) are ignored without changing state or emitting. Strictly newer timestamps (at > T)
 * emit normally even with the same salience, and interleaved streams are independent. Per-stream state keeps the
 * latest accepted `{ at, salience }` and is bounded by maxStreams (LRU eviction). Wiring into the auto-clip
 * detector and the engine's moments loop waits on the open engine/moments changes.
 */
'use strict';

const clipScore = require('../clip-score');

const HIGHLIGHT_MIN_SCORE = (clipScore.BARS && clipScore.BARS.keep) || 0.4;
const HIGHLIGHT_MAX_STREAMS = 200;

const clamp01 = (v) => Math.max(0, Math.min(1, v));

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

function createHighlightMomentSource(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const { now = () => Date.now(), maxStreams = HIGHLIGHT_MAX_STREAMS, minScore = HIGHLIGHT_MIN_SCORE, scoreFn = clipScore.score } = opts;
    const streams = new Map();   // String(id) → { at, salience }
    let rawLimit = HIGHLIGHT_MAX_STREAMS;
    try { rawLimit = Number(maxStreams) || HIGHLIGHT_MAX_STREAMS; } catch { rawLimit = HIGHLIGHT_MAX_STREAMS; }
    const limit = Math.max(1, Math.min(2000, rawLimit));
    const floor = isFiniteNumber(minScore) ? clamp01(minScore) : HIGHLIGHT_MIN_SCORE;
    const scoreIt = typeof scoreFn === 'function' ? scoreFn : clipScore.score;

    function resolveAt(opts) {
        const rawAt = opts && typeof opts === 'object' ? opts.at : undefined;
        if (isFiniteNumber(rawAt)) return rawAt;
        let fallback;
        try { fallback = now(); } catch { return null; }
        return isFiniteNumber(fallback) ? fallback : null;
    }

    /** An already-scored auto-clip result → one highlight moment, or null for skip/weak/invalid/duplicate. */
    function fromRated(stream, rated, opts = {}) {
        if (!rated || typeof rated !== 'object') return null;
        let streamId;
        let key;
        try {
            if (!stream || stream.id == null) return null;
            streamId = stream.id;
            key = String(streamId);
        } catch { return null; }
        let verdict;
        let score;
        try {
            verdict = String(rated.verdict || '');
            score = rated.score;
        } catch { return null; }
        if (verdict !== 'unlisted' && verdict !== 'public') return null;
        if (!isFiniteNumber(score) || score <= 0) return null;
        const salience = Math.round(clamp01(score) * 1000) / 1000;
        if (salience < floor) return null;
        const atMs = resolveAt(opts);
        if (atMs == null) return null;
        const prev = streams.get(key) || null;
        if (prev && atMs <= prev.at) return null;   // stale older result, same-time duplicate or same-time rescore
        streams.delete(key);
        streams.set(key, { at: atMs, salience });
        while (streams.size > limit) streams.delete(streams.keys().next().value);
        return { source: 'highlight', kind: 'salient', salience, streamId, at: atMs };
    }

    /** Run the auto-clip detector's scoring over raw evidence → one highlight moment, or null when skipped. */
    function consider(stream, evidence, opts = {}) {
        try {
            if (!stream || stream.id == null) return null;
        } catch { return null; }
        let rated = null;
        try { rated = scoreIt(evidence || {}); } catch { return null; }
        return fromRated(stream, rated, opts);
    }

    return {
        consider,
        fromRated,
        forget(streamId) { streams.delete(String(streamId)); },
        clear() { streams.clear(); },
        size: () => streams.size,
        snapshot(streamId) {
            const s = streams.get(String(streamId));
            return s ? { at: s.at, salience: s.salience } : null;
        },
    };
}

module.exports = { createHighlightMomentSource, HIGHLIGHT_MIN_SCORE, HIGHLIGHT_MAX_STREAMS };
