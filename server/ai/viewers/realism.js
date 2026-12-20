'use strict';

/**
 * AI viewers realism score (plan-ai-viewers-1219, V4): blind pairs of a real-chat window and a viewer-bot window,
 * judged by a model; the score is the share of pairs where the judge took the bot window for the real chat
 * (higher = more realistic), reported and never gated on. Pure helpers: no DB, no provider calls here.
 */

const DEFAULT_MAX_LINES = 8;
const DEFAULT_MAX_CHARS = 400;

function clipLines(value, maxLines, maxChars) {
    const lines = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/) : [];
    const out = [];
    for (const raw of lines) {
        const line = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, maxChars);
        if (!line) continue;
        out.push(line);
        if (out.length >= maxLines) break;
    }
    return out;
}

function seededRandom(seed) {
    let state = (Number(seed) || 0) >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), state | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * @param {Array<{ id?: string, real: string[]|string, bot: string[]|string }>} windows
 * @param {{ seed?: number, maxLines?: number, maxChars?: number }} options
 * @returns {{ pairs: Array<{ id: string, a: string[], b: string[] }>, key: Array<{ id: string, realSide: 'a'|'b' }> }}
 */
function makeBlindPairs(windows, { seed = 1, maxLines = DEFAULT_MAX_LINES, maxChars = DEFAULT_MAX_CHARS } = {}) {
    const rng = seededRandom(seed);
    const pairs = [];
    const key = [];
    let n = 0;
    for (const window of Array.isArray(windows) ? windows : []) {
        if (!window || typeof window !== 'object') continue;
        const real = clipLines(window.real, maxLines, maxChars);
        const bot = clipLines(window.bot, maxLines, maxChars);
        if (!real.length || !bot.length) continue;
        n += 1;
        const id = typeof window.id === 'string' && window.id.trim() ? window.id.trim() : `pair-${n}`;
        const realFirst = rng() < 0.5;
        pairs.push(realFirst ? { id, a: real, b: bot } : { id, a: bot, b: real });
        key.push({ id, realSide: realFirst ? 'a' : 'b' });
    }
    return { pairs, key };
}

/** The judge prompt: both windows are shown as plain lines; the key never appears. */
function judgePrompt(pairs) {
    const list = Array.isArray(pairs) ? pairs : [];
    const out = [
        'You are shown pairs of chat windows. In each pair one window is a real chat from human viewers and the other is written by AI viewers.',
        'For each pair say which window is the real chat: reply with JSON mapping the pair number to "A" or "B".',
        '',
    ];
    list.forEach((pair, i) => {
        out.push(`Pair ${i + 1}`);
        out.push('A:');
        for (const line of Array.isArray(pair && pair.a) ? pair.a : []) out.push(`- ${line}`);
        out.push('B:');
        for (const line of Array.isArray(pair && pair.b) ? pair.b : []) out.push(`- ${line}`);
        out.push('');
    });
    return out.join('\n').trimEnd();
}

/**
 * Score the judge's picks: realism is the share of judged pairs where the bot window was taken for the real chat.
 * @param {Array<{ id: string, realSide: 'a'|'b' }>} key
 * @param {Record<string, string>} answers pair id → 'a'|'b' (case-insensitive)
 */
function scoreBlindAnswers(key, answers) {
    const entries = Array.isArray(key) ? key : [];
    const picks = answers && typeof answers === 'object' ? answers : {};
    let judged = 0;
    let fooled = 0;
    for (const entry of entries) {
        if (!entry || typeof entry.id !== 'string') continue;
        if (entry.realSide !== 'a' && entry.realSide !== 'b') continue;
        const raw = picks[entry.id];
        if (typeof raw !== 'string') continue;
        const pick = raw.trim().toLowerCase();
        if (pick !== 'a' && pick !== 'b') continue;
        judged += 1;
        if (pick !== entry.realSide) fooled += 1;
    }
    const pct = (part) => (judged ? Math.round((part / judged) * 1000) / 10 : null);
    return {
        pairs: entries.length,
        judged,
        fooled,
        real_correct: judged - fooled,
        realism: pct(fooled),
        judge_accuracy: pct(judged - fooled),
    };
}

module.exports = { makeBlindPairs, judgePrompt, scoreBlindAnswers, DEFAULT_MAX_LINES, DEFAULT_MAX_CHARS };
