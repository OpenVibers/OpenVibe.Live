'use strict';

const MAX_SAMPLES = 2000;
const MAX_TEXT = 500;
const EMOTE = /:[A-Za-z0-9_+-]{1,32}:/;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;

function textOf(row) {
    if (typeof row === 'string') return row;
    if (!row || typeof row !== 'object') return '';
    return row.message ?? row.text ?? row.body ?? '';
}

function realChat(row) {
    if (row && typeof row === 'object') {
        if (row.is_ai === true || row.is_bot === true || row.source_platform === 'ai' || row.origin === 'ai' || row.kind === 'ai') return false;
        if (row.frame && row.frame.is_ai === true) return false;
    }
    return true;
}

function clean(row) {
    const raw = textOf(row);
    if (typeof raw !== 'string') return '';
    const text = raw.replace(/\s+/g, ' ').trim();
    return text && text.length <= MAX_TEXT ? text : '';
}

function channelStyle(rows, opts = {}) {
    const requested = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : MAX_SAMPLES;
    const max = Math.min(requested, MAX_SAMPLES);
    const source = Array.isArray(rows) ? rows : [];
    const samples = [];
    for (let i = source.length - 1; i >= 0 && samples.length < max; i--) {
        if (!realChat(source[i])) continue;
        const text = clean(source[i]);
        if (text) samples.push(text);
    }
    samples.reverse();
    if (!samples.length) return { samples: 0, length: null, emote_rate: null, question_rate: null };

    const lengths = samples.map((text) => (text.match(WORD) || []).length).sort((a, b) => a - b);
    const mid = Math.floor(lengths.length / 2);
    const median = lengths.length % 2 ? lengths[mid] : (lengths[mid - 1] + lengths[mid]) / 2;
    let shortCount = 0;
    let longCount = 0;
    let emoteCount = 0;
    let questionCount = 0;
    for (const text of samples) {
        const n = (text.match(WORD) || []).length;
        if (n <= 2) shortCount++;
        else if (n > 6) longCount++;
        if (EMOTE.test(text)) emoteCount++;
        if (text.endsWith('?')) questionCount++;
    }
    const total = samples.length;
    return {
        samples: total,
        length: {
            median_words: median,
            mix: {
                short: shortCount / total,
                medium: (total - shortCount - longCount) / total,
                long: longCount / total,
            },
        },
        emote_rate: emoteCount / total,
        question_rate: questionCount / total,
    };
}

module.exports = { channelStyle, MAX_SAMPLES, MAX_TEXT };
