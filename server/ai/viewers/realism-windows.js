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
 *     openvibe), with no AI/bot/assistant provenance and no hidden/deleted/expired/filtered/moderation flags.
 *   - Verified AI viewer lines: message_type absent/chat, explicit AI/bot provenance (is_ai, is_ai_viewer, isBot,
 *     is_bot, fromAi, frame.is_ai, source_platform/origin/kind 'ai', metadata.bot/bot_id/source ambient|clone) and
 *     not a Vibe assistant reply, with no explicit human/native provenance. Producer provenance separates a Vibe
 *     Voice reply (metadata.source vibe-voice/vibe/assistant, or an unprovenanced legacy source-ai 'Vibe') from a
 *     verified Vibe-named viewer clone (ambient/clone producer source or explicit viewer-bot markers/bot id), and
 *     humans/relay rows stay human by platform and sender provenance. A configured botNames username match alone is
 *     NEVER proof of a bot: a native/relay human row keeps 'real' even when its username is in botNames (botNames is
 *     used only so those names are anonymized out of emitted text when provided).
 *   - Excluded from BOTH sides: Vibe assistant replies (Vibe Voice producer source, assistant flags/roles, or a
 *     legacy source-ai username 'Vibe' with no viewer-clone provenance), donations/system/moderation/other message types, deleted,
 *     filtered, hidden, expired (auto_delete_at/expires_at in the past or an expired flag), relay-masked or
 *     ambiguous rows, and mixed human+AI provenance.
 *
 * Pairing: rows are grouped by a KNOWN broadcast identity: broadcast_id/broadcastId first, else
 * stream_id/streamId, normalized so "78" and 78 match (same broadcast). A bare channel id fallback or missing ids
 * is NOT a known broadcast and can never pair. Only complete full windows inside one known-broadcast group are
 * eligible. Every window records its member row timestamps (SQL "YYYY-MM-DD HH:MM:SS" UTC, ISO-8601, or numeric
 * epoch ms); a window with a missing or invalid timestamp, or with a gap between consecutive member timestamps
 * larger than MAX_WINDOW_GAP_MS, cannot pair (bounding gaps in both the real and bot cohorts). A real window and a
 * bot window pair only when their closed intervals [min(start), max(end)] overlap: real.start <= bot.end &&
 * bot.start <= real.end (touching endpoints count, gaps of any size do not). Windows are matched one-to-one deterministically in
 * chronological start/end order: each real window takes the earliest unpaired overlapping bot window, unmatched
 * windows are skipped, then pairs are numbered "1", "2", ... in chronological real-window order. The newest
 * broadcast/stream group that yields at least one overlapping pair is returned, so bot and real lines from
 * different broadcasts or from different broadcasts' windows never pair.
 * Output lines are anonymous plain message text: Unicode is NFC-normalized first; leading and inline handles
 * (own/other usernames, configured botNames, whole bare handles and @mentions with combining marks, relay tagged
 * "[platform] user"/"platform:user" prefixes) are replaced with a neutral token or stripped, and (AI)/[AI]/AI:
 * labels are removed; window ids are numeric strings ("1", "2", ...) matching Live#1620's makeBlindPairs() keys
 * and numeric judge answers.
 *
 * Read-only: builds windows from chat rows and lazily reads fresh channel messages directly from Chat's typed
 * client (no chat-reads cache, so deletions, expiry, filtering and outages never serve stale data). The default
 * reader resolves the channel's current public live stream and AI-derivation consent, reads the human cohort
 * through Chat's consent-scoped viewer-style read (current per-author opt-out, live stream, 60s window; fails
 * closed when unavailable/disabled),
 * and takes only verified bot-producer rows from the stream-scoped ordinary history, so opted-out human text never
 * reaches the window builder or judge and ordinary history is unchanged. No DB writes, no UI, no outbound fetch
 * beyond the injected/default Chat reads. Judging and admin wiring wait on Live#1620 and the engine/admin PRs.
 */

const CHAT_READ_LIMIT = 500;
const DEFAULT_WINDOW_LINES = 8;
const DEFAULT_MAX_WINDOWS = 10;
const DEFAULT_MAX_ROWS = 1000;
const DEFAULT_MAX_LINE_CHARS = 120;
const MAX_WINDOW_GAP_MS = 5 * 60_000;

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
const RELAY_PLATFORMS_SOURCE = 'twitch|kick|youtube|yt|robotstreamer|rs|cam|openvibe|live|native|web|site';
const RELAY_PREFIX_AT_USERNAME = new RegExp(`^(?:\\[\\s*(?:${RELAY_PLATFORMS_SOURCE})\\s*\\]|(?:${RELAY_PLATFORMS_SOURCE})\\s*:)\\s*(.+)$`, 'i');
const RELAY_LEADING_BRACKET = /^\s*\[\s*[A-Za-z][A-Za-z0-9 _-]{0,24}\s*\]\s*(?:@?[A-Za-z0-9_][A-Za-z0-9_.-]*\s*:\s*)?/i;
const RELAY_LEADING_COLON = new RegExp(`^\\s*(?:${RELAY_PLATFORMS_SOURCE})\\s*:(?=\\S)\\s*`, 'i');
const RELAY_INLINE_TAG = new RegExp(`\\s*\\[\\s*(?:${RELAY_PLATFORMS_SOURCE})\\s*\\]\\s*`, 'gi');
const MENTION_RE = /(?<![\p{L}\p{N}\p{M}_])@[\p{L}\p{N}\p{M}_](?:[\p{L}\p{N}\p{M}_.-]*[\p{L}\p{N}\p{M}_])?/gu;
const INLINE_COLON_LABEL = /(^|\s)(?:ai\s*viewer|ai\s*bot|ai|bot)\s*:\s*/gi;
const NEUTRAL_HANDLE_CANDIDATES = ['someone', 'a viewer', 'participant'];
const MAX_ANONYMIZED_HANDLES = 2000;
const HANDLE_TEXT = /[\p{L}\p{N}\p{M}]/u;

const AI_LABEL_ALTERNATION = 'ai\\s*viewer|ai\\s*bot|ai|bot';
const LEADING_NAMED_LABEL = new RegExp(`^\\s*[^:\\n]{1,64}?\\s*(?:\\((?:${AI_LABEL_ALTERNATION})\\)|\\[(?:${AI_LABEL_ALTERNATION})\\])\\s*:\\s*`, 'i');
const LEADING_LABEL = new RegExp(`^\\s*(?:\\[(?:${AI_LABEL_ALTERNATION})\\]|\\((?:${AI_LABEL_ALTERNATION})\\)|(?:${AI_LABEL_ALTERNATION})\\s*:)\\s*`, 'i');
const INLINE_LABEL = new RegExp(`\\s*(?:\\[(?:${AI_LABEL_ALTERNATION})\\]|\\((?:${AI_LABEL_ALTERNATION})\\))\\s*`, 'gi');
const TRAILING_AI_LABEL = new RegExp(`\\s*(?:\\((?:${AI_LABEL_ALTERNATION})\\)|\\[(?:${AI_LABEL_ALTERNATION})\\])\\s*$`, 'i');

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
    return String(value).normalize('NFC').replace(CONTROL_CHARS, ' ').replace(WHITESPACE, ' ').trim();
}

function token(value) {
    return typeof value === 'string' ? value.normalize('NFC').trim().toLowerCase() : '';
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
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    if (value == null) return NaN;
    const s = String(value).trim();
    if (!s) return NaN;
    if (/^-?\d+(?:\.\d+)?$/.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) ? n : NaN;
    }
    const iso = /[TtZz]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
    const at = Date.parse(iso);
    return Number.isFinite(at) ? at : NaN;
}

function resolveNow(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const at = parseTimestamp(value);
        if (Number.isFinite(at)) return at;
    }
    return Date.now();
}

const OPT_OUT_FLAG_KEYS = [
    'opted_out', 'is_opted_out', 'isOptedOut', 'opt_out', 'optOut',
    'ai_opt_out', 'aiOptOut', 'data_processing_opt_out', 'do_not_train', 'ai_training_opt_out',
];
const OPT_OUT_MARKER_KEYS = ['opted_out_at', 'optedOutAt', 'opt_out_at', 'optOutAt'];

function hasOptOutMetadata(meta) {
    if (!meta) return false;
    for (const key of OPT_OUT_FLAG_KEYS) {
        const flag = parseFlag(meta[key]);
        if (flag === true || flag === null) return true;
    }
    for (const key of OPT_OUT_MARKER_KEYS) {
        if (meta[key] != null && String(meta[key]).trim() !== '') return true;
    }
    return false;
}

function isHiddenRow(row, nowMs = Date.now()) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (hasOptOutMetadata(parseMetadata(row))) return true;
    for (const key of [
        'deleted', 'is_deleted', 'is_filtered', 'filtered', 'removed', 'is_removed', 'hidden', 'is_hidden',
        'expired', 'is_expired', 'moderated', 'is_moderated', 'moderation_hidden', 'is_moderation_hidden',
        'relay_hidden', 'is_relay_hidden', 'hidden_relay', 'relay_masked', 'is_relay_masked',
    ]) {
        const flag = parseFlag(row[key]);
        if (flag === true || flag === null) return true;
    }
    for (const key of ['deleted_at', 'removed_at', 'hidden_at', 'filtered_at', 'moderated_at']) {
        const value = row[key];
        if (value != null && String(value).trim() !== '') return true;
    }
    for (const key of ['auto_delete_at', 'expires_at']) {
        if (row[key] != null && String(row[key]).trim() !== '') {
            const at = parseTimestamp(row[key]);
            if (!Number.isFinite(at) || at <= now) return true;
        }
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
    if (cleanText(row.username).toLowerCase() === 'vibe' && token(row.source_platform) === 'ai') {
        // Producer provenance: an AI viewer clone/ambient bot named Vibe carries its viewer producer or
        // explicit viewer-bot marker and stays a viewer bot; only Vibe Voice (handled above) or an
        // unprovenanced legacy source-ai 'Vibe' row is the assistant.
        if (rowSource === 'ambient' || rowSource === 'clone' || metaSource === 'ambient' || metaSource === 'clone') return false;
        if (meta && ((meta.bot_id != null && String(meta.bot_id).trim() !== '') || (meta.botId != null && String(meta.botId).trim() !== ''))) return false;
        for (const value of [
            row.is_ai_viewer, row.isAiViewer, row.isBot, row.is_bot, row.is_viewer_bot,
            row.isViewerBot, row.fromAi, row.from_ai,
        ]) {
            if (flagTrue(value)) return false;
        }
        if (meta && [
            meta.is_ai_viewer, meta.isAiViewer, meta.is_viewer_bot, meta.isViewerBot,
            meta.fromAi, meta.from_ai,
        ].some(flagTrue)) return false;
        return true;
    }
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
    const rowSource = token(row.source);
    if (rowSource === 'ambient' || rowSource === 'clone') return true;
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

/** 'neutral' for an absent token, 'ai'/'human' for a known token, null for an unknown provenance token. */
function provenanceClass(value, humanSet) {
    const t = token(value);
    if (t === '') return 'neutral';
    if (isAiToken(t)) return 'ai';
    if (humanSet.has(t)) return 'human';
    return null;
}

/**
 * Classify a row as 'real', 'bot' or null (excluded). Only eligible human chat lines and verified viewer-bot
 * lines qualify; assistant, donation/system/moderation, hidden and ambiguous rows are excluded from both sides.
 * 'bot' requires verified AI/bot provenance and no explicit human/native provenance. A configured botNames match
 * never classifies a row by itself: native and relay human rows stay 'real' even when their username matches.
 */
function classifyRow(row, now) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    if (isHiddenRow(row, now)) return null;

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

    const sourceClass = provenanceClass(row.source_platform, HUMAN_PLATFORMS);
    const originClass = provenanceClass(row.origin, HUMAN_TOKENS);
    const kindClass = provenanceClass(row.kind, HUMAN_TOKENS);
    // Unknown provenance tokens are ambiguous: never silently count them as human or bot.
    if (sourceClass === null || originClass === null || kindClass === null) return null;

    const humanProvenance = sourceClass === 'human' || originClass === 'human' || kindClass === 'human';
    const aiProvenance = sourceClass === 'ai' || originClass === 'ai' || kindClass === 'ai';
    const botSignal = aiProvenance || hasBotSignal(row, meta);

    if (botSignal) {
        // A row claiming both human and AI provenance is ambiguous, not a verified viewer bot.
        if (humanProvenance) return null;
        return 'bot';
    }

    // No verified bot origin: configured botNames is never proof. Native/relay human rows stay real.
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
    const re = new RegExp(`^\\s*${escapeRegExp(name)}\\s*(?:\\((?:${AI_LABEL_ALTERNATION})\\)|\\[(?:${AI_LABEL_ALTERNATION})\\]|(?:${AI_LABEL_ALTERNATION}))?\\s*:\\s*`, 'i');
    return text.replace(re, '');
}

function normalizeBotNames(rawNames) {
    const names = new Set();
    const list = Array.isArray(rawNames) ? rawNames : [];
    const limit = Math.min(list.length, 1000);
    for (let i = 0; i < limit; i += 1) {
        const name = cleanText(list[i]).toLowerCase().normalize('NFC');
        if (name) names.add(name);
    }
    return names;
}

/**
 * Add a stored username/display handle and its safe variants (relay prefix stripped, trailing (AI)/[AI]
 * suffix stripped) to the anonymization set. Leading [AI] labels are not stripped so ordinary words are not
 * over-masked; internal brackets stay part of the full handle.
 */
function addHandleVariants(handles, raw) {
    const seen = new Set();
    const visit = (value) => {
        const text = cleanText(value).replace(/^@+/, '').trim();
        if (!text) return;
        const key = text.toLowerCase().normalize('NFC');
        if (seen.has(key)) return;
        seen.add(key);
        if (HANDLE_TEXT.test(text)) handles.add(key);
        const relay = RELAY_PREFIX_AT_USERNAME.exec(text);
        if (relay) {
            const inner = cleanText(relay[1]).replace(/^@+/, '').trim();
            if (inner && inner.toLowerCase() !== key) visit(inner);
        }
        let base = text;
        let changed = false;
        while (TRAILING_AI_LABEL.test(base)) {
            base = cleanText(base.replace(TRAILING_AI_LABEL, ''));
            changed = true;
        }
        if (changed && base && base.toLowerCase() !== key) visit(base);
    };
    visit(raw);
}

function buildHandleContext(rows, botNames) {
    const handles = new Set();
    for (const name of botNames) addHandleVariants(handles, name);
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        addHandleVariants(handles, row.username);
        addHandleVariants(handles, row.display_name);
        addHandleVariants(handles, row.displayName);
    }
    const list = Array.from(handles)
        .filter((name) => HANDLE_TEXT.test(name))
        .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, MAX_ANONYMIZED_HANDLES);
    const source = list.map(escapeRegExp).join('|');
    const knownRegex = source
        ? new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_-])(?:${source})(?![\\p{L}\\p{N}\\p{M}_-]|\\.[\\p{L}\\p{N}\\p{M}_])`, 'giu')
        : null;
    const leadingRegex = source ? new RegExp(`^\\s*@?(?:${source})\\s*:\\s*`, 'iu') : null;
    let neutral = '';
    for (const candidate of NEUTRAL_HANDLE_CANDIDATES) {
        const lower = candidate.toLowerCase();
        if (handles.has(lower)) continue;
        if (knownRegex) {
            knownRegex.lastIndex = 0;
            if (knownRegex.test(candidate)) continue;
        }
        neutral = candidate;
        break;
    }
    return { handles, source, knownRegex, leadingRegex, neutral };
}

function maskMentionsAndHandles(text, context) {
    let out = text;
    if (context.knownRegex) {
        if (context.leadingRegex) out = out.replace(context.leadingRegex, '');
        out = out.replace(context.knownRegex, context.neutral);
        context.knownRegex.lastIndex = 0;
    }
    out = out.replace(MENTION_RE, context.neutral);
    return out;
}

/** Anonymous plain text only: no username/handle, no @mentions, no relay tags, no (AI)/[AI] labels. */
function formatLine(row, maxLineChars, context) {
    const rawText = row.message ?? row.text ?? row.body;
    let text = cleanText(rawText);
    if (!text) return '';
    const ctx = context || { handles: new Set(), source: '', knownRegex: null, leadingRegex: null, neutral: '' };

    text = stripHandlePrefix(text, row.username);
    text = text.replace(LEADING_NAMED_LABEL, '');
    let previous;
    do {
        previous = text;
        text = text.replace(LEADING_LABEL, '');
    } while (text !== previous);
    text = text.replace(RELAY_LEADING_BRACKET, '');
    text = text.replace(RELAY_LEADING_COLON, '');
    text = text.replace(INLINE_LABEL, ' ');
    text = text.replace(INLINE_COLON_LABEL, '$1');
    text = text.replace(RELAY_INLINE_TAG, ' ');
    text = maskMentionsAndHandles(text, ctx);
    text = cleanText(text);
    if (!text) return '';
    return text.slice(0, maxLineChars).trim();
}

/** Consecutive full windows of `windowLines` entries; older partial group dropped, newest kept, chronological. */
function fullWindows(entries, windowLines, maxWindows) {
    const complete = Math.floor(entries.length / windowLines);
    if (!complete) return [];
    const offset = entries.length - complete * windowLines;
    const count = Math.min(complete, maxWindows);
    const first = complete - count;
    const windows = [];
    for (let i = 0; i < count; i += 1) {
        const startIndex = offset + (first + i) * windowLines;
        const slice = entries.slice(startIndex, startIndex + windowLines);
        const lines = [];
        const times = [];
        let valid = slice.length === windowLines;
        let start = Infinity;
        let end = -Infinity;
        for (const entry of slice) {
            lines.push(entry.line);
            if (!Number.isFinite(entry.at)) {
                valid = false;
                continue;
            }
            times.push(entry.at);
            if (entry.at < start) start = entry.at;
            if (entry.at > end) end = entry.at;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end)) valid = false;
        if (valid) {
            times.sort((a, b) => a - b);
            for (let j = 1; j < times.length; j += 1) {
                if (times[j] - times[j - 1] > MAX_WINDOW_GAP_MS) {
                    valid = false;
                    break;
                }
            }
        }
        windows.push({ lines, valid, start: valid ? start : NaN, end: valid ? end : NaN, order: i });
    }
    return windows;
}

/** Closed-interval overlap: [a.start,a.end] intersects [b.start,b.end], equality allowed, any gap excluded. */
function windowsOverlap(a, b) {
    return Boolean(a && b && a.valid && b.valid && a.start <= b.end && b.start <= a.end);
}

/** One-to-one chronological greedy pairing: each real window takes the earliest unpaired overlapping bot window. */
function pairWindows(realWindows, botWindows) {
    const compareChronology = (a, b) => {
        const av = Number.isFinite(a.start) ? 0 : 1;
        const bv = Number.isFinite(b.start) ? 0 : 1;
        if (av !== bv) return av - bv;
        if (a.start !== b.start) return a.start - b.start;
        if (a.end !== b.end) return a.end - b.end;
        return a.order - b.order;
    };
    const realSorted = realWindows.slice().sort(compareChronology);
    const botSorted = botWindows.slice().sort(compareChronology);
    const usedBot = new Set();
    const pairs = [];
    for (const real of realSorted) {
        if (!real.valid) continue;
        let match = null;
        for (const bot of botSorted) {
            if (!bot.valid || usedBot.has(bot) || !windowsOverlap(real, bot)) continue;
            match = bot;
            break;
        }
        if (!match) continue;
        usedBot.add(match);
        pairs.push({ real: real.lines, bot: match.lines });
    }
    return pairs;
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

/**
 * Known broadcast identity for pairing: broadcast_id/broadcastId first, else stream_id/streamId. Channel
 * fallback and missing ids are kept as deterministic groups but marked unknown so they never pair.
 */
function groupIdentityFor(row) {
    for (const field of ['broadcast_id', 'broadcastId', 'stream_id', 'streamId']) {
        const id = normalizeIdentity(row[field]);
        if (id) return { key: `broadcast:${id}`, knownBroadcast: true };
    }
    for (const field of ['channel_id', 'channelId', 'channel_user_id']) {
        const id = normalizeIdentity(row[field]);
        if (id) return { key: `channel:${id}`, knownBroadcast: false };
    }
    return { key: 'none', knownBroadcast: false };
}

function rowTimestamp(row) {
    return parseTimestamp(row.timestamp ?? row.created_at ?? row.ts ?? row.at);
}

/**
 * @param {Array<object>} rows chat rows (oldest→newest or any order with numeric ids)
 * @param {{ botNames?: string[], windowLines?: number, maxWindows?: number, maxRows?: number, maxLineChars?: number, now?: number|string }} options
 * @returns {Array<{ id: string, real: string[], bot: string[] }>}
 */
function buildRealismWindows(rows, options = {}) {
    try {
        if (!Array.isArray(rows)) return [];
        const bounds = normalizeOptions(options);
        const now = resolveNow(bounds.opts.now);
        const botNames = normalizeBotNames(bounds.opts.botNames);

        // Scan at most a bounded newest slice of the input, then keep only well-formed, still-visible rows.
        const scanStart = Math.max(0, rows.length - BOUNDS.maxRows.max);
        const kept = [];
        for (let i = scanStart; i < rows.length; i += 1) {
            const row = rows[i];
            if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
            if (isHiddenRow(row, now)) continue;
            kept.push({ row, index: i });
        }
        if (!kept.length) return [];

        const allNumericIds = kept.every((entry) => hasNumericId(entry.row.id));
        if (allNumericIds) {
            kept.sort((a, b) => Number(a.row.id) - Number(b.row.id) || a.index - b.index);
        }
        const newest = kept.slice(-bounds.maxRows);
        const handleContext = buildHandleContext(newest.map((entry) => entry.row), botNames);

        const groups = new Map();
        for (let pos = 0; pos < newest.length; pos += 1) {
            const entry = newest[pos];
            const identity = groupIdentityFor(entry.row);
            let group = groups.get(identity.key);
            if (!group) {
                group = { key: identity.key, knownBroadcast: identity.knownBroadcast, entries: [], latestTime: -Infinity, latestId: -Infinity, latestIndex: -1 };
                groups.set(identity.key, group);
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

        // Newest known broadcast/stream with overlapping complete pairs wins; unknown groups never supply pairs.
        for (const group of groupList) {
            if (!group.knownBroadcast) continue;
            const entries = group.entries.slice().sort((a, b) => {
                const atA = rowTimestamp(a.row);
                const atB = rowTimestamp(b.row);
                const validA = Number.isFinite(atA);
                const validB = Number.isFinite(atB);
                if (validA && validB && atA !== atB) return atA - atB;
                if (validA !== validB) return validA ? -1 : 1;
                if (hasNumericId(a.row.id) && hasNumericId(b.row.id)) {
                    const idDiff = Number(a.row.id) - Number(b.row.id);
                    if (idDiff) return idDiff;
                }
                return a.pos - b.pos;
            });
            const realEntries = [];
            const botEntries = [];
            for (const entry of entries) {
                const side = classifyRow(entry.row, now);
                if (!side) continue;
                const line = formatLine(entry.row, bounds.maxLineChars, handleContext);
                if (!line) continue;
                const item = { line, at: rowTimestamp(entry.row) };
                if (side === 'bot') botEntries.push(item);
                else realEntries.push(item);
            }

            const realWindows = fullWindows(realEntries, bounds.windowLines, bounds.maxWindows);
            const botWindows = fullWindows(botEntries, bounds.windowLines, bounds.maxWindows);
            const pairs = pairWindows(realWindows, botWindows);
            if (!pairs.length) continue;
            return pairs.map((pair, i) => ({ id: String(i + 1), real: pair.real, bot: pair.bot }));
        }
        return [];
    } catch {
        return [];
    }
}

function positiveId(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
        const n = Number(value.trim());
        return Number.isSafeInteger(n) && n > 0 ? n : null;
    }
    return null;
}

async function resolveStreamId(channelUserId, opts) {
    if (opts.streamId !== undefined || opts.stream_id !== undefined) {
        return positiveId(opts.streamId !== undefined ? opts.streamId : opts.stream_id);
    }
    if (typeof opts.resolveStreamId === 'function') {
        try { return positiveId(await opts.resolveStreamId(channelUserId)); } catch { return null; }
    }
    try {
        const db = require('../../db/database');
        if (typeof db.getCurrentPublishedStyleBroadcast !== 'function' || typeof db.isAiDerivationEnabledStrict !== 'function') return null;
        // Consent must be confirmed before and after the broadcast lookup: a missing/errored lookup is denial.
        if (await db.isAiDerivationEnabledStrict(channelUserId) !== true) return null;
        const stream = await db.getCurrentPublishedStyleBroadcast(channelUserId);
        if (!stream || typeof stream !== 'object') return null;
        if (stream.user_id != null && Number(stream.user_id) !== channelUserId) return null;
        if (stream.is_live != null && !(stream.is_live === true || Number(stream.is_live) === 1)) return null;
        if (stream.ended_at != null && String(stream.ended_at).trim() !== '') return null;
        const visibility = token(stream.visibility || stream.privacy || stream.audience);
        if (visibility && visibility !== 'public') return null;
        if (await db.isAiDerivationEnabledStrict(channelUserId) !== true) return null;
        return positiveId(stream.id);
    } catch {
        return null;
    }
}

/**
 * Read a channel's newest chat rows freshly and turn them into blind realism windows.
 * The default path resolves the channel's current live stream, reads the human cohort through Chat's
 * consent-scoped viewer-style read (`readViewerStyleMessages({ stream_id, channel_user_id, limit })`; current
 * per-author opt-out, live stream and 60s window are enforced by Chat), then takes ONLY verified bot-producer
 * rows from the stream-scoped ordinary history. Opted-out human text never reaches the builder or judge, and a
 * missing/failed/disabled scoped read fails closed ([]). An injected `readMessages(channelUserId, { limit })`
 * alone keeps the direct full-row test/offline reader. Chat answers newest-first; rows are reversed here.
 */
async function readRealismWindows(channelUserId, options = {}) {
    const numericId = typeof channelUserId === 'number'
        ? channelUserId
        : typeof channelUserId === 'string' && channelUserId.trim() !== '' ? Number(channelUserId) : NaN;
    if (!Number.isFinite(numericId) || !Number.isInteger(numericId) || numericId <= 0) return [];

    try {
        const bounds = normalizeOptions(options);
        const opts = bounds.opts;
        const limit = Math.min(bounds.maxRows, CHAT_READ_LIMIT);
        const injectedFullReader = typeof opts.readMessages === 'function' ? opts.readMessages : null;
        if (opts.readMessages !== undefined && opts.readMessages !== null && !injectedFullReader) return [];
        const hasScopedInjection = Object.prototype.hasOwnProperty.call(opts, 'readViewerStyleMessages');
        if (injectedFullReader && !hasScopedInjection) {
            const rows = await injectedFullReader(channelUserId, { limit });
            if (!Array.isArray(rows)) return [];
            return buildRealismWindows(rows, { ...opts, maxRows: bounds.maxRows });
        }

        if (hasScopedInjection && typeof opts.readViewerStyleMessages !== 'function') return [];
        const streamId = await resolveStreamId(numericId, opts);
        if (!streamId) return [];

        const chatClient = require('../../chat/chat-client');
        const readScoped = hasScopedInjection
            ? opts.readViewerStyleMessages
            : (typeof chatClient.readViewerStyleMessages === 'function' ? chatClient.readViewerStyleMessages : null);
        if (typeof readScoped !== 'function') return [];
        let preflightScoped;
        try {
            preflightScoped = await readScoped({ stream_id: streamId, channel_user_id: numericId, limit });
        } catch {
            return [];
        }
        if (!preflightScoped || preflightScoped.ok === false || !Array.isArray(preflightScoped.messages)) return [];

        let genericOut = null;
        try {
            if (injectedFullReader) genericOut = await injectedFullReader({ stream_id: streamId, limit, types: ['chat'] });
            else if (typeof chatClient.readMessages === 'function') genericOut = await chatClient.readMessages({ stream_id: streamId, limit, types: ['chat'] });
        } catch {
            genericOut = null;
        }
        // Reconfirm consent and the current published broadcast after the later ordinary-history read;
        // a replacement/stop/revocation here discards both cohorts (including the preflight snapshot).
        const currentStreamId = await resolveStreamId(numericId, opts);
        if (currentStreamId !== streamId) return [];
        // The final consent-scoped human snapshot is the last await: author opt-out, deletion, moderation
        // filter, relay hide, expiry and stream replacement during the ordinary read are all reflected.
        let scopedOut;
        try {
            scopedOut = await readScoped({ stream_id: streamId, channel_user_id: numericId, limit });
        } catch {
            return [];
        }
        if (!scopedOut || scopedOut.ok === false || !Array.isArray(scopedOut.messages)) return [];
        const humanRows = scopedOut.messages.slice().reverse();   // Chat answers newest-first
        const now = resolveNow(opts.now);
        const humanIds = new Set();
        for (const row of humanRows) {
            if (row && typeof row === 'object' && !Array.isArray(row) && hasNumericId(row.id)) humanIds.add(String(Number(row.id)));
        }
        const botRows = genericOut && genericOut.ok !== false && Array.isArray(genericOut.messages)
            ? genericOut.messages
                .slice()
                .reverse()
                .filter((row) => {
                    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
                    if (hasNumericId(row.id) && humanIds.has(String(Number(row.id)))) return false;
                    const rowStream = normalizeIdentity(row.stream_id != null ? row.stream_id : (row.streamId != null ? row.streamId : (row.broadcast_id != null ? row.broadcast_id : row.broadcastId)));
                    if (rowStream && rowStream !== String(streamId)) return false;
                    return classifyRow(row, now) === 'bot';
                })
            : [];

        return buildRealismWindows([...humanRows, ...botRows], { ...opts, maxRows: bounds.maxRows });
    } catch {
        return [];
    }
}

module.exports = { buildRealismWindows, readRealismWindows };
