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

const NON_HUMAN = new Set(['ai', 'bot', 'vibe', 'vibe-voice', 'ambient', 'clone']);
const isId = (value) => Number.isSafeInteger(value) && value > 0;
function timestamp(value) {
    if (typeof value !== 'string' || !value.trim()) return NaN;
    // Chat's timezone-less SQL timestamps are UTC, not the Live host's local zone.
    return Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
        ? value.replace(' ', 'T') + 'Z' : value);
}

/** Consume only the exact scoped Chat response, not the general conversation tail. */
function sampleRows(lines, { streamId, broadcasterId, now = Date.now(), retainedViewers = null } = {}) {
    const usable = [];
    if (isId(streamId) && isId(broadcasterId) && Number.isFinite(now) && Array.isArray(lines)) {
        for (const row of lines) {
            if (!row || !isId(row.id) || row.stream_id !== streamId || row.channel_user_id !== broadcasterId
                || row.message_type !== 'chat' || row.is_global !== 0 || row.is_deleted !== 0 || row.is_filtered !== 0
                || row.metadata !== null || row.user_id === broadcasterId || typeof row.message !== 'string') continue;
            const source = row.source_platform;
            if (source !== null && (typeof source !== 'string' || !source.trim() || NON_HUMAN.has(source.trim().toLowerCase()))) continue;
            const at = timestamp(row.timestamp);
            if (!(at >= now - 60_000 && at <= now)
                || (row.auto_delete_at !== null && !(timestamp(row.auto_delete_at) > now))) continue;
            // Chat omits external account ids. A mutable relay nickname alone never qualifies.
            const viewer = isId(row.user_id) ? `u:${row.user_id}`
                : row.user_id === null && source === null && typeof row.anon_id === 'string' && row.anon_id.trim()
                    ? `a:${row.anon_id.trim()}` : null;
            const text = row.message.replace(/\s+/g, ' ').trim().slice(0, 500);
            if (viewer && text && (!retainedViewers || retainedViewers.get(row.id) === viewer)) usable.push({ id: row.id, viewer, text });
        }
    }
    const seen = new Set();
    return usable.sort((a, b) => b.id - a.id).filter(({ id }) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    }).slice(0, MAX_SAMPLES);
}

/** Keep identities only between scoped reads, never the first snapshot's text. */
function retainViewers(lines, scope) {
    const rows = sampleRows(lines, scope);
    return new Set(rows.map(({ viewer }) => viewer)).size >= 3
        ? new Map(rows.map(({ id, viewer }) => [id, viewer])) : new Map();
}

function aggregate(lines, scope) {
    const retained = sampleRows(lines, scope);
    const sample = new Set(retained.map(({ viewer }) => viewer)).size >= 3 ? retained.map(({ text }) => text) : [];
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

// A missing, invalid or backwards clock reading is not freshness evidence.
function withinFreshInterval(start, end, limit) {
    return Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end >= start
        && Number.isFinite(limit) && limit >= 0 && end - start <= limit;
}

module.exports = { styleGuidance, aggregate, retainViewers, withinFreshInterval };
