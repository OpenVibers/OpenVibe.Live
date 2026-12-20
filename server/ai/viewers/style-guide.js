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

module.exports = { styleGuidance };
