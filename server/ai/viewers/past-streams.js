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
// An episode's own setting as the Rundown pages read it: its share row, else its streamer's default audience (an
// episode whose registration failed, or older than sharing, is never Everyone by omission), else Everyone.
const { OWN_AUDIENCE_SQL } = require('../../rundown/visibility');

const MAX_ITEMS = 3;
const MAX_TITLE = 40;
const MAX_SUMMARY = 72;
const MAX_DIGEST = 240;
// OpenVibe.AI's live.viewers.fold prepare clips each persona's memory to 700 chars (server/workflows/hooks.js in
// OpenVibe.AI). Keep the marked past-stream line plus the old memory inside that window so it is not cut off.
const PERSONA_MEMORY_LIMIT = 700;
const SOURCE_SCAN = 12;
const VERIFY_BUDGET_MS = 3000;
// The most past streams one saved memory may cite. The fold asks Media about each one (six at a time, see
// lookups.publicPartsForStreams) inside VERIFY_BUDGET_MS, so 12 is two rounds. A memory is never trimmed to fit: the
// fold starts it over from the current streams instead (fold.js), so every source its words came from stays listed and
// a withdrawn one still clears it. A memory saved with more (before this cap) is not sent until a fold replaces it.
const MAX_SOURCES = 12;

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

function emptyAssessment() {
    return { eligible: new Set(), withdrawn: new Set(), unknown: new Set() };
}

/**
 * Media's answer per stream: 'public' (a public, finished recording is listed now), 'none' (Media answered and lists
 * no public one) or absent (not known this time: Media down, slow, a partial page). publicPartsForStreams leaves a
 * stream it could not ask about out of its Map, and marks a first page that may not hold every part as incomplete.
 * A plain iterable (a test or caller stand-in) only proves presence: everything it leaves out stays unknown.
 */
function mediaAnswers(result) {
    const out = new Map();
    if (!result) return out;
    if (result instanceof Map) {
        const incomplete = result.incomplete instanceof Set ? result.incomplete : new Set();
        for (const [id, value] of result) {
            const n = Number(id);
            if (!Number.isSafeInteger(n) || n <= 0) continue;
            const yes = value === true || value === 1 || (Array.isArray(value) && value.length > 0);
            if (yes) out.set(n, 'public');
            else if ((value === false || value === 0 || (Array.isArray(value) && value.length === 0))
                && !incomplete.has(n) && !incomplete.has(id)) out.set(n, 'none');
        }
        return out;
    }
    if (typeof result[Symbol.iterator] === 'function') {
        for (const id of result) {
            const n = Number(id);
            if (Number.isSafeInteger(n) && n > 0) out.set(n, 'public');
        }
    }
    return out;
}

/** Fresh Media authority. Throws when Media cannot be asked at all (every stream stays unknown). */
async function freshPublicRecordings(streamIds) {
    const ids = [...new Set((streamIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return new Map();
    const lookups = require('../../media-proxy/lookups');
    return await lookups.publicPartsForStreams(ids, { requireFresh: true, budgetMs: VERIFY_BUDGET_MS });
}

/**
 * Which of these streams may contribute to the provider-facing fold? The stream must:
 *   - belong to this channel, with the channel not opted out;
 *   - have no deleted-Rundown marker and no non-live parent episode (suppression applies to every source);
 *   - have no non-public episode share audience;
 *   - have a public recording if it has any recording content or linkage, verified fresh with Media, or a public
 *     channel/slot default when there is no recording at all.
 * Returns { eligible, withdrawn, unknown } (Sets of stream ids). Never throws.
 *
 * `withdrawn` is a positive answer that the source is out: the opt-out, the deleted marker, a hidden/out episode, a
 * non-public episode audience (its share row, else the streamer's default), a non-public recording audience Live
 * recorded, a non-public default with no recording, a stream that is gone or not this channel's, or Media answering
 * that it lists no public recording. `unknown` is everything not proven either way (Media down or slow, a partial page,
 * a failed local read, or a recording a local-only check cannot settle): it never reaches a prompt, and a memory built
 * on it is kept, never cleared. When the database itself could not be read, the answer also says `failed: true`
 * (every stream unknown), so a caller can tell a failed read from a local check that cannot settle a recording.
 */
async function assessStreams(userId, streamIds, { db: dbh = db, verifyPublic = null, localOnly = false } = {}) {
    const out = emptyAssessment();
    const uid = Number(userId);
    const ids = positiveIds(streamIds);
    if (!ids.length) return out;
    if (!Number.isSafeInteger(uid) || uid <= 0) { for (const id of ids) out.withdrawn.add(id); return out; }
    try {
        const optedOut = await dbh.get('SELECT 1 AS out FROM arena_opt_outs WHERE user_id = ?', [uid]);
        if (optedOut) { for (const id of ids) out.withdrawn.add(id); return out; }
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
                ((EXISTS (SELECT 1 FROM rundown_episodes e WHERE e.stream_id = s.id)
                    OR EXISTS (SELECT 1 FROM rundown_segments g WHERE g.stream_id = s.id)
                    OR EXISTS (SELECT 1 FROM shares sh WHERE sh.service = 'live' AND sh.kind = 'rundown-episode' AND sh.resource_id = CAST(s.id AS text)))
                    AND ${OWN_AUDIENCE_SQL('s.id', 's.user_id')} <> 'public') AS nonpublic_share
            FROM streams s
            LEFT JOIN channels c ON c.user_id = s.user_id
            LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
            LEFT JOIN rundown_visibility v ON v.stream_id = s.id
            WHERE s.user_id = ? AND s.id IN (${marks})`, [uid, ...ids]);
        if (!Array.isArray(rows)) { for (const id of ids) out.unknown.add(id); out.failed = true; return out; }
        const found = new Set();
        const toVerify = [];
        for (const row of rows) {
            const sid = Number(row.id);
            if (!Number.isSafeInteger(sid) || sid <= 0) continue;
            found.add(sid);
            if (row.deleted_marker || row.suppressed_episode || row.nonpublic_share) { out.withdrawn.add(sid); continue; }
            const hasMirror = row.mirror_stream_id != null;
            if (hasMirror && row.vod_audience !== 'public') { out.withdrawn.add(sid); continue; }
            const hasRecording = hasMirror
                || Boolean(row.history_part || row.timeline_vod || row.episode_vod || row.segment_vod)
                || Boolean(row.ai_overview != null && String(row.ai_overview).trim() !== '');
            const defaultPublic = String(row.default_visibility || 'public') === 'public';
            if (hasRecording) {
                if (!localOnly) { toVerify.push(sid); continue; }
                // Cheap read-time check for stored memories: the mirror already records every visibility event;
                // the fold itself re-verifies fresh with Media before sending content.
                if (hasMirror || defaultPublic) out.eligible.add(sid);
                else out.unknown.add(sid);
                continue;
            }
            if (defaultPublic) out.eligible.add(sid);
            else out.withdrawn.add(sid);
        }
        // Not this channel's stream, or a stream that no longer exists: the database answered, so that is positive.
        for (const id of ids) if (!found.has(id)) out.withdrawn.add(id);
        if (toVerify.length) {
            let answers = new Map();
            try {
                answers = mediaAnswers(await (typeof verifyPublic === 'function' ? verifyPublic(toVerify) : freshPublicRecordings(toVerify)));
            } catch { answers = new Map(); }
            for (const sid of toVerify) {
                const answer = answers.get(sid);
                if (answer === 'public') out.eligible.add(sid);
                else if (answer === 'none') out.withdrawn.add(sid);
                else out.unknown.add(sid);
            }
        }
        return out;
    } catch {
        const failed = emptyAssessment();
        for (const id of ids) failed.unknown.add(id);
        failed.failed = true;
        return failed;
    }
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
                const { eligible } = await assessStreams(uid, unknown, { db: dbh, verifyPublic, localOnly });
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

/**
 * Where each stored source stream id stands now: { eligible, withdrawn, unknown } (Sets). Only `withdrawn` retires a
 * memory derived from it; `unknown` keeps the memory stored but out of the prompt until a check settles it.
 */
async function sourceStatus(userId, streamIds, opts = {}) {
    return await assessStreams(userId, streamIds, opts);
}

/** Where a memory built on these source ids stands: 'eligible', 'withdrawn' (any withdrawn) or 'unknown'. */
function memoryStatus(ids, status) {
    const list = Array.isArray(ids) ? ids : [];
    if (list.some((id) => status.withdrawn.has(id))) return 'withdrawn';
    if (list.every((id) => status.eligible.has(id))) return 'eligible';
    return 'unknown';
}

/** Does a memory built on these sources cite more than the fold can check with Media in time? */
function tooManySources(ids) {
    return Array.isArray(ids) && ids.length > MAX_SOURCES;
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
    loadPastStreams, digest, formatDigest, memoryWithHistory, sourceStatus, memoryStatus, sourceIds, tooManySources,
    MAX_ITEMS, MAX_SOURCES, MAX_TITLE, MAX_SUMMARY, MAX_DIGEST, PERSONA_MEMORY_LIMIT,
};
