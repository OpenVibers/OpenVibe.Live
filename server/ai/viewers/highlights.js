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
 * already-computed verdict. Skipped/weak/invalid scores are quiet, duplicate same-time results and out-of-order
 * timestamps are ignored, and per-stream state is bounded. Wiring into the auto-clip detector and the engine's
 * moments loop waits on the open engine/moments changes.
 */
'use strict';

const clipScore = require('../clip-score');

const HIGHLIGHT_MIN_SCORE = (clipScore.BARS && clipScore.BARS.keep) || 0.4;
const HIGHLIGHT_MAX_STREAMS = 200;

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

function createHighlightMomentSource({ now = () => Date.now(), maxStreams = HIGHLIGHT_MAX_STREAMS, minScore = HIGHLIGHT_MIN_SCORE, scoreFn = clipScore.score } = {}) {
    const streams = new Map();   // String(id) → { at, salience }
    const limit = Math.max(1, Math.min(2000, Number(maxStreams) || HIGHLIGHT_MAX_STREAMS));
    const floor = Number.isFinite(Number(minScore)) ? clamp01(minScore) : HIGHLIGHT_MIN_SCORE;
    const scoreIt = typeof scoreFn === 'function' ? scoreFn : clipScore.score;

    /** An already-scored auto-clip result → one highlight moment, or null for skip/weak/invalid/duplicate. */
    function fromRated(stream, rated, { at = now() } = {}) {
        if (!stream || stream.id == null || !rated || typeof rated !== 'object') return null;
        const verdict = String(rated.verdict || '');
        if (verdict !== 'unlisted' && verdict !== 'public') return null;
        const score = Number(rated.score);
        if (!Number.isFinite(score) || score <= 0) return null;
        const salience = Math.round(clamp01(score) * 1000) / 1000;
        if (salience < floor) return null;
        const atMs = at != null && Number.isFinite(Number(at)) ? Number(at) : now();
        if (!Number.isFinite(atMs)) return null;
        const key = String(stream.id);
        const prev = streams.get(key) || null;
        if (prev && atMs < prev.at) return null;                              // out-of-order result
        if (prev && atMs === prev.at && prev.salience === salience) return null;   // same result reported twice
        streams.delete(key);
        streams.set(key, { at: atMs, salience });
        while (streams.size > limit) streams.delete(streams.keys().next().value);
        return { source: 'highlight', kind: 'salient', salience, streamId: stream.id, at: atMs };
    }

    /** Run the auto-clip detector's scoring over raw evidence → one highlight moment, or null when skipped. */
    function consider(stream, evidence, opts = {}) {
        if (!stream || stream.id == null) return null;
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
