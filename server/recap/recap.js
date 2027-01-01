/**
 * recap.js — the after-show report. Every stream that ran long enough gets a recap page
 * (/recap/<streamId>) a few minutes after it ends: the viewer curve, chat numbers and top
 * chatters, the stream's best Rundown takes, clips, tips and follows gained, the VOD — and an AI
 * headline + summary written from all of it (template copy when AI is off).
 *
 *   buildRecap(streamId)     gather + (optionally) AI → { …recap } and store it
 *   getRecap(streamId)       stored recap or null
 *   shownToEveryone(id)      may a stranger see it (its audience, and hidden-streams.js for every part)
 *   ensureRecap(streamId)    stored or freshly built
 *   start()                  job: recap + chat announcement for streams that ended recently
 *
 * Stored in `stream_recaps` (one row per stream, JSON). Rebuilt on demand by the owner/admin.
 */
'use strict';
const { viewTotal } = require('../media-proxy/views-shape');

const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const { isPublic } = require('../media-proxy/lookups');

const MIN_DURATION_SEC = 8 * 60;          // shorter streams don't get a report
const LOOKBACK_HOURS = 12;                // job only looks at streams that ended this recently
const SETTLE_SEC = 150;                   // wait for VOD/clips/moments to land after the end
const JOB_INTERVAL_MS = 2 * 60 * 1000;

const sqlTs = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const parseTs = (s) => { if (!s) return NaN; const t = Date.parse(String(s).replace(' ', 'T') + (String(s).endsWith('Z') ? '' : 'Z')); return t; };
const safe = async (fn, dflt) => { try { const v = await fn(); return v == null ? dflt : v; } catch { return dflt; } };
function fmtDur(sec) { sec = Math.max(0, Math.round(sec || 0)); const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60); return h ? `${h}h ${m}m` : `${m}m`; }
const inSql = (ids) => ids.map(() => '?').join(',');
/** One part's own recorded length: its stored duration, else its wall-clock span. */
function partDuration(s) {
    const explicit = Number(s && s.duration_seconds) || 0;
    if (explicit > 0) return explicit;
    const a = parseTs(s && s.started_at), b = parseTs(s && s.ended_at);
    return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, Math.round((b - a) / 1000)) : 0;
}

/**
 * The streams that are one broadcast: a resumed part carries streams.broadcast_id of the first stream (continuity
 * plan; db.resolveStreamBroadcastId). A row with no broadcast_id is its own single-part broadcast. Ordered earliest
 * first, so the last row is the broadcast's current/terminal part.
 * `complete` is false when the other parts could not be read: the chain then holds only the asked-for stream, which
 * serves the owner's own reads but may never decide what strangers see (a private first part would go unchecked;
 * 2026-12-23 review: the headline went to channel chat that way).
 */
async function broadcastChain(streamId) {
    const stream = await db.getStreamById(Number(streamId));
    if (!stream) return { stream: null, chain: [], complete: false };
    const root = stream.broadcast_id != null && Number.isFinite(Number(stream.broadcast_id)) ? Number(stream.broadcast_id) : Number(stream.id);
    let rows = [], complete = true;
    try {
        rows = await db.all(`SELECT * FROM streams WHERE user_id = ? AND (id = ? OR broadcast_id = ?)`, [stream.user_id, root, root]);
    } catch { rows = []; complete = false; }
    const chain = (Array.isArray(rows) ? rows : []).filter(s => s && Number(s.user_id) === Number(stream.user_id));
    if (!chain.some(s => Number(s.id) === Number(stream.id))) chain.push(stream);
    chain.sort((a, b) => {
        const ta = parseTs(a.started_at), tb = parseTs(b.started_at);
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
        return Number(a.id) - Number(b.id);
    });
    return { stream, chain, complete };
}

/** The stream id a recap for this stream is stored under: the broadcast's terminal part. */
async function terminalId(streamId) {
    const { chain } = await broadcastChain(streamId);
    return chain.length ? Number(chain[chain.length - 1].id) : Number(streamId);
}

/** The whole broadcast's recorded seconds (every resumed part summed); used for the 8-minute report floor. */
async function broadcastDuration(streamId) {
    const { chain } = await broadcastChain(streamId);
    if (!chain.length) return 0;
    if (chain.length === 1) return partDuration(chain[0]);
    return chain.reduce((n, s) => n + partDuration(s), 0);
}

/** Everything we know about one finished stream (or its whole resumed broadcast). */
async function gather(streamId) {
    const { stream: requested, chain, complete } = await broadcastChain(streamId);
    // Parts unknown: no report now (one written from a single part would be stored as the whole broadcast's).
    if (!requested || !chain.length || !complete) return null;
    // A broadcast with any live part is still going: no report yet.
    if (chain.some(s => Number(s.is_live) === 1)) return null;
    const stream = chain[chain.length - 1];
    const first = chain[0];
    const ids = chain.map(s => Number(s.id));
    const multi = ids.length > 1;
    const user = await db.getUserById(stream.user_id);
    if (!user) return null;
    const startMs = parseTs(first.started_at);
    const endOf = (s) => {
        const e = parseTs(s.ended_at);
        if (Number.isFinite(e)) return e;
        const a = parseTs(s.started_at);
        return Number.isFinite(a) ? a + (Number(s.duration_seconds) || 0) * 1000 : NaN;
    };
    let endMs = Number.isFinite(startMs) ? startMs : parseTs(stream.started_at);
    for (const s of chain) { const e = endOf(s); if (Number.isFinite(e)) endMs = Number.isFinite(endMs) ? Math.max(endMs, e) : e; }
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
    const durationSec = multi
        ? (chain.reduce((n, s) => n + partDuration(s), 0) || Math.max(0, Math.round((endMs - startMs) / 1000)))
        : (Number(stream.duration_seconds) || Math.max(0, Math.round((endMs - startMs) / 1000)));
    const start = sqlTs(startMs), end = sqlTs(endMs);
    const deltaOf = (s) => {
        const a = parseTs(s.started_at);
        return Number.isFinite(a) ? (a - startMs) / 1000 : 0;
    };
    const deltaByStream = new Map(chain.map(s => [Number(s.id), deltaOf(s)]));

    // Viewer curve (sampled every ~minute by the chat server while live), across every part of the broadcast.
    const curve = await safe(async () => await db.all(`SELECT recorded_at AS t, viewer_count AS v, COALESCE(chat_messages_5m, 0) AS c FROM viewer_snapshots WHERE stream_id IN (${inSql(ids)}) ORDER BY recorded_at ASC`, ids), []);
    const viewersAvg = curve.length ? Math.round(curve.reduce((n, p) => n + Number(p.v || 0), 0) / curve.length * 10) / 10 : null;
    const peakAt = curve.length ? curve.reduce((best, p) => (Number(p.v) > Number(best.v) ? p : best), curve[0]) : null;

    // Chat: totals and top chatters from OpenVibe.Chat. A resumed broadcast reports one window of the channel's
    // conversation so repeat chatters count once and sounds sum across parts. Read strictly: when Chat cannot answer
    // there is no report yet (one stored with zero messages would stay, since pending() skips a stream that has one),
    // and the job asks again on a later tick within the lookback.
    let chat, topChatters;
    try {
        if (!multi) {
            [chat, topChatters] = await Promise.all([
                chatReads.streamStats(stream.id, { strict: true }),
                chatReads.topChatters({ streamId: stream.id, limit: 5, strict: true }),
            ]);
        } else {
            const [per, w, top] = await Promise.all([
                Promise.all(ids.map((id) => chatReads.streamStats(id, { strict: true }))),
                chatReads.windowStats({ since: startMs, until: endMs, channelUserId: stream.user_id, strict: true }),
                chatReads.topChatters({ since: startMs, until: endMs, channelUserId: stream.user_id, limit: 5, strict: true }),
            ]);
            const sum = per.reduce((o, s) => ({
                messages: o.messages + Number(s?.messages || 0),
                chatters: o.chatters + Number(s?.chatters || 0),
                sounds: o.sounds + Number(s?.sounds || 0),
            }), { messages: 0, chatters: 0, sounds: 0 });
            chat = w ? { messages: Number(w.messages) || sum.messages, chatters: Number(w.chatters) || 0, sounds: sum.sounds } : sum;
            topChatters = top;
        }
    } catch (e) {
        console.warn(`[Recap] stream ${stream.id}: Chat's numbers could not be read (${e.message}); the report waits`);
        return null;
    }
    chat = chat || { messages: 0, chatters: 0, sounds: 0 };
    topChatters = (Array.isArray(topChatters) ? topChatters : [])
        .filter(r => r.username && (r.user_id == null || Number(r.user_id) !== Number(stream.user_id)))
        .slice(0, 5);
    const busiest = curve.length ? curve.reduce((best, p) => (Number(p.c) > Number(best.c) ? p : best), curve[0]) : null;

    // The Rundown's best takes on this broadcast (server/rundown), each with its quote when it has one. Only takes the
    // Rundown still keeps (KEPT: no opt-out, no episode staff hid). The report is read by whom the last part's episode
    // lets in, so that part's takes follow it; a take of an earlier part only when everyone may see it (TAKE_SHOWN), as
    // that part's own episode may be narrower. A topic staff hid is not named.
    const { KEPT, TAKE_SHOWN } = require('../rundown/read');
    const takes = await safe(async () => (await db.all(`SELECT s.title, s.quotes_json, s.start_sec, s.vod_id, s.stream_id, t.title AS topic, t.slug FROM rundown_segments s
        LEFT JOIN rundown_topics t ON t.id = s.topic_id AND t.status = 'live' WHERE s.stream_id IN (${inSql(ids)}) AND s.status = 'live' AND ${KEPT('s')}
        AND (s.stream_id = ? OR ${TAKE_SHOWN('s')}) ORDER BY s.score DESC, s.start_sec ASC LIMIT 4`, [...ids, Number(stream.id)])).map((s) => {
        let q = null; try { q = JSON.parse(s.quotes_json || '[]')[0] || null; } catch { q = null; }
        const skew = Number(deltaByStream.get(Number(s.stream_id)) || 0);
        return { title: s.title, text: q ? q.text : null, en: q ? q.en || null : null, sec: (q ? Number(q.sec) || 0 : Number(s.start_sec) || 0) + skew, vod_id: s.vod_id || null, topic: s.topic || null, slug: s.slug || null };
    }), []);

    // Money + love.
    // Tips from channel_tips: on-site Vibes, PowerChat and OpenVibe.Tips (a hidden amount counts as a tip, adds nothing).
    const { SUPPORTER_KEY } = require('../monetization/channel-tips');
    const tips = await safe(async () => await db.get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0)::bigint AS total FROM channel_tips WHERE (stream_id IN (${inSql(ids)})) OR (to_user_id = ? AND created_at BETWEEN ? AND ?)`, [...ids, stream.user_id, start, end]), { n: 0, total: 0 });
    const topTipper = await safe(async () => await db.get(`SELECT MAX(t.from_user_id) AS user_id, MAX(u.username) AS username, MAX(COALESCE(u.display_name, u.username, t.username)) AS display_name, SUM(t.amount)::bigint AS total
        FROM channel_tips t LEFT JOIN users u ON u.id = t.from_user_id
        WHERE t.amount IS NOT NULL AND ((t.stream_id IN (${inSql(ids)})) OR (t.to_user_id = ? AND t.created_at BETWEEN ? AND ?)) GROUP BY ${SUPPORTER_KEY} ORDER BY total DESC LIMIT 1`, [...ids, stream.user_id, start, end]), null);
    const follows = await safe(async () => (await db.get(`SELECT COUNT(*) AS n FROM follows WHERE streamer_id = ? AND created_at BETWEEN ? AND ?`, [stream.user_id, start, end])).n, 0);
    const followersNow = await safe(async () => await db.getFollowerCount(stream.user_id), null);

    // What was said (for the model): a slice of the transcript, English when we have it.
    const speech = await safe(async () => await db.all(`SELECT COALESCE(text_en, text) AS t, start_sec AS s FROM stream_timeline_events WHERE stream_id IN (${inSql(ids)}) AND kind = 'speech' ORDER BY start_sec ASC`, ids), []);
    const speechSample = (() => {
        if (!speech.length) return '';
        const pick = [];
        const n = speech.length, take = Math.min(n, 36);
        for (let i = 0; i < take; i++) pick.push(speech[Math.floor(i * n / take)].t);
        return pick.join(' ').replace(/\s+/g, ' ').slice(0, 1600);
    })();

    // Stream health: interruption count, total and longest gaps and causes across recording parts. For a resumed
    // broadcast each part's history is shifted onto the first part's clock, so the gap between the last part before
    // the restart and the first part after it is one more interruption (counted once, with its real length).
    const health = await safe(async () => {
        const history = require('../streaming/stream-history');
        const streamHealth = require('../streaming/stream-health');
        let h, events;
        if (!multi) {
            [h, events] = await Promise.all([history.forStream(stream.id, { strict: true }), history.healthForStream(stream.id, { strict: true })]);
        } else {
            const per = await Promise.all(chain.map(async (part) => {
                const delta = deltaOf(part);
                const [ph, pe] = await Promise.all([
                    history.forStream(Number(part.id), { strict: true }),
                    history.healthForStream(Number(part.id), { strict: true }),
                ]);
                return { delta, ph, pe };
            }));
            if (per.some(x => !x.ph || x.ph.complete !== true || !x.pe || x.pe.complete !== true)) return null;
            h = {
                complete: true,
                parts: per.flatMap(x => (x.ph.parts || []).map(p => ({ ...p, at: Number(p.at) + x.delta, end: p.end == null ? null : Number(p.end) + x.delta }))),
                reconnects: per.flatMap(x => (x.ph.reconnects || []).map(r => ({ ...r, at: Number(r.at) + x.delta }))),
                shapes: per.flatMap(x => (x.ph.shapes || []).map(sh => ({ ...sh, at: Number(sh.at) + x.delta }))),
            };
            events = per.flatMap(x => (x.pe || []).map(e => ({ ...e, ...(Number.isFinite(Number(e.at)) ? { at: Number(e.at) + x.delta } : {}) })));
            Object.defineProperty(h, 'complete', { value: true, enumerable: false, configurable: true });
            Object.defineProperty(events, 'complete', { value: true, enumerable: false, configurable: true });
        }
        if (!h || h.complete !== true || !events || events.complete !== true) return null;
        const summaryStream = multi ? { ...stream, started_at: first.started_at } : stream;
        const summary = streamHealth.summarize(summaryStream, { reconnects: h.reconnects || [], shapes: h.shapes || [], events: events || [], parts: h.parts || [] });
        const i = summary && summary.interruptions;
        return i ? { count: i.count, total_s: i.total_s, longest_s: i.longest_s, causes: i.causes } : null;
    }, null);

    // Media: the VOD and clips of this broadcast (one recording may span every part; collect across parts too).
    let vod = null, clips = [];
    try {
        const media = require('../media-client');
        const outs = await Promise.all(ids.map(id => media.listVods({ stream_id: id, limit: 3 }).catch(() => null)));
        const seenV = new Set();
        const vods = [];
        for (const out of outs) for (const v of (out?.vods || [])) {
            if (!v || v.status !== 'ready' || !(v.duration_seconds || v.duration) || seenV.has(v.id)) continue;
            seenV.add(v.id); vods.push(v);
        }
        if (vods.length) { const v = vods.sort((a, b) => (b.duration_seconds || b.duration || 0) - (a.duration_seconds || a.duration || 0))[0]; vod = { id: v.id, watch_id: v.watch_id || null, thumbnail_url: v.thumbnail_url || null, duration_seconds: v.duration_seconds || v.duration || 0 }; }
        const cOuts = await Promise.all(ids.map(id => media.listClips({ stream_id: id, limit: 12 }).catch(() => null)));
        const seenC = new Set();
        const clipRows = [];
        for (const co of cOuts) for (const c of (co?.clips || (Array.isArray(co) ? co : []))) {
            // Listed for everyone now (its share audience too): a link-only or people-only clip is not in the report.
            if (!c || seenC.has(c.id) || !isPublic(c)) continue;
            seenC.add(c.id); clipRows.push(c);
        }
        clips = clipRows.sort((a, b) => viewTotal(b) - viewTotal(a)).slice(0, 6)
            .map(c => ({ id: c.id, title: c.title || 'Clip', thumbnail_url: c.thumbnail_url || null, duration_seconds: c.duration_seconds || c.duration || 0, view_count: viewTotal(c), by: c.display_name || c.username || null }));
    } catch { /* Media down — the report still ships */ }

    // The category comes off the terminal part's listing row: it carries the SQL answer of server/streaming/category.js,
    // slot and channel included, which the chain's raw streams rows cannot (an old slot's copied 'irl' is no pick).
    const shownRow = Number(stream.id) === Number(requested.id) ? requested : ((await db.getStreamById(Number(stream.id))) || stream);
    const peakViewers = Math.max(...chain.map(s => Number(s.peak_viewers) || 0), peakAt ? Number(peakAt.v) || 0 : 0);
    // Only people whose account still stands are named: the write-up below is made from what is left.
    const g = {
        stream: { id: stream.id, title: stream.title || first.title || 'Untitled stream', category: require('../streaming/category').shownCategory(shownRow).category, protocol: stream.protocol || null, started_at: multi ? first.started_at : stream.started_at, ended_at: stream.ended_at || end, duration_seconds: durationSec, peak_viewers: peakViewers, ai_overview: (multi ? (stream.ai_overview_short || stream.ai_overview || first.ai_overview_short || first.ai_overview) : (stream.ai_overview_short || stream.ai_overview)) || null },
        streamer: { id: user.id, username: user.username, display_name: user.display_name || user.username, avatar_url: user.avatar_url || null, profile_color: user.profile_color || null },
        viewers: { avg: viewersAvg, peak_at: peakAt ? peakAt.t : null, curve: curve.map(p => [p.t, Number(p.v) || 0, Number(p.c) || 0]) },
        chat: { messages: Number(chat.messages) || 0, chatters: Number(chat.chatters) || 0, top: topChatters.map(r => ({ user_id: personId(r.user_id), username: r.username, display_name: r.display_name || r.username, avatar_url: r.avatar_url || null, profile_color: r.profile_color || null, n: Number(r.count) })), busiest_at: busiest && Number(busiest.c) > 0 ? busiest.t : null, busiest_n: busiest ? Number(busiest.c) : 0, sounds: Number(chat.sounds) || 0 },
        takes,
        mic: [],   // the Arena's mic lines are gone; an open tab of the previous release still reads mic.length
        love: { tips: Number(tips.n) || 0, tips_total: Number(tips.total) || 0, top_tipper: topTipper ? { user_id: personId(topTipper.user_id), username: topTipper.username, display_name: topTipper.display_name || topTipper.username, total: Number(topTipper.total) } : null, follows, followers_now: followersNow },
        speech: { lines: speech.length, sample: speechSample },
        health,
        vod, clips,
    };
    return await withoutErased(g);
}

// ── People named in a report ─────────────────────────────────
// A report names its top chatters and its top tipper. Each entry keeps the person's Live user id (null: a guest or a
// relayed name), so one who deletes their account is left out whenever the report is read (withoutErased), and
// eraseUsers takes them out of the stored report (forgetPerson). An entry from before the ids were kept has no
// user_id at all: it is named only while an account that still stands holds that handle and held it when the report
// was made (an erased person's handle is freed, and may be someone else's by now). The erase matches such an entry by
// every handle the person held, each only for the time they held it.
const personId = (v) => { const n = Number(v); return v != null && Number.isSafeInteger(n) && n > 0 ? n : null; };
/** An entry written before the ids were kept (no user_id key); one with `user_id: null` is a guest's. */
const beforeIds = (e) => !Object.prototype.hasOwnProperty.call(e, 'user_id');
const handleOf = (e) => (typeof e.username === 'string' && e.username.trim() ? e.username.trim().toLowerCase() : null);
/** When the report was made (ms), or NaN. */
const reportTime = (r, fallback) => { const t = parseTs(r && r.generated_at); return Number.isFinite(t) ? t : parseTs(fallback); };
const reEscape = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The people a report names: the entries of chat.top and love.top_tipper. */
function namedPeople(r) {
    const out = [];
    for (const e of (r && r.chat && Array.isArray(r.chat.top) ? r.chat.top : [])) if (e && typeof e === 'object') out.push(e);
    if (r && r.love && r.love.top_tipper && typeof r.love.top_tipper === 'object') out.push(r.love.top_tipper);
    return out;
}
/**
 * Take these entries out of the report, and their names out of its write-up (a chatter it led with, a name the AI
 * used): each name becomes "a viewer". Mutates `r`; → whether anything changed.
 */
function dropPeople(r, gone) {
    if (!r || !gone.length) return false;
    const drop = new Set(gone);
    if (r.chat && Array.isArray(r.chat.top)) r.chat.top = r.chat.top.filter((e) => !drop.has(e));
    if (r.love && drop.has(r.love.top_tipper)) r.love.top_tipper = null;
    const names = [...new Set(gone.flatMap((e) => [e.display_name, e.username]).filter((x) => typeof x === 'string' && x.trim().length >= 2).map((x) => x.trim()))]
        .sort((a, b) => b.length - a.length);
    if (names.length && r.write && typeof r.write === 'object') {
        const re = new RegExp(`(^|[^\\p{L}\\p{N}_])(?:${names.map(reEscape).join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
        for (const k of ['headline', 'summary', 'moment']) {
            if (typeof r.write[k] === 'string') r.write[k] = r.write[k].replace(re, (m, pre) => `${pre}a viewer`);
        }
    }
    return true;
}
/**
 * Leave out of these reports the named people whose account is deleted (users.deleted_at) or gone, and the entries
 * from before the ids whose handle no standing account held when the report was made. A failed lookup leaves out
 * every entry it was to check: it is not read as "nobody deleted". Guests (user_id null) stay. `lock`: inside a
 * transaction, hold the people's rows (FOR SHARE) until it ends, so an erase either waits for the write or is seen by
 * it. Mutates and returns `reports`.
 */
async function withoutErasedAll(reports, { lock = false } = {}) {
    const list = (Array.isArray(reports) ? reports : []).filter((r) => r && typeof r === 'object');
    const byId = [], byHandle = [];
    for (const r of list) {
        for (const e of namedPeople(r)) {
            if (personId(e.user_id) != null) byId.push([r, e]);
            else if (beforeIds(e)) byHandle.push([r, e]);
        }
    }
    const gone = new Map();
    const drop = (r, e) => { if (!gone.has(r)) gone.set(r, []); gone.get(r).push(e); };
    if (byId.length) {
        let standing;
        try {
            const ids = [...new Set(byId.map(([, e]) => personId(e.user_id)))];
            standing = new Set((await db.all(`SELECT id FROM users WHERE id = ANY(?) AND deleted_at IS NULL${lock ? ' FOR SHARE' : ''}`, [ids]) || []).map((u) => Number(u.id)));
        } catch { standing = new Set(); }
        for (const [r, e] of byId) if (!standing.has(personId(e.user_id))) drop(r, e);
    }
    if (byHandle.length) {
        let holders;
        try {
            const handles = [...new Set(byHandle.map(([, e]) => handleOf(e)).filter(Boolean))];
            // Since when each standing holder has had the handle: its account's start, or the latest time it took the handle by a change of name.
            holders = new Map((handles.length ? await db.all(`SELECT lower(u.username) AS handle, u.created_at,
                    (SELECT MAX(h.changed_at) FROM username_history h WHERE h.user_id = u.id AND lower(h.new_username) = lower(u.username)) AS got_at
                FROM users u WHERE lower(u.username) = ANY(?) AND u.deleted_at IS NULL`, [handles]) || [] : [])
                .map((u) => [u.handle, Math.max(parseTs(u.created_at) || 0, parseTs(u.got_at) || 0)]));
        } catch { holders = new Map(); }
        for (const [r, e] of byHandle) {
            const since = holders.get(handleOf(e));
            const at = reportTime(r);
            if (since == null || !Number.isFinite(at) || since > at) drop(r, e);
        }
    }
    for (const [r, entries] of gone) dropPeople(r, entries);
    return reports;
}
/** withoutErasedAll for one report → the report. */
async function withoutErased(r, opts) {
    await withoutErasedAll([r], opts);
    return r;
}
/**
 * A person being erased (account-data.js eraseUsers, before their row becomes a tombstone): their entries in this
 * report, by user id, or, in an entry from before the ids, by a handle they held when the report was made. `handles`:
 * [{ handle, from, to }] (ms; NaN = open); `username`: one handle held throughout. `madeAt`: the report row's
 * created_at, when the report has no generated_at. Mutates `r`; → whether it changed.
 */
function forgetPerson(r, { userId, username = null, handles = [], madeAt = null }) {
    const id = personId(userId);
    const held = [...(Array.isArray(handles) ? handles : []), ...(typeof username === 'string' && username ? [{ handle: username, from: NaN, to: NaN }] : [])]
        .filter((h) => h && typeof h.handle === 'string' && h.handle).map((h) => ({ ...h, handle: h.handle.toLowerCase() }));
    const at = reportTime(r, madeAt);
    const heldThen = (handle) => held.some((h) => h.handle === handle && (!Number.isFinite(at)
        || ((!Number.isFinite(h.from) || at >= h.from) && (!Number.isFinite(h.to) || at < h.to))));
    const gone = namedPeople(r).filter((e) => (id != null && personId(e.user_id) === id)
        || (beforeIds(e) && handleOf(e) && heldThen(handleOf(e))));
    return dropPeople(r, gone);
}

// ── The write-up ─────────────────────────────────────────────
/** The template's "moment" line: the first clip shown, else chat's busiest five minutes, else nothing. */
function templateMoment(clips, chat) {
    const c = Array.isArray(clips) ? clips[0] : null;
    const busiest = Number(chat && chat.busiest_n) || 0;
    return c ? `Clip: ${c.title}` : (busiest >= 10 ? `Chat hit ${busiest} lines in five minutes.` : '');
}

function templateWriteup(g) {
    const s = g.stream, name = g.streamer.display_name;
    const bits = [];
    bits.push(`${name} streamed "${s.title}" for ${fmtDur(s.duration_seconds)}${s.peak_viewers ? `, peaking at ${s.peak_viewers} viewer${s.peak_viewers === 1 ? '' : 's'}` : ''}.`);
    if (g.chat.messages) bits.push(`Chat put up ${g.chat.messages} line${g.chat.messages === 1 ? '' : 's'} from ${g.chat.chatters} ${g.chat.chatters === 1 ? 'person' : 'people'}${g.chat.top[0] ? `, led by ${g.chat.top[0].display_name}` : ''}.`);
    if (g.love.follows || g.love.tips) bits.push([g.love.follows ? `${g.love.follows} new follow${g.love.follows === 1 ? '' : 's'}` : '', g.love.tips ? `${g.love.tips} tip${g.love.tips === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ') + ' came in.');
    const grade = s.peak_viewers >= 25 || g.chat.messages >= 400 ? 'S' : s.peak_viewers >= 10 || g.chat.messages >= 120 ? 'A' : s.peak_viewers >= 3 || g.chat.messages >= 25 ? 'B' : 'C';
    return {
        headline: `${name} went ${fmtDur(s.duration_seconds)} on "${String(s.title).slice(0, 40)}"`,
        summary: bits.join(' ').slice(0, 420),
        moment: templateMoment(g.clips, g.chat),
        tags: [s.category || 'stream', g.chat.messages >= 100 ? 'chatty' : 'chill', g.takes.length ? 'on the Rundown' : 'good vibes'],
        grade,
    };
}

async function aiWriteup(g) {
    let llm = null; try { llm = require('../ai/llm'); } catch { return null; }
    if (!llm || !await llm.isEnabled() || !await llm.withinBudget()) return null;
    // The clip titles are asked of Media again right before they go to the model: a clip deleted or made private,
    // link-only or people-only since the report was gathered is not named to it. Media silent: no titles at all.
    const clipsNow = await publicClipsNow(g);
    const facts = {
        streamer: g.streamer.display_name, title: g.stream.title, category: g.stream.category, duration: fmtDur(g.stream.duration_seconds),
        viewers: { peak: g.stream.peak_viewers, avg: g.viewers.avg }, chat: { messages: g.chat.messages, chatters: g.chat.chatters, top: g.chat.top.map(t => `${t.display_name} (${t.n})`), sound_commands: g.chat.sounds },
        best_lines: g.takes.map(t => t.text || t.title), clips: clipsNow.map(c => c.title), tips: g.love.tips_total ? `${g.love.tips} tips, ${g.love.tips_total} total` : 'none', new_follows: g.love.follows,
        what_was_said: g.speech.sample || '(no transcript)',
    };
    // The prompt lives in OpenVibe.AI (workflow live.stream.recap).
    const out = await require('../ai/ai-service').structured('live.stream.recap', { facts }, { target: { service: 'live', type: 'stream', id: String(g.stream.id) }, meter: { kind: 'stream_recap', role: 'summary', source: 'recap', ownerUserId: g.streamer.id } });
    if (!out || !out.headline || !out.summary) return null;
    return { headline: String(out.headline).trim().slice(0, 90), summary: String(out.summary).trim().slice(0, 500), moment: String(out.moment || '').trim().slice(0, 200), tags: (Array.isArray(out.tags) ? out.tags : []).map(t => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 4), grade: ['S', 'A', 'B', 'C'].includes(out.grade) ? out.grade : 'B' };
}

/** The stored report a stats write-up can be made from: one written by an older release may lack a part. */
function templateOf(r) {
    const chat = { messages: 0, chatters: 0, top: [], busiest_n: 0, ...(r.chat || {}) };
    if (!Array.isArray(chat.top)) chat.top = [];
    return templateWriteup({
        ...r, chat, love: { follows: 0, tips: 0, ...(r.love || {}) },
        clips: Array.isArray(r.clips) ? r.clips : [], takes: Array.isArray(r.takes) ? r.takes : [],
        stream: { title: '', duration_seconds: 0, ...(r.stream || {}) },
        streamer: { display_name: (r.streamer && (r.streamer.display_name || r.streamer.username)) || 'The streamer', ...(r.streamer || {}) },
    });
}

/**
 * "Remove what's already there" beside the AI Moments switch: the stored reports of this person's streams whose
 * write-up the AI made (ai = 1). A failed read throws: it is never "none".
 */
async function aiRecapIds(userId, limit = 5000) {
    const rows = await db.all('SELECT stream_id FROM stream_recaps WHERE user_id = ? AND ai = 1 ORDER BY stream_id LIMIT ?', [Number(userId), limit]);
    if (!Array.isArray(rows)) throw new Error('stream_recaps could not be read');
    return rows.map((r) => Number(r.stream_id));
}

/**
 * Take the AI's write-up out of one stored report of this person's: the report stays, with the stats write-up a channel
 * with AI Moments off gets (templateWriteup), and leaves AI Moments (ai = 0). One that is no longer this person's or no
 * longer AI-written is left as it is. The write lands only on the report as it was read (a rebuild or an erase that
 * wrote in between makes it read again), and the people it names are held first, then the report, in the order a
 * build takes them (buildRecap), so the two never wait on each other. `ai_removed_at` tells a build that began before
 * this (its AI call takes seconds) not to put its AI write-up back. → 'removed' | 'none' | 'failed'.
 */
async function dropAiWriteup(streamId, userId) {
    const id = Number(streamId);
    for (let attempt = 0; attempt < 3; attempt++) {
        const out = await db.tx(async () => {
            const row = await db.get('SELECT user_id, json, ai FROM stream_recaps WHERE stream_id = ?', [id]);
            if (!row || Number(row.user_id) !== Number(userId) || Number(row.ai) !== 1) return 'none';
            const r = JSON.parse(row.json);
            await withoutErased(r, { lock: true });
            r.write = templateOf(r);
            r.ai = false;
            r.ai_removed_at = new Date().toISOString();
            const done = await db.run('UPDATE stream_recaps SET json = ?, ai = 0 WHERE stream_id = ? AND ai = 1 AND json = ?', [JSON.stringify(r), id, row.json]);
            return done && done.changes ? 'removed' : null;
        });
        if (out) return out;
    }
    return 'failed';
}

async function buildRecap(streamId, { ai = true } = {}) {
    const began = Date.now();
    const g = await gather(streamId);
    if (!g) return null;
    // One report per broadcast: it is stored under the broadcast's terminal stream, whichever part asked.
    const reportId = g.stream.id;
    // A channel that turned AI Moments off gets the stats report only (no model, not an AI Moment).
    let derivationOn = true;
    try { derivationOn = await db.isAiDerivationEnabled(g.streamer.id); } catch { /* default on */ }
    const aiWrite = ai && derivationOn ? await aiWriteup(g) : null;
    const recap = { ...g, write: aiWrite || templateWriteup(g), ai: !!aiWrite, generated_at: new Date().toISOString() };
    // The people it names are checked again right before the write: one erased while the write-up was made (the AI
    // call takes seconds) is not stored, since the channel list, the feed and chat read the stored headline as it is.
    // Their rows are held until the write commits: an erase running now either waits for it and then finds the row,
    // or erased first and is seen here.
    await db.tx(async () => {
        await withoutErased(recap, { lock: true });
        // The streamer removed the AI's write-up of this report while this one was being made (dropAiWriteup): it does
        // not come back. The report row is held from here to the write, after the people, as dropAiWriteup holds them.
        if (recap.ai) {
            const prior = await db.get('SELECT json FROM stream_recaps WHERE stream_id = ? FOR UPDATE', [reportId]);
            let removedAt = NaN;
            try { removedAt = Date.parse(JSON.parse(prior.json).ai_removed_at); } catch { /* none */ }
            if (removedAt >= began) { recap.write = templateWriteup(recap); recap.ai = false; recap.ai_removed_at = new Date(removedAt).toISOString(); }
        }
        const usedAi = recap.ai;
        await db.run(`INSERT INTO stream_recaps (stream_id, user_id, json, ai, created_at) VALUES (?, ?, ?, ?, ov_now())
            ON CONFLICT(stream_id) DO UPDATE SET json = excluded.json, ai = excluded.ai, created_at = ov_now()`, [reportId, g.streamer.id, JSON.stringify(recap), usedAi ? 1 : 0]);
    });
    return recap;
}

async function getRecap(streamId) { const s = await storedRecap(streamId); return s ? s.report : null; }
/**
 * getRecap, with what it was read from: `{ id, json, report }` (the stored row's id and text, and the report as getRecap
 * gives it), or null. A reader that waits after the read (Media's clip lists, the picture, an audience) asks
 * unchangedSince() before it sends anything made from `report`: the AI's words removed meanwhile (dropAiWriteup), a
 * rebuild or an erase wrote a new version, and the old one must not be served (2026-12-31 review of 16c8ca15).
 */
async function storedRecap(streamId) {
    const id = await terminalId(streamId);
    const row = await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [id]);
    if (!row) return null;
    let r;
    try { r = JSON.parse(row.json); } catch { return null; }
    return { id: Number(id), json: String(row.json), report: await withoutErased(r) };
}
/** Is the report storedRecap read still the one stored now? Gone or rewritten: no. A failed read throws. */
async function unchangedSince(stored) {
    if (!stored) return false;
    const row = await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [stored.id]);
    return Boolean(row) && String(row.json) === stored.json;
}
/** How many times a single report's reader makes it again from a newer stored version before it gives up this time. */
const SETTLE_TRIES = 3;

/**
 * The stored report's clips Media lists as public now, for the report as it is served: a clip deleted, made private,
 * link-only or people-only after the report was written is left out. One public clip list per part of the broadcast,
 * matched by id; a part Media does not answer for leaves no clip it cannot vouch for.
 */
async function publicClipsNow(r) { return (await clipsNowAnswer(r)) || []; }
/** publicClipsNow's answer, with one that could not be known (Media silent or answering an error, a failed read of the
 *  parts) as null rather than "none", so a caller that keeps a list knows it is not the whole answer. */
async function clipsNowAnswer(r) {
    const stored = Array.isArray(r && r.clips) ? r.clips : [];
    if (!stored.length || !r.stream || r.stream.id == null) return [];
    try {
        const { chain, complete } = await broadcastChain(r.stream.id);
        if (!complete || !chain.length) return null;
        const media = require('../media-client');
        const outs = await Promise.all(chain.map((s) => media.listClips({ stream_id: Number(s.id), limit: 500 }, { timeoutMs: CLIP_CHECK_MS })));
        const listed = new Map();
        for (const out of outs) {
            const rows = Array.isArray(out) ? out : (out && Array.isArray(out.clips) ? out.clips : null);
            if (!rows) return null;
            for (const c of rows) if (c && c.id != null && isPublic(c)) listed.set(String(c.id), c);
        }
        // Its picture as Media names it now, not the stored name: one made private and public again has new names.
        return stored.filter((c) => c && c.id != null && listed.has(String(c.id)))
            .map((c) => ({ ...c, thumbnail_url: media.publicUrl(listed.get(String(c.id)).thumbnail_url) || null }));
    } catch { return null; }
}
const CLIP_CHECK_MS = 5000;

/**
 * A pattern finding any of `titles` as words of their own (with the quotes around one), or null when there is none to
 * look for. Any title with a letter or a digit is looked for, one letter long too (2026-12-31 review: an AI "moment"
 * "Clip: W" kept a gone clip's title); one with neither says nothing of the clip, and the bare default "Clip" is left.
 */
function clipTitlesRe(titles) {
    const list = [...new Set((titles || []).map((t) => (typeof t === 'string' ? t.trim() : ''))
        .filter((t) => /[\p{L}\p{N}]/u.test(t) && t.toLowerCase() !== 'clip'))]
        .sort((a, b) => b.length - a.length);
    return list.length
        ? new RegExp(`(^|[^\\p{L}\\p{N}_])["'\u201c\u2018\u00ab]?(?:${list.map(reEscape).join('|')})["'\u201d\u2019\u00bb]?(?![\\p{L}\\p{N}_])`, 'giu')
        : null;
}

/**
 * The report as it may be served when only `shown` of its stored clips are still public: its clips are `shown`, and
 * the write-up no longer names a clip that is gone. The template's "moment" line is made again from the clips shown;
 * an AI write-up loses each gone clip's title ("a clip" instead) from its headline and summary, a tag that named one
 * is left out, and its "moment" line, if it named one, is the template's. A title a shown clip also has, and the bare
 * default "Clip", are left. Returns a copy; `r` is not changed.
 */
function withoutGoneClips(r, shown) {
    const list = Array.isArray(shown) ? shown : [];
    const out = { ...r, clips: list };
    const kept = new Set(list.filter((c) => c && c.id != null).map((c) => String(c.id)));
    const gone = (Array.isArray(r && r.clips) ? r.clips : []).filter((c) => c && !(c.id != null && kept.has(String(c.id))));
    if (!gone.length || !r.write || typeof r.write !== 'object') return out;
    const shownTitles = new Set(list.map((c) => (c && typeof c.title === 'string' ? c.title.trim().toLowerCase() : '')));
    const re = clipTitlesRe(gone.map((c) => (c && typeof c.title === 'string' ? c.title : ''))
        .filter((t) => !shownTitles.has(t.trim().toLowerCase())));
    const scrub = (text) => (re && typeof text === 'string' ? text.replace(re, (m, pre) => `${pre}a clip`) : text);
    const write = { ...r.write };
    const ai = r.ai === true;
    if (!ai || (typeof write.moment === 'string' && scrub(write.moment) !== write.moment)) write.moment = templateMoment(list, r.chat);
    if (ai) {
        write.headline = scrub(write.headline);
        write.summary = scrub(write.summary);
        // A tag is printed as it is ("#moonrise"): one that names a gone clip is left out, not reworded.
        if (Array.isArray(write.tags)) write.tags = write.tags.filter((t) => typeof t !== 'string' || scrub(t) === t);
    }
    out.write = write;
    return out;
}

/** The report with only the clips Media lists as public now (publicClipsNow), and a write-up that names no other. */
async function withClipsNow(r) {
    if (!r || typeof r !== 'object') return r;
    return withoutGoneClips(r, await publicClipsNow(r));
}

/**
 * The headline each listed report (`items`, each `{ j: stored report }`, replaced in place) may be shown with now: an AI
 * headline that names one of its stored clips is asked of Media (withClipsNow's check) and loses a clip gone since; any
 * other is left as it is and costs no read. `until` (a time in ms): one Media has not answered by then, or could not
 * answer, is shown as if all its clips were gone, and `onLate` is told, so the shorter answer is not kept.
 */
async function headlinesNow(items, { until = 0, onLate = null } = {}) {
    let timer = null;
    const late = until > 0 ? new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, until - Date.now()), LATE); }) : null;
    try {
        await Promise.all(items.map(async (x) => {
            const j = x && x.j;
            if (!j || j.ai !== true || !j.write || typeof j.write.headline !== 'string') return;
            const re = clipTitlesRe((Array.isArray(j.clips) ? j.clips : []).map((c) => c && c.title));
            if (!re || j.write.headline.search(re) === -1) return;
            const ask = clipsNowAnswer(j);
            const shown = late ? await Promise.race([ask, late]) : await ask;
            if (shown === LATE || shown == null) { if (onLate) onLate(); x.j = withoutGoneClips(j, []); return; }
            x.j = withoutGoneClips(j, shown);
        }));
    } finally { clearTimeout(timer); }
}
const LATE = Symbol('late');

/**
 * The report with its recording's picture as OpenVibe.Media names it now. Media gives a recording made private new
 * picture names and takes the old ones away, and signs a private one's names for some hours only (OpenVibe.Media
 * private-pictures.js), so the name stored when the report was written may be a blank picture by now.
 * `audience`: what the reader was let in by. A picture of a recording Media now says is stricter than that is left out;
 * the streamer passes null. When Media does not answer, or the recording is gone, the report has no picture, never the
 * stored name.
 */
async function vodPictureNow(r, opts = {}) { return (await vodPictureAt(r, opts)).report; }
/** vodPictureNow, and `audience`: the one Media gave the recording in that same answer (null when there is no recording,
 *  Media did not answer or it is gone). A reply that may be kept in a shared cache is decided by it, not by an audience
 *  read before: a recording made private while the report was read has a signed private picture now. */
async function vodPictureAt(r, { audience = 'public', timeoutMs = PICTURE_CHECK_MS } = {}) {
    if (!r || !r.vod) return { report: r, audience: null };
    let url = null, at = null;
    try {
        const id = Number(r.vod.id);
        const media = require('../media-client');
        const v = Number.isSafeInteger(id) && id > 0 ? await media.getVod(id, { timeoutMs }) : null;
        at = v && Number(v.id) === id ? require('../media-proxy/hidden-streams').rowAudience(v) : null;
        const shown = at && (audience == null || require('../rundown/visibility').stricter(audience, at) === audience);
        url = shown ? media.publicUrl(v.thumbnail_url) || null : null;
    } catch { url = null; at = null; }
    return { report: { ...r, vod: { ...r.vod, thumbnail_url: url } }, audience: at };
}
const PICTURE_CHECK_MS = 3000;

async function ensureRecap(streamId) { return await getRecap(streamId) || await buildRecap(streamId); }

/**
 * May a stranger see this broadcast's report? Its Rundown audience is Everyone, and no part of the broadcast is one of
 * the streamer's hidden streams (server/media-proxy/hidden-streams.js: a recording made private, link-only, people-only
 * or deleted, or a replay taken down). The report is written from every part, so one hidden part hides it. Anything
 * that cannot be known (a failed read of the parts, Media silent) answers no.
 * `exact`: `streamId` names a stored report (a stream_recaps row, recap.stream.id), and the answer is for that report
 * alone: one the broadcast resumed past is superseded (its successor part's audience says nothing of it) and answers
 * no. The parts are read once, so the terminal check, the hidden parts and the audience all come from the same chain
 * (2026-12-23 review of 6f340e3e: a resume between two reads let the new public part approve an Only me report).
 */
async function shownToEveryone(streamId, { exact = false } = {}) {
    return (await everyoneAnswer(streamId, { exact })) === true;
}
/** shownToEveryone's answer, with what could not be known (Media silent or answering an error, a failed read of the parts
 *  or the audience) as null rather than no, so a caller that keeps a list knows it is not the whole list. */
async function everyoneAnswer(streamId, { exact = false } = {}) {
    try {
        const { chain, complete: allParts } = await broadcastChain(streamId);
        if (!chain.length) return false;
        if (!allParts) return null;
        const terminal = Number(chain[chain.length - 1].id);
        if (exact && terminal !== Number(streamId)) return false;
        const { hidden, complete } = await require('../media-proxy/hidden-streams').forUser(chain[0].user_id);
        if (!complete) return null;
        if (chain.some((s) => hidden.has(Number(s.id)))) return false;
        // A failed local read of the audience is not known, not no: null, so the list it is left out of is not kept.
        const eff = await require('../rundown/visibility').effective(terminal, { unknownAsNull: true });
        return eff ? eff.audience === 'public' : null;
    } catch { return null; }
}

/**
 * A reader Live let in by link or by name (a report whose audience is not Everyone) is let in only while OpenVibe.Media
 * does not say a recording of the broadcast is stricter than Live last heard: Media may have made it Only me, or people-only,
 * or deleted it, before the change reached Live (2026-12-24 review: a link holder still read the report). True when none
 * of the parts is stricter than `audience`. Anything that cannot be known (a failed read of the parts, Media silent) answers no.
 */
async function notStricterAtMedia(streamId, audience) {
    try {
        const { chain, complete: allParts } = await broadcastChain(streamId);
        if (!allParts || !chain.length) return false;
        // Asked now, not from the 60 s kept answer: Link changed to Only me at Media a moment ago is Only me now.
        const { audiences, complete } = await require('../media-proxy/hidden-streams').forUser(chain[0].user_id, { fresh: true });
        if (!complete) return false;
        const visibility = require('../rundown/visibility');
        return chain.every((part) => { const at = audiences.get(Number(part.id)); return !at || visibility.stricter(audience, at) === audience; });
    } catch { return false; }
}

/** The first `limit` of `rows` (each a stored report, with its stream_id) a stranger may see; hidden and superseded ones
 *  do not use up the limit. Asked all at once (hidden-streams.js asks Media once per streamer), so a slow Media costs one
 *  wait, not one per row. `budgetMs`: a row not answered by then is not shown, and an answer that comes later is not
 *  used here (hidden-streams.js still keeps it for the next reader). `onLate()` is called once when a row was left out
 *  unanswered: not answered within the budget, or Media (or a read) failed, so a caller that keeps the list does not keep
 *  one cut short. */
async function everyoneOnly(rows, limit, { budgetMs = 0, onLate = null } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    let timer = null;
    const LATE = Symbol('late');
    const late = budgetMs > 0 ? new Promise((resolve) => { timer = setTimeout(resolve, budgetMs, LATE); }) : null;
    try {
        const shown = await Promise.all(list.map((r) => {
            const ask = everyoneAnswer(r.stream_id, { exact: true });
            return late ? Promise.race([ask, late]) : ask;
        }));
        // Only a row that would have been shown counts: one after `limit` shown rows changes nothing.
        let before = 0;
        for (const x of shown) { if (before >= limit) break; if (x === true) before += 1; else if (x === LATE || x === null) { if (onLate) onLate(); break; } }
        return list.filter((r, i) => shown[i] === true).slice(0, limit);
    } finally { clearTimeout(timer); }
}
/** everyoneOnly, and whether the answer is the whole one: `complete` is false when everyoneOnly's `onLate` was called (a
 *  row the budget cut off, or one that could not be checked, could have been among the first `limit`). Such a list must
 *  not be kept in a shared cache: the next reader may get the rest. */
async function everyoneOnlyWithin(rows, limit, { budgetMs = 0 } = {}) {
    let complete = true;
    const shown = await everyoneOnly(rows, limit, { budgetMs, onLate: () => { complete = false; } });
    return { rows: shown, complete };
}
/** How many rows to read to find `limit` a stranger may see. */
const lookAt = (limit) => Math.min(60, limit * 4 + 12);

/** Latest recaps for a channel (for the channel page / "more nights like this"), for the streamer: see everyoneOnly.
 *  `budgetMs`, `onLate`: how long a headline waits on Media's clip lists (headlinesNow); one not answered by then is
 *  shown without the clip titles and `onLate` is told, so the list is not kept in a shared cache. The rows are checked
 *  against the stored reports once more by storedNow, after the caller's last wait. */
async function listRecaps(userId, limit = 6, { budgetMs = 0, onLate = null } = {}) {
    const until = budgetMs > 0 ? Date.now() + budgetMs : 0;
    const rows = (await db.all('SELECT stream_id, json, ai, created_at FROM stream_recaps WHERE user_id = ? ORDER BY created_at DESC LIMIT ?', [userId, limit]) || [])
        .map((r) => { try { return { r, j: JSON.parse(r.json) }; } catch { return null; } }).filter(Boolean);
    // The headline may name a top chatter or tipper: only people who still have an account (withoutErasedAll).
    await withoutErasedAll(rows.map((x) => x.j));
    // Nor a clip that is no longer public (headlinesNow): the channel list and "more nights like this" print it.
    await headlinesNow(rows, { until, onLate });
    return rows.map(({ r, j }) => {
        try { return listed({ stream_id: r.stream_id, title: j.stream.title, headline: j.write.headline, grade: j.write.grade, duration_seconds: j.stream.duration_seconds, peak_viewers: j.stream.peak_viewers, ended_at: j.stream.ended_at, thumbnail_url: null }, userId, j, r.json); } catch { return null; }
    }).filter(Boolean);
}

// A list row → the streamer and the recording its stored report names, for listPicturesNow, and the stored text it was
// made from, for storedNow; never sent to a reader.
const listedVod = new WeakMap();
function listed(row, userId, j, json) { listedVod.set(row, { userId: Number(userId), vodId: j.vod ? Number(j.vod.id) : null, json: typeof json === 'string' ? json : null }); return row; }

/**
 * The list rows (from listRecaps or listRecentRecaps, as listPicturesNow gives them back) whose report is still stored as
 * it was when the row was made: called after the last wait before the list is sent. A report whose AI words were removed
 * meanwhile (dropAiWriteup), rebuilt, erased from or gone is left out this time, and `onChanged()` is told once so the
 * shorter list is not kept in a shared cache; the next reader gets it from its new version. One read for the whole list;
 * a failed read throws (never "unchanged").
 */
async function storedNow(rows, { onChanged = null } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const now = await storedJsonOf(list.map((r) => r && r.stream_id));
    return keptAsStored(list, now, onChanged);
}
/**
 * The report storedRecap read and the list rows sent beside it ("more nights like this"), checked in ONE read of the
 * stored reports right before the reply, with no wait after it: `{ unchanged, rows }`. `unchanged` is false when the
 * report was rewritten or is gone (the caller makes it again from the new version); a row whose report changed is left
 * out and `onChanged()` is told, so the shorter list is not kept in a shared cache. Two reads (the rows, then the report)
 * left a wait between them in which a row's AI words could be removed and still be served (review of ed7db062). A failed
 * read throws (never "unchanged").
 */
async function settledNow(stored, rows, { onChanged = null } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const own = stored && Number(stored.id);
    const now = await storedJsonOf([own, ...list.map((r) => r && r.stream_id)]);
    const unchanged = Boolean(stored) && typeof stored.json === 'string' && now.get(own) === stored.json;
    return { unchanged, rows: keptAsStored(list, now, onChanged) };
}
// The stored text of each report, by stream id, in one read; a failed read throws.
async function storedJsonOf(streamIds) {
    const ids = [...new Set(streamIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    const found = ids.length ? await db.all('SELECT stream_id, json FROM stream_recaps WHERE stream_id = ANY(?::bigint[])', [ids]) : [];
    if (!Array.isArray(found)) throw new Error('stream_recaps could not be read');
    return new Map(found.map((x) => [Number(x.stream_id), String(x.json)]));
}
// The list rows still stored as they were made (listed()), against one read of the stored reports.
function keptAsStored(list, now, onChanged) {
    let changed = false;
    const out = list.filter((r) => {
        const ref = r && listedVod.get(r);
        const same = Boolean(ref && ref.json != null) && now.get(Number(r.stream_id)) === ref.json;
        if (!same) changed = true;
        return same;
    });
    if (changed && onChanged) onChanged();
    return out;
}

/**
 * List rows (from listRecaps or listRecentRecaps) with their recording's picture as OpenVibe.Media names it now, never the
 * stored name: Media gives a recording made private new picture names and takes the old ones away, so a stored name is
 * blank after that, also once it is public again. Read from the same answer of Media that tells which reports strangers
 * may see (hidden-streams.forUser, kept 60 s and dropped when a recording changes), so a list costs no extra Media read.
 * `own`: the streamer's own list, which also shows a picture of a recording that is not public; anybody else gets only a
 * public recording's. A streamer Media has not answered for within `budgetMs`, or did not answer for: no pictures this
 * time, and `onLate()` is called once so the list is not kept in a shared cache.
 */
async function listPicturesNow(rows, { own = false, budgetMs = 0, onLate = null } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const refs = list.map((r) => (r && listedVod.get(r)) || null);
    const people = [...new Set(refs.filter((x) => x && x.vodId).map((x) => x.userId))];
    const LATE = Symbol('late');
    let timer = null;
    const late = budgetMs > 0 && people.length ? new Promise((resolve) => { timer = setTimeout(resolve, budgetMs, LATE); }) : null;
    let found;
    try {
        const hidden = require('../media-proxy/hidden-streams');
        found = new Map(await Promise.all(people.map(async (uid) => {
            const ask = hidden.forUser(uid).catch(() => null);
            const got = late ? await Promise.race([ask, late]) : await ask;
            return [uid, got && got !== LATE && got.complete ? (got.pictures || new Map()) : null];
        })));
    } finally { clearTimeout(timer); }
    if (onLate && [...found.values()].some((p) => p === null)) onLate();
    const media = require('../media-client');
    return list.map((r, i) => {
        const ref = refs[i];
        const pics = ref && ref.vodId ? found.get(ref.userId) : null;
        const p = pics ? pics.get(ref.vodId) : null;
        const url = p && (own || p.audience === 'public') ? media.publicUrl(p.url) || null : null;
        const row = { ...r, thumbnail_url: url };
        if (ref) listedVod.set(row, ref);   // storedNow still knows what it was made from
        return row;
    });
}

/** Latest recaps site-wide (for discovery surfaces): only those strangers may see. `budgetMs`, `onLate`: see everyoneOnly. */
async function listRecentRecaps(limit = 6, excludeUserId = null, { budgetMs = 0, onLate = null } = {}) {
    const rows = await db.all(`SELECT r.stream_id, r.user_id, r.json, r.created_at, u.username, u.display_name, u.avatar_url, u.profile_color
        FROM stream_recaps r JOIN users u ON u.id = r.user_id WHERE (?::bigint IS NULL OR r.user_id != ?) AND COALESCE(u.is_banned, 0) = 0
        ORDER BY r.created_at DESC LIMIT ?`, [excludeUserId, excludeUserId, lookAt(limit)]) || [];
    const until = budgetMs > 0 ? Date.now() + budgetMs : 0;
    const shown = (await everyoneOnly(rows, limit, { budgetMs, onLate })).map((r) => { try { return { r, j: JSON.parse(r.json) }; } catch { return null; } }).filter(Boolean);
    await withoutErasedAll(shown.map((x) => x.j));
    // Nor a clip that is no longer public (headlinesNow), asked within what is left of the same budget.
    await headlinesNow(shown, { until, onLate });
    const out = shown.map(({ r, j }) => { try { return listed({ stream_id: r.stream_id, username: r.username, display_name: r.display_name || r.username, avatar_url: r.avatar_url, profile_color: r.profile_color, title: j.stream.title, headline: j.write.headline, grade: j.write.grade, duration_seconds: j.stream.duration_seconds, peak_viewers: j.stream.peak_viewers, chat_messages: j.chat.messages, ended_at: j.stream.ended_at, thumbnail_url: null }, r.user_id, j, r.json); } catch { return null; } }).filter(Boolean);
    // Their pictures as Media names them now (listPicturesNow), in the same budget: Media's answer is already kept by now.
    // Then, after the last wait, only the reports still stored as they were read (storedNow): one whose AI words were
    // removed while Media was asked is not listed with them (2026-12-31 review of 16c8ca15).
    return await storedNow(await listPicturesNow(out, { budgetMs, onLate }), { onChanged: onLate });
}

/** Streams that ended recently, ran long enough, and have no recap yet. */
async function pending() {
    return await db.all(`SELECT s.id FROM streams s
        WHERE s.is_live = 0 AND s.ended_at IS NOT NULL
          AND s.ended_at >= datetime('now', ?) AND s.ended_at <= datetime('now', ?)
          AND GREATEST(
              COALESCE(s.duration_seconds, (julianday(s.ended_at) - julianday(s.started_at)) * 86400),
              COALESCE((SELECT SUM(COALESCE(p.duration_seconds, (julianday(p.ended_at) - julianday(p.started_at)) * 86400))
                        FROM streams p
                        WHERE p.user_id = s.user_id
                          AND (p.id = COALESCE(s.broadcast_id, s.id) OR p.broadcast_id = COALESCE(s.broadcast_id, s.id))), 0)
          ) >= ?
          -- Unexpected ends wait for the 30-minute resume grace; an explicit streamer/staff end is terminal now.
          AND (COALESCE(s.deliberate_end, 0) = 1 OR s.end_reason IN ('streamer', 'staff')
               OR s.ended_at <= datetime('now', ?))
          -- One report per broadcast: only the latest part of a resumed chain is eligible.
          AND NOT EXISTS (SELECT 1 FROM streams l
               WHERE l.user_id = s.user_id AND l.id > s.id AND l.broadcast_id = COALESCE(s.broadcast_id, s.id))
          AND NOT EXISTS (SELECT 1 FROM stream_recaps r WHERE r.stream_id = s.id)
        ORDER BY s.ended_at ASC LIMIT 6`, [`-${LOOKBACK_HOURS} hours`, `-${SETTLE_SEC} seconds`, MIN_DURATION_SEC, '-30 minutes']) || [];
}

/**
 * Reports built in the lookback that chat was not told of: the job's own when shownToEveryone could not be answered (Media
 * silent at that tick; 2026-12-23 review: pending() skips a built report, so its announcement was lost for good) and one
 * a reader's visit built first. Asked again every tick until told or out of the lookback; chat hears of a hidden one only
 * once strangers may read it.
 */
async function unannounced() {
    return await db.all(`SELECT r.stream_id, r.json FROM stream_recaps r JOIN streams s ON s.id = r.stream_id
        WHERE r.announced_at IS NULL AND s.is_live = 0 AND s.ended_at >= datetime('now', ?)
          -- A report the broadcast resumed past is superseded: the next part's audience is not this report's.
          AND NOT EXISTS (SELECT 1 FROM streams l
               WHERE l.user_id = s.user_id AND l.id > s.id AND l.broadcast_id = COALESCE(s.broadcast_id, s.id))
        ORDER BY r.created_at DESC LIMIT 50`, [`-${LOOKBACK_HOURS} hours`]) || [];
}

/** Tells the channel's chat that the report is in, with its title and headline: only for a report everybody may read
 *  (shownToEveryone, exact), since anybody reads that chat. A hidden one, or one that cannot be checked now, is not
 *  announced. Nor is a superseded one: once the broadcast resumed, the report written when the whole broadcast ends is
 *  the one announced. It is marked told only when Chat took the event; an outage or a busy Chat leaves it for the next
 *  tick (the same key, so Chat shows it once), and a refusal Chat will repeat ends the tries (2026-12-23 review).
 *  One bounded try (`once`): the job's next tick is the retry, and it checks the audience again first. chat-client's own
 *  backoff would hold the job up to 516 s per report while Chat is down, and every later tick skips a busy job, so
 *  unrelated reports waited for hours (review of 851d681d, point 2). `tickState`, the job's: once Chat failed in this
 *  tick, the rest of the tick does not ask it again. */
async function announce(recap, tickState = null) {
    try {
        if (tickState && tickState.chatDown) return false;
        if (!(await shownToEveryone(recap.stream.id, { exact: true }))) return false;
        // The report as it is stored now, not the copy this was handed (the build's, or the row unannounced() read at
        // the start of the tick): its streamer may have taken the AI's words out meanwhile ("Remove what's already
        // there", dropAiWriteup), and the AI headline must not reach chat after that. A report that is gone or cannot be
        // read now is not announced (an unread one is asked again next tick).
        // The checks below wait (the erased people, then Media's clip lists, up to CLIP_CHECK_MS a part): the stored
        // report is read again after them, and one that changed meanwhile (the AI's words removed, a rebuild, an erase)
        // is checked again from its new version before anything is sent (2026-12-31 review: a removal made while the
        // clips were asked let the AI headline through). Who may read it is asked again after the clips, last before
        // that read. Still changing after a few tries: not sent this tick.
        let now = null, write = null;
        for (let attempt = 0; ; attempt++) {
            if (attempt >= ANNOUNCE_READS) return false;
            const row = await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [recap.stream.id]);
            if (!row) return false;
            now = JSON.parse(row.json);
            if (!now || !now.write || !now.stream) return false;
            // Anybody reads that chat: the headline names only people who still have an account, checked now (one
            // erased while the audience was asked is not sent).
            await withoutErased(now);
            // Nor a clip that is no longer public: the headline is the one the report page serves now (withClipsNow).
            // Media could not say which clips are public (an error, silence, a part not read): a headline that names one
            // of its clips is not sent reworded as if all were gone, since chat is told once; the next tick asks again.
            const shown = await clipsNowAnswer(now);
            if (shown == null && withoutGoneClips(now, []).write.headline !== now.write.headline) return false;
            ({ write } = withoutGoneClips(now, shown || []));
            // Who may read it, asked again after those waits: the recording made Only me (or anything but Everyone)
            // while the clips were asked is not announced, nor one whose audience cannot be known now; the next tick
            // asks again (2026-12-31 review: a change of audience alone, the report unchanged, was still sent).
            if (!(await shownToEveryone(recap.stream.id, { exact: true }))) return false;
            const again = await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [recap.stream.id]);
            if (!again) return false;
            if (again.json === row.json) break;
        }
        const delivery = require('../chat/chat-delivery');
        const g = write.grade;
        const frame = { type: 'system', message: `📋 After-show report for "${now.stream.title}" is in — grade ${g}: ${write.headline}. Read it: /recap/${recap.stream.id}` };
        const out = await delivery.event({ kind: 'channel', id: recap.streamer.id }, frame, { key: `recap:${recap.stream.id}`, outcome: true, once: true });
        const taken = Boolean(out && out.ok === true);
        if (!taken && !(out && out.terminal === true)) { if (tickState) tickState.chatDown = true; return false; }
        if (!taken) console.warn(`[Recap] announce ${recap.stream.id}: Chat refused it (${out.reason || out.status}); not retried`);
        await db.run('UPDATE stream_recaps SET announced_at = ov_now() WHERE stream_id = ?', [recap.stream.id]);
        return taken;
    } catch (e) { console.warn('[Recap] announce:', e.message); return false; }
}

const ANNOUNCE_READS = 3;

let _timer = null, _busy = false;
async function tick() {
    if (_busy) return;
    _busy = true;
    const state = { chatDown: false };   // a report built while Chat is down is told by unannounced() at a later tick
    try {
        for (const row of await pending()) {
            try {
                const recap = await buildRecap(row.id);
                if (recap) { await announce(recap, state); console.log(`[Recap] stream ${row.id} (${recap.streamer.username}): grade ${recap.write.grade}${recap.ai ? '' : ' (template)'} — ${recap.write.headline}`); }
            } catch (e) { console.warn(`[Recap] stream ${row.id}:`, e.message); }
        }
        for (const row of await unannounced()) {
            let recap = null;
            try { recap = JSON.parse(row.json); } catch { continue; }
            if (state.chatDown) break;
            if (recap && recap.stream && recap.write && recap.streamer) await announce(recap, state);
        }
    } finally { _busy = false; }
}
function start() {
    if (_timer) return;
    setTimeout(() => tick().catch(() => {}), 45 * 1000);
    _timer = setInterval(() => tick().catch(e => console.warn('[Recap] job:', e.message)), JOB_INTERVAL_MS);
    if (_timer.unref) _timer.unref();
    console.log('[Recap] after-show reports started (every 2 min, streams ≥ 8 min)');
}

module.exports = { buildRecap, getRecap, storedRecap, unchangedSince, storedNow, settledNow, SETTLE_TRIES, aiRecapIds, dropAiWriteup, withoutErased, withoutErasedAll, forgetPerson, ensureRecap, publicClipsNow, withClipsNow, withoutGoneClips, vodPictureNow, vodPictureAt, listRecaps, listPicturesNow, listRecentRecaps, shownToEveryone, notStricterAtMedia, everyoneOnly, everyoneOnlyWithin, lookAt, pending, unannounced, announce, start, tick, gather, templateWriteup,
    terminalStreamId: terminalId, broadcastDuration, MIN_DURATION_SEC };
