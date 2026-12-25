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
 * The first successful stream-scoped read for a stream asks Chat for its true tail (`tail: true` → `{ messages: [],
 * max_id }`) and records the unfiltered max id as a baseline, emitting nothing; a cold failure (null/unavailable/
 * malformed/throw) emits nothing and leaves the stream unprimed so recovery becomes the baseline instead of
 * replaying old chat. The current Chat contract reports its tail before relay masking; a server that reports only
 * the visible tail still baselines all then-visible chat. A genuinely empty stream primes cursor 0. Later polls
 * forward-page after the cursor, sorted oldest to newest, and emit each unseen human row once. At cursor 0, read
 * a complete positive-id range using `before_id` (Chat rejects `after_id=0`). Chat masks relay rows after SQL
 * LIMIT, so a forward page can be empty while a later page contains visible chat. The stream-wide `max_id` is
 * a tail hint, not that page's scanned position. If an ascending page makes no visible progress, scan a
 * bounded integer-id range that cannot be truncated by LIMIT, then try fast forward paging again. This keeps
 * masked content out of the result and never skips unscanned visible chat. Sparse masked gaps can take multiple
 * polls on the legacy endpoint; a server-side scanned cursor can avoid these extra reads. Warm
 * read failures (including a failed later page) leave cursor/state untouched so recovery continues without replay
 * or loss. AI/bot/own-viewer rows are never emitted but the cursor still advances past them. Real Chat rows carry
 * `timestamp` (UTC SQL or ISO; created_at/at/nowMs fall back). Offline streams, read failures, malformed/empty rows
 * and duplicates are quiet and never throw; state is bounded per stream and across streams. Wiring into the
 * engine's moments loop waits on the open engine/moments changes (plus serializing polls and fencing forget/clear
 * before wiring).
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
    return Number.isSafeInteger(id) && id > 0 ? id : 0;
};
const pageOf = (out) => {
    if (!out || typeof out !== 'object' || Array.isArray(out) || out.ok === false || !Array.isArray(out.messages)) return null;
    if (!Object.prototype.hasOwnProperty.call(out, 'max_id')) return null;
    let maxId = 0;
    if (out.max_id !== null) {
        const id = Number(out.max_id);
        if (!Number.isSafeInteger(id) || id <= 0) return null;
        maxId = id;
    }
    if (maxId === 0 && out.messages.length) return null;
    return { messages: out.messages, maxId };
};
const botSetOf = (list) => new Set((Array.isArray(list) ? list : []).map((b) => String(b && typeof b === 'object' ? (b.username || b.display_name || '') : (b || '')).toLowerCase()).filter(Boolean));
const botObjectsOf = (list) => (Array.isArray(list) ? list : []).map((b) => {
    if (b && typeof b === 'object') return { username: String(b.username || ''), display_name: String(b.display_name || '') };
    const name = String(b || '');
    return { username: name, display_name: name };
}).filter((b) => b.username || b.display_name);

function createChatMomentSource({ readMessages = null, now = () => Date.now(), limit = CHAT_PAGE_LIMIT, maxPages = CHAT_MAX_PAGES, maxStreams = CHAT_MAX_STREAMS, botNames = [] } = {}) {
    const streams = new Map();   // String(stream.id) → { cursor, primed, needsRange }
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
                    out = await read({ stream_id: streamId, tail: true, types: CHAT_TYPES.slice() });
                } catch { return []; }
                const page = pageOf(out);
                if (!page) return [];
                remember(key, { cursor: page.maxId, primed: true });
                return [];
            }
            const atFallback = nowMs != null && Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
            const bots = botSetOf(pollBots != null ? pollBots : defaultBots);
            const botObjects = botObjectsOf(pollBots != null ? pollBots : defaultBots);
            const seen = new Set();
            const events = [];
            let cursor = state.cursor;
            let needsRange = cursor === 0 || !!state.needsRange;
            let scanOnly = !!state.scanOnly;

            const applyRows = (messages, windowEnd) => {
                const rows = [];
                const pageSeen = new Set();
                for (const row of messages) {
                    const id = rowIdOf(row);
                    if (!id || id <= cursor || id > windowEnd || pageSeen.has(id)) continue;
                    pageSeen.add(id);
                    rows.push({ id, row });
                }
                rows.sort((a, b) => a.id - b.id);
                let progressed = false;
                for (const { id, row } of rows) {
                    if (id <= cursor || seen.has(id)) continue;
                    seen.add(id);
                    cursor = id;
                    progressed = true;
                    const event = eventOf(row, atFallback, bots, botObjects, stream.id);
                    if (event) events.push(event);
                }
                return progressed;
            };

            for (let page = 0; page < pageCap; page++) {
                const query = { stream_id: streamId, limit: cap, types: CHAT_TYPES.slice() };
                if (cursor > 0) query.after_id = cursor;
                // The range contains at most cap distinct positive ids, so filtering after SQL LIMIT cannot
                // hide a later visible row within it. At cursor 0 this also reads id 1 without after_id=0.
                const rangeEnd = Math.min(cursor + cap, Number.MAX_SAFE_INTEGER);
                if (needsRange && rangeEnd < Number.MAX_SAFE_INTEGER) query.before_id = rangeEnd + 1;
                let out;
                try { out = await read(query); } catch { return []; }
                const response = pageOf(out);
                if (!response) return [];
                const progressed = applyRows(response.messages, needsRange ? rangeEnd : Number.MAX_SAFE_INTEGER);
                if (needsRange) {
                    // Advance only over the exact id range this query scanned. max_id never authorizes skipping
                    // unscanned ids. Try one fast-forward page after an empty range (a sparse global-id gap lands
                    // there), but once a fast-forward page is fully masked by the legacy post-LIMIT filter, stay in
                    // the bounded range scan (one scanned range per request, persisted across polls) so dense mask
                    // walls advance at full speed instead of alternating with empty fast-forward pages.
                    cursor = Math.max(cursor, Math.min(rangeEnd, response.maxId));
                    if (!progressed && response.maxId <= cursor) { needsRange = false; scanOnly = false; break; }
                    if (progressed) { needsRange = false; scanOnly = false; } else { needsRange = scanOnly; }
                } else if (!progressed) {
                    if (response.maxId <= rangeEnd) {
                        cursor = Math.max(cursor, Math.min(rangeEnd, response.maxId));
                        break;
                    }
                    // A fully masked fast-forward page: switch to the sticky bounded-range scan.
                    needsRange = true;
                    scanOnly = true;
                }
            }
            remember(key, { cursor, primed: true, needsRange, scanOnly });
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
