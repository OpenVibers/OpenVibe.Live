'use strict';

const db = require('../db/database');
const explicit = require('../ai/explicit');

const parseJson = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
const validDate = (s) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(`${s}T00:00:00Z`);
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const splitSentences = (s) => String(s || '').split(/(?<=[.!?])\s+(?=[A-Z])|(?<=\])\s+(?=[A-Z])/).map((x) => x.trim()).filter(Boolean);

/** Media's public parts of the streams (media-proxy/lookups.js) as Map(vodId → watch id). */
function watchIdMap(partsByStream) {
    const out = new Map();
    for (const parts of (partsByStream && partsByStream.values ? partsByStream.values() : [])) {
        for (const v of parts || []) if (v && v.id != null && v.watch_id) out.set(Number(v.id), String(v.watch_id));
    }
    return out;
}

/**
 * Each recording's watch id, so a take links Video's watch page itself and not /v/<id>, which only redirects there
 * (plan-crawl-1206 item 7; Search Console counts a link to a redirect). Cached by the lookups, 2 s at most; Media down:
 * the numbered address, as before.
 */
async function watchIds(streamIds) {
    if (!streamIds.length) return new Map();
    try { return watchIdMap(await require('../media-proxy/lookups').publicPartsForStreams(streamIds, { budgetMs: 2000 })); } catch { return new Map(); }
}

const AUDIENCE_JOINS = `LEFT JOIN shares sh ON sh.service='live' AND sh.kind='rundown-episode' AND sh.resource_id=CAST(st.id AS text)
    LEFT JOIN rundown_visibility vis ON vis.stream_id=st.id`;
// No share row yet (its registration failed): the streamer's default audience, as every Rundown page reads it.
const PUBLIC_AUDIENCE = `COALESCE(sh.audience,${require('./visibility').DEFAULT_SQL('st.user_id')},'public')='public' AND COALESCE(vis.vod_audience,'public')='public'
    AND ${require('./visibility').AGENT_OPEN_SQL('st.id')}`;
const LIVE_ON_DATE = "s.status='live' AND DATE(s.said_at)=?";
// Staff hiding an episode (read.hide) changes only rundown_episodes.status; its takes stay 'live'. The day timeline, its AI
// summary and the Today card's source list leave them out, for the streamer too, as highlightCredits does: a take with no
// episode row yet (one still being written up) is shown.
const EPISODE_SHOWN = "COALESCE(e.status, 'live')='live'";

/** One row per take that still exists; username is null when it is no longer public on that day (the card is withheld). */
async function highlightCredits(date, ids) {
    return db.all(`SELECT s.id, u.username, u.display_name
        FROM rundown_segments s JOIN streams st ON st.id=s.stream_id
        ${AUDIENCE_JOINS}
        LEFT JOIN rundown_episodes e ON e.stream_id=st.id
        LEFT JOIN users u ON u.id=s.user_id AND ${LIVE_ON_DATE} AND ${PUBLIC_AUDIENCE}
            AND ${EPISODE_SHOWN}
        WHERE s.id = ANY(?)`, [date, ids]);
}

async function dayData(date, { offset = 0, limit = 50, viewer = null } = {}) {
    if (!validDate(date)) throw Object.assign(new Error('Date must be YYYY-MM-DD or today'), { status: 400 });
    const v = viewer || {};
    const query = await db.all(`SELECT s.id, s.stream_id, s.user_id, s.topic_id, s.start_sec, s.vod_id, s.said_at,
            s.title, s.what, s.take, s.status, s.quotes_json, s.mentions, u.username, u.display_name,
            st.channel_id, c.id AS channel_id_fallback, t.title AS topic_title, t.slug AS topic_slug,
            st.ended_at, e.stream_id AS episode_id
        FROM rundown_segments s JOIN streams st ON st.id = s.stream_id
        JOIN users u ON u.id = s.user_id LEFT JOIN channels c ON c.user_id = st.user_id
        LEFT JOIN rundown_topics t ON t.id = s.topic_id
        LEFT JOIN rundown_episodes e ON e.stream_id = st.id
        ${AUDIENCE_JOINS}
        WHERE ${LIVE_ON_DATE} AND ${EPISODE_SHOWN} AND (s.user_id=? OR (${PUBLIC_AUDIENCE}))
        ORDER BY s.said_at ASC, s.id ASC LIMIT ? OFFSET ?`, [date, v.userId || -1, Math.min(100, limit), Math.max(0, offset)]);
    const history = require('../streaming/stream-history');
    const offsets = await history.vodOffsets(query.map((r) => r.vod_id));
    const watch = await watchIds([...new Set(query.filter((r) => r.vod_id != null).map((r) => Number(r.stream_id)))]);
    const all = query.map((r) => { const sec = Math.max(0, Math.floor(history.vodTime(Number(r.start_sec) || 0, r.vod_id ? offsets.get(Number(r.vod_id)) : 0))); return { id: Number(r.id), stream_id: Number(r.stream_id), take: r.take || null, what: r.what,
        time: r.said_at, channel: { id: r.channel_id == null ? (r.channel_id_fallback == null ? null : Number(r.channel_id_fallback)) : Number(r.channel_id), username: r.username, display_name: r.display_name || r.username },
        topic: r.topic_title ? { title: r.topic_title, slug: r.topic_slug } : null,
        // The recording's own page on OpenVibe.Video, not Live's /vod/ address that only redirects there (plan-crawl-1206 item 7).
        vod: r.vod_id == null ? null : { id: Number(r.vod_id), sec, url: require('../web/video-url').videoUrl('vod', r.vod_id, sec, watch.get(Number(r.vod_id))) || `/vod/${Number(r.vod_id)}?t=${sec}` } }; });
    const countRow = await db.get(`SELECT COUNT(*) AS n FROM rundown_segments s JOIN streams st ON st.id=s.stream_id
        LEFT JOIN rundown_episodes e ON e.stream_id = st.id
        ${AUDIENCE_JOINS}
        WHERE ${LIVE_ON_DATE} AND ${EPISODE_SHOWN} AND (s.user_id=? OR (${PUBLIC_AUDIENCE}))`, [date, v.userId || -1]);
    return { all, total: Number(countRow.n || 0) };
}

const HOUR_MS = 3600000;
/** Where the day's cited summary is cached (deleting a take of that day drops it: server/rundown/today.js forgetTakes). */
const summaryKey = (date) => `rundown_day_summary:${date}`;

/**
 * The takes a stored day summary (this file's cited summary, today.js's Today card) was written from, checked now:
 * { exist, public }. exist: every one of them is still a row (a deleted take is gone; a hidden or private one is
 * not). public: every one is still live, in no hidden episode, and public: dayData's own rule for a reader with no account
 * (PUBLIC_AUDIENCE: an episode with no share row yet has its streamer's default audience, never Everyone). A summary is
 * stored and served only while its takes are public, and dropped once one of them is gone, so a deleted or
 * withdrawn take takes its derived words with it whatever order the writer and the delete ran in. A summary that
 * does not list its takes (one from before they did) cannot be checked: it is neither.
 */
async function sources(ids) {
    const want = [...new Set((Array.isArray(ids) ? ids : []).map(Number))];
    if (!want.length || want.some((id) => !Number.isSafeInteger(id) || id <= 0)) return { exist: false, public: false };
    const row = await db.get(`SELECT COUNT(DISTINCT s.id) AS n,
            COUNT(DISTINCT s.id) FILTER (WHERE s.status = 'live' AND st.id IS NOT NULL AND u.id IS NOT NULL AND ${EPISODE_SHOWN}
                AND COALESCE(sh.audience, ${require('./visibility').DEFAULT_SQL('st.user_id')}, 'public') = 'public'
                AND COALESCE(vis.vod_audience, 'public') = 'public' AND ${require('./visibility').AGENT_OPEN_SQL('s.stream_id')}) AS pub
        FROM rundown_segments s LEFT JOIN streams st ON st.id = s.stream_id LEFT JOIN users u ON u.id = s.user_id
        LEFT JOIN shares sh ON sh.service = 'live' AND sh.kind = 'rundown-episode' AND sh.resource_id = CAST(s.stream_id AS text)
        LEFT JOIN rundown_visibility vis ON vis.stream_id = s.stream_id
        LEFT JOIN rundown_episodes e ON e.stream_id = s.stream_id
        WHERE s.id = ANY(?)`, [want]);
    return { exist: Number(row && row.n) === want.length, public: Number(row && row.pub) === want.length };
}
const sourcesPublic = async (ids) => (await sources(ids)).public;

/**
 * Every take a stored cited summary rests on: the takes it was written from and every take a sentence cites. A summary
 * from before citations were held to the takes fed could cite one it never listed; it goes when that take goes too.
 */
function summaryTakeIds(value) {
    if (!value || !Array.isArray(value.source_ids)) return null;
    const cited = (Array.isArray(value.sentences) ? value.sentences : []).flatMap((x) => (x && Array.isArray(x.take_ids) ? x.take_ids : []));
    return [...new Set([...value.source_ids, ...cited].map(Number))];
}

/** A stored summary's raw value, and its removal only if it is still that value (a newer one written meanwhile stays). */
async function storedRaw(key) {
    const row = await db.get('SELECT value FROM site_settings WHERE key = ?', [key]);
    return row ? row.value : null;
}
async function dropIfUnchanged(key, raw) {
    const r = await db.run('DELETE FROM site_settings WHERE key = ? AND value = ?', [key, raw]);
    return Boolean(r && r.changes);
}

/**
 * Store a summary written from the takes `ids`, bound to them: not stored when one of them is no longer public, and
 * removed again when one went while it was being stored (a delete that ran its clean-up between this writer's read
 * and its write finds nothing to drop; this check after the write is what catches it). → stored or not.
 */
async function storeBound(key, value, ids) {
    if (!await sourcesPublic(ids)) return false;
    const raw = JSON.stringify(value);
    await db.setSetting(key, raw);
    if (await sourcesPublic(ids)) return true;
    await dropIfUnchanged(key, raw);
    return false;
}

async function summary(date, takes) {
    if (takes.length < 3) return { status: 'too_few_takes', minimum: 3, takes: takes.length, sentences: [] };
    const ended = Date.parse(`${date}T23:59:59Z`) < Date.now();
    const key = summaryKey(date);
    let cached = null;
    try { cached = parseJson(await db.getSetting(key), null); } catch { /* cache is best effort */ }
    // The stored summary is one for everyone, so it may cite only takes every visitor can see now. One written before
    // it was built from the guest view, or citing a take since made non-public, hidden or deleted, is written again.
    // It is also served only while every take it was written from is still public (sources above), so one that does not
    // list them (source_ids, written before they were listed) is written again too.
    const visible = new Set(takes.map((t) => t.id));
    const cites = (s) => s && Array.isArray(s.take_ids) && s.take_ids.length > 0 && s.take_ids.every((id) => visible.has(Number(id)));
    const fits = cached && Array.isArray(cached.sentences) && cached.sentences.every(cites);
    // A day that is over is written once, and again when a take it never read is among its first ones now: its recording was
    // made public after the fact (12-28).
    const read = new Set(fits ? summaryTakeIds(cached) || [] : []);
    const settled = ended && takes.slice(0, 30).every((t) => read.has(Number(t.id)));
    // An empty answer (the writer cited nothing, or the call failed) is kept for the hour too, so the AI is not asked
    // again on every page view; unlike a ready one it is asked again after that hour even once the day is over.
    const fresh = cached && Date.now() - Number(cached.generated_at) < HOUR_MS;
    const kept = fits && (cached.sentences.length ? (settled || fresh) : fresh);
    if (kept && summaryTakeIds(cached) && await sourcesPublic(summaryTakeIds(cached))) return cached;
    return await writeOnce(key, () => write(date, takes, key));
}

/** One AI run per day at a time: requests that arrive while it writes wait for the same answer. */
const writing = new Map();
function writeOnce(key, run) {
    if (writing.has(key)) return writing.get(key);
    const p = Promise.resolve().then(run).finally(() => writing.delete(key));
    writing.set(key, p);
    return p;
}

/** Ask the AI for the day's cited summary and store what came back, an empty answer included (bound to its takes). */
async function write(date, takes, key) {
    const enabled = await db.getSetting('ai_rundown_day_summary_enabled');
    if (!['true', '1'].includes(String(enabled))) return { status: 'disabled', sentences: [] };
    const llm = require('../ai/llm');
    if (!await llm.isEnabled() || !await llm.bulkWithinBudget()) return { status: 'unavailable', sentences: [] };
    // Reuse the Rundown's existing structured writing task and AI client. Take ids are included in the source
    // labels; citations are accepted only when the model returns them verbatim as [takes: id,id].
    const fed = takes.slice(0, 30);
    const input = { topic: `AI Today's UTC day ${date}`, takes: fed.map((t) => ({
        streamer: t.channel.username, when: t.time, what: `[take:${t.id}] ${t.what}`, take: t.take,
        quote: t.topic && t.topic.title ? `Topic: ${t.topic.title}` : null,
    })) };
    // An answer with no sentence is stored too, with its time, bound to the takes fed (a delete of one still drops it).
    const empty = async () => {
        const none = { status: 'unavailable', generated_at: Date.now(), sentences: [], source_ids: fed.map((t) => Number(t.id)) };
        try { await storeBound(key, none, none.source_ids); } catch { /* best effort: the answer is the same */ }
        return { status: 'unavailable', sentences: [] };
    };
    let out;
    try { out = await require('../ai/ai-service').structured('live.rundown.topic', input, { meter: { kind: 'rundown_day', role: 'chat', source: 'rundown' } }); }
    catch { return await empty(); }
    // A sentence may cite only a take the model read: those are the ones source_ids lists, so a delete of any take a
    // sentence rests on finds the summary (a take past the 30 fed was never in its words).
    const ids = new Set(fed.map((t) => t.id));
    const sentences = splitSentences(out && out.summary).map((text) => {
        const m = text.match(/\[takes?:\s*([\d, ]+)\]/i);
        if (!m) return null;
        const take_ids = m[1].split(',').map((x) => Number(x.trim()));
        if (!take_ids.length || take_ids.some((id) => !ids.has(id))) return null;
        const clean = text.replace(/\s*\[takes?:\s*[\d, ]+\]/i, '').trim();
        if (!clean || explicit.isExplicit(clean)) return null;
        return { text: clean, take_ids };
    }).filter(Boolean).slice(0, 5);
    // A take made non-public, hidden or deleted while the AI wrote: its sentences are not kept.
    let still;
    try { still = new Set((await dayData(date, { viewer: null, offset: 0, limit: 100 })).all.map((t) => t.id)); }
    catch { return await empty(); }
    for (let i = sentences.length - 1; i >= 0; i--) if (sentences[i].take_ids.some((id) => !still.has(id))) sentences.splice(i, 1);
    const channelByTake = new Map(takes.map((t) => [t.id, t.channel.id]));
    for (const sentence of sentences) sentence.channel_ids = [...new Set(sentence.take_ids.map((id) => channelByTake.get(id)).filter((id) => id != null))];
    // source_ids: every take the model read, so a delete can tell whether this summary used one (today.js forgetTakes).
    const result = { status: sentences.length ? 'ready' : 'unavailable', generated_at: Date.now(), sentences, source_ids: fed.map((t) => Number(t.id)) };
    // A take that went (or stopped being public) while this was written takes the summary with it.
    if (!sentences.length) return await empty();
    if (!await storeBound(key, result, result.source_ids)) return { status: 'unavailable', sentences: [] };
    return result;
}

async function getDay(date, opts = {}) {
    if (date === 'today') date = new Date().toISOString().slice(0, 10);
    const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
    const limit = Math.max(1, Math.min(100, parseInt(opts.limit, 10) || 50));
    const { all, total } = await dayData(date, { ...opts, offset, limit });
    // The summary is stored once per day and every visitor reads it, so it is written from what a guest sees, never
    // from a signed-in streamer's own private or limited takes (audit 12-24).
    const guest = !(opts.viewer && opts.viewer.userId);
    // Only the first page carries it: later pages of the same day (the front page reads up to three more) say null.
    let summaryData = null;
    if (offset === 0) {
        const summaryRows = guest && limit >= 100 ? all : (await dayData(date, { viewer: null, offset: 0, limit: 100 })).all;
        summaryData = await summary(date, summaryRows);
    }
    return { date, summary: summaryData, timeline: { items: all, total, offset, limit, next_offset: offset + all.length < total ? offset + all.length : null } };
}

module.exports = { getDay, dayData, highlightCredits, summary, summaryKey, summaryTakeIds, sources, sourcesPublic, storedRaw, dropIfUnchanged, storeBound, validDate, splitSentences, watchIdMap };
