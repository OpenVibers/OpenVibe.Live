'use strict';
/**
 * The featured Live Now card's chat preview (GET /api/home/featured/chat).
 *
 * Chat owns chat_messages; the popout reads a channel's recent lines from OpenVibe.Chat's public
 * history (`GET /api/chat/:streamId/history`) and the home card reads the same source through this
 * small serialized endpoint. Only the last few lines of the CURRENT live stream are read, and only
 * chat lines that are safe for the public home: Chat's history already drops deleted and expired
 * (moderated) rows, and hidden relay users are filtered here before the allow-listed serializer in
 * server/web/serializers.js shapes each line (id, display name, chat colour, badges, text, time).
 *
 * Everything is fail-soft: when Chat does not answer the endpoint answers `available: false` with
 * no lines (the card shows its "Say hi first" empty state), never a 500.
 *
 * The hidden-relay list is read fresh for every request (never cached): a moderator hiding a relay
 * user takes effect on the next poll, not 30 s later. A signed-in viewer's Network token is passed
 * to Chat's public history so Chat drops the people they blocked, just as its popout does; callers
 * with no Network token (anonymous, or a Live API token) see the anonymous room.
 */
const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const moderation = require('../chat/moderation-client');
const { CHAT_URL } = require('../chat/chat-client');
const { publicChatPreviewMessage } = require('../web/serializers');

const HISTORY_FETCH = 60;        // enough rows to skip system/hidden/other streams and still fill the card
const TIMEOUT_MS = 2500;
const MAX_LIMIT = 12;

let _fetch = (...args) => fetch(...args);

function drill() { try { return require('../drill').enabled; } catch { return false; } }

function setFetch(fn) { _fetch = fn || ((...args) => fetch(...args)); }

async function channelIdOf(stream) {
    if (stream && stream.channel_id != null && Number(stream.channel_id) > 0) return Number(stream.channel_id);
    try {
        const ch = stream && stream.user_id != null ? await db.getChannelByUserId(stream.user_id) : null;
        return ch && ch.id != null ? Number(ch.id) : 0;
    } catch { return 0; }
}

async function hiddenRelays(channelId, loadRelayUsers = (id) => chatReads.relayUsers(id, { limit: 500 })) {
    // Fresh every request: a hidden/visible change is reflected on the next poll, never stale for 30 s.
    try {
        const list = await loadRelayUsers(Number(channelId) || undefined);
        return Array.isArray(list) ? list : null;
    } catch { return null; }
}

const RELAY_PLATFORMS = { twitch: 'twitch', kick: 'kick', youtube: 'youtube', yt: 'youtube', rs: 'rs', robotstreamer: 'rs' };
const relayPlatform = (v) => RELAY_PLATFORMS[String(v || '').trim().toLowerCase()] || '';

/** Who a relay line came from (source_platform, or the "[Twitch] name" / "kick:name" username prefix), or null. */
function relayIdentity(row) {
    if (!row) return null;
    let platform = relayPlatform(row.source_platform);
    let username = String(row.username || '').trim();
    const m = /^\[([a-z]+)\]\s*(.+)$/i.exec(username) || /^([a-z]+):(.+)$/i.exec(username);
    if (m) {
        const byPrefix = relayPlatform(m[1]);
        if (byPrefix) { platform = platform || byPrefix; username = m[2].trim(); }
    }
    if (!platform) return null;
    return { platform, username: username.toLowerCase() };
}

function isHiddenRelay(row, hidden) {
    const relay = relayIdentity(row);
    if (!relay) return false;
    if (hidden == null) return true;   // no hidden list: fail closed for relayed lines
    return hidden.some((h) => {
        if (!h) return false;
        const p = relayPlatform(h.platform) || String(h.platform || '').trim().toLowerCase();
        return p === relay.platform && String(h.external_username || '').trim().toLowerCase() === relay.username;
    });
}

async function fetchHistory(streamId, fetchImpl, chatUrl, viewerToken) {
    if (drill()) throw new Error('Chat is not configured (restore drill)');
    const base = String(chatUrl || CHAT_URL || (fetchImpl ? 'http://127.0.0.1:4400' : '')).replace(/\/+$/, '');
    if (!base) throw new Error('Chat is not configured');
    const url = `${base}/api/chat/${encodeURIComponent(String(streamId))}/history?limit=${HISTORY_FETCH}`;
    const headers = { Accept: 'application/json' };
    // Chat's optional auth applies the viewer's network blocks only when it knows the viewer.
    if (viewerToken) headers.Authorization = `Bearer ${viewerToken}`;
    const res = await (fetchImpl || _fetch)(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res || !res.ok) throw new Error(`Chat history answered ${res && res.status}`);
    const data = await res.json();
    if (!data || !Array.isArray(data.messages)) throw new Error('Chat sent no messages');
    return data.messages;
}

/**
 * Load the preview for one live stream. options (tests can inject):
 *   limit, fetchImpl, chatUrl, viewerToken, loadRelayUsers, moderationFor
 * → { available: true, messages: [...] } or { available: false, messages: [] }
 */
async function recent(stream, options = {}) {
    const id = Number(stream && stream.id) || 0;
    if (!id) return { available: false, messages: [] };
    const limit = Math.max(1, Math.min(MAX_LIMIT, parseInt(options.limit, 10) || 6));
    const fetchImpl = options.fetchImpl || null;
    const channelId = await channelIdOf(stream);
    const [rows, hidden, mod] = await Promise.all([
        fetchHistory(id, fetchImpl, options.chatUrl, options.viewerToken).catch(() => null),
        hiddenRelays(channelId, options.loadRelayUsers),
        Promise.resolve()
            .then(() => (options.moderationFor || ((cid) => moderation.getChannelModeration(cid)))(channelId))
            .catch(() => null),
    ]);
    if (!rows) return { available: false, messages: [] };
    const moderatorIds = new Set(((mod && Array.isArray(mod.moderator_ids) ? mod.moderator_ids : [])).map(Number).filter(Boolean));
    const out = [];
    const seen = new Set();
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        // The current stream's own lines only (Chat's stream history spans the broadcaster's channel, so
        // offline lines and other slots / older sessions can be in the page).
        if (row.stream_id == null || Number(row.stream_id) !== id) continue;
        if (row.message_type && row.message_type !== 'chat') continue;
        if (row.is_deleted || Number(row.is_deleted) === 1 || row.deleted_at) continue;
        if (row.is_filtered || Number(row.is_filtered) === 1) continue;
        if (row.auto_delete_at) {
            const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(row.auto_delete_at))
                ? String(row.auto_delete_at).replace(' ', 'T') + 'Z' : String(row.auto_delete_at));
            if (!Number.isFinite(t) || t <= Date.now()) continue;
        }
        if (isHiddenRelay(row, hidden)) continue;
        const msg = publicChatPreviewMessage(row, { streamerId: stream.user_id, moderatorIds });
        if (!msg || seen.has(msg.id)) continue;
        seen.add(msg.id);
        out.push(msg);
    }
    return { available: true, messages: out.slice(-limit) };
}

function _reset() { /* the hidden-relay list is not cached */ }

module.exports = { recent, setFetch, _reset, MAX_LIMIT };
