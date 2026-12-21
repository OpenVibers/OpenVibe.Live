'use strict';

/**
 * Style guidance for the AI viewers (plan-ai-viewers-1219, "Style from the real channel"): turns the
 * bounded channel-style aggregates (`{ samples, length: { median_words, mix }, emote_rate, question_rate }`)
 * into the short calibration lines the director prompt gets. Aggregates only — never chat text.
 */

function percent(rate) {
    return Math.round(Math.min(1, Math.max(0, rate)) * 100);
}

function wordCount(n) {
    const rounded = Math.round(n * 10) / 10;
    return `${rounded} ${rounded === 1 ? 'word' : 'words'}`;
}

/** The prompt lines for a channel's style; [] when there is no real chat to calibrate from. */
function styleGuidance(style) {
    if (!style || typeof style !== 'object' || !(Number(style.samples) > 0)) return [];
    const lines = [];
    const length = style.length && typeof style.length === 'object' ? style.length : null;
    if (length && typeof length.median_words === 'number' && Number.isFinite(length.median_words) && length.median_words >= 0) {
        const mix = length.mix && typeof length.mix === 'object' ? length.mix : null;
        const rates = mix ? ['short', 'medium', 'long'].map((k) => mix[k]) : [];
        const mixText = rates.length === 3 && rates.every((v) => typeof v === 'number' && Number.isFinite(v))
            ? ` (${percent(rates[0])}% short, ${percent(rates[1])}% medium, ${percent(rates[2])}% long)`
            : '';
        lines.push(`Length: aim for about ${wordCount(length.median_words)} per line${mixText}.`);
    }
    if (typeof style.emote_rate === 'number' && Number.isFinite(style.emote_rate)) {
        lines.push(`Emotes: about ${percent(style.emote_rate)}% of lines carry a colon emote.`);
    }
    if (typeof style.question_rate === 'number' && Number.isFinite(style.question_rate)) {
        lines.push(`Questions: about ${percent(style.question_rate)}% of lines end with a question.`);
    }
    return lines;
}

const MAX_SAMPLES = 2000;

/**
 * Bounded aggregates over real (non-bot) chat lines, in the shape styleGuidance consumes.
 * Lines are `{ message|text, isBot|is_ai }` (volatileTail chat lines); bot/AI rows never calibrate
 * the room's style. At most the newest MAX_SAMPLES usable lines count.
 */
function aggregate(lines, opts = {}) {
    const broadcaster = String(opts.broadcaster || '').toLowerCase();
    const broadcasterId = opts.broadcasterId != null ? String(opts.broadcasterId) : null;
    const streamId = opts.streamId != null ? String(opts.streamId) : null;
    const now = opts.now != null ? Number(opts.now) : Date.now();
    const usable = [];
    const viewers = new Set();
    for (const l of Array.isArray(lines) ? lines : []) {
        if (!l || l.isBot || l.is_ai) continue;
        const kind = String(l.type || l.platform || '').toLowerCase();
        if (kind === 'donation' || kind === 'system' || kind === 'ai') continue;
        if (l.optedOut || l.opted_out || l.ai_opt_out || l.moderated || l.hidden || l.deleted_at) continue;
        if (l.expires_at && Number(l.expires_at) < now) continue;
        const rowStream = l.streamId != null ? l.streamId : l.stream_id;
        if (streamId && rowStream != null && String(rowStream) !== streamId) continue;
        const viewer = String(l.username || '').toLowerCase();
        if (!viewer) continue;
        if (broadcaster && viewer === broadcaster) continue;
        if (broadcasterId && l.userId != null && String(l.userId) === broadcasterId) continue;
        const text = String(l.message != null ? l.message : (l.text != null ? l.text : '')).trim();
        if (!text) continue;
        viewers.add(viewer);
        usable.push(text.slice(0, 500));
    }
    // Calibration needs a room, not a person: fewer than three distinct eligible viewers is no style.
    const sample = viewers.size >= 3 ? usable.slice(-MAX_SAMPLES) : [];
    if (!sample.length) return { samples: 0, length: { median_words: 0, mix: { short: 0, medium: 0, long: 0 } }, emote_rate: 0, question_rate: 0 };
    const counts = sample.map((t) => t.split(/\s+/).length).sort((a, b) => a - b);
    const median = counts.length % 2 ? counts[(counts.length - 1) / 2] : (counts[counts.length / 2 - 1] + counts[counts.length / 2]) / 2;
    const bucket = (n) => (n <= 3 ? 'short' : n <= 9 ? 'medium' : 'long');
    const mix = { short: 0, medium: 0, long: 0 };
    for (const n of counts) mix[bucket(n)] += 1;
    for (const k of Object.keys(mix)) mix[k] /= counts.length;
    return {
        samples: sample.length,
        length: { median_words: median, mix },
        emote_rate: sample.filter((t) => /:[a-z0-9_]+:/i.test(t)).length / sample.length,
        question_rate: sample.filter((t) => /\?\s*$/.test(t)).length / sample.length,
    };
}

module.exports = { styleGuidance, aggregate };
