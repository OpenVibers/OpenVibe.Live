/**
 * AI viewers — real chat moment source (plan-ai-viewers-1219 §1: "real chat (a question to the room, a raid, a
 * follow, a mention of a bot)").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." This source reads a channel's chat rows after a per-stream cursor and hands each new
 * human message to moments.js (#1600) as a chat event:
 *   { source: 'chat', text, at, streamId }                     (its classifier keeps questions)
 *   { source: 'chat', text, at, streamId, kind: 'mention' }    (a real chatter named an AI viewer)
 *   { source: 'chat', text, at, streamId, kind: 'raid'|'follow' } (typed chat rows)
 * AI/bot/own-viewer rows are never emitted. The first poll only records the newest id in the window (a late worker
 * never replays old chat); later polls emit unseen rows once. Offline streams, read failures, malformed/empty rows
 * and duplicates are quiet and never throw; state is bounded per stream and across streams. Wiring into the
 * engine's moments loop waits on the open engine/moments changes.
 */
'use strict';

const mention = require('./mention');

const CHAT_LIMIT = 40;
const CHAT_MAX_STREAMS = 200;

const clip = (value, n) => String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const parseTs = (v) => {
    if (!v) return null;
    const t = String(v);
    const d = new Date(/^\d{4}-\d{2}-\d{2} /.test(t) ? `${t.replace(' ', 'T')}Z` : t);
    const ms = d.getTime();
    return Number.isFinite(ms) ? ms : null;
};
const botSetOf = (list) => new Set((Array.isArray(list) ? list : []).map((b) => String(b && typeof b === 'object' ? (b.username || b.display_name || '') : (b || '')).toLowerCase()).filter(Boolean));
const botObjectsOf = (list) => (Array.isArray(list) ? list : []).map((b) => {
    if (b && typeof b === 'object') return { username: String(b.username || ''), display_name: String(b.display_name || '') };
    const name = String(b || '');
    return { username: name, display_name: name };
}).filter((b) => b.username || b.display_name);

function createChatMomentSource({ readMessages = null, now = () => Date.now(), limit = CHAT_LIMIT, maxStreams = CHAT_MAX_STREAMS, botNames = [] } = {}) {
    const streams = new Map();   // String(stream.id) → { cursor, primed }
    const cap = Math.max(1, Math.min(100, Number(limit) || CHAT_LIMIT));
    const streamCap = Math.max(1, Math.min(2000, Number(maxStreams) || CHAT_MAX_STREAMS));
    const defaultBots = Array.isArray(botNames) ? botNames : [];
    const read = readMessages || (async (channelUserId, opts = {}) => {
        const chatReads = require('../../chat/chat-reads');
        const wanted = Number(opts && opts.limit) || CHAT_LIMIT;
        return chatReads.channelMessages(Number(channelUserId) || 0, wanted);
    });

    async function poll(stream, { nowMs = now(), botNames: pollBots = null } = {}) {
        try {
            if (!stream || stream.id == null) return [];
            if (stream.is_live != null && !(stream.is_live === true || Number(stream.is_live) === 1)) return [];
            const channelUserId = stream.user_id != null ? stream.user_id : (stream.channel_user_id != null ? stream.channel_user_id : null);
            if (channelUserId == null) return [];
            const atFallback = nowMs != null && Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
            const key = String(stream.id);
            const state = streams.get(key) || { cursor: 0, primed: false };
            let rows;
            try { rows = await read(channelUserId, { afterId: state.cursor, limit: cap }); }
            catch { return []; }
            rows = Array.isArray(rows) ? rows.slice(0, Math.max(cap, 100)) : [];
            const fresh = [];
            const seen = new Set();
            for (const row of rows) {
                if (!row || typeof row !== 'object') continue;
                const id = Number(row.id);
                if (!Number.isFinite(id) || id <= 0 || !Number.isInteger(id) || seen.has(id)) continue;
                seen.add(id);
                fresh.push({ id, row });
            }
            fresh.sort((a, b) => a.id - b.id);
            if (!state.primed) {
                state.cursor = fresh.length ? fresh[fresh.length - 1].id : state.cursor;
                state.primed = true;
            } else {
                const bots = botSetOf(pollBots != null ? pollBots : defaultBots);
                const botObjects = botObjectsOf(pollBots != null ? pollBots : defaultBots);
                const events = [];
                let highest = state.cursor;
                for (const { id: rowId, row } of fresh) {
                    if (rowId <= highest) continue;
                    highest = rowId;
                    if (row.isBot || row.is_ai || row.fromAi || row.is_ai_viewer || String(row.source_platform || '').toLowerCase() === 'ai') continue;
                    const username = String(row.username || '').toLowerCase();
                    if (username && bots.has(username)) continue;
                    const rawKind = String(row.kind || row.type || row.event_type || '').toLowerCase();
                    const typedKind = rawKind === 'raid' || rawKind === 'follow' ? rawKind : null;
                    const text = clip(row.message != null ? row.message : (row.text != null ? row.text : ''), 200);
                    let kind = typedKind;
                    if (!kind && text && botObjects.length && mention.detect(text, botObjects, { isStreamer: !!row.isStreamer }).bots.length) kind = 'mention';
                    if (!text && !kind) continue;
                    const when = parseTs(row.created_at) ?? parseTs(row.at) ?? (row.at != null && Number.isFinite(Number(row.at)) ? Number(row.at) : atFallback);
                    const event = { source: 'chat', text: text || (kind === 'follow' ? 'new follower' : kind === 'raid' ? 'raid' : ''), at: when, streamId: stream.id };
                    if (kind) event.kind = kind;
                    events.push(event);
                }
                state.cursor = highest;
                state.primed = true;
                streams.delete(key);
                streams.set(key, state);
                while (streams.size > streamCap) streams.delete(streams.keys().next().value);
                return events;
            }
            streams.delete(key);
            streams.set(key, state);
            while (streams.size > streamCap) streams.delete(streams.keys().next().value);
            return [];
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

module.exports = { createChatMomentSource, parseTs, CHAT_LIMIT, CHAT_MAX_STREAMS };
