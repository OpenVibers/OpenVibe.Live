'use strict';
/**
 * The featured Live Now card's chat preview (GET /api/home/featured/chat).
 *
 * Chat owns chat_messages; the popout reads a channel's recent lines from OpenVibe.Chat's public
 * history (`GET /api/chat/:streamId/history`) and the home card reads the same source through this
 * small serialized endpoint. Only the last few lines of the CURRENT live stream are read, and only
 * chat lines that are safe for the public home: OpenVibe.Chat's public history is the single filter
 * now (Task AB / Chat #893): it drops is_filtered, deleted, expired and hidden-relay rows itself for
 * every consumer, and the allow-listed serializer in server/web/serializers.js shapes each remaining
 * line (id, display name, chat colour, badges, text, time). A signed-in viewer's Network token is
 * passed to Chat's public history so Chat drops the people they blocked, just as its popout does;
 * callers with no Network token (anonymous, or a Live API token) see the anonymous room.
 *
 * Everything is fail-soft: when Chat does not answer the endpoint answers `available: false` with
 * no lines (the card shows its "Say hi first" empty state), never a 500.
 */
const db = require('../db/database');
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
 *   limit, fetchImpl, chatUrl, viewerToken, moderationFor
 * → { available: true, messages: [...] } or { available: false, messages: [] }
 */
async function recent(stream, options = {}) {
    const id = Number(stream && stream.id) || 0;
    if (!id) return { available: false, messages: [] };
    const limit = Math.max(1, Math.min(MAX_LIMIT, parseInt(options.limit, 10) || 6));
    const fetchImpl = options.fetchImpl || null;
    const channelId = await channelIdOf(stream);
    const [rows, mod] = await Promise.all([
        fetchHistory(id, fetchImpl, options.chatUrl, options.viewerToken).catch(() => null),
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
        const msg = publicChatPreviewMessage(row, { streamerId: stream.user_id, moderatorIds });
        if (!msg || seen.has(msg.id)) continue;
        seen.add(msg.id);
        out.push(msg);
    }
    return { available: true, messages: out.slice(-limit) };
}

function _reset() { /* kept for tests: there is no cached state to clear */ }

module.exports = { recent, setFetch, _reset, MAX_LIMIT };
