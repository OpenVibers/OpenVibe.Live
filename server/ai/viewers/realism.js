'use strict';

/**
 * AI viewers realism score (plan-ai-viewers-1219, V4): blind pairs of a real-chat window and a viewer-bot window,
 * judged by a model; the score is the share of pairs where the judge took the bot window for the real chat
 * (higher = more realistic), reported and never gated on. Pure helpers: no DB, no provider calls here.
 */

const DEFAULT_MAX_LINES = 8;
const DEFAULT_MAX_CHARS = 400;
const DEFAULT_MAX_PAIRS = 20;
const DEFAULT_MAX_PROMPT_CHARS = 24_000;
const LIMIT_CAPS = { maxLines: 32, maxChars: 2000, maxPairs: 100, maxPromptChars: 120_000 };
const PROMPT_HEADER = [
    'You are shown pairs of chat windows. In each pair one window is a real chat from human viewers and the other is written by AI viewers.',
    'For each pair say which window is the real chat: reply with JSON mapping the pair key to "A" or "B".',
].join('\n');

function readLimit(options, key, fallback, cap, min = 1) {
    const raw = options && options[key];
    if (typeof raw !== 'number' && typeof raw !== 'string') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min) return fallback;
    return Math.max(min, Math.min(cap, Math.floor(n)));
}

function readLimits(options) {
    const minPrompt = PROMPT_HEADER.length + 16;
    return {
        maxLines: readLimit(options, 'maxLines', DEFAULT_MAX_LINES, LIMIT_CAPS.maxLines),
        maxChars: readLimit(options, 'maxChars', DEFAULT_MAX_CHARS, LIMIT_CAPS.maxChars),
        maxPairs: readLimit(options, 'maxPairs', DEFAULT_MAX_PAIRS, LIMIT_CAPS.maxPairs),
        maxPromptChars: readLimit(options, 'maxPromptChars', DEFAULT_MAX_PROMPT_CHARS, LIMIT_CAPS.maxPromptChars, minPrompt),
    };
}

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
 * @param {{ seed?: number, maxLines?: number, maxChars?: number, maxPairs?: number, maxPromptChars?: number }} options
 * @returns {{ pairs: Array<{ id: string, a: string[], b: string[] }>, key: Array<{ id: string, realSide: 'a'|'b' }> }}
 */
function makeBlindPairs(windows, options = {}) {
    const lim = readLimits(options);
    const seed = Number(options && options.seed);
    const rng = seededRandom(Number.isFinite(seed) ? seed : 1);
    const pairs = [];
    const key = [];
    for (const window of Array.isArray(windows) ? windows : []) {
        if (pairs.length >= lim.maxPairs) break;
        if (!window || typeof window !== 'object') continue;
        const real = clipLines(window.real, lim.maxLines, lim.maxChars);
        const bot = clipLines(window.bot, lim.maxLines, lim.maxChars);
        if (!real.length || !bot.length) continue;
        const realFirst = rng() < 0.5;
        const id = String(pairs.length + 1);
        const pair = realFirst ? { id, a: real, b: bot } : { id, a: bot, b: real };
        const candidate = pairs.concat([pair]);
        const rendered = renderPrompt(candidate, lim, false);
        if (rendered.included !== candidate.length) continue;
        pairs.push(pair);
        key.push({ id, realSide: realFirst ? 'a' : 'b' });
    }
    return { pairs, key };
}

function pairLabel(pair, index) {
    const raw = pair && pair.id;
    const text = raw === undefined || raw === null ? '' : String(raw).replace(/\s+/g, ' ').trim().slice(0, 40);
    return text || String(index + 1);
}

function pairBlock(pair, index, lim) {
    const a = clipLines(pair && pair.a, lim.maxLines, lim.maxChars);
    const b = clipLines(pair && pair.b, lim.maxLines, lim.maxChars);
    return [`Pair ${pairLabel(pair, index)}`, 'A:', ...a.map((line) => `- ${line}`), 'B:', ...b.map((line) => `- ${line}`)].join('\n');
}

function renderPrompt(pairs, lim, truncate) {
    const list = Array.isArray(pairs) ? pairs : [];
    let out = PROMPT_HEADER;
    let included = 0;
    for (let i = 0; i < list.length && included < lim.maxPairs; i += 1) {
        const block = pairBlock(list[i], included, lim);
        const sep = '\n\n';
        if (out.length + sep.length + block.length > lim.maxPromptChars) {
            if (truncate && included === 0) {
                const room = lim.maxPromptChars - out.length - sep.length;
                if (room > 0) {
                    out += sep + block.slice(0, room);
                    included += 1;
                }
            }
            break;
        }
        out += sep + block;
        included += 1;
    }
    return { text: out.trimEnd(), included };
}

/** The judge prompt: both windows are shown as plain lines; the key never appears. */
function judgePrompt(pairs, options = {}) {
    return renderPrompt(pairs, readLimits(options), true).text;
}

/**
 * Score the judge's picks: realism is the share of judged pairs where the bot window was taken for the real chat.
 * @param {Array<{ id: string, realSide: 'a'|'b' }>} key
 * @param {Record<string, string>} answers pair id → 'a'|'b' (case-insensitive)
 */
function scoreBlindAnswers(key, answers) {
    const entries = Array.isArray(key) ? key : [];
    const picks = answers && typeof answers === 'object' && !Array.isArray(answers) ? answers : {};
    let judged = 0;
    let fooled = 0;
    const seen = new Set();
    for (const entry of entries) {
        if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
        if (entry.realSide !== 'a' && entry.realSide !== 'b') continue;
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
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

module.exports = { makeBlindPairs, judgePrompt, scoreBlindAnswers, DEFAULT_MAX_LINES, DEFAULT_MAX_CHARS, DEFAULT_MAX_PAIRS, DEFAULT_MAX_PROMPT_CHARS };
