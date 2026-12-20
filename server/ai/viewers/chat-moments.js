/**
 * AI viewers — real chat moment source (plan-ai-viewers-1219 §1: "real chat (a question to the room, a raid, a
 * follow, a mention of a bot)").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." This source reads persisted chat messages for one stream (`stream_id`; Chat's
 * `chat.messages-page@1` via `chat-client.readMessages`, types `chat` and `donation`) after a per-stream cursor and
 * hands each new human message to moments.js (#1600) as a chat event:
 *   { source: 'chat', text, at, streamId }                     (its classifier keeps questions)
 *   { source: 'chat', text, at, streamId, kind: 'mention' }    (a real chatter named an AI viewer)
 *
 * Raids and follows are NOT delivered by this chat-message reader: they are transient Chat alerts published
 * through `chat.event.publish` (`chat-client.event`), a separate source nothing here consumes. They are deferred
 * until an alert-source consumer is wired; no row field (kind/type/event_type) turns a chat message into a
 * raid/follow event.
 *
 * The first successful stream-scoped read for a stream records the newest id as a baseline and emits nothing; a
 * cold failure (null/unavailable/throw) emits nothing and leaves the stream unprimed so recovery becomes the
 * baseline instead of replaying old chat. A success with no rows primes cursor 0. Later polls forward-page after
 * the cursor (bounded page size and pages per poll), sorted oldest to newest, and emit each unseen human row once.
 * Warm read failures leave cursor/state untouched so recovery continues without replay or loss. AI/bot/own-viewer
 * rows are never emitted but the cursor still advances past them. Real Chat rows carry `timestamp` (UTC SQL or ISO;
 * created_at/at/nowMs fall back). Offline streams, read failures, malformed/empty rows and duplicates are quiet and
 * never throw; state is bounded per stream and across streams. Wiring into the engine's moments loop waits on the
 * open engine/moments changes.
 */
'use strict';

const mention = require('./mention');

const CHAT_PAGE_LIMIT = 100;
const CHAT_MAX_PAGE_LIMIT = 200;
const CHAT_MAX_PAGES = 10;
const CHAT_MAX_STREAMS = 200;
const CHAT_TYPES = ['chat', 'donation'];

const clip = (value, n) => String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const parseTs = (v) => {
    if (!v) return null;
    const t = String(v);
    const d = new Date(/^\d{4}-\d{2}-\d{2} /.test(t) ? `${t.replace(' ', 'T')}Z` : t);
    const ms = d.getTime();
    return Number.isFinite(ms) ? ms : null;
};
const rowIdOf = (row) => {
    if (!row || typeof row !== 'object') return 0;
    const id = Number(row.id);
    return Number.isFinite(id) && Number.isInteger(id) && id > 0 ? id : 0;
};
const messagesOf = (out) => (out && typeof out === 'object' && !Array.isArray(out) && out.ok !== false && Array.isArray(out.messages) ? out.messages : null);
const botSetOf = (list) => new Set((Array.isArray(list) ? list : []).map((b) => String(b && typeof b === 'object' ? (b.username || b.display_name || '') : (b || '')).toLowerCase()).filter(Boolean));
const botObjectsOf = (list) => (Array.isArray(list) ? list : []).map((b) => {
    if (b && typeof b === 'object') return { username: String(b.username || ''), display_name: String(b.display_name || '') };
    const name = String(b || '');
    return { username: name, display_name: name };
}).filter((b) => b.username || b.display_name);

function createChatMomentSource({ readMessages = null, now = () => Date.now(), limit = CHAT_PAGE_LIMIT, maxPages = CHAT_MAX_PAGES, maxStreams = CHAT_MAX_STREAMS, botNames = [] } = {}) {
    const streams = new Map();   // String(stream.id) → { cursor, primed }
    const requestedLimit = Number(limit);
    const cap = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.max(1, Math.min(CHAT_MAX_PAGE_LIMIT, Math.floor(requestedLimit))) : CHAT_PAGE_LIMIT;
    const requestedPages = Number(maxPages);
    const pageCap = Number.isFinite(requestedPages) && requestedPages > 0 ? Math.max(1, Math.min(100, Math.floor(requestedPages))) : CHAT_MAX_PAGES;
    const requestedStreams = Number(maxStreams);
    const streamCap = Number.isFinite(requestedStreams) && requestedStreams > 0 ? Math.max(1, Math.min(2000, Math.floor(requestedStreams))) : CHAT_MAX_STREAMS;
    const defaultBots = Array.isArray(botNames) ? botNames : [];
    const read = readMessages || (async (query) => {
        const chatClient = require('../../chat/chat-client');
        return await chatClient.readMessages(query);
    });

    function remember(key, state) {
        streams.delete(key);
        streams.set(key, state);
        while (streams.size > streamCap) streams.delete(streams.keys().next().value);
    }

    function eventOf(row, atFallback, bots, botObjects, streamId) {
        if (row.isBot || row.is_ai || row.fromAi || row.is_ai_viewer || String(row.source_platform || '').toLowerCase() === 'ai') return null;
        const username = String(row.username || '').toLowerCase();
        if (username && bots.has(username)) return null;
        if (row.message_type != null) {
            const type = String(row.message_type).toLowerCase();
            if (type !== 'chat' && type !== 'donation') return null;
        }
        const text = clip(row.message != null ? row.message : (row.text != null ? row.text : ''), 200);
        if (!text) return null;
        let kind = null;
        if (botObjects.length && mention.detect(text, botObjects, { isStreamer: !!row.isStreamer }).bots.length) kind = 'mention';
        const when = parseTs(row.timestamp) ?? parseTs(row.created_at) ?? parseTs(row.at) ?? (row.at != null && Number.isFinite(Number(row.at)) ? Number(row.at) : atFallback);
        const event = { source: 'chat', text, at: when, streamId };
        if (kind) event.kind = kind;
        return event;
    }

    async function poll(stream, { nowMs = now(), botNames: pollBots = null } = {}) {
        try {
            if (!stream || stream.id == null) return [];
            if (stream.is_live != null && !(stream.is_live === true || Number(stream.is_live) === 1)) return [];
            const streamId = Number(stream.id);
            if (!Number.isInteger(streamId) || streamId <= 0) return [];
            const key = String(streamId);
            const state = streams.get(key);
            if (!state || !state.primed) {
                let out;
                try {
                    out = await read({ stream_id: streamId, limit: 1, types: CHAT_TYPES.slice() });
                } catch { return []; }
                const messages = messagesOf(out);
                if (!messages) return [];
                let cursor = 0;
                for (const row of messages) {
                    const id = rowIdOf(row);
                    if (id > cursor) cursor = id;
                }
                remember(key, { cursor, primed: true });
                return [];
            }
            const atFallback = nowMs != null && Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
            const bots = botSetOf(pollBots != null ? pollBots : defaultBots);
            const botObjects = botObjectsOf(pollBots != null ? pollBots : defaultBots);
            const seen = new Set();
            const events = [];
            let cursor = Number.isInteger(state.cursor) && state.cursor > 0 ? state.cursor : 0;
            for (let page = 0; page < pageCap; page++) {
                const query = { stream_id: streamId, limit: cap, types: CHAT_TYPES.slice() };
                // Chat refuses after_id=0 (an id is positive); an empty baseline resumes from the first page.
                if (cursor > 0) query.after_id = cursor;
                let out;
                try { out = await read(query); } catch { return []; }
                const messages = messagesOf(out);
                if (!messages) return [];
                const rows = [];
                const pageSeen = new Set();
                for (const row of messages) {
                    const id = rowIdOf(row);
                    if (!id || pageSeen.has(id)) continue;
                    pageSeen.add(id);
                    rows.push({ id, row });
                }
                rows.sort((a, b) => a.id - b.id);
                let advanced = false;
                for (const { id, row } of rows) {
                    if (id <= cursor || seen.has(id)) continue;
                    seen.add(id);
                    cursor = id;
                    advanced = true;
                    const event = eventOf(row, atFallback, bots, botObjects, stream.id);
                    if (event) events.push(event);
                }
                if (!advanced) break;
            }
            state.cursor = cursor;
            state.primed = true;
            remember(key, state);
            return events;
        } catch { return []; }
    }

    return {
        poll,
        forget(streamId) { streams.delete(String(streamId)); },
        clear() { streams.clear(); },
        size: () => streams.size,
        snapshot(streamId) {
            const s = streams.get(String(streamId));
            return s ? { cursor: s.cursor, primed: s.primed } : null;
        },
    };
}

module.exports = { createChatMomentSource, parseTs, CHAT_PAGE_LIMIT, CHAT_MAX_PAGE_LIMIT, CHAT_MAX_PAGES, CHAT_MAX_STREAMS };
