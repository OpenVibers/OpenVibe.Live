'use strict';

/**
 * AI viewers realism score windows (plan-ai-viewers-1219, V4): build the real-chat and viewer-bot windows that
 * server/ai/viewers/realism.js (Live#1620) compares blindly through makeBlindPairs().
 *
 * Owner ask (12-19): "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all the
 * other data together."
 *
 * Input schema (Real Chat rows):
 *   - Eligible human viewer lines: message_type absent/chat, a native sender (user_id/anon_id/username) on a native
 *     or known human relay platform (source_platform null/empty, twitch, kick, youtube/yt, rs/robotstreamer, cam,
 *     openvibe), with no AI/bot/assistant provenance and no hidden/deleted/expired flags.
 *   - Verified AI viewer lines: message_type absent/chat, explicit AI/bot provenance (is_ai, is_ai_viewer, isBot,
 *     is_bot, fromAi, frame.is_ai, source_platform/origin/kind 'ai', metadata.bot/bot_id/source ambient|clone, or
 *     a botNames match) and not a Vibe assistant reply.
 *   - Excluded from BOTH sides: Vibe assistant replies (source_platform 'ai' with metadata.source 'vibe-voice',
 *     username 'Vibe', assistant flags/roles), donations/system/moderation/other message types, deleted,
 *     filtered, hidden, expired (auto_delete_at in the past) or ambiguous rows.
 *
 * Pairing: rows are grouped by stream/broadcast identity (stream_id/streamId/broadcast_id/broadcastId, then a
 * channel id fallback; missing ids form one deterministic group and never mix with explicit ids). Only complete
 * full windows inside one group are paired; the newest group with complete pairs (newest timestamp, else newest
 * numeric id, else newest row position) is returned, so bot and real lines from different broadcasts never pair.
 * Output lines are anonymous plain message text (no handles, no (AI)/[AI] labels) and window ids are numeric
 * strings ("1", "2", ...) matching Live#1620's makeBlindPairs() keys and numeric judge answers.
 *
 * Read-only: builds windows from chat rows and lazily reads fresh channel messages directly from Chat's typed
 * client (no chat-reads cache, so deletions and outages never serve stale data). No DB writes, no UI, no outbound
 * fetch beyond the injected/default Chat read. Judging and admin wiring wait on Live#1620 and the engine/admin PRs.
 */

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

const HUMAN_PLATFORMS = new Set(['twitch', 'kick', 'youtube', 'yt', 'rs', 'robotstreamer', 'cam', 'openvibe', 'live', 'native', 'web', 'site']);
const HUMAN_TOKENS = new Set(['human', 'chat', 'viewer', 'user', 'native', 'openvibe', 'live', 'web', 'site']);
const AI_TOKENS = new Set(['ai', 'bot', 'ai viewer', 'ai-viewer', 'ai_viewer', 'viewer-bot', 'viewer_bot', 'ai-bot', 'ai_bot']);
const ASSISTANT_SOURCES = new Set(['vibe-voice', 'vibe', 'vibe-assistant', 'vibe_assistant', 'assistant']);

const AI_LABEL_ALTERNATION = 'ai\\s*viewer|ai\\s*bot|ai|bot';
const LEADING_NAMED_LABEL = new RegExp(`^\\s*[^:\\n]{1,64}?\\s*(?:\\((?:${AI_LABEL_ALTERNATION})\\)|\\[(?:${AI_LABEL_ALTERNATION})\\])\\s*:\\s*`, 'i');
const LEADING_LABEL = new RegExp(`^\\s*(?:\\[(?:${AI_LABEL_ALTERNATION})\\]|\\((?:${AI_LABEL_ALTERNATION})\\)|(?:${AI_LABEL_ALTERNATION})\\s*:)\\s*`, 'i');
const INLINE_LABEL = new RegExp(`\\s*(?:\\[(?:${AI_LABEL_ALTERNATION})\\]|\\((?:${AI_LABEL_ALTERNATION})\\))\\s*`, 'gi');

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

function token(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** true/false for honest booleans and 0/1 strings; null for an ambiguous flag value. */
function parseFlag(value) {
    if (value === undefined || value === null || value === '') return false;
    if (value === true || value === 1) return true;
    if (value === false || value === 0) return false;
    if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        if (s === 'true' || s === '1') return true;
        if (s === 'false' || s === '0') return false;
    }
    return null;
}

function flagTrue(value) {
    return parseFlag(value) === true;
}

function parseMetadata(row) {
    let meta = row.metadata;
    if (typeof meta === 'string') {
        const trimmed = meta.trim();
        if (!trimmed) return null;
        try {
            meta = JSON.parse(trimmed);
        } catch {
            return null;
        }
    }
    return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
}

function parseTimestamp(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (value == null) return NaN;
    const s = String(value).trim();
    if (!s) return NaN;
    const iso = /[TtZz]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
    const at = Date.parse(iso);
    return Number.isFinite(at) ? at : NaN;
}

function isHiddenRow(row) {
    for (const key of ['deleted', 'is_deleted', 'is_filtered', 'filtered', 'removed', 'is_removed', 'hidden', 'is_hidden']) {
        const flag = parseFlag(row[key]);
        if (flag === true || flag === null) return true;
    }
    for (const key of ['deleted_at', 'removed_at', 'hidden_at']) {
        const value = row[key];
        if (value != null && String(value).trim() !== '') return true;
    }
    if (row.auto_delete_at != null && String(row.auto_delete_at).trim() !== '') {
        const at = parseTimestamp(row.auto_delete_at);
        if (!Number.isFinite(at) || at <= Date.now()) return true;
    }
    return false;
}

function isAiToken(value) {
    return AI_TOKENS.has(token(value));
}

function isAssistantRow(row, meta) {
    if (flagTrue(row.is_assistant) || flagTrue(row.isAssistant) || flagTrue(row.assistant)) return true;
    if (meta && (flagTrue(meta.assistant) || flagTrue(meta.is_assistant) || flagTrue(meta.isAssistant))) return true;
    const rowSource = token(row.source);
    const metaSource = token(meta && meta.source);
    if (ASSISTANT_SOURCES.has(rowSource) || ASSISTANT_SOURCES.has(metaSource)) return true;
    if (metaSource.startsWith('vibe')) return true;
    if (token(row.role) === 'assistant' || token(row.kind) === 'assistant' || token(row.origin) === 'assistant') return true;
    if (token(meta && meta.role) === 'assistant' || token(meta && meta.kind) === 'assistant' || token(meta && meta.origin) === 'assistant') return true;
    if (cleanText(row.username).toLowerCase() === 'vibe') return true;
    return false;
}

function hasAmbiguousSignal(row, meta) {
    const fields = [
        row.is_ai, row.isAI, row.isBot, row.is_bot, row.is_ai_viewer, row.isAiViewer, row.fromAi, row.from_ai,
        row.is_viewer_bot, row.isViewerBot, row.bot, row.is_assistant, row.isAssistant, row.assistant,
    ];
    for (const value of fields) if (parseFlag(value) === null) return true;
    if (row.frame && typeof row.frame === 'object' && !Array.isArray(row.frame)) {
        if (parseFlag(row.frame.is_ai) === null || parseFlag(row.frame.isBot) === null) return true;
    }
    if (meta) {
        for (const value of [meta.bot, meta.is_ai, meta.is_bot, meta.isBot, meta.assistant, meta.is_assistant, meta.isAssistant]) {
            if (parseFlag(value) === null) return true;
        }
    }
    return false;
}

function hasBotSignal(row, meta) {
    const flags = [row.isBot, row.is_bot, row.is_ai, row.isAI, row.is_ai_viewer, row.isAiViewer, row.fromAi, row.from_ai, row.is_viewer_bot, row.isViewerBot, row.bot];
    for (const value of flags) if (flagTrue(value)) return true;
    if (row.frame && typeof row.frame === 'object' && !Array.isArray(row.frame)) {
        if (flagTrue(row.frame.is_ai) || flagTrue(row.frame.isBot)) return true;
    }
    if (isAiToken(row.source_platform) || isAiToken(row.origin) || isAiToken(row.kind)) return true;
    if (meta) {
        if (flagTrue(meta.bot) || flagTrue(meta.is_ai) || flagTrue(meta.is_bot) || flagTrue(meta.isBot)) return true;
        if (meta.bot_id != null && String(meta.bot_id).trim() !== '') return true;
        if (meta.botId != null && String(meta.botId).trim() !== '') return true;
        const source = token(meta.source);
        if (source === 'ambient' || source === 'clone') return true;
        if (isAiToken(meta.kind) || isAiToken(meta.origin)) return true;
    }
    return false;
}

function hasSenderIdentity(row) {
    if (cleanText(row.username)) return true;
    if (cleanText(row.anon_id)) return true;
    const uid = typeof row.user_id === 'number' ? row.user_id : Number(row.user_id);
    return Number.isFinite(uid) && uid > 0;
}

/**
 * Classify a row as 'real', 'bot' or null (excluded). Only eligible human chat lines and verified viewer-bot
 * lines qualify; assistant, donation/system/moderation, hidden and ambiguous rows are excluded from both sides.
 */
function classifyRow(row, botNames) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    if (isHiddenRow(row)) return null;

    const messageType = token(row.message_type);
    if (messageType && messageType !== 'chat') return null;

    const meta = parseMetadata(row);
    if (isAssistantRow(row, meta)) return null;
    if (hasAmbiguousSignal(row, meta)) return null;
    if (!hasSenderIdentity(row)) return null;

    const role = token(row.role);
    if (role === 'assistant' || role === 'system' || role === 'bot' || role === 'moderation') return null;
    const metaKind = token(meta && meta.kind);
    if (metaKind === 'donation' || metaKind === 'goal-reached' || metaKind === 'system' || metaKind === 'moderation' || metaKind === 'assistant') return null;

    const source = token(row.source_platform);
    const origin = token(row.origin);
    const kind = token(row.kind);

    const knownAiSource = isAiToken(source) || isAiToken(origin) || isAiToken(kind);
    const knownHumanSource = source === '' || HUMAN_PLATFORMS.has(source);
    const knownHumanOrigin = origin === '' || HUMAN_TOKENS.has(origin);
    const knownHumanKind = kind === '' || HUMAN_TOKENS.has(kind);

    // Unknown provenance tokens are ambiguous: never silently count them as human or bot.
    if (!knownAiSource && !knownHumanSource) return null;
    if (!isAiToken(origin) && !knownHumanOrigin) return null;
    if (!isAiToken(kind) && !knownHumanKind) return null;

    const username = cleanText(row.username).toLowerCase();
    const botNameMatch = Boolean(username) && botNames.has(username);
    const botSignal = hasBotSignal(row, meta);
    const explicitHuman = origin === 'human' || origin === 'viewer' || origin === 'user' || kind === 'human'
        || (source !== '' && HUMAN_PLATFORMS.has(source));

    if (botSignal || botNameMatch) {
        // A row claiming both human and AI provenance is ambiguous, not a verified viewer bot.
        if (botSignal && explicitHuman) return null;
        if (botNameMatch && explicitHuman && !botSignal) return null;
        return 'bot';
    }

    if (!knownHumanSource || !knownHumanOrigin || !knownHumanKind) return null;
    return 'real';
}

function hasNumericId(id) {
    if (typeof id === 'number') return Number.isFinite(id);
    if (typeof id === 'string' && id.trim() !== '') return Number.isFinite(Number(id));
    return false;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripHandlePrefix(text, username) {
    const name = cleanText(username);
    if (!name) return text;
    const re = new RegExp(`^\\s*${escapeRegExp(name)}\\s*(?:\\((?:${AI_LABEL_ALTERNATION})\\)|\\[(?:${AI_LABEL_ALTERNATION})\\])?\\s*:\\s*`, 'i');
    return text.replace(re, '');
}

/** Anonymous plain text only: no username/handle, no (AI)/[AI] labels, whitespace/control collapsed and clipped. */
function formatLine(row, maxLineChars) {
    const rawText = row.message ?? row.text ?? row.body;
    let text = cleanText(rawText);
    if (!text) return '';
    text = stripHandlePrefix(text, row.username);
    text = text.replace(LEADING_NAMED_LABEL, '');
    let previous;
    do {
        previous = text;
        text = text.replace(LEADING_LABEL, '');
    } while (text !== previous);
    text = text.replace(INLINE_LABEL, ' ');
    text = cleanText(text);
    if (!text) return '';
    return text.slice(0, maxLineChars).trim();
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

function normalizeIdentity(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value > 0 ? String(value) : '';
    if (typeof value === 'string') {
        const text = value.trim();
        if (!text || text === '0') return '';
        return text;
    }
    return '';
}

/** Broadcast/stream grouping key; missing ids stay in their own deterministic group, never mixing with explicit ids. */
function groupKeyFor(row) {
    for (const field of ['stream_id', 'streamId', 'broadcast_id', 'broadcastId']) {
        const id = normalizeIdentity(row[field]);
        if (id) return `stream:${id}`;
    }
    for (const field of ['channel_id', 'channelId', 'channel_user_id']) {
        const id = normalizeIdentity(row[field]);
        if (id) return `channel:${id}`;
    }
    return 'none';
}

function rowTimestamp(row) {
    return parseTimestamp(row.timestamp ?? row.created_at ?? row.ts ?? row.at);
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

        // Scan at most a bounded newest slice of the input, then keep only well-formed, still-visible rows.
        const scanStart = Math.max(0, rows.length - BOUNDS.maxRows.max);
        const kept = [];
        for (let i = scanStart; i < rows.length; i += 1) {
            const row = rows[i];
            if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
            if (isHiddenRow(row)) continue;
            kept.push({ row, index: i });
        }
        if (!kept.length) return [];

        const allNumericIds = kept.every((entry) => hasNumericId(entry.row.id));
        if (allNumericIds) {
            kept.sort((a, b) => Number(a.row.id) - Number(b.row.id) || a.index - b.index);
        }
        const newest = kept.slice(-bounds.maxRows);

        const groups = new Map();
        for (let pos = 0; pos < newest.length; pos += 1) {
            const entry = newest[pos];
            const key = groupKeyFor(entry.row);
            let group = groups.get(key);
            if (!group) {
                group = { key, entries: [], latestTime: -Infinity, latestId: -Infinity, latestIndex: -1 };
                groups.set(key, group);
            }
            group.entries.push({ row: entry.row, pos });
            const at = rowTimestamp(entry.row);
            if (Number.isFinite(at) && at > group.latestTime) group.latestTime = at;
            if (hasNumericId(entry.row.id) && Number(entry.row.id) > group.latestId) group.latestId = Number(entry.row.id);
            if (pos > group.latestIndex) group.latestIndex = pos;
        }

        const groupList = Array.from(groups.values());
        const allHaveTime = groupList.every((group) => Number.isFinite(group.latestTime));
        const allHaveId = groupList.every((group) => Number.isFinite(group.latestId));
        groupList.sort((a, b) => {
            if (allHaveTime) return b.latestTime - a.latestTime || b.latestIndex - a.latestIndex;
            if (allHaveId) return b.latestId - a.latestId || b.latestIndex - a.latestIndex;
            return b.latestIndex - a.latestIndex;
        });

        // Newest broadcast/stream with complete pairs wins; older broadcasts never supply lines to its pairs.
        for (const group of groupList) {
            let entries = group.entries;
            if (entries.every((entry) => hasNumericId(entry.row.id))) {
                entries = entries.slice().sort((a, b) => Number(a.row.id) - Number(b.row.id) || a.pos - b.pos);
            }
            const realLines = [];
            const botLines = [];
            for (const entry of entries) {
                const side = classifyRow(entry.row, botNames);
                if (!side) continue;
                const line = formatLine(entry.row, bounds.maxLineChars);
                if (!line) continue;
                if (side === 'bot') botLines.push(line);
                else realLines.push(line);
            }

            const realWindows = fullWindows(realLines, bounds.windowLines, bounds.maxWindows);
            const botWindows = fullWindows(botLines, bounds.windowLines, bounds.maxWindows);
            const pairs = Math.min(realWindows.length, botWindows.length);
            if (!pairs) continue;

            const out = [];
            for (let i = 0; i < pairs; i += 1) {
                out.push({ id: String(i + 1), real: realWindows[i], bot: botWindows[i] });
            }
            return out;
        }
        return [];
    } catch {
        return [];
    }
}

/**
 * Read a channel's newest chat rows freshly and turn them into blind realism windows.
 * `readMessages(channelUserId, { limit })` defaults to a direct, uncached Chat read of eligible chat types
 * (Chat answers newest-first; rows are reversed to chronological order here). Failed/non-array reads answer [].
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
                const chatClient = require('../../chat/chat-client');
                const out = await chatClient.readMessages({ channel_user_id: Number(id), limit: readLimit, types: ['chat'] });
                if (!out || !Array.isArray(out.messages)) return [];
                return out.messages.slice().reverse();   // Chat answers newest-first; build chronologically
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
