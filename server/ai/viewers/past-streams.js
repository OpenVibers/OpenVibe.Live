'use strict';

/**
 * AI viewers V4 — real past streams for the memory fold.
 *
 * Each bot's rolling memory persists across streams in channel_ai_bots.brain_json; this module gives the
 * fold real things the channel actually streamed before, so an "oldhead" callbacks and opinions point at
 * real past streams instead of generic chatter. Sources are the channel's own public Rundown episodes
 * (and a public take fallback) plus ended streams' AI overviews (the VOD summary). Staff-hidden/out rows,
 * deleted Rundown write-ups, streamers who opted out of the Rundown, non-public episode share audiences,
 * and any recording that is not currently proven public are never read. Only bounded, clipped prose goes
 * into the provider-facing fold.
 */
const db = require('../../db/database');

const MAX_ITEMS = 3;
const MAX_TITLE = 40;
const MAX_SUMMARY = 72;
const MAX_DIGEST = 240;
// OpenVibe.AI's live.viewers.fold prepare clips each persona's memory to 700 chars (server/workflows/hooks.js in
// OpenVibe.AI). Keep the marked past-stream line plus the old memory inside that window so it is not cut off.
const PERSONA_MEMORY_LIMIT = 700;
const SOURCE_SCAN = 12;
const VERIFY_BUDGET_MS = 3000;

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
            // Keep room for both the truncation ellipsis and the closing full stop below.
            const room = cap - out.length - 2;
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

function positiveIds(values) {
    const list = Array.isArray(values) ? values : [];
    const out = [];
    for (const value of list) {
        const id = Number(value);
        if (Number.isSafeInteger(id) && id > 0 && !out.includes(id)) out.push(id);
    }
    return out;
}

function verifiedSet(result) {
    const out = new Set();
    if (!result) return out;
    if (result instanceof Map) {
        for (const [id, value] of result) {
            const n = Number(id);
            if (!Number.isSafeInteger(n) || n <= 0) continue;
            const yes = value === true || value === 1 || (Array.isArray(value) && value.length > 0);
            if (yes) out.add(n);
        }
        return out;
    }
    if (typeof result[Symbol.iterator] === 'function') {
        for (const id of result) {
            const n = Number(id);
            if (Number.isSafeInteger(n) && n > 0) out.add(n);
        }
    }
    return out;
}

/** Fresh Media authority: a stream is public-eligible only when Media currently lists a public, finished VOD for it. */
async function freshPublicRecordings(streamIds) {
    const ids = [...new Set((streamIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return new Set();
    try {
        const lookups = require('../../media-proxy/lookups');
        const map = await lookups.publicPartsForStreams(ids, { requireFresh: true, budgetMs: VERIFY_BUDGET_MS });
        return verifiedSet(map);
    } catch { return new Set(); }
}

/**
 * Which of these streams may contribute to the provider-facing fold? The stream must:
 *   - belong to this channel, with the channel not opted out;
 *   - have no deleted-Rundown marker and no non-live parent episode (suppression applies to every source);
 *   - have no non-public episode share audience;
 *   - have a public recording if it has any recording content or linkage, verified fresh with Media, or a public
 *     channel/slot default when there is no recording at all.
 * Returns a Set of stream ids. Never throws.
 */
async function assessStreams(userId, streamIds, { db: dbh = db, verifyPublic = null, localOnly = false } = {}) {
    const uid = Number(userId);
    const ids = positiveIds(streamIds);
    if (!Number.isSafeInteger(uid) || uid <= 0 || !ids.length) return new Set();
    try {
        const optedOut = await dbh.get('SELECT 1 AS out FROM arena_opt_outs WHERE user_id = ?', [uid]);
        if (optedOut) return new Set();
        const marks = ids.map(() => '?').join(',');
        const rows = await dbh.all(`SELECT s.id, s.ai_overview,
                v.stream_id AS mirror_stream_id, v.vod_audience,
                COALESCE(ms.default_vod_visibility, c.default_vod_visibility, 'public') AS default_visibility,
                EXISTS (SELECT 1 FROM stream_history h WHERE h.stream_id = s.id AND h.kind = 'part' AND h.vod_id IS NOT NULL) AS history_part,
                EXISTS (SELECT 1 FROM stream_timeline_events t WHERE t.stream_id = s.id AND t.vod_id IS NOT NULL) AS timeline_vod,
                EXISTS (SELECT 1 FROM rundown_episodes e WHERE e.stream_id = s.id AND e.vod_id IS NOT NULL) AS episode_vod,
                EXISTS (SELECT 1 FROM rundown_segments g WHERE g.stream_id = s.id AND g.vod_id IS NOT NULL) AS segment_vod,
                EXISTS (SELECT 1 FROM rundown_deleted d WHERE d.stream_id = s.id) AS deleted_marker,
                EXISTS (SELECT 1 FROM rundown_episodes e WHERE e.stream_id = s.id AND e.status <> 'live') AS suppressed_episode,
                EXISTS (SELECT 1 FROM shares sh WHERE sh.service = 'live' AND sh.kind = 'rundown-episode'
                    AND sh.resource_id = CAST(s.id AS text) AND COALESCE(sh.audience, 'public') <> 'public') AS nonpublic_share
            FROM streams s
            LEFT JOIN channels c ON c.user_id = s.user_id
            LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
            LEFT JOIN rundown_visibility v ON v.stream_id = s.id
            WHERE s.user_id = ? AND s.id IN (${marks})`, [uid, ...ids]) || [];
        const eligible = new Set();
        const toVerify = [];
        for (const row of rows) {
            const sid = Number(row.id);
            if (!Number.isSafeInteger(sid) || sid <= 0) continue;
            if (row.deleted_marker || row.suppressed_episode || row.nonpublic_share) continue;
            const hasMirror = row.mirror_stream_id != null;
            if (hasMirror && row.vod_audience !== 'public') continue;
            const hasRecording = hasMirror
                || Boolean(row.history_part || row.timeline_vod || row.episode_vod || row.segment_vod)
                || Boolean(row.ai_overview != null && String(row.ai_overview).trim() !== '');
            if (hasRecording) {
                if (!localOnly) { toVerify.push(sid); continue; }
                // Cheap read-time check for stored memories: the mirror already records every visibility event;
                // the fold itself re-verifies fresh with Media before sending content.
                if (hasMirror || String(row.default_visibility || 'public') === 'public') eligible.add(sid);
                continue;
            }
            if (String(row.default_visibility || 'public') !== 'public') continue;
            eligible.add(sid);
        }
        if (toVerify.length) {
            let verified = new Set();
            try {
                const result = await (typeof verifyPublic === 'function' ? verifyPublic(toVerify) : freshPublicRecordings(toVerify));
                verified = verifiedSet(result);
            } catch { verified = new Set(); }
            for (const sid of toVerify) if (verified.has(sid)) eligible.add(sid);
        }
        return eligible;
    } catch { return new Set(); }
}

/** Recent public past streams for one channel, newest first, bounded to MAX_ITEMS. Never throws. */
async function loadPastStreams(userId, { excludeStreamId = null, limit = MAX_ITEMS, db: dbh = db, verifyPublic = null, localOnly = false } = {}) {
    const uid = Number(userId);
    if (!Number.isSafeInteger(uid) || uid <= 0) return [];
    const excluded = Number.isSafeInteger(Number(excludeStreamId)) ? Number(excludeStreamId) : 0;
    const cap = Math.max(1, Math.min(MAX_ITEMS, Number.isInteger(limit) && limit > 0 ? limit : MAX_ITEMS));
    const scan = Math.max(cap * 4, SOURCE_SCAN);
    try {
        const optedOut = await dbh.get('SELECT 1 AS out FROM arena_opt_outs WHERE user_id = ?', [uid]);
        if (optedOut) return [];
        const items = [];
        const seen = new Set();
        const eligibleCache = new Map();
        const filterEligible = async (rows) => {
            const list = Array.isArray(rows) ? rows : [];
            const unknown = [...new Set(list.map((r) => Number(r && r.stream_id)).filter((id) => Number.isSafeInteger(id) && id > 0 && !eligibleCache.has(id)))];
            if (unknown.length) {
                const eligible = await assessStreams(uid, unknown, { db: dbh, verifyPublic, localOnly });
                for (const id of unknown) eligibleCache.set(id, eligible.has(id));
            }
            return list.filter((r) => eligibleCache.get(Number(r && r.stream_id)) === true);
        };
        const episodes = await filterEligible(await dbh.all(`SELECT r.stream_id, r.title, r.logline, r.recap, r.aired_at, s.title AS stream_title
            FROM rundown_episodes r
            LEFT JOIN streams s ON s.id = r.stream_id
            WHERE r.user_id = ? AND r.stream_id <> ? AND r.status = 'live'
            ORDER BY r.aired_at DESC, r.stream_id DESC LIMIT ?`, [uid, excluded, scan]) || []);
        for (const row of episodes) {
            const item = itemFromEpisode(row);
            if (item && !seen.has(item.id) && items.length < cap) { seen.add(item.id); items.push(item); }
        }
        if (items.length < cap) {
            const streams = await filterEligible(await dbh.all(`SELECT s.id AS stream_id, s.title, s.ai_overview, s.ended_at, s.started_at, s.created_at
                FROM streams s
                WHERE s.user_id = ? AND s.id <> ? AND s.is_live = 0
                  AND s.ai_overview IS NOT NULL AND s.ai_overview <> ''
                ORDER BY COALESCE(s.ended_at, s.started_at, s.created_at) DESC, s.id DESC LIMIT ?`, [uid, excluded, scan]) || []);
            for (const row of streams) {
                if (items.length >= cap) break;
                const item = itemFromStream(row);
                if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
            }
        }
        if (items.length < cap) {
            const segments = await filterEligible(await dbh.all(`SELECT g.stream_id, COALESCE(t.title, g.title) AS topic_title, g.title AS segment_title, g.what, g.take, g.said_at, s.title AS stream_title
                FROM rundown_segments g
                LEFT JOIN rundown_topics t ON t.id = g.topic_id
                LEFT JOIN streams s ON s.id = g.stream_id
                WHERE g.user_id = ? AND g.stream_id <> ? AND g.status = 'live' AND (t.id IS NULL OR t.status = 'live')
                ORDER BY g.said_at DESC, g.id DESC LIMIT ?`, [uid, excluded, scan]) || []);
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

/** Which stored source stream ids are still eligible now (used to retire memories derived from withdrawn sources). */
async function eligibleSources(userId, streamIds, opts = {}) {
    return await assessStreams(userId, streamIds, opts);
}

/** Normalize provenance stored beside a persisted memory. */
function sourceIds(value) {
    let list = value;
    if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
    return positiveIds(list);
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

module.exports = {
    loadPastStreams, digest, formatDigest, memoryWithHistory, eligibleSources, sourceIds,
    MAX_ITEMS, MAX_TITLE, MAX_SUMMARY, MAX_DIGEST, PERSONA_MEMORY_LIMIT,
};
