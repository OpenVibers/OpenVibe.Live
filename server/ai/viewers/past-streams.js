'use strict';

/**
 * AI viewers V4 — real past streams for the memory fold.
 *
 * Each bot's rolling memory persists across streams in channel_ai_bots.brain_json; this module gives the
 * fold real things the channel actually streamed before, so an "oldhead" callbacks and opinions point at
 * real past streams instead of generic chatter. Sources are the channel's own public Rundown episodes
 * (and a public take fallback) plus ended streams' AI overviews (the VOD summary). Staff-hidden/out rows,
 * streamers who opted out of the Rundown, non-public episode share audiences, and streams whose recording
 * audience is not public are never read. Only bounded, clipped prose goes into the provider-facing fold.
 */
const db = require('../../db/database');

const MAX_ITEMS = 3;
const MAX_TITLE = 40;
const MAX_SUMMARY = 72;
const MAX_DIGEST = 240;
// OpenVibe.AI's live.viewers.fold prepare clips each persona's memory to 700 chars (server/workflows/hooks.js in
// OpenVibe.AI). Keep the marked past-stream line plus the old memory inside that window so it is not cut off.
const PERSONA_MEMORY_LIMIT = 700;

function clip(value, max) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function firstSentence(value, max) {
    const text = clip(value, 500);
    if (!text) return '';
    const end = text.search(/[.!?](?:\s|$)/);
    return clip(end >= 0 ? text.slice(0, end + 1) : text, max);
}

function dayOf(value) {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value || '').trim());
    return m ? m[1] : '';
}

function itemFromEpisode(row) {
    const title = clip(row.title || row.stream_title, MAX_TITLE);
    if (!title) return null;
    const summary = row.logline ? clip(row.logline, MAX_SUMMARY) : firstSentence(row.recap, MAX_SUMMARY);
    return { id: Number(row.stream_id), title, at: dayOf(row.aired_at), summary };
}

function itemFromStream(row) {
    const title = clip(row.title, MAX_TITLE);
    if (!title) return null;
    return { id: Number(row.stream_id), title, at: dayOf(row.ended_at || row.started_at), summary: firstSentence(row.ai_overview, MAX_SUMMARY) };
}

function itemFromSegment(row) {
    const title = clip(row.stream_title || row.topic_title || row.segment_title, MAX_TITLE);
    if (!title) return null;
    const topic = clip(row.topic_title, 48);
    const what = clip(row.what, 60);
    const take = clip(row.take, 50);
    const lead = topic && !title.toLowerCase().includes(topic.toLowerCase()) ? topic + ': ' : '';
    const summary = clip([lead + what, take ? 'take: ' + take : ''].filter(Boolean).join(' '), MAX_SUMMARY);
    return { id: Number(row.stream_id), title, at: dayOf(row.said_at), summary };
}

/** Format past-stream items as a bounded, plain-text memory line (no HTML, no URLs). */
function formatDigest(items, max = MAX_DIGEST) {
    const prefix = 'Real past streams on this channel: ';
    const cap = Number.isInteger(max) && max > 0 ? max : MAX_DIGEST;
    let out = prefix;
    for (const item of Array.isArray(items) ? items : []) {
        if (!item || !item.title) continue;
        const title = clip(item.title, MAX_TITLE);
        if (!title) continue;
        const summary = clip(item.summary, MAX_SUMMARY);
        const piece = `${out === prefix ? '' : '; '}"${title}"${item.at ? ` (${item.at})` : ''}${summary ? `: ${summary}` : ''}`;
        if (out.length + piece.length + 1 > cap) {
            const room = cap - out.length - 1;
            if (room >= 24) {
                const part = piece.slice(0, room).replace(/[;:,.\s]+$/, '');
                if (part) out += part + '…';
            }
            break;
        }
        out += piece;
    }
    return out === prefix ? '' : out + '.';
}

/** Recent public past streams for one channel, newest first, bounded to MAX_ITEMS. Never throws. */
async function loadPastStreams(userId, { excludeStreamId = null, limit = MAX_ITEMS, db: dbh = db } = {}) {
    const uid = Number(userId);
    if (!Number.isSafeInteger(uid) || uid <= 0) return [];
    const excluded = Number.isSafeInteger(Number(excludeStreamId)) ? Number(excludeStreamId) : 0;
    const cap = Math.max(1, Math.min(MAX_ITEMS, Number.isInteger(limit) && limit > 0 ? limit : MAX_ITEMS));
    try {
        const optedOut = await dbh.get('SELECT 1 AS out FROM arena_opt_outs WHERE user_id = ?', [uid]);
        if (optedOut) return [];
        const items = [];
        const seen = new Set();
        const episodes = await dbh.all(`SELECT r.stream_id, r.title, r.logline, r.recap, r.aired_at, s.title AS stream_title
            FROM rundown_episodes r
            LEFT JOIN streams s ON s.id = r.stream_id
            LEFT JOIN shares sh ON sh.service = 'live' AND sh.kind = 'rundown-episode' AND sh.resource_id = CAST(r.stream_id AS text)
            LEFT JOIN rundown_visibility v ON v.stream_id = r.stream_id
            WHERE r.user_id = ? AND r.stream_id <> ? AND r.status = 'live'
              AND COALESCE(sh.audience, 'public') = 'public' AND COALESCE(v.vod_audience, 'public') = 'public'
            ORDER BY r.aired_at DESC, r.stream_id DESC LIMIT ?`, [uid, excluded, cap]) || [];
        for (const row of episodes) {
            const item = itemFromEpisode(row);
            if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
        }
        if (items.length < cap) {
            const streams = await dbh.all(`SELECT s.id AS stream_id, s.title, s.ai_overview, s.ended_at, s.started_at, s.created_at
                FROM streams s
                LEFT JOIN shares sh ON sh.service = 'live' AND sh.kind = 'rundown-episode' AND sh.resource_id = CAST(s.id AS text)
                LEFT JOIN rundown_visibility v ON v.stream_id = s.id
                WHERE s.user_id = ? AND s.id <> ? AND s.is_live = 0
                  AND s.ai_overview IS NOT NULL AND s.ai_overview <> ''
                  AND COALESCE(sh.audience, 'public') = 'public' AND COALESCE(v.vod_audience, 'public') = 'public'
                ORDER BY COALESCE(s.ended_at, s.started_at, s.created_at) DESC, s.id DESC LIMIT ?`, [uid, excluded, cap]) || [];
            for (const row of streams) {
                if (items.length >= cap) break;
                const item = itemFromStream(row);
                if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
            }
        }
        if (items.length < cap) {
            const segments = await dbh.all(`SELECT g.stream_id, COALESCE(t.title, g.title) AS topic_title, g.title AS segment_title, g.what, g.take, g.said_at, s.title AS stream_title
                FROM rundown_segments g
                LEFT JOIN rundown_topics t ON t.id = g.topic_id
                LEFT JOIN streams s ON s.id = g.stream_id
                LEFT JOIN shares sh ON sh.service = 'live' AND sh.kind = 'rundown-episode' AND sh.resource_id = CAST(g.stream_id AS text)
                LEFT JOIN rundown_visibility v ON v.stream_id = g.stream_id
                WHERE g.user_id = ? AND g.stream_id <> ? AND g.status = 'live' AND (t.id IS NULL OR t.status = 'live')
                  AND COALESCE(sh.audience, 'public') = 'public' AND COALESCE(v.vod_audience, 'public') = 'public'
                ORDER BY g.said_at DESC, g.id DESC LIMIT ?`, [uid, excluded, cap * 4]) || [];
            for (const row of segments) {
                if (items.length >= cap) break;
                const item = itemFromSegment(row);
                if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
            }
        }
        return items;
    } catch { return []; }
}

async function digest(userId, opts = {}) {
    return formatDigest(await loadPastStreams(userId, opts));
}

/** Combine the real past-stream line with a bot's old memory inside the AI fold template's 700-char window. */
function memoryWithHistory(memory, pastDigest) {
    const history = clip(pastDigest, MAX_DIGEST);
    const old = clip(memory, 2000);
    if (!history) return old;
    const room = Math.max(0, PERSONA_MEMORY_LIMIT - history.length - 1);
    const kept = room > 0 ? clip(old, room) : '';
    return kept ? `${history} ${kept}` : history;
}

module.exports = { loadPastStreams, digest, formatDigest, memoryWithHistory, MAX_ITEMS, MAX_TITLE, MAX_SUMMARY, MAX_DIGEST, PERSONA_MEMORY_LIMIT };
