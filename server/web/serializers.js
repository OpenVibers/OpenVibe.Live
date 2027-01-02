'use strict';
const { isMessage: isAiViewerMessage } = require('openvibe-shared/chat-ai-mark');
/**
 * Outward-facing shapes for rows that carry secrets.
 *
 * Most getters in server/db/database.js are `SELECT *`, and route handlers used to strip secret
 * columns by hand with `delete row.stream_key`. That works until one handler forgets: the public
 * channel endpoint returned every slot's ingest key (managed_streams[].stream_key) because the
 * handler deleted the key from `streams` and `channel` but not from `managed_streams`, which let
 * anyone publish to any streamer's slot.
 *
 * These functions copy a row and drop anything secret, so a new column is private until someone
 * decides otherwise. They never mutate their input — the same row object is often reused for the
 * owner's view of the same response.
 */

// Columns that must never leave a privileged boundary, wherever they appear.
const ALWAYS_SECRET = [
    'stream_key', 'managed_stream_key', 'password_hash', 'token', 'access_token', 'refresh_token',
    'api_token', 'byo_key', 'token_valid_after', 'key_hash', 'secret', 'webhook_secret',
    // When a slot's key was last set: in public it would point at the slots still holding a key exposed until 2026-09-17.
    'stream_key_set_at',
];

function omit(row, keys) {
    if (!row || typeof row !== 'object') return row;
    const out = { ...row };
    for (const k of keys) delete out[k];
    return out;
}

/** A streaming slot as anyone may see it on a channel page. */
function publicManagedStream(ms) {
    return omit(ms, [
        ...ALWAYS_SECRET,
        // The streamer's home ZIP (weather widget) and the desk/PiP configuration are the owner's.
        'weather_zip', 'broadcast_settings', 'pip_defaults', 'pip_source_msid',
        // Which robot a slot shows reaches viewers as its live stream's bot_embed (server/bot/embed.js), not as the row.
        'bot_attach',
        // Whether the streamer's words are captioned (migration 0121) is the streamer's setting.
        'encoder_captions',
    ]);
}

/** A channel row as anyone may see it. `weather_enabled` replaces the ZIP it is derived from. */
function publicChannel(ch) {
    if (!ch || typeof ch !== 'object') return ch;
    const out = omit(ch, [...ALWAYS_SECRET, 'weather_zip', 'vod_recording_enabled', 'force_vod_recording_disabled', 'bot_robot_id', 'bot_controls_mode', 'raids_from']);
    if (!('weather_enabled' in out)) out.weather_enabled = !!(ch.weather_zip && ch.weather_detail && ch.weather_detail !== 'off');
    return out;
}

/** A stream/session row (streams.* joined with its slot) as anyone may see it. */
function publicStream(s) {
    if (!s || typeof s !== 'object') return s;
    const out = omit(s, [...ALWAYS_SECRET, 'managed_stream_bot_attach']);
    if (out.channel) out.channel = publicChannel(out.channel);
    return out;
}

/** Profile fields for anyone other than the user themselves: no balances, email or presence. */
function publicUserProfile(u) {
    return omit(u, [...ALWAYS_SECRET, 'email', 'openvibe_bucks_balance', 'openvibe_bucks_cashout_balance',
        'openvibe_coins_balance', 'last_seen', 'is_owner']);
}

/** The watch page's Bench poll: local ownership and voter records stay private. */
function publicBenchPoll(row) {
    if (!row) return null;
    const entries = typeof row.entries === 'string' ? JSON.parse(row.entries) : row.entries;
    const voteCounts = typeof row.vote_counts === 'string' ? JSON.parse(row.vote_counts) : row.vote_counts;
    return { round_id: row.round_id, stream_id: Number(row.stream_id), kind_id: row.kind_id, prompt: row.prompt, status: row.status,
        closes_at: row.closes_at, entries: entries || null, vote_counts: voteCounts || null, judgement_id: row.judgement_id || null };
}

/**
 * A media request as the queue and its managers see it. Server file paths (file_path) and raw yt-dlp
 * output (last_error: hosts, ports, HTTP errors) stay on the server; `failed` says there was an error.
 * The player's own failure reason comes from GET /queue/:id/stream-url, which already decides who sees it.
 */
function publicMediaRequest(r) {
    if (!r || typeof r !== 'object') return r;
    const { file_path, last_error, ...rest } = r;
    void file_path;
    return { ...rest, failed: !!last_error };
}

// ── Feed items (server/content/feed.js) ───────────────────────────────────────────────────────
// Built from Media, Community and Live rows that carry far more than a card needs (file paths,
// storage keys, owner subjects, AI state). Copied through an allow-list, so a field a source adds
// later never reaches the public feed by accident.
const FEED_ITEM_FIELDS = {
    kind: 'string', id: 'id', watch_id: 'string', href: 'string', title: 'string', created_at: 'string',
    views: 'number', likes: 'number', duration_seconds: 'number',
    thumbnail_url: 'string', preview_url: 'string', image_url: 'string',
    excerpt: 'string', paste_type: 'string', language: 'string', nsfw: 'boolean',
    ai: 'boolean', ai_label: 'string', moment_href: 'string', grade: 'string', stream_title: 'string', audio_only: 'boolean',
};
const FEED_PERSON_FIELDS = ['username', 'display_name', 'avatar_url', 'profile_color', 'href'];

function _feedPerson(p) {
    if (!p || typeof p !== 'object' || !p.username) return null;
    const out = {};
    for (const k of FEED_PERSON_FIELDS) out[k] = p[k] == null ? null : String(p[k]);
    if (/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(p.subject_id || '')) out.subject_id = p.subject_id;
    return out;
}

/** One card of the Content or Moments feed as anyone may see it. */
function publicFeedItem(item) {
    if (!item || typeof item !== 'object') return null;
    const out = { key: `${item.kind}:${item.id}` };
    for (const [k, type] of Object.entries(FEED_ITEM_FIELDS)) {
        const v = item[k];
        if (v === undefined) continue;
        if (v === null) { out[k] = null; continue; }
        if (type === 'id') out[k] = typeof v === 'number' ? v : String(v);
        else if (type === 'number') out[k] = Number.isFinite(Number(v)) ? Number(v) : 0;
        else if (type === 'boolean') out[k] = !!v;
        else out[k] = String(v);
    }
    for (const key of ['creator_subject_id', 'channel_subject_id']) {
        if (typeof item[key] === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(item[key])) out[key] = item[key];
    }
    out.channel = _feedPerson(item.channel);
    if (item.by !== undefined) out.by = _feedPerson(item.by);
    return out;
}

// ── Chat preview messages (server/home/featured-chat.js) ───────────────────────────────────────
// The home's Live Now card shows the featured stream's last few chat lines. Chat's history rows
// carry much more (subject ids, metadata, reply ids, internal flags); a preview needs only the
// line itself: who said it, their chat colour, their role/platform badges, and the text as plain
// text (the page builds text nodes and <img> emotes itself, never markup).
const CHAT_PREVIEW_RELAYS = {
    twitch: { platform: 'twitch', color: '#9146ff' },
    kick: { platform: 'kick', color: '#53fc18' },
    youtube: { platform: 'youtube', color: '#ff0000' },
    yt: { platform: 'youtube', color: '#ff0000' },
};
const CHAT_PREVIEW_ROLE_COLORS = { owner: '#f39c12', admin: '#f39c12', streamer: '#e74c3c', global_mod: '#2ecc71', mod: '#2ecc71', moderator: '#2ecc71', subscriber: '#3498db' };
const CHAT_PREVIEW_ADMIN_ROLES = new Set(['owner', 'admin']);
const CHAT_PREVIEW_STAFF_MOD_ROLES = new Set(['global_mod']);
const CHAT_PREVIEW_COLOR = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}(?:\.\d+)?(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;
const previewColor = (v) => (typeof v === 'string' && CHAT_PREVIEW_COLOR.test(v.trim()) ? v.trim() : '');
const previewMs = (v) => {
    if (!v) return NaN;
    const raw = String(v);
    const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw;
    return Date.parse(iso);
};
const previewTime = (v) => {
    const d = previewMs(v);
    return Number.isFinite(d) ? new Date(d).toISOString() : null;
};
const previewText = (v, max) => String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
/** The relay platform of a row (source_platform, or the "[Twitch] name" / "kick:name" prefix), canonical or null. */
function previewRelay(row) {
    let platform = String(row.source_platform || '').trim().toLowerCase();
    let username = String(row.username || '').trim();
    const m = /^\[([a-z]+)\]\s*(.+)$/i.exec(username) || /^([a-z]+):(.+)$/i.exec(username);
    if (m) {
        const byPrefix = CHAT_PREVIEW_RELAYS[m[1].toLowerCase()];
        if (byPrefix) { platform = CHAT_PREVIEW_RELAYS[platform] ? platform : byPrefix.platform; username = m[2].trim(); }
    }
    const spec = CHAT_PREVIEW_RELAYS[platform];
    return spec ? { platform: spec.platform, color: spec.color, username } : null;
}
/**
 * One serialized chat line for the home preview, or null when the row has nothing to show.
 * opts: { streamerId, moderatorIds } — the channel owner and its moderators get their badges.
 */
function publicChatPreviewMessage(row, opts = {}) {
    if (!row || typeof row !== 'object') return null;
    if (row.is_deleted || Number(row.is_deleted) === 1 || row.deleted_at) return null;
    if (row.is_filtered || Number(row.is_filtered) === 1) return null;
    if (row.message_type && row.message_type !== 'chat') return null;
    if (row.auto_delete_at) {
        const at = previewMs(row.auto_delete_at);
        if (!Number.isFinite(at) || at <= Date.now()) return null;
    }
    const id = Number(row.id);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const rawText = previewText(row.message, 600);
    if (!rawText) return null;
    const relay = previewRelay(row);
    const role = String(row.role || '').trim().toLowerCase();
    const profileColor = previewColor(row.profile_color || row.color);
    const color = relay ? relay.color : (profileColor || CHAT_PREVIEW_ROLE_COLORS[role] || '#9a9a9a');
    let rawName = relay && !row.display_name ? relay.username : String(row.display_name || row.username || (row.user_id ? 'Someone' : 'Anon'));
    if (relay) rawName = rawName.replace(/^\[[^\]]+\]\s*/, '');
    const name = previewText(rawName, 80) || 'Anon';
    const badges = [];
    const add = (b) => { if (b && !badges.includes(b)) badges.push(b); };
    if (CHAT_PREVIEW_ADMIN_ROLES.has(role)) add('admin');
    else if (CHAT_PREVIEW_STAFF_MOD_ROLES.has(role)) add('global_mod');
    const uid = Number(row.user_id) || 0;
    if (role === 'streamer' || (opts.streamerId != null && uid && uid === Number(opts.streamerId))) add('streamer');
    const mods = opts.moderatorIds instanceof Set ? opts.moderatorIds : new Set(Array.isArray(opts.moderatorIds) ? opts.moderatorIds.map(Number) : []);
    if (role === 'mod' || role === 'moderator' || (uid && mods.has(uid))) add('moderator');
    if (role === 'subscriber') add('subscriber');
    if (relay) add(relay.platform);
    let meta = null;
    if (row.metadata) { try { meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata; } catch { meta = null; } }
    if (isAiViewerMessage(row)) add('ai');
    if (row.vip_badge || (meta && meta.vip_badge)) add('vip');
    return {
        id,
        name,
        color,
        badges,
        text: rawText,
        timestamp: previewTime(row.timestamp),
    };
}

/**
 * Defence in depth for JSON that is about to be sent to an unprivileged caller: walks the value and
 * reports any ALWAYS_SECRET key with a non-empty value. Used by tests over real route responses.
 */
function findSecrets(value, path = '$', out = []) {
    if (Array.isArray(value)) value.forEach((v, i) => findSecrets(v, `${path}[${i}]`, out));
    else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
            if (ALWAYS_SECRET.includes(k) && v != null && v !== '') out.push(`${path}.${k}`);
            else findSecrets(v, `${path}.${k}`, out);
        }
    }
    return out;
}

module.exports = { ALWAYS_SECRET, omit, publicManagedStream, publicChannel, publicStream, publicUserProfile, publicBenchPoll, publicMediaRequest, publicFeedItem, publicChatPreviewMessage, findSecrets };
