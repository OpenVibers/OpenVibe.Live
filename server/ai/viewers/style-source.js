'use strict';

/**
 * Bounded real-chat style source for AI viewers (plan-ai-viewers-1219, "Style from the real channel").
 * Owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic
 * and not less spammy and more reactiony, and also like use all the AI features and analysis and
 * transcriptions and all the other data together."
 *
 * This is the narrow, privacy-preserving read side for style calibration. `rows(channelUserId)`
 * answers plain chat strings (oldest -> newest, no usernames, ids or row objects) for `style.js`'s
 * `channelStyle()`. It makes no outbound request of its own.
 *
 * ── Current public live broadcast only ──────────────────────────────────────────────────────────
 * Before any Chat read, `resolveBroadcast(channelUserId)` resolves the channel's CURRENT broadcast
 * (lazily `db.getStreamByUserId` by default) and the result is verified here: the row must name a
 * positive stream id, be owned by `channelUserId`, be live (`is_live`/`live` true or live state, no
 * `ended_at`/ended flag), be public (`visibility`/`privacy`/`audience` absent or `'public'`, not
 * unlisted/private), and not an agent stream or curtained session. `callOptions.streamId`, when
 * given, must equal the verified broadcast's id. When there is no current public live broadcast
 * (offline, ended, private, unlisted, wrong owner, lookup failed) nothing is read, the channel's
 * cache is dropped and the answer is `[]`.
 *
 * ── Stream-scoped, 60-second, eligible rows ─────────────────────────────────────────────────────
 * The default reader is `chat-client.readMessages({ stream_id, limit, types: ['chat'] })`, never the
 * channel-wide `channel_user_id` history: Chat answers newest-first (sorted oldest -> newest here),
 * and the injected `readMessages(query, context)` receives the same stream-scoped query plus
 * `{ channelUserId, streamId, limit }`. A read is only useful for the last 60 seconds
 * (`windowMs` default and maximum 60_000): every row needs a real parseable `timestamp` (SQL UTC,
 * ISO or numeric epoch ms) inside the inclusive [now - windowMs, now] window; rows without a
 * timestamp, or in the future, are dropped. The window is relative to the read's fetch-start
 * `now()`, not completion or poll time.
 *
 * A row is eligible only when ALL of these hold:
 *   - `message_type === 'chat'` (donations, system, command, tts, soundboard, clip,... never count);
 *   - when stream/channel context is given, `stream_id` is the current public broadcast's id and a
 *     present `channel_user_id` matches the broadcaster;
 *   - not the owner/broadcaster (`user_id` equals the channel owner, owner/streamer/broadcaster
 *     role or badge/flag);
 *   - not a bot/AI row (existing AI/bot flags and source/origin/kind/frame fields, `botNames`, the
 *     Vibe assistant account/replies and metadata bot/vibe-voice markers);
 *   - not deleted (`deleted`/`is_deleted`/`deleted_at`), not hidden/removed/redacted/moderation-
 *     hidden/filtered (`hidden`, `removed`, `redacted`, `moderation_hidden`, `is_filtered`, marker
 *     times, bad moderation status, frame/metadata equivalents), and not expired (expired flags or
 *     `auto_delete_at`/`expires_at` invalid or <= now);
 *   - not opted out (row/frame/metadata opt-out flags, an optional `optedOut` set, and an
 *     optional sync/async `isOptedOut(viewerKey)` predicate). The channel's real AI derivation
 *     opt-out (`channels.ai_derivation_enabled` via `db.isAiDerivationEnabled`, injectable as
 *     `isAiDerivationEnabled`) is checked on every call: when off nothing is read or served.
 *
 * Viewer identity is deterministic and never username-only: `user_id` (positive integer) is
 * preferred as `u:<id>`, else a non-empty stable `anon_id` as `a:<anonId>`, else a stable
 * `viewer_id`/`viewerId`/`chatter_id`/`author_id` style field as `v:<value>`, else a relayed
 * external handle only when `source_platform` is present as `r:<platform>:<handle>`. Rows missing
 * an identity, with an invalid id, or with only a bare username are dropped. At least THREE
 * distinct eligible viewers with valid cleaned text are required; fewer than three returns `[]` so
 * no small-room chat leaks into style calibration. Repeated rows from one viewer count once, and
 * excluded owner/bot/donation/hidden/opted-out rows never count. Cleaning, `maxChars` (<= 500),
 * `maxRows` (<= 2000, newest kept) and oldest -> newest ordering are unchanged.
 *
 * ── Cache: fresh normalized results only, never stale-while-error ───────────────────────────────
 * The per-channel cache key includes the verified broadcast id and canonical `botNames`, and stores
 * ONLY the normalized plain-string result that passed every check above (never raw Chat rows).
 * Entries expire `ttlMs` after the FETCH START time, so a slow read cannot become fresh again when
 * it completes. A successful empty read stores/resets `[]`. Any thrown/null/non-array/non-message
 * read, failed opt-out check, or absent broadcast drops the entry and returns `[]` (no stale rows
 * served on an outage). A global generation counter increments on every `invalidate(channelUserId)`
 * and `clear()`; a fetch captures it before awaiting and discards its result (returning `[]`, never
 * storing or deleting a newer entry) if the generation changed. A per-key sequence token makes an
 * older concurrent read return `[]` instead of overwriting or returning over a newer read. LRU
 * eviction caps entries at `maxChannels`. In-flight results are never returned or cached after
 * invalidation/clear.
 */

const MAX_ROWS = 2000;
const MAX_CHARS = 500;
const MAX_CHANNELS = 1000;
const DEFAULT_MAX_ROWS = 500;
const DEFAULT_MAX_CHARS = 500;
const DEFAULT_TTL_MS = 5 * 60_000;
const CHAT_LIMIT_MIN = 40;
const CHAT_LIMIT_MAX = 500;
const DEFAULT_WINDOW_MS = 60_000;
const MAX_WINDOW_MS = 60_000;
const MIN_VIEWERS = 3;
const DEFAULT_BOT_NAMES = ['vibe'];

const OWNER_ROLES = new Set(['owner', 'broadcaster', 'streamer', 'host', 'channel_owner', 'channel-owner']);
const OWNER_BADGES = OWNER_ROLES;
const BAD_STATUSES = new Set(['hidden', 'removed', 'deleted', 'redacted', 'moderated', 'blocked', 'filtered', 'expired']);

const BOT_FLAG_KEYS = [
    'is_ai', 'isAi', 'is_bot', 'isBot', 'is_ai_viewer', 'isAiViewer', 'fromAi', 'from_ai',
    'ai', 'bot', 'is_bot_account', 'isBotAccount', 'is_chatbot', 'isChatbot',
];
const BOT_VALUE_KEYS = ['source_platform', 'sourcePlatform', 'origin', 'kind', 'source'];
const BOT_VALUES = new Set(['ai', 'bot', 'vibe', 'vibe-voice']);

const SYSTEM_FLAG_KEYS = ['system', 'is_system', 'isSystem'];
const DELETED_FLAG_KEYS = ['deleted', 'is_deleted', 'isDeleted', 'deleted_flag'];
const DELETED_MARKER_KEYS = ['deleted_at', 'deletedAt', 'deleted_by', 'deletedBy'];
const HIDDEN_FLAG_KEYS = [
    'hidden', 'is_hidden', 'isHidden', 'removed', 'is_removed', 'isRemoved',
    'redacted', 'is_redacted', 'isRedacted', 'moderation_hidden', 'moderationHidden',
    'mod_hidden', 'modHidden', 'hidden_by_moderator', 'suppressed',
    'is_filtered', 'isFiltered', 'filtered', 'moderated', 'blocked_by_moderation',
];
const HIDDEN_MARKER_KEYS = [
    'hidden_at', 'hiddenAt', 'removed_at', 'removedAt', 'redacted_at', 'redactedAt',
    'redacted_by', 'redactedBy', 'moderation_hidden_at', 'moderationHiddenAt',
    'filtered_at', 'filteredAt', 'moderated_at', 'moderatedAt',
];
const EXPIRED_FLAG_KEYS = ['expired', 'is_expired', 'isExpired'];
const EXPIRY_TIME_KEYS = ['auto_delete_at', 'autoDeleteAt', 'expires_at', 'expiresAt', 'expire_at', 'expireAt', 'expired_at', 'expiredAt'];
const OPT_OUT_FLAG_KEYS = [
    'opted_out', 'is_opted_out', 'isOptedOut', 'opt_out', 'optOut',
    'ai_opt_out', 'aiOptOut', 'data_processing_opt_out', 'do_not_train', 'ai_training_opt_out',
];
const OPT_OUT_MARKER_KEYS = ['opted_out_at', 'optedOutAt', 'opt_out_at', 'optOutAt'];

function positiveInt(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.floor(n);
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function positiveId(value) {
    if (value == null || value === '' || typeof value === 'boolean') return null;
    if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function windowMsOption(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_WINDOW_MS;
    return clamp(Math.floor(n), 1, MAX_WINDOW_MS);
}

function flag(value) {
    if (value === true || value === 1 || value === '1' || value === 'true') return true;
    return typeof value === 'string' && value.trim().toLowerCase() === 'true';
}

function lower(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function botNameSet(botNames) {
    const set = new Set(DEFAULT_BOT_NAMES);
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

function parseTimestamp(value) {
    if (value == null || value === '' || typeof value === 'boolean') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (value instanceof Date) {
        const t = value.getTime();
        return Number.isFinite(t) ? t : null;
    }
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
        const n = Number(raw);
        return Number.isSafeInteger(n) ? n : null;
    }
    const sql = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw);
    const ms = Date.parse(sql ? `${raw.replace(' ', 'T')}Z` : raw);
    return Number.isFinite(ms) ? ms : null;
}

function parseMetadata(row) {
    if (!row || row.metadata == null) return null;
    if (typeof row.metadata === 'object' && !Array.isArray(row.metadata)) return row.metadata;
    if (typeof row.metadata === 'string') {
        try {
            const parsed = JSON.parse(row.metadata);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch { return null; }
    }
    return null;
}

function rowObjects(row, meta, frame) {
    const list = [row];
    if (frame) list.push(frame);
    if (meta) list.push(meta);
    if (row.moderation && typeof row.moderation === 'object' && !Array.isArray(row.moderation)) list.push(row.moderation);
    return list;
}

function anyFlag(objects, keys) {
    for (const obj of objects) {
        for (const key of keys) {
            if (Object.prototype.hasOwnProperty.call(obj, key) && flag(obj[key])) return true;
        }
    }
    return false;
}

function anyMarker(objects, keys) {
    for (const obj of objects) {
        for (const key of keys) {
            if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
            const value = obj[key];
            if (value === undefined || value === null || value === false || value === '') continue;
            if (typeof value === 'string' && !value.trim()) continue;
            return true;
        }
    }
    return false;
}

function anyBadStatus(objects) {
    for (const obj of objects) {
        for (const key of ['status', 'state', 'moderation_status', 'moderationStatus', 'moderation_state', 'moderationState']) {
            if (BAD_STATUSES.has(lower(obj[key]))) return true;
        }
        if (obj.is_visible === false || obj.isVisible === false || obj.visible === false) return true;
    }
    return false;
}

function isOwnerRow(row, ownerId, objects) {
    if (ownerId != null) {
        for (const value of [row.user_id, row.userId, row.author_id, row.authorId]) {
            if (positiveId(value) === ownerId) return true;
        }
    }
    for (const obj of objects) {
        for (const key of ['role', 'user_role', 'userRole', 'author_role', 'authorRole']) {
            if (OWNER_ROLES.has(lower(obj[key]))) return true;
        }
        for (const key of ['badges', 'badge', 'badge_list', 'badges_list']) {
            const badges = obj[key];
            if (badges == null) continue;
            const list = Array.isArray(badges) || (typeof badges === 'string') ? badges : (typeof badges[Symbol.iterator] === 'function' ? Array.from(badges) : []);
            for (const badge of (Array.isArray(list) || typeof list === 'string' ? (typeof list === 'string' ? list.split(/[,\s]+/) : list) : [])) {
                const name = typeof badge === 'string' ? lower(badge) : lower(badge && (badge.name || badge.id || badge.type || badge.label));
                if (name && OWNER_BADGES.has(name)) return true;
            }
        }
    }
    return anyFlag(objects, ['is_owner', 'isOwner', 'owner', 'is_streamer', 'isStreamer', 'streamer', 'broadcaster', 'is_broadcaster', 'isBroadcaster', 'host', 'is_host', 'isHost', 'channel_owner', 'channelOwner']);
}

function isAiOrBot(row, bots, objects) {
    if (anyFlag(objects, BOT_FLAG_KEYS)) return true;
    for (const obj of objects) {
        for (const key of BOT_VALUE_KEYS) {
            if (BOT_VALUES.has(lower(obj[key]))) return true;
        }
    }
    if (bots.size) {
        const username = lower(row.username);
        if (username && bots.has(username)) return true;
    }
    return false;
}

function isDeletedOrHidden(row, objects) {
    if (anyFlag(objects, SYSTEM_FLAG_KEYS)) return true;
    if (anyFlag(objects, DELETED_FLAG_KEYS) || anyMarker(objects, DELETED_MARKER_KEYS)) return true;
    if (anyFlag(objects, HIDDEN_FLAG_KEYS) || anyMarker(objects, HIDDEN_MARKER_KEYS)) return true;
    return anyBadStatus(objects);
}

function isExpired(objects, nowMs) {
    if (anyFlag(objects, EXPIRED_FLAG_KEYS)) return true;
    for (const obj of objects) {
        for (const key of EXPIRY_TIME_KEYS) {
            if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
            const value = obj[key];
            if (value === undefined || value === null || value === '') continue;
            const at = parseTimestamp(value);
            if (at == null || at <= nowMs) return true;
        }
    }
    return false;
}

function isOptedOutRow(objects) {
    return anyFlag(objects, OPT_OUT_FLAG_KEYS) || anyMarker(objects, OPT_OUT_MARKER_KEYS);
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
    return Number.isSafeInteger(n) ? n : null;
}

function stableToken(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const raw = String(value).trim();
    if (!raw || raw.length > 120 || /[\u0000-\u001f\u007f-\u009f]/.test(raw)) return '';
    if (/\s/.test(raw)) return '';
    return raw;
}

function relayHandle(username) {
    let raw = typeof username === 'string' ? username.trim() : '';
    if (!raw) return '';
    const prefixed = /^\[[^\]]+\]\s*(.+)$/.exec(raw) || /^[A-Za-z0-9_-]+:(.+)$/.exec(raw);
    if (prefixed && prefixed[1]) raw = prefixed[1].trim();
    if (!raw || raw.length > 120 || /[\u0000-\u001f\u007f-\u009f]/.test(raw)) return '';
    return raw.toLowerCase();
}

function viewerIdentity(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const userIdPresent = row.user_id !== undefined && row.user_id !== null && row.user_id !== '';
    const userIdAliasPresent = row.userId !== undefined && row.userId !== null && row.userId !== '';
    if (userIdPresent && userIdAliasPresent && positiveId(row.user_id) !== positiveId(row.userId)) return null;
    const uidRaw = userIdPresent ? row.user_id : row.userId;
    const anonPresent = row.anon_id !== undefined && row.anon_id !== null && row.anon_id !== '';
    const anonAliasPresent = row.anonId !== undefined && row.anonId !== null && row.anonId !== '';
    if (anonPresent && anonAliasPresent && String(row.anon_id) !== String(row.anonId)) return null;
    const anonRaw = anonPresent ? row.anon_id : row.anonId;
    if (uidRaw !== undefined && uidRaw !== null && uidRaw !== '') {
        const uid = positiveId(uidRaw);
        if (uid == null) return null;
        if ((anonPresent || anonAliasPresent) && String(anonRaw).trim() !== '') return null;
        return `u:${uid}`;
    }
    if (anonRaw !== undefined && anonRaw !== null && anonRaw !== '') {
        if (typeof anonRaw !== 'string') return null;
        const token = stableToken(anonRaw);
        return token ? `a:${token}` : null;
    }
    for (const key of ['viewer_id', 'viewerId', 'chatter_id', 'chatterId', 'author_id', 'authorId']) {
        if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
        const value = row[key];
        if (value === undefined || value === null || value === '') continue;
        const id = positiveId(value);
        if (id != null) return `v:${id}`;
        const token = stableToken(value);
        return token ? `v:${token}` : null;
    }
    const platform = lower(row.source_platform);
    if (platform && platform !== 'ai' && platform !== 'bot') {
        const handle = relayHandle(row.username);
        if (handle) return `r:${platform}:${handle}`;
    }
    return null;
}

function optedOutSet(value) {
    const set = new Set();
    if (value == null) return set;
    if (value instanceof Set) {
        for (const entry of value) if (entry != null) set.add(String(entry));
        return set;
    }
    if (typeof value !== 'string' && typeof value[Symbol.iterator] === 'function') {
        for (const entry of value) if (entry != null) set.add(String(entry));
    }
    return set;
}

function optionNow(value) {
    const raw = typeof value === 'function' ? value() : (value == null ? Date.now() : value);
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

function verifyPublicBroadcast(raw, channelUserId) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const idValues = [];
    if (raw.id !== undefined && raw.id !== null && raw.id !== '') idValues.push(raw.id);
    if (raw.stream_id !== undefined && raw.stream_id !== null && raw.stream_id !== '') idValues.push(raw.stream_id);
    if (raw.streamId !== undefined && raw.streamId !== null && raw.streamId !== '') idValues.push(raw.streamId);
    if (!idValues.length) return null;
    const ids = idValues.map(positiveId);
    if (ids.some((id) => id == null) || ids.some((id) => id !== ids[0])) return null;
    const id = ids[0];

    const ownerValues = [];
    for (const key of ['user_id', 'userId', 'owner_user_id', 'ownerId', 'channel_user_id', 'channelUserId']) {
        if (raw[key] !== undefined && raw[key] !== null && raw[key] !== '') ownerValues.push(raw[key]);
    }
    if (!ownerValues.length) return null;
    const owners = ownerValues.map(positiveId);
    if (owners.some((owner) => owner == null || owner !== channelUserId)) return null;

    if (raw.channel && typeof raw.channel === 'object' && !Array.isArray(raw.channel)) {
        if (raw.channel.user_id != null && positiveId(raw.channel.user_id) !== channelUserId) return null;
        if (raw.channel.id != null && raw.channel_id != null && positiveId(raw.channel.id) !== positiveId(raw.channel_id)) return null;
    }
    for (const key of ['kind', 'managed_kind', 'managedKind', 'stream_kind', 'streamKind']) {
        if (raw[key] != null && raw[key] !== '' && lower(raw[key]) !== 'normal') return null;
    }
    if (flag(raw.curtain_up) || flag(raw.curtainUp)) return null;

    let live = false;
    for (const key of ['is_live', 'isLive']) {
        if (raw[key] !== undefined && raw[key] !== null && raw[key] !== '') {
            if (!flag(raw[key])) return null;
            live = true;
        }
    }
    if (!live && raw.live !== undefined && raw.live !== null && raw.live !== '') {
        if (!flag(raw.live)) return null;
        live = true;
    }
    for (const key of ['state', 'status']) {
        if (raw[key] === undefined || raw[key] === null || raw[key] === '') continue;
        if (!['live', 'active', 'broadcasting'].includes(lower(raw[key]))) return null;
        live = true;
    }
    if (!live) return null;
    if ((raw.ended_at != null && String(raw.ended_at).trim() !== '') || (raw.endedAt != null && String(raw.endedAt).trim() !== '')) return null;
    if (flag(raw.ended) || flag(raw.is_ended) || flag(raw.isEnded) || flag(raw.offline)) return null;

    for (const key of ['visibility', 'privacy', 'audience']) {
        if (raw[key] != null && raw[key] !== '' && lower(raw[key]) !== 'public') return null;
    }
    for (const key of ['is_public', 'isPublic', 'public', 'listed', 'is_listed', 'isListed']) {
        if (raw[key] !== undefined && raw[key] !== null && raw[key] !== '' && !flag(raw[key])) return null;
    }
    if (flag(raw.unlisted) || flag(raw.is_unlisted) || flag(raw.isUnlisted) || flag(raw.private) || flag(raw.is_private) || flag(raw.isPrivate)) return null;
    return { id, channelUserId };
}

function extractMessages(value) {
    if (Array.isArray(value)) return { ok: true, rows: value };
    if (value && typeof value === 'object' && Array.isArray(value.messages)) return { ok: true, rows: value.messages };
    return { ok: false, rows: [] };
}

async function defaultAiDerivationEnabled(userId) {
    try {
        const db = require('../../db/database');
        if (typeof db.isAiDerivationEnabled !== 'function') return false;
        return !!(await db.isAiDerivationEnabled(userId));
    } catch { return false; }
}

async function defaultResolveBroadcast(userId) {
    try {
        const db = require('../../db/database');
        if (typeof db.getStreamByUserId !== 'function') return null;
        return await db.getStreamByUserId(userId);
    } catch { return null; }
}

/**
 * Pure: eligible real human chat in the last `windowMs` (default/max 60_000 ms) as plain strings,
 * oldest -> newest. Rows from other streams/owners, non-chat rows (donations/system/command/...),
 * AI/bot/Vibe rows, deleted/hidden/removed/redacted/filtered/expired/opted-out rows, rows with
 * missing/ambiguous viewer identity or timestamps, and rows outside [now - windowMs, now] are
 * dropped. At least 3 distinct eligible viewers are required; otherwise []. Numeric ids ascending
 * and timestamps ascending determine order (input order breaks ties). Only the newest maxRows are
 * kept; maxRows is capped at 2000, maxChars at 500.
 */
function normalizeStyleRows(rows, opts = {}) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const maxRows = clamp(positiveInt(options.maxRows, DEFAULT_MAX_ROWS), 1, MAX_ROWS);
    const maxChars = clamp(positiveInt(options.maxChars, DEFAULT_MAX_CHARS), 1, MAX_CHARS);
    const windowMs = windowMsOption(options.windowMs);
    const bots = botNameSet(options.botNames);
    const ownerId = positiveId(options.ownerId) || positiveId(options.channelUserId);
    const channelUserId = positiveId(options.channelUserId) || ownerId;
    const streamId = positiveId(options.streamId);
    const nowMs = optionNow(options.now);
    if (nowMs == null) return [];
    if (options.aiDerivationEnabled === false) return [];
    const optedOut = optedOutSet(options.optedOut);
    const isOptedOut = typeof options.isOptedOut === 'function' ? options.isOptedOut : null;
    if (!Array.isArray(rows) || !rows.length) return [];
    const minViewers = Math.max(MIN_VIEWERS, positiveInt(options.minViewers, MIN_VIEWERS));
    const floor = nowMs - windowMs;
    const candidates = [];

    for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        if (row.message_type !== 'chat') continue;
        if (streamId != null) {
            if (positiveId(row.stream_id) !== streamId) continue;
        }
        if (channelUserId != null && row.channel_user_id != null && row.channel_user_id !== '') {
            if (positiveId(row.channel_user_id) !== channelUserId) continue;
        }
        const ts = parseTimestamp(row.timestamp);
        if (ts == null || ts < floor || ts > nowMs) continue;
        const meta = parseMetadata(row);
        const frame = row.frame && typeof row.frame === 'object' && !Array.isArray(row.frame) ? row.frame : null;
        const objects = rowObjects(row, meta, frame);
        if (isAiOrBot(row, bots, objects)) continue;
        if (isDeletedOrHidden(row, objects)) continue;
        if (isExpired(objects, nowMs)) continue;
        if (isOptedOutRow(objects)) continue;
        if (isOwnerRow(row, ownerId, objects)) continue;
        const identity = viewerIdentity(row);
        if (!identity) continue;
        if (optedOut.has(identity)) continue;
        if (isOptedOut) {
            let blocked = false;
            try {
                const verdict = isOptedOut(identity);
                if (verdict && typeof verdict.then === 'function') blocked = true;
                else blocked = !!verdict;
            } catch { blocked = true; }
            if (blocked) continue;
        }
        const text = cleanText(textOf(row), maxChars);
        if (!text) continue;
        candidates.push({ text, ts, id: numericId(row), index, identity });
    }

    const viewers = new Set();
    for (const item of candidates) viewers.add(item.identity);
    if (viewers.size < minViewers) return [];
    candidates.sort((a, b) => (a.ts - b.ts)
        || ((a.id != null && b.id != null) ? (a.id - b.id) : 0)
        || (a.index - b.index));
    const texts = candidates.map((item) => item.text);
    return texts.length > maxRows ? texts.slice(texts.length - maxRows) : texts;
}

/**
 * Bounded per-channel cache over a stream-scoped Chat reader. The default broadcast resolver is
 * db.getStreamByUserId (ordinary live stream only) and the default reader is
 * chat-client.readMessages({ stream_id, limit, types: ['chat'] }); both load lazily. Tests/callers
 * may inject `resolveBroadcast(channelUserId)`, `readMessages(query, context)`,
 * `isAiDerivationEnabled(channelUserId)`, `isOptedOut(viewerKey)`, `optedOut`, `windowMs`, `now`.
 */
function createStyleSource(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const ttlMs = Number.isFinite(Number(opts.ttlMs)) && Number(opts.ttlMs) >= 0 ? Number(opts.ttlMs) : DEFAULT_TTL_MS;
    const baseRows = clamp(positiveInt(opts.maxRows, DEFAULT_MAX_ROWS), 1, MAX_ROWS);
    const maxChars = clamp(positiveInt(opts.maxChars, DEFAULT_MAX_CHARS), 1, MAX_CHARS);
    const maxChannels = clamp(positiveInt(opts.maxChannels, 100), 1, MAX_CHANNELS);
    const windowMs = windowMsOption(opts.windowMs);
    const minViewers = Math.max(MIN_VIEWERS, positiveInt(opts.minViewers, MIN_VIEWERS));
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const resolveBroadcast = typeof opts.resolveBroadcast === 'function' ? opts.resolveBroadcast : defaultResolveBroadcast;
    const isAiDerivationEnabled = typeof opts.isAiDerivationEnabled === 'function' ? opts.isAiDerivationEnabled : defaultAiDerivationEnabled;
    const isOptedOut = typeof opts.isOptedOut === 'function' ? opts.isOptedOut : null;
    const staticOptedOut = optedOutSet(opts.optedOut);
    let reader = typeof opts.readMessages === 'function' ? opts.readMessages : null;
    const cache = new Map();
    const latestSequence = new Map();
    let generation = 0;
    let sequence = 0;
    let lastStreamByChannel = new Map();

    async function read(streamId, limit, channelId) {
        const query = { stream_id: streamId, limit, types: ['chat'] };
        const context = { channelUserId: channelId, streamId, limit };
        if (!reader) {
            const client = require('../../chat/chat-client');
            reader = async (q) => await client.readMessages(q);
        }
        return await reader(query, context);
    }

    async function resolve(id) {
        let raw;
        try {
            raw = await resolveBroadcast(id);
        } catch { raw = null; }
        return verifyPublicBroadcast(raw, id);
    }

    function keyFor(channelId, streamId, bots) {
        const botKey = canonicalBotKey(bots);
        return botKey ? `${channelId}|${streamId}|${botKey}` : `${channelId}|${streamId}`;
    }

    function store(key, channelId, streamId, rows, fetchMax, at) {
        if (ttlMs <= 0) return;
        if (cache.has(key)) cache.delete(key);
        for (const [otherKey, entry] of cache) {
            if (entry.channelId === channelId && entry.streamId !== streamId) cache.delete(otherKey);
        }
        cache.set(key, { channelId, streamId, fetchMax, rows: rows.slice(), at });
        while (cache.size > maxChannels) {
            const oldest = cache.keys().next().value;
            cache.delete(oldest);
        }
    }

    function trim(rows, requested) {
        return rows.length > requested ? rows.slice(rows.length - requested) : rows.slice();
    }

    function dropChannel(id) {
        for (const [key, entry] of cache) {
            if (entry.channelId === id) cache.delete(key);
        }
        lastStreamByChannel.delete(id);
    }

    async function rows(channelUserId, callOptions = {}) {
        const id = positiveId(channelUserId);
        if (!id) return [];
        const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
        const requested = callOpts.maxRows == null
            ? baseRows
            : clamp(positiveInt(callOpts.maxRows, baseRows), 1, MAX_ROWS);
        const bots = botNameSet(callOpts.botNames);
        let expectedStreamId = null;
        if (callOpts.streamId !== undefined && callOpts.streamId !== null && callOpts.streamId !== '') {
            expectedStreamId = positiveId(callOpts.streamId);
            if (!expectedStreamId) return [];
        }

        const startedRaw = Number(now());
        const startedAt = Number.isFinite(startedRaw) ? startedRaw : 0;
        const callGeneration = generation;

        let derivationOn = false;
        try { derivationOn = !!(await isAiDerivationEnabled(id)); } catch { derivationOn = false; }
        if (generation !== callGeneration) return [];
        if (!derivationOn) {
            invalidate(id);
            return [];
        }

        const broadcast = await resolve(id);
        if (generation !== callGeneration) return [];
        if (!broadcast) {
            invalidate(id);
            return [];
        }
        if (expectedStreamId != null && broadcast.id !== expectedStreamId) return [];

        const previousStream = lastStreamByChannel.get(id);
        if (previousStream != null && previousStream !== broadcast.id) {
            generation++;
            dropChannel(id);
        }
        lastStreamByChannel.set(id, broadcast.id);

        const key = keyFor(id, broadcast.id, bots);
        const entry = cache.get(key);
        const checkNowRaw = Number(now());
        const checkNow = Number.isFinite(checkNowRaw) ? checkNowRaw : 0;
        if (entry && (checkNow - entry.at) < ttlMs && requested <= entry.fetchMax) {
            cache.delete(key);
            cache.set(key, entry);
            return trim(entry.rows, requested);
        }
        if (entry) cache.delete(key);

        const capturedGeneration = generation;
        const seq = ++sequence;
        latestSequence.set(key, seq);
        const limit = Math.min(CHAT_LIMIT_MAX, Math.max(CHAT_LIMIT_MIN, requested));
        let raw = null;
        try {
            raw = await read(broadcast.id, limit, id);
        } catch {
            raw = null;
        }
        const stillCurrent = () => generation === capturedGeneration && latestSequence.get(key) === seq;
        if (!stillCurrent()) return [];
        const extracted = extractMessages(raw);
        if (!extracted.ok) {
            cache.delete(key);
            if (latestSequence.get(key) === seq) latestSequence.delete(key);
            return [];
        }

        const optedOut = new Set(staticOptedOut);
        if (isOptedOut) {
            const identities = new Set();
            for (const row of extracted.rows) {
                if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
                const identity = viewerIdentity(row);
                if (identity) identities.add(identity);
            }
            try {
                for (const identity of identities) {
                    if (await isOptedOut(identity)) optedOut.add(identity);
                }
            } catch {
                if (stillCurrent()) {
                    cache.delete(key);
                    if (latestSequence.get(key) === seq) latestSequence.delete(key);
                    invalidate(id);
                }
                return [];
            }
            if (!stillCurrent()) return [];
        }

        const normalized = normalizeStyleRows(extracted.rows, {
            botNames: bots,
            maxRows: requested,
            maxChars,
            windowMs,
            now: startedAt,
            ownerId: id,
            channelUserId: id,
            streamId: broadcast.id,
            minViewers,
            optedOut,
        });
        if (!stillCurrent()) return [];

        const finishedRaw = Number(now());
        const finishedAt = Number.isFinite(finishedRaw) ? finishedRaw : startedAt;
        if (ttlMs > 0 && (finishedAt - startedAt) < ttlMs) {
            store(key, id, broadcast.id, normalized, requested, startedAt);
        }
        if (latestSequence.get(key) === seq) latestSequence.delete(key);
        return normalized.slice();
    }

    function invalidate(channelUserId) {
        const id = positiveId(channelUserId);
        if (!id) return;
        generation++;
        dropChannel(id);
    }

    function clear() {
        generation++;
        cache.clear();
        latestSequence.clear();
        lastStreamByChannel.clear();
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
