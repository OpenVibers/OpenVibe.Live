'use strict';

/**
 * Bounded real-chat style source for AI viewers (plan-ai-viewers-1219, "Style from the real channel").
 * Owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic
 * and not less spammy and more reactiony, and also like use all the AI features and analysis and
 * transcriptions and all the other data together."
 *
 * This is the narrow, privacy-preserving read side for style calibration. `rows(channelUserId)`
 * answers plain chat strings (oldest -> newest, no usernames, ids or row objects) for `style.js`'s
 * `channelStyle()`. It only uses the scoped Chat service read, never an inference provider.
 *
 * ── Review fixes in this revision ───────────────────────────────────────────────────────────────
 * 1. Real Chat eligibility and the three-viewer threshold. The default reader is
 *    `chat-client.readViewerStyleMessages({ stream_id, channel_user_id, limit })`; its companion OpenVibe.Chat
 *    change returns `metadata`, `is_deleted`, `is_filtered` and `auto_delete_at` alongside the
 *    existing fields, and excludes deleted/filtered/expired rows by default. Here every row must
 *    carry explicit, known eligibility/provenance fields (`is_deleted === 0`, `is_filtered === 0`,
 *    `auto_delete_at` null or a valid future time, `metadata` null/JSON object or object,
 *    `source_platform` null or string, `stream_id`/`channel_user_id` matching the verified public
 *    stream, and `message_type === 'chat'`); a row missing them or with an unknown/malformed value
 *    fails closed and never counts. Owner, bot/AI/Vibe (source or metadata markers), system,
 *    donation, deleted, hidden, filtered, expired, opted-out rows and rows without stable viewer
 *    identity or valid cleaned text are all excluded before counting distinct viewers. At least
 *    THREE distinct eligible viewers with valid cleaned text are required; an ineligible row never
 *    counts toward the threshold.
 * 2. No verbatim cache; completion-time window; threshold-safe trimming. The cache stores ONLY a
 *    non-verbatim authorized aggregate summary (row/char/question/emote counts of the normalized
 *    result that passed every check and the viewer threshold) — never chat strings, ids or
 *    usernames. `rows()` always performs a fresh, authorized Chat read; a cached summary is never
 *    served as chat text, so deleted/expired/opted-out rows and the 60-second window are honored
 *    on every call. Window filtering uses the current/completion `now()` after all awaits, so a
 *    late read cannot return rows that already fell out of the inclusive [now - windowMs, now]
 *    window. After sorting oldest -> newest, the output is trimmed to at most `maxRows` while
 *    guaranteeing at least `minViewers` distinct viewers: if the newest `maxRows` rows would
 *    contain fewer, newer rows from missing viewers are backfilled and the oldest removable rows
 *    are dropped; if `maxRows < minViewers` or the final set cannot keep `minViewers`, it returns
 *    `[]`. Cleaning, `maxChars` (<= 500), `maxRows` (<= 2000) and ordering are unchanged.
 * 3. Fail-closed consent and revalidation after asynchronous lookups. Consent uses the strict database
 *    helper `db.isAiDerivationEnabledStrict` (absent/throw/unknown shape/missing or non-enabled row
 *    => false); injected `isAiDerivationEnabled` must return strict `true`. Before and after every
 *    await (broadcast resolve, read, opt-out checks, revalidation) the read verifies its captured
 *    channel state/version and global clear epoch are still current, re-checks consent, and
 *    resolves the channel's CURRENT public live broadcast again to require the same stream id
 *    still public/live. Switching streams, going private/unlisted/offline/ended or revoking consent
 *    while pending discards the result, drops that channel's cache/state and returns `[]`. The final
 *    Chat snapshot (authority for each author: opt-out, edit, deletion, moderation, relay hide,
 *    expiry) is followed by exactly one handoff check of Live's authorities (creator consent and the
 *    same current public broadcast, looked up concurrently); the 60-second window, expiry and the
 *    three-distinct-viewer threshold are then evaluated at handoff time on that snapshot.
 * 4. Per-channel cancellation, bounded tracking. `invalidate(channelUserId)` bumps only that
 *    channel's version and drops its cache/active-read/stream state, so an unrelated offline/errored
 *    channel never cancels another channel's valid in-flight read; `clear()` bumps a global epoch
 *    and clears everything (cancelling all). The aggregate cache and channel states are LRU-bounded to `maxChannels`.
 *    One active read token per channel starts before any await; a newer call supersedes old calls
 *    for that channel only, independent of how many bot-name variants it uses.
 *
 * ── Current public live broadcast only ──────────────────────────────────────────────────────────
 * `resolveBroadcast(channelUserId)` resolves the channel's CURRENT broadcast (lazily
 * `db.getCurrentPublishedStyleBroadcast` by default) and the result is verified here: the row must name a positive
 * stream id, be owned by `channelUserId`, be live (`is_live`/`live` true or live state, no
 * `ended_at`/ended flag), be public (`visibility`/`privacy`/`audience` absent or `'public'`, not
 * unlisted/private), and not an agent stream or curtained session. `callOptions.streamId`, when
 * given, must equal the verified broadcast's id. When there is no current public live broadcast
 * (offline, ended, private, unlisted, wrong owner, lookup failed) nothing is read, the channel's
 * cache is dropped and the answer is `[]`.
 *
 * ── Stream-scoped, 60-second, eligible rows ─────────────────────────────────────────────────────
 * Reads are stream-scoped only: default `chat-client.readViewerStyleMessages({ stream_id, channel_user_id, limit })`,
 * never the channel-wide `channel_user_id` history. Chat answers newest-first (sorted oldest ->
 * newest here), and the injected `readMessages(query, context)` receives the same stream-scoped
 * query plus `{ channelUserId, streamId, limit }`. `windowMs` defaults to and is capped at 60_000;
 * every row needs a real parseable `timestamp` (SQL UTC, ISO or numeric epoch ms) inside the
 * inclusive [now - windowMs, now] window at read completion.
 *
 * Viewer identity is deterministic and never username-only: `user_id` (positive integer) is
 * preferred as `u:<id>`, else a non-empty stable `anon_id` as `a:<anonId>`, else a stable
 * `viewer_id`/`viewerId`/`chatter_id`/`author_id` style field as `v:<value>`, else a relayed
 * external handle only when `source_platform` is present as `r:<platform>:<handle>`. Rows missing
 * an identity, with an invalid id, or with only a bare username are dropped. Repeated rows from one
 * viewer count once for the threshold.
 *
 * ── Cache: authorized non-verbatim aggregates only ──────────────────────────────────────────────
 * The per-channel cache key includes the verified broadcast id and canonical `botNames`, and stores
 * only `{ count, chars, questions, emotes, longest }` derived from the normalized plain-string
 * result that passed every check and the viewer threshold (never raw Chat rows and never chat text
 * itself). Entry time is the read fetch start, so a slow read does not become fresh; only successful
 * authorized reads store a summary, and failures drop the key. `ttlMs <= 0` disables summaries.
 * `size()` is the cache entry count; `debugState()` returns bounded metadata (summary numbers and
 * tracking sizes, no chat text/ids/usernames) for tests.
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

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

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

function cleanZeroFlag(value) {
    return value === false || value === 0 || value === '0';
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

/** Strict metadata parse: missing/malformed/non-object metadata fails closed. */
function parseMetadataStrict(row) {
    if (!hasOwn(row, 'metadata')) return { ok: false, value: null };
    const raw = row.metadata;
    if (raw === null) return { ok: true, value: null };
    if (typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, value: raw };
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return { ok: false, value: null };
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed === null) return { ok: true, value: null };
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
        } catch { /* malformed metadata is ineligible */ }
    }
    return { ok: false, value: null };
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
        if (typeof db.isAiDerivationEnabledStrict !== 'function') return false;
        return (await db.isAiDerivationEnabledStrict(userId)) === true;
    } catch { return false; }
}

async function defaultResolveBroadcast(userId) {
    try {
        const db = require('../../db/database');
        if (typeof db.getCurrentPublishedStyleBroadcast !== 'function') return null;
        return await db.getCurrentPublishedStyleBroadcast(userId);
    } catch { return null; }
}

/**
 * Keep at most maxRows newest candidates while guaranteeing at least minViewers distinct viewer
 * identities (and never outputting a sub-threshold set): start with the newest maxRows; if fewer
 * than minViewers identities remain, backfill the newest row of each missing viewer; then drop the
 * oldest removable rows (duplicates first) until length <= maxRows. Returns [] when maxRows cannot
 * hold minViewers or the threshold cannot be kept.
 */
function trimCandidates(candidates, maxRows, minViewers) {
    if (!candidates.length || maxRows < minViewers) return [];
    const allViewers = new Set();
    for (const item of candidates) allViewers.add(item.identity);
    if (allViewers.size < minViewers) return [];
    if (candidates.length <= maxRows) return candidates;

    const start = candidates.length - maxRows;
    const selected = [];
    const counts = new Map();
    for (let i = start; i < candidates.length; i++) {
        const item = candidates[i];
        selected.push({ item, pos: i });
        counts.set(item.identity, (counts.get(item.identity) || 0) + 1);
    }
    while (counts.size < minViewers) {
        let pick = -1;
        for (let i = start - 1; i >= 0; i--) {
            if (!counts.has(candidates[i].identity)) { pick = i; break; }
        }
        if (pick < 0) return [];
        const item = candidates[pick];
        selected.push({ item, pos: pick });
        counts.set(item.identity, 1);
    }
    selected.sort((a, b) => a.pos - b.pos);
    while (selected.length > maxRows) {
        let removed = false;
        for (let i = 0; i < selected.length; i++) {
            const identity = selected[i].item.identity;
            const count = counts.get(identity);
            if (count > 1 || counts.size > minViewers) {
                if (count > 1) counts.set(identity, count - 1);
                else counts.delete(identity);
                selected.splice(i, 1);
                removed = true;
                break;
            }
        }
        if (!removed) return [];
    }
    const kept = new Set();
    for (const entry of selected) kept.add(entry.item.identity);
    if (kept.size < minViewers) return [];
    return selected.map((entry) => entry.item);
}

/**
 * Pure: eligible real human chat in the last `windowMs` (default/max 60_000 ms) as plain strings,
 * oldest -> newest. Every row must carry explicit Chat eligibility/provenance fields
 * (`is_deleted === 0`, `is_filtered === 0`, `auto_delete_at` null or valid future,
 * `metadata` null/JSON object, `source_platform` null/string, matching stream/channel when given,
 * `message_type === 'chat'`, parseable timestamp); missing/malformed fields fail closed. Rows from
 * other streams/owners, non-chat rows (donations/system/command/...), AI/bot/Vibe rows,
 * deleted/hidden/removed/redacted/filtered/expired/opted-out rows, rows with missing/ambiguous
 * viewer identity or timestamps, and rows outside [now - windowMs, now] are dropped. At least
 * `minViewers` (minimum 3) distinct eligible viewers are required; otherwise []. Numeric ids
 * ascending and timestamps ascending determine order (input order breaks ties). Output is trimmed
 * to at most maxRows while keeping at least minViewers distinct viewers (or [] if impossible);
 * maxRows is capped at 2000, maxChars at 500.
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
    if (maxRows < minViewers) return [];
    const floor = nowMs - windowMs;
    const candidates = [];

    for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        if (row.message_type !== 'chat') continue;
        if (!hasOwn(row, 'is_deleted') || !cleanZeroFlag(row.is_deleted)) continue;
        if (!hasOwn(row, 'is_filtered') || !cleanZeroFlag(row.is_filtered)) continue;
        if (!hasOwn(row, 'auto_delete_at') || row.auto_delete_at === undefined) continue;
        if (row.auto_delete_at !== null) {
            const autoDeleteAt = parseTimestamp(row.auto_delete_at);
            if (autoDeleteAt == null || autoDeleteAt <= nowMs) continue;
        }
        if (!hasOwn(row, 'source_platform')) continue;
        const sourcePlatform = row.source_platform;
        if (sourcePlatform !== null && typeof sourcePlatform !== 'string') continue;
        if (streamId != null && (!hasOwn(row, 'stream_id') || positiveId(row.stream_id) !== streamId)) continue;
        if (channelUserId != null && (!hasOwn(row, 'channel_user_id') || positiveId(row.channel_user_id) !== channelUserId)) continue;
        const ts = parseTimestamp(row.timestamp);
        if (ts == null || ts < floor || ts > nowMs) continue;
        const metadata = parseMetadataStrict(row);
        if (!metadata.ok) continue;
        const meta = metadata.value;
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
    const kept = trimCandidates(candidates, maxRows, minViewers);
    if (!kept.length) return [];
    return kept.map((item) => item.text);
}

function summarizeRows(rows) {
    let chars = 0;
    let questions = 0;
    let emotes = 0;
    let longest = 0;
    for (const text of rows) {
        chars += text.length;
        if (text.length > longest) longest = text.length;
        if (text.endsWith('?')) questions += 1;
        const found = text.match(/:[A-Za-z0-9_+-]+:/g);
        if (found) emotes += found.length;
    }
    return { count: rows.length, chars, questions, emotes, longest };
}

/**
 * Bounded per-channel source over a stream-scoped Chat reader. The default broadcast resolver is
 * db.getCurrentPublishedStyleBroadcast (proven ordinary publication), the default consent check is the strict
 * fail-closed db.isAiDerivationEnabledStrict, and the default reader is
 * chat-client.readMessages({ stream_id, limit, types: ['chat'] }); all load lazily. Tests/callers
 * may inject `resolveBroadcast(channelUserId)`, `readMessages(query, context)`,
 * `isAiDerivationEnabled(channelUserId)`, `isOptedOut(viewerKey)`, `optedOut`, `windowMs`, `now`.
 * An injected test reader may also supply `revalidateMessages(query, context)` for the final current snapshot.
 * `rows()` returns only fresh authorized plain strings; the cache holds non-verbatim aggregate
 * summaries only. `invalidate(channelUserId)` is per-channel; `clear()` cancels all. `debugState()`
 * exposes bounded summary/tracking metadata (never chat text) for tests.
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
    const reader = typeof opts.readMessages === 'function' ? opts.readMessages : null;
    const revalidateMessages = typeof opts.revalidateMessages === 'function' ? opts.revalidateMessages : null;
    const cache = new Map();
    const channelStates = new Map();
    let clearEpoch = 0;

    function currentTime() {
        const raw = Number(now());
        return Number.isFinite(raw) ? raw : null;
    }

    async function read(streamId, limit, channelId, final = false) {
        const context = { channelUserId: channelId, streamId, limit };
        if (reader) {
            const adapterQuery = { stream_id: streamId, limit, types: ['chat'] };
            return await (final ? revalidateMessages : reader)(adapterQuery, context);
        }
        const client = require('../../chat/chat-client');
        // No older/general history fallback: only Chat can read live author consent.
        return await client.readViewerStyleMessages({ stream_id: streamId, channel_user_id: channelId, limit });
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

    function dropCacheForChannel(id) {
        for (const [key, entry] of cache) {
            if (entry.channelId === id) cache.delete(key);
        }
    }

    function stateFor(id) {
        const existing = channelStates.get(id);
        if (existing) {
            channelStates.delete(id);
            channelStates.set(id, existing);
            return existing;
        }
        const state = { lastStreamId: null, active: null };
        channelStates.set(id, state);
        while (channelStates.size > maxChannels) {
            const oldestId = channelStates.keys().next().value;
            channelStates.delete(oldestId);
            dropCacheForChannel(oldestId);
        }
        return state;
    }

    function storeSummary(key, channelId, streamId, rows, fetchMax, at) {
        if (ttlMs <= 0) return;
        if (cache.has(key)) cache.delete(key);
        for (const [otherKey, entry] of cache) {
            if (entry.channelId === channelId && entry.streamId !== streamId) cache.delete(otherKey);
        }
        cache.set(key, {
            key,
            channelId,
            streamId,
            fetchMax,
            at,
            summary: summarizeRows(rows),
        });
        while (cache.size > maxChannels) {
            const oldestKey = cache.keys().next().value;
            cache.delete(oldestKey);
        }
    }

    async function rows(channelUserId, callOptions = {}) {
        const id = positiveId(channelUserId);
        if (!id) return [];
        const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
        const requested = callOpts.maxRows == null
            ? baseRows
            : clamp(positiveInt(callOpts.maxRows, baseRows), 1, MAX_ROWS);
        if (requested < minViewers) return [];
        const bots = botNameSet(callOpts.botNames);
        let expectedStreamId = null;
        if (callOpts.streamId !== undefined && callOpts.streamId !== null && callOpts.streamId !== '') {
            expectedStreamId = positiveId(callOpts.streamId);
            if (!expectedStreamId) return [];
        }

        const startedAt = currentTime();
        if (startedAt == null) return [];
        const epoch = clearEpoch;
        const state = stateFor(id);
        const token = {};
        state.active = token; // Read-start order, not order of eventual resolved broadcasts.

        const canceled = () => clearEpoch !== epoch
            || channelStates.get(id) !== state
            || state.active !== token;
        const abandon = () => {
            if (state.active === token) state.active = null;
        };

        // Initial consent: strict true only; false/throw/unknown drops the channel.
        let consented = false;
        try { consented = (await isAiDerivationEnabled(id)) === true; } catch { consented = false; }
        if (canceled()) return [];
        if (!consented) {
            invalidate(id);
            return [];
        }

        const broadcast = await resolve(id);
        if (canceled()) return [];
        if (!broadcast) {
            invalidate(id);
            return [];
        }
        if (expectedStreamId != null && broadcast.id !== expectedStreamId) {
            abandon();
            return [];
        }

        // A new broadcast id drops the old stream's summary.
        if (state.lastStreamId != null && state.lastStreamId !== broadcast.id) {
            dropCacheForChannel(id);
        }
        state.lastStreamId = broadcast.id;
        channelStates.delete(id);
        channelStates.set(id, state);

        const key = keyFor(id, broadcast.id, bots);
        const limit = Math.min(CHAT_LIMIT_MAX, Math.max(CHAT_LIMIT_MIN, requested));

        const authFailure = () => {
            if (!canceled()) invalidate(id);
            else abandon();
            return [];
        };
        const finishReauth = (status) => {
            if (status === 'ok') return null;
            if (status === 'canceled') {
                abandon();
                return [];
            }
            return authFailure();
        };
        const reauthorize = async (expectedId) => {
            if (canceled()) return 'canceled';
            let on = false;
            try { on = (await isAiDerivationEnabled(id)) === true; } catch { on = false; }
            if (canceled()) return 'canceled';
            if (!on) return 'auth';
            let currentBroadcast = null;
            try { currentBroadcast = await resolve(id); } catch { currentBroadcast = null; }
            if (canceled()) return 'canceled';
            if (!currentBroadcast || currentBroadcast.id !== expectedId) return 'auth';
            if (resolveBroadcast === defaultResolveBroadcast && isAiDerivationEnabled === defaultAiDerivationEnabled) return 'ok';
            let onAgain = false;
            try { onAgain = (await isAiDerivationEnabled(id)) === true; } catch { onAgain = false; }
            if (canceled()) return 'canceled';
            if (!onAgain) return 'auth';
            return 'ok';
        };

        // Handoff: creator consent and the current public broadcast in one concurrent round, so the
        // window after the final Chat snapshot stays as short as one lookup. Opt-out, End or a
        // replacement broadcast while that snapshot was pending discards it and drops the channel.
        const verifyHandoff = async (expectedId) => {
            if (canceled()) return 'canceled';
            const [on, currentBroadcast] = await Promise.all([
                (async () => {
                    try { return (await isAiDerivationEnabled(id)) === true; } catch { return false; }
                })(),
                resolve(id),
            ]);
            if (canceled()) return 'canceled';
            if (!on || !currentBroadcast || currentBroadcast.id !== expectedId) return 'auth';
            return 'ok';
        };

        const preAuth = await reauthorize(broadcast.id);
        if (preAuth !== 'ok') return finishReauth(preAuth);

        let raw = null;
        try {
            raw = await read(broadcast.id, limit, id);
        } catch {
            raw = null;
        }
        const afterRead = await reauthorize(broadcast.id);
        if (afterRead !== 'ok') return finishReauth(afterRead);

        const extracted = extractMessages(raw);
        if (!extracted.ok) {
            cache.delete(key);
            abandon();
            return [];
        }

        let currentRows = extracted.rows;
        const optedOut = new Set(staticOptedOut);
        const identities = new Set();
        if (isOptedOut) {
            for (const row of extracted.rows) {
                if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
                const rowId = viewerIdentity(row);
                if (rowId) identities.add(rowId);
            }
            try {
                for (const identity of identities) {
                    if (await isOptedOut(identity)) optedOut.add(identity);
                }
            } catch {
                if (canceled()) abandon();
                else invalidate(id);
                return [];
            }
            const afterOptOut = await reauthorize(broadcast.id);
            if (afterOptOut !== 'ok') return finishReauth(afterOptOut);
        }

        if (!reader || revalidateMessages) {
            // A delayed first response (or injected async policy) can already be stale. All per-author
            // opt-out lookups above precede this final Chat snapshot: Chat's response is the authoritative
            // author consent/edit/deletion/filter/relay/expiry state. Live's own two authorities (the
            // creator's consent and the current public broadcast) can change while it is pending, so the
            // handoff check below is the only await after it and verifies both again.
            let refreshed;
            try { refreshed = extractMessages(await read(broadcast.id, limit, id, true)); }
            catch { refreshed = { ok: false, rows: [] }; }
            if (!refreshed.ok) {
                cache.delete(key);
                abandon();
                return [];
            }
            currentRows = isOptedOut ? refreshed.rows.filter((row) => identities.has(viewerIdentity(row))) : refreshed.rows;
            const handoff = await verifyHandoff(broadcast.id);
            if (handoff !== 'ok') return finishReauth(handoff);
        }

        // Window, expiry and the three-viewer threshold are judged at handoff time, after every await.
        const filterNow = currentTime();
        if (filterNow == null) {
            abandon();
            return [];
        }
        const normalized = normalizeStyleRows(currentRows, {
            botNames: bots,
            maxRows: requested,
            maxChars,
            windowMs,
            now: filterNow,
            ownerId: id,
            channelUserId: id,
            streamId: broadcast.id,
            minViewers,
            optedOut,
        });
        if (canceled()) {
            abandon();
            return [];
        }

        const finishedAt = currentTime();
        if (ttlMs > 0 && finishedAt != null && (finishedAt - startedAt) < ttlMs) {
            storeSummary(key, id, broadcast.id, normalized, requested, startedAt);
        }
        abandon();
        return normalized.slice();
    }

    function invalidate(channelUserId) {
        const id = positiveId(channelUserId);
        if (!id) return;
        dropCacheForChannel(id);
        channelStates.delete(id);
    }

    function clear() {
        clearEpoch++;
        cache.clear();
        channelStates.clear();
    }

    function size() {
        return cache.size;
    }

    function debugState() {
        return {
            cacheSize: cache.size,
            cache: Array.from(cache.values()).map((entry) => ({
                key: entry.key,
                channelId: entry.channelId,
                streamId: entry.streamId,
                fetchMax: entry.fetchMax,
                at: entry.at,
                summary: { ...entry.summary },
            })),
            tracking: {
                latestSequence: Array.from(channelStates.values()).filter((state) => state.active).length,
                lastStreamByChannel: channelStates.size,
                channelVersions: channelStates.size,
                clearEpoch,
                maxChannels,
            },
        };
    }

    return { rows, invalidate, clear, size, debugState };
}

module.exports = {
    normalizeStyleRows,
    createStyleSource,
    MAX_ROWS,
    MAX_CHARS,
};
