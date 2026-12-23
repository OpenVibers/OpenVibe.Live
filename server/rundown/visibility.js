'use strict';
/**
 * Who sees The Rundown (design 2026-11-06, plan-state-2026-10-22/RUNDOWN-CONTROLS-AND-BROWSE-DESIGN-2026-11-06.md).
 *
 * There is one setting, not four: Everyone, Anyone with the link, Specific people or Only me. Those are the sharing
 * system's own audiences (openvibe-sdk/share, share.v1), so an episode's own setting lives in the share row of kind
 * 'rundown-episode' (server/rundown/sharing.js) and the Share sheet is the only place it is set.
 *
 * The recording decides first. An episode's audience is the stricter of its own setting and its VOD's visibility:
 * Only me, then Specific people, then Anyone with the link, then Everyone. The rule is applied where the pages read it,
 * so a VOD that turns stricter is followed at once (the episode, its segments and the after-show report) and a VOD that
 * becomes public again gives the episode back its own setting, never a wider one.
 *
 * Media's own vocabulary is mapped onto the four audiences. Since Media gained "Specific people" (step 5), a VOD can
 * itself be `people`: Live records that audience and the VOD's member list from Media's API/event (the audience and the
 * subject ids, never a title). When both the episode and the VOD name people, the people on both lists keep access.
 */
const db = require('../db/database');

/** The four audiences, in the sharing system's own words. */
const AUDIENCES = ['public', 'link', 'people', 'private'];
/** How strict each one is: the lower the number, the stricter. The stricter of two wins. */
const STRICTNESS = { private: 0, people: 1, link: 2, public: 3 };
/** Nobody chose anything yet: Everyone. */
const DEFAULT_AUDIENCE = 'public';
/** Media's visibility vocabulary, mapped onto the four audiences. Media's canonical
 *  share audience says 'link' outright (06:29) -- it must not fall through to public. */
const MEDIA_AUDIENCE = { public: 'public', link: 'link', unlisted: 'link', people: 'people', private: 'private' };
/** And back again: what the episode page says when it follows the recording ("Following the VOD: unlisted"). */
const MEDIA_WORD = { public: 'public', link: 'unlisted', people: 'people', private: 'private' };
/** The chip a streamer sees on their own non-public items. */
const LABELS = { public: 'Everyone', link: 'Link', private: 'Only me' };

/** The stricter of two audiences. An unknown one is treated as Everyone (the old default). */
function stricter(a, b) {
    const x = STRICTNESS[a], y = STRICTNESS[b];
    if (x === undefined && y === undefined) return DEFAULT_AUDIENCE;
    if (x === undefined) return b;
    if (y === undefined) return a;
    return x <= y ? a : b;
}

/** Media's visibility as one of the four audiences, or null when unrecognized
 *  (06:29): an unknown value is never widened to Everyone -- callers keep the last
 *  heard audience and claim no freshness proof from it. */
function mediaAudience(visibility) {
    return MEDIA_AUDIENCE[String(visibility || '').trim().toLowerCase()] || null;
}

/** What the recording is called where the pages speak about it. */
function mediaWord(audience) {
    return MEDIA_WORD[audience] || 'public';
}

/** The chip: "Everyone", "Link", "3 people", "Only me". */
function label(audience, memberCount = 0) {
    if (audience === 'people') return memberCount > 1 ? `${memberCount} people` : 'Specific people';
    return LABELS[audience] || LABELS[DEFAULT_AUDIENCE];
}

/**
 * The streamer's default audience, in SQL, for an item whose episode has no share row yet. The desk registers the row
 * with that default when it keeps the first take (server/rundown/desk.js ensureShare), and a registration can fail (no
 * Network subject, the sharing module missing, a database error): until a row exists, the default the streamer chose
 * is what everyone is shown, never Everyone. Everyone only when the streamer chose nothing.
 */
const DEFAULT_SQL = (userId) => `(SELECT odp.default_audience FROM rundown_prefs odp WHERE odp.user_id = ${userId})`;
/** An episode's own setting, in SQL: its share row, else the streamer's default (DEFAULT_SQL), else Everyone. */
const OWN_AUDIENCE_SQL = (streamId, userId) => `COALESCE((SELECT osh.audience FROM shares osh WHERE osh.service = 'live' AND osh.kind = 'rundown-episode'
    AND osh.resource_id = CAST(${streamId} AS text)), ${DEFAULT_SQL(userId)}, '${DEFAULT_AUDIENCE}')`;

/** The episode's own setting: the share row's audience; no row yet, its streamer's default (DEFAULT_SQL). */
async function ownAudience(streamId) {
    try {
        const row = await db.get(`SELECT (SELECT audience FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?) AS audience,
            (SELECT p.default_audience FROM streams s JOIN rundown_prefs p ON p.user_id = s.user_id WHERE s.id = ?) AS fallback`, [String(streamId), Number(streamId)]);
        if (row && row.audience != null) return AUDIENCES.includes(row.audience) ? row.audience : DEFAULT_AUDIENCE;
        return row && AUDIENCES.includes(row.fallback) ? row.fallback : DEFAULT_AUDIENCE;
    } catch { return null; }   // lookup ERROR is not a missing row (06:42): callers fail closed, never public
}

/** What the recording decides, as the last thing Live heard about it. */
async function vodAudience(streamId) {
    try {
        const row = await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = ?', [Number(streamId)]);
        return row && AUDIENCES.includes(row.vod_audience) ? row.vod_audience : DEFAULT_AUDIENCE;
    } catch { return null; }   // lookup error, as above: never widened to Everyone
}

/** The people the recording is shared with (the other side of "the people on both lists"). */
async function vodMembers(streamId) {
    try {
        const row = await db.get('SELECT vod_members FROM rundown_visibility WHERE stream_id = ?', [Number(streamId)]);
        const list = row && row.vod_members ? (typeof row.vod_members === 'string' ? JSON.parse(row.vod_members) : row.vod_members) : [];
        return (Array.isArray(list) ? list : []).map((m) => String(m && m.id ? m.id : m)).filter(Boolean);
    } catch { return []; }
}

/** The people an episode is shared with (the share row's members), as subject ids. */
async function memberSubjects(streamId) {
    try {
        const rows = await db.all(`SELECT subject->>'id' AS id FROM share_members
            WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ? AND (expires_at IS NULL OR expires_at > NOW())`, [String(streamId)]);
        return rows.map((r) => r.id).filter(Boolean);
    } catch { return []; }
}

/** What the episode page says: the effective audience and where it came from. */
async function effective(streamId) {
    const own = await ownAudience(streamId);
    const vod = await vodAudience(streamId);
    // A failed local lookup is NOT Everyone (06:42): unknown own/vod visibility
    // fails closed to private until a read succeeds.
    if (own == null || vod == null) return { audience: 'private', members: [], following_vod: false, vod: vod || 'private', member_count: 0 };
    const audience = stricter(own, vod);
    let members = [];
    if (audience === 'people') {
        const ownList = own === 'people' ? await memberSubjects(streamId) : null;
        const vodList = vod === 'people' ? await vodMembers(streamId) : null;
        // Specific people on the recording alone: its people. On the episode alone: its people. On both:
        // the people on both lists. The effective audience is never wider than either list.
        members = ownList && vodList ? ownList.filter((id) => vodList.includes(id)) : (vodList || ownList || []);
    }
    return { own, vod, audience, members, following_vod: audience !== own, member_count: members.length };
}

/**
 * Record what the recording decides. Called in the same request as a visibility change made through Live's own pages
 * (server/media-proxy/vods.js) and when Media's own event arrives (server/media-proxy/outcomes.js).
 */
async function noteVodVisibility(streamId, mediaVisibility, members = null) {
    const id = Number(streamId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const audience = mediaAudience(mediaVisibility);
    if (!audience) return null;   // unrecognized: keep the last heard audience, write nothing
    const list = audience === 'people'
        ? (Array.isArray(members) ? members : []).map((m) => ({ id: String(m && m.id ? m.id : m) })).filter((m) => m.id)
        : [];
    await db.run(`INSERT INTO rundown_visibility (stream_id, vod_audience, vod_members, updated_at) VALUES (?, ?, ?::jsonb, ov_now())
        ON CONFLICT (stream_id) DO UPDATE SET vod_audience = excluded.vod_audience, vod_members = excluded.vod_members,
            updated_at = excluded.updated_at`, [id, audience, JSON.stringify(list)]);
    // The Rundown pages rendered for anonymous readers follow at once: none keeps a now-private take's words.
    require('./read').forgetRenderedPages();
    return audience;
}

/**
 * Seed what a new recording was created with, only when Live has heard nothing about this stream's recording yet. A
 * stream records in parts (a reconnect rolls to a new one), and each part is created with the channel/slot default: a
 * later part must not overwrite the audience the owner gave the first (a public episode turning private because part 2
 * began private). Changes the owner makes go through noteVodChange, which does overwrite.
 */
async function seedVodVisibility(streamId, mediaVisibility, members = null) {
    const id = Number(streamId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const audience = mediaAudience(mediaVisibility);
    if (!audience) return null;
    const list = audience === 'people'
        ? (Array.isArray(members) ? members : []).map((m) => ({ id: String(m && m.id ? m.id : m) })).filter((m) => m.id)
        : [];
    const row = await db.get(`INSERT INTO rundown_visibility (stream_id, vod_audience, vod_members, updated_at) VALUES (?, ?, ?::jsonb, ov_now())
        ON CONFLICT (stream_id) DO NOTHING RETURNING vod_audience`, [id, audience, JSON.stringify(list)]);
    // No row read as Everyone until now: a recording seeded stricter takes its stream's takes off the kept pages too.
    if (row && row.vod_audience !== 'public') require('./read').forgetRenderedPages();
    return row ? row.vod_audience : null;
}

/**
 * A recording changed its visibility: the write-up of that stream follows at once. Called from Live's own pages
 * (server/media-proxy/vods.js) and from Media's event (server/media-proxy/outcomes.js).
 */
async function noteVodChange(vodId, streamId, mediaVisibility, members = null) {
    let sid = Number(streamId);
    if (!Number.isSafeInteger(sid) || sid <= 0) {
        const row = await db.get('SELECT stream_id FROM rundown_episodes WHERE vod_id = ?', [Number(vodId)]);
        sid = row ? Number(row.stream_id) : null;
    }
    if (!Number.isSafeInteger(sid) || sid <= 0) return null;
    forget(sid);
    return await noteVodVisibility(sid, mediaVisibility, members);
}

/** The recording of a stream, when there is one. */
async function vodIdFor(streamId) {
    const row = await db.get('SELECT vod_id FROM rundown_episodes WHERE stream_id = ? AND vod_id IS NOT NULL', [Number(streamId)])
        || await db.get('SELECT vod_id FROM rundown_segments WHERE stream_id = ? AND vod_id IS NOT NULL LIMIT 1', [Number(streamId)]);
    return row && row.vod_id ? Number(row.vod_id) : null;
}

const RECHECK_MS = 60 * 1000;
const _rechecked = new Map();      // stream id → { at, audience }

/**
 * Ask Media what the recording is now, until its event says the same thing (design: "until the event lands, the episode
 * page re-checks the VOD's visibility through media-client when it is opened, cached 60 s").
 */
async function recheck(streamId, { fresh = false } = {}) {
    const id = Number(streamId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    // A fresh authority read (06:13) skips the 60 s cache entirely and asks Media on
    // the bypass path -- a warmed public answer must not outlive a revocation. The
    // answer still refreshes the cache and the noted visibility below.
    const hit = _rechecked.get(id);
    if (!fresh && hit && Date.now() - hit.at < RECHECK_MS) return { audience: hit.audience, watchId: hit.watchId || null, members: hit.members || [] };
    const vodId = await vodIdFor(id);
    if (!vodId) return null;
    let audience = null, members = null, watchId = null;
    try {
        const vod = await require('../media-client').getVod(vodId, fresh ? { headers: { 'x-ov-fresh-read': '1' } } : undefined);
        // Media's `audience` is the share.v1 answer (people included); `visibility` keeps old servers working.
        if (vod && (vod.audience || vod.visibility)) audience = mediaAudience(vod.audience || vod.visibility);
        if (vod && Array.isArray(vod.members)) members = vod.members;
        else if (vod && Array.isArray(vod.share_members)) members = vod.share_members;
        // The same row carries the id openvibe.video addresses the watch page by; the episode hands it to Report.
        if (vod && /^[A-Za-z0-9_-]{11}$/.test(String(vod.watch_id || ''))) watchId = String(vod.watch_id);
    } catch { /* Media unreachable: the last thing we heard stays */ }
    if (!audience && !watchId) return null;
    _rechecked.set(id, { at: Date.now(), audience, watchId, members: members || [] });
    if (audience) { try { await noteVodVisibility(id, audience, members); } catch (err) { console.warn('[Rundown] noting the recording audience failed:', err.message); } }
    // The validated snapshot (06:36): audience AND membership from this one Media
    // answer, so a fresh access decision never pairs one read's audience with
    // another read's member list.
    return { audience, watchId, members: members || [] };
}

/** Forget the cached re-check (a visibility change Live applied itself). */
function forget(streamId) { _rechecked.delete(Number(streamId)); }

module.exports = {
    AUDIENCES, DEFAULT_AUDIENCE, LABELS, DEFAULT_SQL, OWN_AUDIENCE_SQL,
    stricter, mediaAudience, mediaWord, label,
    ownAudience, vodAudience, vodMembers, memberSubjects, effective,
    noteVodVisibility, seedVodVisibility, noteVodChange, vodIdFor, recheck, forget,
};
