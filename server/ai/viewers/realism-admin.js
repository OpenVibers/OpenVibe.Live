'use strict';

/**
 * AI viewers blind realism score — admin report and view layer (plan-ai-viewers-1219, V4).
 *
 * Plan: "A live-model run of the same replay gives a realism score: blind pairs of a real-chat window and a bot
 * window, judged by a model. That score is reported, never gated on."
 *
 * This module assembles an aggregate-only admin report from real/bot windows and renders it as safe HTML. It is
 * read-only and never calls a model provider itself: the caller injects `judge(prompt, { maxTokens, timeoutMs })`.
 * Default pair/prompt/scoring helpers are loaded lazily from `./realism` (Live#1620) when not injected, and the
 * default window reader is loaded lazily from `./realism-windows` (Live#1656). Missing helpers return a quiet safe
 * result instead of throwing, so the admin view stays up before those helpers land.
 *
 * Privacy: raw chat lines, handles, pair contents, prompts, keys and judge answers never leave this module in the
 * returned report, rendered card, sanitized clone or JSON. The only strings that leave are timestamps and a small
 * fixed set of reason codes; counts and scores are bounded numbers or null. The prompt goes only to the injected
 * judge callback.
 */

const DEFAULTS = Object.freeze({
    maxWindows: 10,
    maxLines: 8,
    maxChars: 400,
    seed: 1,
    maxTokens: 400,
    timeoutMs: 15000,
});

const LIMITS = Object.freeze({
    maxWindows: 25,
    maxLines: 20,
    maxChars: 1000,
    maxTokens: 2000,
    timeoutMs: 60000,
    judgeResponseChars: 32768,
});

const MAX_WINDOW_ID_CHARS = 64;
const MAX_PAIR_ID_CHARS = 80;
const MAX_GENERATED_AT_CHARS = 64;
const MAX_BOT_NAMES = 50;
const MAX_BOT_NAME_CHARS = 60;
const WINDOW_SCAN_FACTOR = 4;
const LINE_SCAN_FACTOR = 4;
const MAX_SAFE_COUNT = Number.MAX_SAFE_INTEGER;

const FAILURE_REASONS = new Set([
    'helpers_unavailable',
    'judge_unavailable',
    'helper_failed',
    'score_failed',
]);

const REPORT_REASONS = new Set([
    'no_pairs',
    'no_judged_pairs',
    'judge_failed',
]);

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const NUMERIC_ANSWER_KEY_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function isRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function failure(reason) {
    return { ok: false, reason };
}

function boundedInt(value, fallback, max) {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return Math.min(fallback, max);
    const whole = Math.floor(n);
    if (whole < 1) return Math.min(fallback, max);
    return Math.min(whole, max);
}

function normalizeSeed(value) {
    if (value === undefined || value === null || value === '') return DEFAULTS.seed;
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return DEFAULTS.seed;
    return Math.trunc(n) >>> 0;
}

function normalizeBounds(options) {
    return {
        maxWindows: boundedInt(options.maxWindows, DEFAULTS.maxWindows, LIMITS.maxWindows),
        maxLines: boundedInt(options.maxLines, DEFAULTS.maxLines, LIMITS.maxLines),
        maxChars: boundedInt(options.maxChars, DEFAULTS.maxChars, LIMITS.maxChars),
        seed: normalizeSeed(options.seed),
        maxTokens: boundedInt(options.maxTokens, DEFAULTS.maxTokens, LIMITS.maxTokens),
        timeoutMs: boundedInt(options.timeoutMs, DEFAULTS.timeoutMs, LIMITS.timeoutMs),
    };
}

function daysInMonth(year, month) {
    if (month === 2) {
        const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
        return leap ? 29 : 28;
    }
    return [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** Accept only a strict ISO date/timestamp string and normalize it to a canonical UTC instant; else null. */
function normalizeGeneratedAt(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || text.length > MAX_GENERATED_AT_CHARS) return null;

    let year;
    let month;
    let day;
    let hour = 0;
    let minute = 0;
    let second = 0;
    let fraction = '';
    let zone = 'Z';

    const dateMatch = ISO_DATE_RE.exec(text);
    if (dateMatch) {
        year = Number(dateMatch[1]);
        month = Number(dateMatch[2]);
        day = Number(dateMatch[3]);
    } else {
        const instantMatch = ISO_INSTANT_RE.exec(text);
        if (!instantMatch) return null;
        year = Number(instantMatch[1]);
        month = Number(instantMatch[2]);
        day = Number(instantMatch[3]);
        hour = Number(instantMatch[4]);
        minute = Number(instantMatch[5]);
        second = Number(instantMatch[6]);
        fraction = instantMatch[7] || '';
        zone = instantMatch[8];
    }

    if (month < 1 || month > 12) return null;
    if (day < 1 || day > daysInMonth(year, month)) return null;
    if (hour > 23 || minute > 59 || second > 59) return null;

    let offsetMinutes = 0;
    if (zone !== 'Z') {
        const offsetHour = Number(zone.slice(1, 3));
        const offsetMinute = Number(zone.slice(4, 6));
        if (offsetHour > 23 || offsetMinute > 59) return null;
        const sign = zone[0] === '+' ? 1 : -1;
        offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
    }

    const millisecond = fraction ? Number(fraction.padEnd(3, '0').slice(0, 3)) : 0;
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, millisecond);
    const epochMs = date.getTime() - offsetMinutes * 60000;
    if (!Number.isFinite(epochMs)) return null;
    const canonical = new Date(epochMs);
    const time = canonical.getTime();
    if (Number.isNaN(time)) return null;
    const canonicalYear = canonical.getUTCFullYear();
    if (canonicalYear < 0 || canonicalYear > 9999) return null;
    return canonical.toISOString();
}

function formatGeneratedAt(nowOption) {
    try {
        let value = nowOption;
        if (typeof value === 'function') value = value();
        if (value !== undefined && value !== null) {
            const date = value instanceof Date ? value : new Date(value);
            if (!Number.isNaN(date.getTime())) return date.toISOString();
        }
    } catch {
        // Fall through to the current clock.
    }
    return new Date().toISOString();
}

function pickFunction(options, deps, name) {
    if (isRecord(deps) && typeof deps[name] === 'function') return deps[name];
    if (typeof options[name] === 'function') return options[name];
    return null;
}

function resolveHelpers(options, deps) {
    const buildPairs = pickFunction(options, deps, 'buildPairs');
    const judgePrompt = pickFunction(options, deps, 'judgePrompt');
    const scoreAnswers = pickFunction(options, deps, 'scoreAnswers');
    if (buildPairs && judgePrompt && scoreAnswers) return { buildPairs, judgePrompt, scoreAnswers };

    let realism = null;
    try {
        realism = require('./realism');
    } catch {
        return null;
    }
    if (!isRecord(realism)) return null;
    const resolved = {
        buildPairs: buildPairs || (typeof realism.makeBlindPairs === 'function' ? realism.makeBlindPairs : null),
        judgePrompt: judgePrompt || (typeof realism.judgePrompt === 'function' ? realism.judgePrompt : null),
        scoreAnswers: scoreAnswers || (typeof realism.scoreBlindAnswers === 'function' ? realism.scoreBlindAnswers : null),
    };
    if (!resolved.buildPairs || !resolved.judgePrompt || !resolved.scoreAnswers) return null;
    return resolved;
}

function resolveWindowsReader(options, deps) {
    const custom = pickFunction(options, deps, 'readWindows');
    if (custom) return custom;
    try {
        const windowsModule = require('./realism-windows');
        if (isRecord(windowsModule) && typeof windowsModule.readRealismWindows === 'function') {
            return (channelUserId, readOptions) => windowsModule.readRealismWindows(channelUserId, readOptions);
        }
    } catch {
        // Missing helper module: the caller reports helpers_unavailable quietly.
    }
    return null;
}

function normalizeBotNames(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    const scanLimit = Math.min(value.length, MAX_BOT_NAMES * 2);
    for (let i = 0; i < scanLimit && out.length < MAX_BOT_NAMES; i += 1) {
        const raw = value[i];
        if (typeof raw !== 'string') continue;
        const name = raw.trim().slice(0, MAX_BOT_NAME_CHARS);
        if (name) out.push(name);
    }
    return out;
}

function cleanLine(raw, maxChars) {
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw)) return '';
        return String(raw).replace(/\s+/g, ' ').trim().slice(0, maxChars);
    }
    if (typeof raw !== 'string') return '';
    return raw
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxChars);
}

function normalizeLines(value, maxLines, maxChars) {
    let source;
    if (Array.isArray(value)) source = value;
    else if (typeof value === 'string') source = value.split(/\r?\n/);
    else return [];

    const out = [];
    const scanLimit = Math.min(source.length, Math.max(maxLines * LINE_SCAN_FACTOR, maxLines));
    for (let i = 0; i < scanLimit && out.length < maxLines; i += 1) {
        const line = cleanLine(source[i], maxChars);
        if (line) out.push(line);
    }
    return out;
}

function normalizeWindows(rawWindows, bounds) {
    if (!Array.isArray(rawWindows)) return [];
    const out = [];
    const scanLimit = Math.min(rawWindows.length, bounds.maxWindows * WINDOW_SCAN_FACTOR + WINDOW_SCAN_FACTOR);
    for (let i = 0; i < scanLimit && out.length < bounds.maxWindows; i += 1) {
        try {
            const raw = rawWindows[i];
            if (!isRecord(raw)) continue;
            const real = normalizeLines(raw.real, bounds.maxLines, bounds.maxChars);
            const bot = normalizeLines(raw.bot, bounds.maxLines, bounds.maxChars);
            if (!real.length || !bot.length) continue;
            const item = { real, bot };
            if (typeof raw.id === 'string' && raw.id.trim()) {
                item.id = raw.id.trim().slice(0, MAX_WINDOW_ID_CHARS);
            } else if (typeof raw.id === 'number' && Number.isFinite(raw.id)) {
                item.id = String(raw.id).slice(0, MAX_WINDOW_ID_CHARS);
            }
            out.push(item);
        } catch {
            // Skip a malformed window quietly.
        }
    }
    return out;
}

function cleanBuiltPairs(built, bounds) {
    if (!isRecord(built)) return null;
    const rawPairs = built.pairs;
    const rawKey = built.key;
    if (!Array.isArray(rawPairs) || !Array.isArray(rawKey)) return null;
    if (rawPairs.length !== rawKey.length || rawPairs.length > bounds.maxWindows) return null;

    const pairs = [];
    const key = [];
    const seenIds = new Set();
    for (let i = 0; i < rawKey.length; i += 1) {
        const keyEntry = rawKey[i];
        const pair = rawPairs[i];
        if (!isRecord(keyEntry) || !isRecord(pair)) return null;
        if (typeof keyEntry.id !== 'string') return null;
        const id = keyEntry.id.trim();
        if (!id || id.length > MAX_PAIR_ID_CHARS || seenIds.has(id)) return null;
        if (keyEntry.realSide !== 'a' && keyEntry.realSide !== 'b') return null;
        seenIds.add(id);
        const a = normalizeLines(pair.a, bounds.maxLines, bounds.maxChars);
        const b = normalizeLines(pair.b, bounds.maxLines, bounds.maxChars);
        if (!a.length || !b.length) return null;
        // Rebuild only { id, a, b }: no extra helper fields (or a stray key side) can reach the prompt.
        pairs.push({ id, a, b });
        key.push({ id, realSide: keyEntry.realSide });
    }
    return { pairs, key };
}

function stripCodeFences(text) {
    const match = text.match(/^```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/);
    return match ? match[1].trim() : null;
}

/** Parse the judge's answer map from a plain object or JSON-ish string; null when unusable. */
function parseJudgeAnswerObject(raw) {
    if (isRecord(raw)) return raw;
    if (typeof raw !== 'string') return null;
    if (raw.length > LIMITS.judgeResponseChars) return null;

    let text = raw.replace(/^\uFEFF/, '').trim();
    if (!text || text.length > LIMITS.judgeResponseChars) return null;

    const candidates = [text];
    const unfenced = stripCodeFences(text);
    if (unfenced && unfenced !== text) candidates.push(unfenced);
    const fenceMatch = text.match(/```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)```/);
    if (fenceMatch && fenceMatch[1] && fenceMatch[1].trim()) candidates.push(fenceMatch[1].trim());
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
        const braced = text.slice(firstBrace, lastBrace + 1).trim();
        if (braced) candidates.push(braced);
    }

    for (const candidate of candidates) {
        if (!candidate || candidate.length > LIMITS.judgeResponseChars) continue;
        try {
            const parsed = JSON.parse(candidate);
            if (isRecord(parsed)) return parsed;
        } catch {
            // Try the next bounded candidate.
        }
    }
    return null;
}

function isNumericAnswerKey(value) {
    return NUMERIC_ANSWER_KEY_RE.test(value);
}

function resolveAnswers(key, parsed) {
    const answers = Object.create(null);
    if (!isRecord(parsed) || !Array.isArray(key)) return answers;

    const readPick = (name) => {
        if (!hasOwn(parsed, name)) return null;
        let raw;
        try {
            raw = parsed[name];
        } catch {
            return null;
        }
        if (typeof raw !== 'string') return null;
        const pick = raw.trim().toLowerCase();
        return pick === 'a' || pick === 'b' ? pick : null;
    };

    const pairCount = key.length;
    const entries = new Array(pairCount).fill(null);
    const collected = new Map();

    const collect = (index, pick) => {
        if (!pick) return;
        const current = collected.get(index);
        if (!current) {
            collected.set(index, { pick, conflicted: false });
            return;
        }
        if (current.pick !== pick) current.conflicted = true;
    };

    for (let i = 0; i < pairCount; i += 1) {
        const entry = key[i];
        if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id) continue;
        entries[i] = entry;

        // The judge sees displayed pair numbers 1..N, so numeric labels bind only to displayed positions and
        // never fall back to a stored pair id (including unmatched or out-of-range numbers).
        const positionPick = readPick(String(i + 1));
        if (positionPick) collect(i, positionPick);

        // Stored-id keys are a non-numeric fallback only; numeric stored ids are reserved for displayed positions.
        if (!isNumericAnswerKey(entry.id)) {
            const idPick = readPick(entry.id);
            if (idPick) collect(i, idPick);
        }
    }

    for (let i = 0; i < pairCount; i += 1) {
        const entry = entries[i];
        if (!entry) continue;
        const state = collected.get(i);
        if (!state || state.conflicted) continue;
        if (hasOwn(answers, entry.id)) continue;
        answers[entry.id] = state.pick;
    }
    return answers;
}

function callJudge(judge, prompt, judgeOptions, timeoutMs) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('judge_timeout'));
        }, timeoutMs);
        Promise.resolve()
            .then(() => judge(prompt, judgeOptions))
            .then(
                (value) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    resolve(value);
                },
                () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    reject(new Error('judge_error'));
                }
            );
    });
}

function strictCount(value, max) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (Math.floor(value) !== value || value < 0) return null;
    if (max !== undefined && value > max) return null;
    return value;
}

function roundPercent(value) {
    return Math.round(value * 10) / 10;
}

function normalizeScore(scored, pairCount) {
    if (!isRecord(scored)) return null;
    const judged = strictCount(scored.judged, pairCount);
    if (judged === null) return null;
    const fooled = strictCount(scored.fooled, judged);
    if (fooled === null) return null;
    const realCorrect = judged - fooled;
    const realism = judged > 0 ? roundPercent((fooled / judged) * 100) : null;
    const judgeAccuracy = judged > 0 ? roundPercent((realCorrect / judged) * 100) : null;
    return {
        pairs: pairCount,
        judged,
        fooled,
        real_correct: realCorrect,
        realism,
        judge_accuracy: judgeAccuracy,
    };
}

/**
 * Build a blind-realism admin report from real/bot windows.
 *
 * @param {object} [options]
 * @param {Array<{id?: string, real: string[]|string, bot: string[]|string}>} [options.windows] explicit windows;
 *   when the property is present it is used and no window reader is loaded or called.
 * @param {number|string} [options.channelUserId] channel passed to a reader when `windows` is omitted.
 * @param {Function} options.judge required `async (prompt, { maxTokens, timeoutMs }) => object|string`.
 * @param {object} [options.deps] injected helpers: `{ buildPairs, judgePrompt, scoreAnswers, readWindows }`.
 * @param {number} [options.maxWindows] 1..25 windows (default 10).
 * @param {number} [options.maxLines] 1..20 lines per side (default 8).
 * @param {number} [options.maxChars] 1..1000 chars per line (default 400).
 * @param {number} [options.seed] deterministic pairing seed (default 1).
 * @param {number} [options.maxTokens] judge token budget passed through (default 400, max 2000).
 * @param {number} [options.timeoutMs] judge timeout (default 15000, max 60000).
 * @param {Date|number|string|Function} [options.now] clock for `generated_at`.
 * @param {string[]} [options.botNames] optional names handed to the default window reader for anonymization.
 * @returns {Promise<object>} safe aggregate-only report; never throws for malformed inputs or failing deps.
 */
async function runBuildReport(options) {
    const opts = isRecord(options) ? options : {};
    const deps = isRecord(opts.deps) ? opts.deps : {};
    const judge = typeof opts.judge === 'function' ? opts.judge : null;
    if (!judge) return failure('judge_unavailable');

    const bounds = normalizeBounds(opts);
    const generatedAt = formatGeneratedAt(opts.now);
    const helpers = resolveHelpers(opts, deps);
    if (!helpers) return failure('helpers_unavailable');

    let rawWindows;
    if (hasOwn(opts, 'windows')) {
        rawWindows = opts.windows;
    } else {
        const reader = resolveWindowsReader(opts, deps);
        if (!reader) return failure('helpers_unavailable');
        const readOptions = {
            windowLines: bounds.maxLines,
            maxWindows: bounds.maxWindows,
            maxLineChars: bounds.maxChars,
        };
        const botNames = normalizeBotNames(opts.botNames);
        if (botNames.length) readOptions.botNames = botNames;
        try {
            rawWindows = await reader(opts.channelUserId, readOptions);
        } catch {
            rawWindows = [];
        }
    }

    let windows;
    try {
        windows = normalizeWindows(rawWindows, bounds);
    } catch {
        windows = [];
    }

    const base = {
        ok: true,
        realism: null,
        judge_accuracy: null,
        pairs: 0,
        judged: 0,
        fooled: 0,
        real_correct: 0,
        generated_at: generatedAt,
        window_count: windows.length,
        line_limits: { max_lines: bounds.maxLines, max_chars: bounds.maxChars },
        max_windows: bounds.maxWindows,
        seed: bounds.seed,
        reason: null,
    };
    if (!windows.length) return { ...base, reason: 'no_pairs' };

    let built;
    try {
        built = helpers.buildPairs(windows, {
            seed: bounds.seed,
            maxLines: bounds.maxLines,
            maxChars: bounds.maxChars,
        });
    } catch {
        return failure('helper_failed');
    }
    const cleaned = cleanBuiltPairs(built, bounds);
    if (!cleaned) return failure('helper_failed');
    if (!cleaned.pairs.length) return { ...base, reason: 'no_pairs' };

    let prompt;
    try {
        prompt = helpers.judgePrompt(cleaned.pairs);
    } catch {
        return failure('helper_failed');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) return failure('helper_failed');

    let judgeRaw;
    let judgeFailed = false;
    try {
        judgeRaw = await callJudge(
            judge,
            prompt,
            { maxTokens: bounds.maxTokens, timeoutMs: bounds.timeoutMs },
            bounds.timeoutMs
        );
    } catch {
        judgeFailed = true;
    }

    let parsed = null;
    let parseFailed = judgeFailed;
    if (!judgeFailed) {
        parsed = parseJudgeAnswerObject(judgeRaw);
        if (!parsed) parseFailed = true;
    }

    let answers;
    try {
        answers = resolveAnswers(cleaned.key, parsed);
    } catch {
        answers = Object.create(null);
        parseFailed = true;
    }

    let scored;
    try {
        scored = helpers.scoreAnswers(cleaned.key, answers);
    } catch {
        return failure('score_failed');
    }
    const result = normalizeScore(scored, cleaned.pairs.length);
    if (!result) return failure('score_failed');

    const reason = result.judged > 0 ? null : (parseFailed ? 'judge_failed' : 'no_judged_pairs');
    return {
        ...base,
        ...result,
        reason,
    };
}

async function buildRealismAdminReport(options = {}) {
    try {
        return await runBuildReport(options);
    } catch {
        return failure('helper_failed');
    }
}

function nonNegativeInteger(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (Math.floor(value) !== value || value < 0 || value > MAX_SAFE_COUNT) return null;
    return value;
}

function percentValue(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (value < 0 || value > 100) return null;
    return roundPercent(value);
}

function safeLineLimits(value) {
    if (!isRecord(value)) return null;
    const maxLines = nonNegativeInteger(value.max_lines);
    const maxChars = nonNegativeInteger(value.max_chars);
    if (maxLines === null || maxChars === null) return null;
    return { max_lines: maxLines, max_chars: maxChars };
}

/** Whitelist-clone a report into the safe aggregate-only model, dropping every unknown field. */
function sanitizeRealismAdminReport(report) {
    try {
        if (!isRecord(report)) return failure('invalid_report');
        if (report.ok !== true) {
            const reason = typeof report.reason === 'string' && FAILURE_REASONS.has(report.reason)
                ? report.reason
                : 'invalid_report';
            return failure(reason);
        }
        const reason = typeof report.reason === 'string' && REPORT_REASONS.has(report.reason)
            ? report.reason
            : null;
        const generatedAt = normalizeGeneratedAt(report.generated_at);
        return {
            ok: true,
            realism: percentValue(report.realism),
            judge_accuracy: percentValue(report.judge_accuracy),
            pairs: nonNegativeInteger(report.pairs),
            judged: nonNegativeInteger(report.judged),
            fooled: nonNegativeInteger(report.fooled),
            real_correct: nonNegativeInteger(report.real_correct),
            generated_at: generatedAt,
            window_count: nonNegativeInteger(report.window_count),
            line_limits: safeLineLimits(report.line_limits),
            max_windows: nonNegativeInteger(report.max_windows),
            seed: nonNegativeInteger(report.seed),
            reason,
        };
    } catch {
        return failure('invalid_report');
    }
}

function jsonEncode(value) {
    return JSON.stringify(value, null, 2)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function formatRealismAdminJson(report) {
    try {
        return jsonEncode(sanitizeRealismAdminReport(report));
    } catch {
        return jsonEncode(failure('invalid_report'));
    }
}

function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => {
        if (ch === '&') return '&amp;';
        if (ch === '<') return '&lt;';
        if (ch === '>') return '&gt;';
        if (ch === '"') return '&quot;';
        return '&#39;';
    });
}

function percentLabel(value) {
    const pct = percentValue(value);
    if (pct === null) return null;
    return `${Number.isInteger(pct) ? String(pct) : pct.toFixed(1)}%`;
}

function countLabel(value) {
    const count = nonNegativeInteger(value);
    return count === null ? '—' : String(count);
}

function metricHtml(label, valueHtml) {
    return `<div class="ov-admin-realism-metric"><dt>${escapeHtml(label)}</dt><dd>${valueHtml}</dd></div>`;
}

function reportReasonMessage(reason) {
    if (reason === 'no_pairs') return 'No paired windows yet.';
    if (reason === 'no_judged_pairs') return 'The judge did not return a usable pick for any pair.';
    if (reason === 'judge_failed') return 'The judge did not answer with usable picks.';
    return '';
}

function failureReasonMessage(reason) {
    if (reason === 'helpers_unavailable') return 'Realism scoring helpers are not available yet.';
    if (reason === 'judge_unavailable') return 'No judge is configured for realism scoring.';
    if (reason === 'helper_failed') return 'The realism test could not be built.';
    if (reason === 'score_failed') return 'The judge answers could not be scored.';
    return 'The realism report is not available.';
}

function generatedHtml(generatedAt) {
    const canonical = normalizeGeneratedAt(generatedAt);
    if (!canonical) {
        return '<span class="ov-admin-realism-time">unknown</span>';
    }
    const safe = escapeHtml(canonical);
    return `<time datetime="${safe}">${safe}</time>`;
}

function renderAvailableCard(report) {
    const realism = percentLabel(report.realism);
    const scoreText = realism === null ? 'not enough judged pairs' : realism;
    const accuracy = percentLabel(report.judge_accuracy);
    const reasonText = reportReasonMessage(report.reason);
    const reasonHtml = reasonText
        ? `<p class="ov-admin-realism-status" role="status">${escapeHtml(reasonText)}</p>`
        : '';

    const meta = [`Generated ${generatedHtml(report.generated_at)}`];
    const windowCount = nonNegativeInteger(report.window_count);
    if (windowCount !== null) {
        meta.push(`${windowCount} ${windowCount === 1 ? 'window' : 'windows'}`);
    }

    return '<section class="ov-admin-realism-card" aria-label="Realism score">'
        + '<h3 class="ov-admin-realism-card-title">Realism score</h3>'
        + `<p class="ov-admin-realism-score"><span class="ov-admin-realism-value">${escapeHtml(scoreText)}</span></p>`
        + '<dl class="ov-admin-realism-metrics">'
        + metricHtml('Judge accuracy', escapeHtml(accuracy === null ? '—' : accuracy))
        + metricHtml('Pairs', escapeHtml(countLabel(report.pairs)))
        + metricHtml('Judged', escapeHtml(countLabel(report.judged)))
        + metricHtml('Fooled', escapeHtml(countLabel(report.fooled)))
        + '</dl>'
        + reasonHtml
        + `<p class="ov-admin-realism-meta">${meta.join(' &middot; ')}</p>`
        + '<p class="ov-admin-realism-note">Reported only; never used to gate AI viewers.</p>'
        + '</section>';
}

function renderUnavailableCard(reason) {
    return '<section class="ov-admin-realism-card ov-admin-realism-card--unavailable" aria-label="Realism score">'
        + '<h3 class="ov-admin-realism-card-title">Realism score</h3>'
        + `<p class="ov-admin-realism-status">${escapeHtml(failureReasonMessage(reason))}</p>`
        + '<p class="ov-admin-realism-note">Reported only; never used to gate AI viewers.</p>'
        + '</section>';
}

/** Pure safe HTML for a compact realism card; all dynamic values are whitelisted or escaped. */
function renderRealismAdminCard(report) {
    try {
        const safe = sanitizeRealismAdminReport(report);
        if (safe.ok !== true) return renderUnavailableCard(safe.reason);
        return renderAvailableCard(safe);
    } catch {
        return renderUnavailableCard('invalid_report');
    }
}

/** Pure safe HTML for the full admin report section (header, description and card). */
function renderRealismAdminReport(report) {
    try {
        const card = renderRealismAdminCard(report);
        return '<article class="ov-admin-realism-report" aria-label="AI viewer realism report">'
            + '<header class="ov-admin-realism-header">'
            + '<h2 class="ov-admin-realism-title">AI viewer realism report</h2>'
            + '<p class="ov-admin-realism-description">Blind pairs of a real-chat window and a bot window, judged by a model. Reported only; never used to gate AI viewers.</p>'
            + '</header>'
            + card
            + '</article>';
    } catch {
        return '<article class="ov-admin-realism-report" aria-label="AI viewer realism report">'
            + '<h2 class="ov-admin-realism-title">AI viewer realism report</h2>'
            + '<p class="ov-admin-realism-status">The realism report is not available.</p>'
            + '</article>';
    }
}

module.exports = {
    buildRealismAdminReport,
    sanitizeRealismAdminReport,
    formatRealismAdminJson,
    renderRealismAdminCard,
    renderRealismAdminReport,
    LIMITS,
};
