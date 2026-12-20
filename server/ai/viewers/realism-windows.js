'use strict';

/**
 * AI viewers realism score windows (plan-ai-viewers-1219, V4): build the real-chat and viewer-bot windows that
 * server/ai/viewers/realism.js (Live#1620) compares blindly through makeBlindPairs().
 *
 * Owner ask (12-19): "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all the
 * other data together."
 *
 * Read-only: builds windows from chat rows and lazily reads channel messages. No outbound fetch, no DB writes,
 * no UI. Judging and admin wiring wait on Live#1620 and the engine/admin PRs.
 */

const MAX_USERNAME_CHARS = 40;
const CHAT_READ_LIMIT = 500;
const DEFAULT_WINDOW_LINES = 8;
const DEFAULT_MAX_WINDOWS = 10;
const DEFAULT_MAX_ROWS = 1000;
const DEFAULT_MAX_LINE_CHARS = 120;

// Keep every caller-supplied bound finite and modest so no loop or array can grow without limit.
const BOUNDS = {
    windowLines: { fallback: DEFAULT_WINDOW_LINES, max: 200 },
    maxWindows: { fallback: DEFAULT_MAX_WINDOWS, max: 100 },
    maxRows: { fallback: DEFAULT_MAX_ROWS, max: 10000 },
    maxLineChars: { fallback: DEFAULT_MAX_LINE_CHARS, max: 1000 },
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const WHITESPACE = /\s+/g;

function boundedInt(value, fallback, max) {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return Math.min(fallback, max);
    const whole = Math.floor(n);
    if (whole < 1) return Math.min(fallback, max);
    return Math.min(whole, max);
}

function normalizeOptions(rawOptions) {
    const opts = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions) ? rawOptions : {};
    return {
        opts,
        windowLines: boundedInt(opts.windowLines, BOUNDS.windowLines.fallback, BOUNDS.windowLines.max),
        maxWindows: boundedInt(opts.maxWindows, BOUNDS.maxWindows.fallback, BOUNDS.maxWindows.max),
        maxRows: boundedInt(opts.maxRows, BOUNDS.maxRows.fallback, BOUNDS.maxRows.max),
        maxLineChars: boundedInt(opts.maxLineChars, BOUNDS.maxLineChars.fallback, BOUNDS.maxLineChars.max),
    };
}

function cleanText(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    return String(value).replace(CONTROL_CHARS, ' ').replace(WHITESPACE, ' ').trim();
}

function isAiName(value) {
    return typeof value === 'string' && value.trim().toLowerCase() === 'ai';
}

function isBotRow(row, botNames) {
    if (row.isBot || row.is_ai || row.is_bot || row.fromAi || row.is_ai_viewer) return true;
    if (isAiName(row.source_platform) || isAiName(row.origin) || isAiName(row.kind)) return true;
    if (row.frame && typeof row.frame === 'object' && row.frame.is_ai === true) return true;
    const username = cleanText(row.username).toLowerCase();
    return Boolean(username) && botNames.has(username);
}

function hasNumericId(id) {
    if (typeof id === 'number') return Number.isFinite(id);
    if (typeof id === 'string' && id.trim() !== '') return Number.isFinite(Number(id));
    return false;
}

function formatLine(row, maxLineChars) {
    const rawText = row.message ?? row.text ?? row.body;
    const text = cleanText(rawText);
    if (!text) return '';
    const username = cleanText(row.username).slice(0, MAX_USERNAME_CHARS).trim();
    const line = username ? `${username}: ${text}` : text;
    return line.slice(0, maxLineChars).trim();
}

/** Consecutive full windows of `windowLines` lines; any older partial group is dropped, newest kept, chronological. */
function fullWindows(lines, windowLines, maxWindows) {
    const complete = Math.floor(lines.length / windowLines);
    if (!complete) return [];
    const offset = lines.length - complete * windowLines;
    const count = Math.min(complete, maxWindows);
    const first = complete - count;
    const windows = [];
    for (let i = 0; i < count; i += 1) {
        const start = offset + (first + i) * windowLines;
        windows.push(lines.slice(start, start + windowLines));
    }
    return windows;
}

function normalizeBotNames(rawNames) {
    const names = new Set();
    const list = Array.isArray(rawNames) ? rawNames : [];
    const limit = Math.min(list.length, 1000);
    for (let i = 0; i < limit; i += 1) {
        const name = cleanText(list[i]).toLowerCase();
        if (name) names.add(name);
    }
    return names;
}

/**
 * @param {Array<object>} rows chat rows (oldest→newest or any order with numeric ids)
 * @param {{ botNames?: string[], windowLines?: number, maxWindows?: number, maxRows?: number, maxLineChars?: number }} options
 * @returns {Array<{ id: string, real: string[], bot: string[] }>}
 */
function buildRealismWindows(rows, options = {}) {
    try {
        if (!Array.isArray(rows)) return [];
        const bounds = normalizeOptions(options);
        const botNames = normalizeBotNames(bounds.opts.botNames);

        // Scan at most a bounded newest slice of the input, then keep only well-formed, non-deleted rows.
        const scanStart = Math.max(0, rows.length - BOUNDS.maxRows.max);
        const kept = [];
        for (let i = scanStart; i < rows.length; i += 1) {
            const row = rows[i];
            if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
            if (row.deleted || row.is_deleted) continue;
            kept.push({ row, index: i });
        }
        if (!kept.length) return [];

        const allNumericIds = kept.every((entry) => hasNumericId(entry.row.id));
        if (allNumericIds) {
            kept.sort((a, b) => Number(a.row.id) - Number(b.row.id) || a.index - b.index);
        }
        const newest = kept.slice(-bounds.maxRows);

        const realLines = [];
        const botLines = [];
        for (let i = 0; i < newest.length; i += 1) {
            const row = newest[i].row;
            const line = formatLine(row, bounds.maxLineChars);
            if (!line) continue;
            if (isBotRow(row, botNames)) botLines.push(line);
            else realLines.push(line);
        }

        const realWindows = fullWindows(realLines, bounds.windowLines, bounds.maxWindows);
        const botWindows = fullWindows(botLines, bounds.windowLines, bounds.maxWindows);
        const pairs = Math.min(realWindows.length, botWindows.length);
        if (!pairs) return [];

        const out = [];
        for (let i = 0; i < pairs; i += 1) {
            out.push({ id: `window-${i + 1}`, real: realWindows[i], bot: botWindows[i] });
        }
        return out;
    } catch {
        return [];
    }
}

/**
 * Read a channel's newest chat rows and turn them into blind realism windows.
 * `readMessages(channelUserId, { limit })` defaults to Chat's bounded channelMessages() read.
 */
async function readRealismWindows(channelUserId, options = {}) {
    const numericId = typeof channelUserId === 'number'
        ? channelUserId
        : typeof channelUserId === 'string' && channelUserId.trim() !== '' ? Number(channelUserId) : NaN;
    if (!Number.isFinite(numericId) || !Number.isInteger(numericId) || numericId <= 0) return [];

    try {
        const bounds = normalizeOptions(options);
        const limit = Math.min(bounds.maxRows, CHAT_READ_LIMIT);
        const readMessages = bounds.opts.readMessages === undefined || bounds.opts.readMessages === null
            ? async (id, { limit: readLimit }) => {
                const chatReads = require('../../chat/chat-reads');
                return chatReads.channelMessages(Number(id), readLimit);
            }
            : bounds.opts.readMessages;
        if (typeof readMessages !== 'function') return [];
        const rows = await readMessages(channelUserId, { limit });
        if (!Array.isArray(rows)) return [];
        return buildRealismWindows(rows, { ...bounds.opts, maxRows: bounds.maxRows });
    } catch {
        return [];
    }
}

module.exports = { buildRealismWindows, readRealismWindows };
