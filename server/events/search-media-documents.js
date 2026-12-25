'use strict';
/**
 * Live's VOD and clip pages in OpenVibe.Search (roadmap WS-O task 10; Contracts 0.45.0
 * live.index_document.* types vod and clip): Live owns the Media items recorded from its streams (title,
 * channel, AI overview, transcript); their canonical pages are OpenVibe.Video's (../web/video-url.js), so Live sends
 * their Search documents through its transactional outbox (./stream-events.js), with a tombstone once
 * an item is deleted, made private or unlisted, shared with named people only, or failed. Items come from Media (media-client), never
 * from the frozen local vods/clips tables; the AI overview and transcript are Live's vod_ai_state and
 * clip_ai_state.
 *
 *   touch(kind, id)  right after Live changes an item (the /api/vods and /api/clips routes) or Media
 *                    announces it ready or failed (server/media-proxy/outcomes.js)
 *   scan()           every 5 minutes: the newest public VODs and clips
 *   refresh()        daily: every public VOD and clip, and a tombstone for each item Search holds that
 *                    Media no longer lists as public (checked one by one before it is removed)
 *
 * An AI clip follows the recording it was cut from (its vod_id) as that recording is now, as the channel page and
 * /moments do (media-proxy/recording-shown.js): made private, link-only, shared with named people or deleted, the
 * clip gets a tombstone; a clip with no recording gets no document; a source Media cannot answer for sends nothing
 * and removes nothing. Each send asks Media afresh (once per item and run), and a recording's own re-check re-checks
 * the AI clips of it that Search was ever sent.
 *
 * A document is sent only when it changed (search_media_pushes keeps a hash and the revision, which
 * grows by one with every document or tombstone). AI clips and clips or VODs of NSFW streams are
 * indexed noindex, as the pages are. Off while the outbox is off (EVENTS_URL unset).
 */
const crypto = require('crypto');
const db = require('../db/database');
const streamEvents = require('./stream-events');
const { videoUrl } = require('../web/video-url');
const { isPublic } = require('../media-proxy/lookups');

const DAY_MS = 86400000;
const PAGE = 200;
const TOUCH_DELAY_MS = Number(process.env.LIVE_SEARCH_TOUCH_DELAY_MS) || 1500;
const KINDS = ['vod', 'clip'];
const stats = { sent: 0, tombstones: 0, unchanged: 0, lastError: null };


const iso = (v) => {
    if (!v) return null;
    const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const isAiClip = (c) => c.auto_generated === true || Number(c.auto_generated) === 1;

async function aiState(kind, id) {
    const st = kind === 'clip' ? await db.getClipAiState(id) : await db.getVodAiState(id);
    if (!st) return {};
    let transcript = '';
    try { transcript = (JSON.parse(st.ai_transcript_json || '[]') || []).map((s) => s && s.text).filter(Boolean).join(' '); } catch { /* unreadable: none */ }
    return { overview: st.ai_overview || st.ai_overview_short || '', short: st.ai_overview_short || '', transcript };
}

/**
 * Would Live's page for this item be public? (the same rule as its SSR meta and the Media sitemap) Public is
 * lookups.isPublic: a recording shared with named people only (share.v1 audience 'people', or any audience but
 * 'public') is not, whatever its legacy visibility says, so Search gets a tombstone for it.
 */
function isListable(kind, row) {
    if (!row || row.id == null) return false;
    if (!isPublic(row) || row.is_public === false || Number(row.is_public) === 0) return false;
    if (kind === 'vod' && (row.is_recording || row.clips_only || row.status !== 'ready')) return false;
    if (kind === 'clip' && (row.status || 'ready') !== 'ready') return false;
    if (row.readiness && row.readiness.playable === false) return false;
    return true;
}

/** A view count to two significant figures (under 100 as it is): 7 -> 7, 1,234 -> 1,200, 56,789 -> 57,000. */
function viewStep(n) {
    if (n < 100) return n;
    const p = 10 ** (Math.floor(Math.log10(n)) - 1);
    return Math.round(n / p) * p;
}

const vodIdOf = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

/**
 * Is the recording an AI clip was cut from public now? true | false (private, shared, deleted, none) | null (Media did
 * not answer). Asked of Media itself, not recording-shown's 60 s memory: a send right after the recording changed must
 * see the change. `seen` keeps one answer per recording for one run.
 */
function sourceShown(vodId, media, seen) {
    const id = vodIdOf(vodId);
    if (id == null) return Promise.resolve(false);
    if (!seen.has(id)) {
        seen.set(id, media.getVod(id, { timeoutMs: 10000 }).then(
            (v) => { const r = v && (v.vod || v); return r && vodIdOf(r.id) === id ? isPublic(r) : null; },
            (err) => (err && (err.status === 404 || err.status === 410) ? false : null),
        ));
    }
    return seen.get(id);
}

/**
 * The document for one Media item, `{ deleted: true }` when Search must not hold it, or `{ unknown: true }` when an AI
 * clip's recording could not be checked (nothing may be sent or removed on that).
 */
async function documentFor(kind, row, { media = mediaClient(), sources = new Map() } = {}) {
    if (!isListable(kind, row)) return { deleted: true };
    if (kind === 'clip' && isAiClip(row)) {
        const shown = await sourceShown(row.vod_id, media, sources);
        if (shown === null) return { unknown: true };
        if (!shown) return { deleted: true };
    }
    const d = db.getDb();
    const ownerId = kind === 'clip' ? (row.channel_user_id || row.user_id) : row.user_id;
    const owner = ownerId != null ? await d.prepare('SELECT id, username, display_name, is_banned FROM users WHERE id = ?').get(Number(ownerId)) : null;
    if (owner && owner.is_banned) return { deleted: true };
    const stream = row.stream_id != null ? await d.prepare('SELECT category, is_nsfw FROM streams WHERE id = ?').get(Number(row.stream_id)) : null;
    const ch = owner ? await d.prepare('SELECT chat_language FROM channels WHERE user_id = ?').get(owner.id) : null;
    const name = owner ? (owner.display_name || owner.username) : null;
    const ai = await aiState(kind, row.id);
    const aiClip = kind === 'clip' && isAiClip(row);
    const fallbackTitle = kind === 'vod' ? `${name ? `${name}'s ` : ''}stream VOD` : (aiClip ? 'AI clip' : 'Clip');
    const summary = clean(ai.short || ai.overview || row.description, 4000)
        || `${kind === 'vod' ? 'Recorded live stream' : aiClip ? 'AI clip of a live stream' : 'Clip of a live stream'}${name ? ` by ${name}` : ''} on OpenVibe.Live.`;
    const facets = { duration_seconds: Math.round(Number(row.duration_seconds ?? row.duration) || 0) };
    if (owner) facets.channel = owner.username;
    if (stream && stream.category) facets.category = String(stream.category).slice(0, 200);
    if (kind === 'clip') { facets.ai_clip = aiClip; if (row.vod_id != null) facets.vod_id = String(row.vod_id); }
    // 12-15 (the owner on openvibe.video's "Elsewhere on OpenVibe": "previews don't work … add … user details"): its
    // picture at card size (Media's WebP; Search passes facets.image on as a result's image, openvibe.media only) and
    // who it is by, by name.
    const pic = row.thumbnail_url ? require('../media-client').publicUrl(String(row.thumbnail_url)) : null;
    if (pic && /^https:\/\/openvibe\.media\/[^\s"'<>?]+$/.test(pic)) {
        const sized = `${pic}?w=320&fmt=webp`;
        if (sized.length <= 200) facets.image = sized;
    }
    if (name) facets.author = String(name).slice(0, 200);
    // How many saw it (Contracts 0.465.0's result views), to two figures (1,234 -> 1,200): a view changes the document's
    // hash, and each change is a new revision sent to Search; rounded, a recording is sent again only when its count
    // moves into a new step.
    const seen = Math.round(Number(row.view_count));
    if (Number.isSafeInteger(seen) && seen > 0) facets.views = viewStep(seen);
    const reasons = [...(aiClip ? ['ai_unreviewed'] : []), ...(stream && stream.is_nsfw ? ['sensitive'] : [])];
    const doc = {
        owner: 'live', type: kind, id: String(row.id), deleted: false, visibility: 'public',
        // The canonical page is OpenVibe.Video's (web/video-url.js), as Live's own page says.
        canonical_url: videoUrl(kind, row.id, null, row.watch_id),
        title: clean(row.title || fallbackTitle, 500),
        summary,
        body: [clean(row.description, 4000), clean(ai.overview, 8000), ai.transcript].filter(Boolean).join('\n').slice(0, 40000),
        facets, authorship: aiClip ? 'ai_generated' : 'human', publication_state: 'published', published_at: iso(row.created_at),
        indexability: reasons.length ? { decision: 'noindex', reasons } : { decision: 'index' },
    };
    if (!doc.body) delete doc.body;
    if (ch && /^[a-z]{2,3}$/.test(String(ch.chat_language || ''))) doc.language = ch.chat_language;
    return doc;
}

const hashOf = (doc) => crypto.createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 32);

/**
 * Send one item's document or tombstone when it changed. `row` null: gone. → 'sent' | 'tombstone' | 'unchanged' | 'skipped'
 *
 * A row that would bring back a document Search was told to drop is read from Media again first: a listing page read
 * before a recording was made private or shared with named people (and a slow read) must not undo the tombstone the
 * change already sent, and a read that fails revives nothing. The write is a compare-and-set on the revision, so two
 * sends of one item at once never share a revision; the one that lost looks again.
 */
async function publish(kind, id, row, { now = Date.now(), media = null, confirmed = false, tries = 0, sources = new Map() } = {}) {
    if (!streamEvents.status().enabled || !KINDS.includes(kind)) return 'skipped';
    const mediaId = Number(id);
    if (!Number.isSafeInteger(mediaId) || mediaId < 1) return 'skipped';
    const doc = row ? await documentFor(kind, row, { media: media || mediaClient(), sources }) : { deleted: true };
    if (doc.unknown) { stats.lastError = `${kind} ${mediaId}: its recording could not be checked`; return 'skipped'; }
    const d = db.getDb();
    const prev = await d.prepare('SELECT hash, revision, deleted FROM search_media_pushes WHERE kind = ? AND media_id = ?').get(kind, mediaId);
    if (doc.deleted && (!prev || prev.deleted)) { stats.unchanged++; return 'unchanged'; }   // never sent, or already gone
    const hash = doc.deleted ? 'deleted' : hashOf(doc);
    if (prev && prev.hash === hash) { stats.unchanged++; return 'unchanged'; }
    if (!doc.deleted && prev && prev.deleted && !confirmed) {
        let fresh;
        try {
            fresh = await fetchOne(kind, mediaId, media || mediaClient());
        } catch (err) {
            if (err && (err.status === 404 || err.status === 410)) fresh = null;
            else { stats.lastError = `${kind} ${mediaId}: ${err && err.message}`; return 'skipped'; }
        }
        return await publish(kind, mediaId, fresh && (fresh.vod || fresh.clip || fresh), { now, media, confirmed: true, tries });   // its recording asked again too
    }
    const revision = (prev ? prev.revision : 0) + 1;
    const sid = String(mediaId);
    const won = await d.tx(async () => {
        const claimed = prev
            ? await d.prepare(`UPDATE search_media_pushes SET hash = ?, revision = ?, deleted = ?, pushed_at = ov_now()
                   WHERE kind = ? AND media_id = ? AND revision = ? RETURNING revision`).get(hash, revision, doc.deleted ? 1 : 0, kind, mediaId, prev.revision)
            : await d.prepare(`INSERT INTO search_media_pushes (kind, media_id, hash, revision, deleted, pushed_at) VALUES (?, ?, ?, ?, ?, ov_now())
                   ON CONFLICT(kind, media_id) DO NOTHING RETURNING revision`).get(kind, mediaId, hash, revision, doc.deleted ? 1 : 0);
        if (!claimed) return false;   // another send of this item took the revision first
        await streamEvents.enqueue(doc.deleted
            ? { event_type: 'live.index_document.deleted', actor: { type: 'service', id: 'live' }, subject: { type: kind, id: sid, revision }, visibility: 'internal', priority: 'low', payload: { type: kind, id: sid, revision } }
            : { event_type: 'live.index_document.upserted', actor: { type: 'service', id: 'live' }, subject: { type: kind, id: sid, revision }, visibility: 'internal', priority: 'low',
                payload: { ...doc, revision, updated_at: new Date(now).toISOString() } });
        return true;
    });
    if (!won) return tries < 3 ? await publish(kind, mediaId, row, { now, media, confirmed, tries: tries + 1 }) : 'skipped';
    streamEvents.kick();
    if (doc.deleted) { stats.tombstones++; return 'tombstone'; }
    stats.sent++;
    return 'sent';
}

let mediaImpl = null;
const mediaClient = () => mediaImpl || require('../media-client');
const fetchOne = (kind, id, media) => (kind === 'vod' ? media.getVod(id, { timeoutMs: 10000 }) : media.getClip(id, { timeoutMs: 10000 }));

/**
 * Re-read one item from Media and send what changed. A 404 is a deletion; any other failure changes nothing. A VOD's
 * re-check is also its AI clips': each one Search was ever sent (a document or a tombstone) is sent again as its
 * recording now has it, so a recording made private, shared or deleted takes them out of Search with it, and back.
 */
async function touch(kind, id, { media = mediaClient(), now = Date.now() } = {}) {
    if (!streamEvents.status().enabled || !KINDS.includes(kind)) return 'skipped';
    let row;
    try {
        row = await fetchOne(kind, id, media);
    } catch (err) {
        if (err && err.status === 404) row = null;
        else { stats.lastError = `${kind} ${id}: ${err && err.message}`; return 'skipped'; }
    }
    const result = await publish(kind, id, row && (row.vod || row.clip || row), { now, media });
    if (kind === 'vod') await touchAiClipsOf(id, media, now);
    return result;
}

async function touchAiClipsOf(vodId, media, now) {
    const vid = vodIdOf(vodId);
    if (vid == null) return;
    let rows;
    try {
        const out = await media.listClips({ vod_id: vid, auto_generated: 1, include_private: 1, limit: 500 }, { timeoutMs: 10000 });
        if (!out || !Array.isArray(out.clips)) throw new Error('no clip list');
        rows = out.clips.filter((c) => c && isAiClip(c) && vodIdOf(c.vod_id) === vid && vodIdOf(c.id) != null);
    } catch (err) { stats.lastError = `vod ${vid} clips: ${err && err.message}`; return; }   // the daily refresh catches up
    if (!rows.length) return;
    const held = new Set((await db.getDb().prepare(`SELECT media_id FROM search_media_pushes WHERE kind = 'clip' AND media_id IN (${rows.map(() => '?').join(',')})`)
        .all(...rows.map((c) => Number(c.id)))).map((r) => Number(r.media_id)));
    const sources = new Map();
    for (const c of rows) if (held.has(Number(c.id))) await publish('clip', c.id, c, { now, media, sources });
}

/** Fire-and-forget touch for route and event hooks: never throws, never delays the caller. */
function touchLater(kind, ids) {
    if (!streamEvents.status().enabled || process.env.LIVE_SEARCH_DOCUMENTS === 'off') return;
    const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map((v) => parseInt(v, 10)).filter((v) => v > 0))].slice(0, 500);
    if (!list.length) return;
    setTimeout(async () => {
        for (const id of list) { try { await touch(kind, id); } catch (err) { stats.lastError = err.message; } }
    }, TOUCH_DELAY_MS).unref();
}

async function listPage(kind, offset, media, limit = PAGE) {
    const r = kind === 'vod' ? await media.listVods({ limit, offset }, { timeoutMs: 20000, whole: true }) : await media.listClips({ limit, offset }, { timeoutMs: 20000 });
    return { rows: (r && (kind === 'vod' ? r.vods : r.clips)) || [], hasMore: !!(r && r.hasMore) };
}

/** The newest public items (Media lists newest first). */
async function scan({ media = mediaClient(), now = Date.now(), limit = 50 } = {}) {
    if (!streamEvents.status().enabled) return 0;
    let n = 0;
    const sources = new Map();   // one answer per AI clip's recording for this run
    for (const kind of KINDS) {
        try {
            const { rows } = await listPage(kind, 0, media, limit);
            for (const row of rows) { await publish(kind, row.id, row, { now, media, sources }); n++; }
        } catch (err) { stats.lastError = `${kind} scan: ${err.message}`; }
    }
    return n;
}

/** Every public item, then a check of each one Search holds that the listing no longer shows. */
async function refresh({ media = mediaClient(), now = Date.now(), maxPages = 100 } = {}) {
    if (!streamEvents.status().enabled) return 0;
    let n = 0;
    const sources = new Map();
    for (const kind of KINDS) {
        const seen = new Set();
        let complete = false;
        try {
            for (let page = 0, offset = 0; page < maxPages; page++, offset += PAGE) {
                const { rows, hasMore } = await listPage(kind, offset, media);
                for (const row of rows) { seen.add(Number(row.id)); await publish(kind, row.id, row, { now, media, sources }); n++; }
                if (!hasMore || !rows.length) { complete = true; break; }
            }
        } catch (err) { stats.lastError = `${kind} refresh: ${err.message}`; }
        if (!complete) continue;   // a partial listing never removes anything
        const held = (await db.getDb().prepare('SELECT media_id FROM search_media_pushes WHERE kind = ? AND deleted = 0').all(kind)).map((r) => r.media_id);
        for (const id of held) if (!seen.has(id)) await touch(kind, id, { media, now });
    }
    return n;
}

function init() {
    if (!streamEvents.status().enabled || process.env.LIVE_SEARCH_DOCUMENTS === 'off') return false;
    const jobs = require('../utils/jobs');
    jobs.every('search-media-scan', 5 * 60 * 1000, () => scan(), { initialDelayMs: 3 * 60 * 1000, jitterMs: 15 * 1000 });
    jobs.every('search-media-refresh', DAY_MS, () => refresh(), { initialDelayMs: 6 * 60 * 1000, jitterMs: 60 * 1000 });
    return true;
}

/**
 * Express middleware for /api/vods and /api/clips: after a successful change (not a GET), re-check the
 * items it named (the numeric :id in the path, or `ids` in a bulk body).
 */
function afterChange(kind) {
    return (req, res, next) => {
        if (req.method === 'GET' || req.method === 'HEAD') return next();
        res.on('finish', () => {
            if (res.statusCode < 200 || res.statusCode >= 300) return;
            const m = String(req.path || '').match(/^\/(?:clips\/)?(\d+)(?:\/|$)/);
            const ids = m ? [m[1]] : (req.body && Array.isArray(req.body.ids) ? req.body.ids : []);
            const k = kind === 'vod' && /^\/clips\//.test(String(req.path || '')) ? 'clip' : kind;
            touchLater(k, ids);
        });
        next();
    };
}

function status() { return { ...stats }; }

function _setMedia(m) { mediaImpl = m; }

module.exports = { init, isListable, documentFor, publish, touch, touchLater, scan, refresh, afterChange, status, _setMedia };
