'use strict';

/**
 * Bounded real-chat style source for AI viewers (plan-ai-viewers-1219, "Style from the real channel").
 * Owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic
 * and not less spammy and more reactiony, and also like use all the AI features and analysis and
 * transcriptions and all the other data together."
 *
 * Reads a channel's recent human chat through chat-reads.channelMessages and emits plain message
 * strings for style.js's channelStyle(). No usernames, ids or row objects leave this module. It
 * makes no outbound request of its own; the existing Chat client does the read.
 */

const MAX_ROWS = 2000;
const MAX_CHARS = 500;
const MAX_CHANNELS = 1000;
const DEFAULT_MAX_ROWS = 500;
const DEFAULT_MAX_CHARS = 500;
const DEFAULT_TTL_MS = 5 * 60_000;
const CHAT_LIMIT_MIN = 40;
const CHAT_LIMIT_MAX = 500;

function positiveInt(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.floor(n);
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function flag(value) {
    return value === true || value === 1 || value === '1' || value === 'true';
}

function botNameSet(botNames) {
    const set = new Set();
    if (botNames == null) return set;
    let list;
    if (typeof botNames === 'string') list = [botNames];
    else if (typeof botNames[Symbol.iterator] === 'function') list = botNames;
    else return set;
    for (const name of list) {
        if (name == null) continue;
        const key = String(name).trim().toLowerCase();
        if (key) set.add(key);
    }
    return set;
}

function canonicalBotKey(bots) {
    return Array.from(bots).sort().join(',');
}

function isAiOrBot(row, bots) {
    if (typeof row !== 'object' || row === null) return false;
    if (flag(row.is_ai) || flag(row.is_bot) || flag(row.isBot) || flag(row.is_ai_viewer) || flag(row.fromAi)) return true;
    if (row.source_platform === 'ai' || row.origin === 'ai' || row.kind === 'ai') return true;
    if (row.frame && typeof row.frame === 'object' && row.frame.is_ai === true) return true;
    if (bots.size) {
        const username = row.username == null ? '' : String(row.username).trim().toLowerCase();
        if (username && bots.has(username)) return true;
    }
    return false;
}

function cleanText(raw, maxChars) {
    if (typeof raw !== 'string') return '';
    const text = raw
        .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text || text.length > maxChars) return '';
    return text;
}

function textOf(row) {
    if (typeof row === 'string') return row;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return '';
    const raw = row.message ?? row.text ?? row.body;
    return typeof raw === 'string' ? raw : '';
}

function numericId(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const raw = row.id;
    if (raw == null || raw === '' || typeof raw === 'boolean') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

/**
 * Pure: recent human chat as plain strings, oldest -> newest. AI/bot rows, deleted rows, malformed
 * rows and rows whose cleaned text is empty or longer than maxChars are dropped. Numeric-id rows
 * are ordered ascending by id; rows without numeric ids keep their input order. Only the newest
 * maxRows are kept.
 */
function normalizeStyleRows(rows, opts = {}) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const maxRows = clamp(positiveInt(options.maxRows, DEFAULT_MAX_ROWS), 1, MAX_ROWS);
    const maxChars = clamp(positiveInt(options.maxChars, DEFAULT_MAX_CHARS), 1, MAX_CHARS);
    const bots = botNameSet(options.botNames);
    if (!Array.isArray(rows) || !rows.length) return [];

    const indexed = rows.map((row, index) => ({ row, index, id: numericId(row) }));
    const ordered = indexed.every((item) => item.id != null)
        ? indexed.slice().sort((a, b) => (a.id - b.id) || (a.index - b.index))
        : indexed;

    const out = [];
    for (const item of ordered) {
        const row = item.row;
        if (typeof row === 'string') {
            const text = cleanText(row, maxChars);
            if (text) out.push(text);
            continue;
        }
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        if (isAiOrBot(row, bots)) continue;
        if (flag(row.deleted) || flag(row.is_deleted)) continue;
        const text = cleanText(textOf(row), maxChars);
        if (text) out.push(text);
    }
    return out.length > maxRows ? out.slice(out.length - maxRows) : out;
}

/**
 * Bounded per-channel cache over a Chat reader. The default reader is chat-reads.channelMessages,
 * required lazily only when rows() actually needs to refresh. Failed or non-array reads keep the
 * last good rows for that key (stale-while-error); an empty successful read resets the entry to [].
 */
function createStyleSource(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const ttlMs = Number.isFinite(Number(opts.ttlMs)) && Number(opts.ttlMs) >= 0 ? Number(opts.ttlMs) : DEFAULT_TTL_MS;
    const baseRows = clamp(positiveInt(opts.maxRows, DEFAULT_MAX_ROWS), 1, MAX_ROWS);
    const maxChars = clamp(positiveInt(opts.maxChars, DEFAULT_MAX_CHARS), 1, MAX_CHARS);
    const maxChannels = clamp(positiveInt(opts.maxChannels, 100), 1, MAX_CHANNELS);
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    let reader = typeof opts.readMessages === 'function' ? opts.readMessages : null;
    const cache = new Map();

    function read(channelId, limit) {
        if (!reader) {
            const chatReads = require('../../chat/chat-reads');
            reader = (id, lim) => chatReads.channelMessages(Number(id), lim);
        }
        return reader(channelId, limit);
    }

    function keyFor(channelId, bots) {
        const botKey = canonicalBotKey(bots);
        return botKey ? `${channelId}|${botKey}` : String(channelId);
    }

    function store(key, channelId, rows, fetchMax) {
        if (cache.has(key)) cache.delete(key);
        cache.set(key, { channelId, fetchMax, rows, at: Number(now()) || 0 });
        while (cache.size > maxChannels) {
            const oldest = cache.keys().next().value;
            cache.delete(oldest);
        }
    }

    function trim(rows, requested) {
        return rows.length > requested ? rows.slice(rows.length - requested) : rows.slice();
    }

    async function rows(channelUserId, callOptions = {}) {
        const id = Number(channelUserId);
        if (!Number.isInteger(id) || id <= 0) return [];
        const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
        const requested = callOpts.maxRows == null
            ? baseRows
            : clamp(positiveInt(callOpts.maxRows, baseRows), 1, MAX_ROWS);
        const bots = botNameSet(callOpts.botNames);
        const key = keyFor(id, bots);
        const entry = cache.get(key);
        const at = Number(now()) || 0;

        if (entry && (at - entry.at) < ttlMs && requested <= entry.fetchMax) {
            return trim(entry.rows, requested);
        }

        const limit = Math.min(CHAT_LIMIT_MAX, Math.max(CHAT_LIMIT_MIN, requested));
        let raw = null;
        try {
            raw = await read(id, limit);
        } catch {
            raw = null;
        }
        if (!Array.isArray(raw)) {
            const fallback = cache.get(key);
            return fallback ? trim(fallback.rows, requested) : [];
        }

        const normalized = normalizeStyleRows(raw, { botNames: bots, maxRows: requested, maxChars });
        store(key, id, normalized, requested);
        return normalized.slice();
    }

    function invalidate(channelUserId) {
        const id = Number(channelUserId);
        if (!Number.isInteger(id) || id <= 0) return;
        for (const [key, entry] of cache) {
            if (entry.channelId === id) cache.delete(key);
        }
    }

    function clear() {
        cache.clear();
    }

    function size() {
        return cache.size;
    }

    return { rows, invalidate, clear, size };
}

module.exports = {
    normalizeStyleRows,
    createStyleSource,
    MAX_ROWS,
    MAX_CHARS,
};
