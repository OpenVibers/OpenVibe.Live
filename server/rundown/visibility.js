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

/**
 * agentAudience in SQL, for the gathered pages: true unless the stream is a session of an agent stream that is not
 * public (an agent slot with no agent_streams row counts as private, database.js agentHiddenSql). Everyone's pages ask
 * it beside the episode's and the recording's audiences, as the episode page asks agentAudience.
 */
const AGENT_OPEN_SQL = (streamId) => `NOT EXISTS (SELECT 1 FROM streams aos JOIN managed_streams aom ON aom.id = aos.managed_stream_id
    LEFT JOIN agent_streams aoa ON aoa.managed_stream_id = aom.id
    WHERE aos.id = ${streamId} AND aom.kind = 'agent' AND aoa.visibility IS DISTINCT FROM 'public')`;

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

/**
 * What the agent stream decides (migration 0027), when the stream is a session of one: its page opens a public one to
 * everybody, an unlisted one only with its link's secret and a private one only to its owner and whom the sharing
 * system lets in (agent-streams/service.js mayView). None of that travels with a stream number, so anything but public
 * is Only me here. An agent slot with no agent_streams row reads as private (database.js agentHiddenSql). Any other
 * stream: Everyone, so the episode's and the recording's own audiences decide. A failed read: null (callers fail closed).
 */
async function agentAudience(streamId) {
    try {
        const row = await db.get(`SELECT ms.kind, av.visibility FROM streams s
            LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
            LEFT JOIN agent_streams av ON av.managed_stream_id = ms.id WHERE s.id = ?`, [Number(streamId)]);
        if (!row || row.kind !== 'agent') return DEFAULT_AUDIENCE;
        return row.visibility === 'public' ? 'public' : 'private';
    } catch { return null; }
}

/** What the episode page says: the effective audience and where it came from. `unknownAsNull`: a failed local read
 *  answers null instead of the Only me fallback, so a caller that keeps what it shows can tell "could not read" from a
 *  confirmed Only me (home Discover's reports, recap.everyoneAnswer); without it the answer is unchanged. */
async function effective(streamId, { unknownAsNull = false } = {}) {
    const own = await ownAudience(streamId);
    const vod = await vodAudience(streamId);
    const agent = await agentAudience(streamId);
    // A failed local lookup is NOT Everyone (06:42): unknown own/vod/agent visibility
    // fails closed to private until a read succeeds.
    if (own == null || vod == null || agent == null) {
        if (unknownAsNull) return null;
        return { audience: 'private', members: [], following_vod: false, vod: vod || 'private', member_count: 0 };
    }
    const recorded = stricter(own, vod);
    const audience = stricter(recorded, agent);
    if (audience !== recorded) return { own, vod, agent, audience, members: [], following_vod: false, following_agent: true, member_count: 0 };
    let members = [];
    if (audience === 'people') {
        const ownList = own === 'people' ? await memberSubjects(streamId) : null;
        const vodList = vod === 'people' ? await vodMembers(streamId) : null;
        // Specific people on the recording alone: its people. On the episode alone: its people. On both:
        // the people on both lists. The effective audience is never wider than either list.
        members = ownList && vodList ? ownList.filter((id) => vodList.includes(id)) : (vodList || ownList || []);
    }
    return { own, vod, agent, audience, members, following_vod: audience !== own, member_count: members.length };
}

/**
 * Record what the recording decides. Called in the same request as a visibility change made through Live's own pages
 * (server/media-proxy/vods.js) and when Media's own event arrives (server/media-proxy/outcomes.js).
 */
async function noteVodVisibility(streamId, mediaVisibility, members = null, { recheck: fromRecheck = false } = {}) {
    const id = Number(streamId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const audience = mediaAudience(mediaVisibility);
    if (!audience) return null;   // unrecognized: keep the last heard audience, write nothing
    const list = audience === 'people'
        ? (Array.isArray(members) ? members : []).map((m) => ({ id: String(m && m.id ? m.id : m) })).filter((m) => m.id)
        : [];
    const before = audience === 'public' ? await vodAudience(id) : null;
    // Only a re-check's own complete answer is signed (overtakenSince): every other write overtakes a re-check.
    wrote(id, fromRecheck ? `recheck:${answerSig(audience, list)}` : null);
    await db.run(`INSERT INTO rundown_visibility (stream_id, vod_audience, vod_members, updated_at) VALUES (?, ?, ?::jsonb, ov_now())
        ON CONFLICT (stream_id) DO UPDATE SET vod_audience = excluded.vod_audience, vod_members = excluded.vod_members,
            updated_at = excluded.updated_at`, [id, audience, JSON.stringify(list)]);
    // The Rundown pages rendered for anonymous readers follow at once: none keeps a now-private take's words.
    require('./read').forgetRenderedPages();
    if (before && before !== 'public') openedLater(id);
    return audience;
}

/**
 * The recording became Everyone after its stream was written up (the owner, 12-28: "if they publicize it … the rundown
 * works and stuff … like if they do it after the fact"): what the desk passed over while it was not is taken up, and the
 * episode is announced as a fresh one is (desk.opened). Once the change is committed; never holds up the change itself.
 */
function openedLater(streamId) {
    const go = () => { require('./desk').opened(streamId).catch((e) => console.warn(`[Rundown] stream ${streamId} is public now, but it was not taken up:`, e.message)); };
    let handle = null;
    try { handle = db.getDb(); } catch { handle = null; }
    if (handle && typeof handle.inTransaction === 'function' && handle.inTransaction()) handle.afterCommit(go); else go();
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
    wrote(id);
    const row = await db.get(`INSERT INTO rundown_visibility (stream_id, vod_audience, vod_members, updated_at) VALUES (?, ?, ?::jsonb, ov_now())
        ON CONFLICT (stream_id) DO NOTHING RETURNING vod_audience`, [id, audience, JSON.stringify(list)]);
    // No row read as Everyone until now: a recording seeded stricter takes its stream's takes off the kept pages too.
    if (row && row.vod_audience !== 'public') require('./read').forgetRenderedPages();
    return row ? row.vod_audience : null;
}

/**
 * Each write of what the recording decides, counted per stream: a re-check that began before one never overwrites it.
 * The last few are kept with what they wrote, so a re-check overtaken only by another re-check that noted the very same
 * complete answer (two readers opening the episode at once) still proves it: nothing changed in between. Any other
 * write (an owner's change, Media's event, a seed, a tightening), or one no longer in the log, overtakes it.
 */
const WRITE_LOG = 20;
const _writes = new Map();         // stream id → { n: writes so far, log: [{ n, sig }] }
function wrote(streamId, sig = null) {
    const w = _writes.get(streamId) || { n: 0, log: [] };
    w.n += 1;
    w.log.push({ n: w.n, sig });
    if (w.log.length > WRITE_LOG) w.log.shift();
    _writes.set(streamId, w);
}
function writesOf(streamId) { const w = _writes.get(streamId); return w ? w.n : 0; }
const answerSig = (audience, members) => `${audience}:${(members || []).map((m) => String(m && m.id ? m.id : m)).sort().join(',')}`;
function overtakenSince(streamId, before, audience, members) {
    const w = _writes.get(streamId);
    if (!w || w.n === before) return false;
    const since = w.log.filter((x) => x.n > before);
    if (since.length !== w.n - before) return true;   // some fell out of the log: unknown, so overtaken
    const mine = audience ? answerSig(audience, members) : null;
    return since.some((x) => !mine || x.sig !== `recheck:${mine}`);
}

const STRICTNESS_SQL = (col) => `(CASE ${col} WHEN 'private' THEN 0 WHEN 'people' THEN 1 WHEN 'link' THEN 2 ELSE 3 END)`;

/**
 * Tighten what Live keeps about a recording with what some of its parts say, never widen it: the stricter audience
 * wins, and when both name people, only the people on both lists stay (so a person removed from any part loses
 * access at once, and one added waits until every part has said so, recheck). Used when not every part has answered
 * (a part Media does not answer for may be stricter still), for one part's own change (noteVodChange), and for a
 * re-check that another write overtook. One statement, so a concurrent write is never undone by it.
 */
async function tighten(streamId, mediaVisibility, lists = []) {
    const id = Number(streamId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const audience = mediaAudience(mediaVisibility);
    if (!audience || audience === 'public') return null;   // nothing narrower than Everyone to apply
    let list = [];
    if (audience === 'people') {
        const ids = (lists.length ? lists : [[]]).map((l) => (Array.isArray(l) ? l : []).map((m) => String(m && m.id ? m.id : m)).filter(Boolean));
        list = ids.reduce((acc, l) => acc.filter((x) => l.includes(x))).map((x) => ({ id: x }));
    }
    wrote(id);
    const kept = STRICTNESS_SQL('rv.vod_audience'), heard = STRICTNESS_SQL('excluded.vod_audience');
    const row = await db.get(`INSERT INTO rundown_visibility AS rv (stream_id, vod_audience, vod_members, updated_at) VALUES (?, ?, ?::jsonb, ov_now())
        ON CONFLICT (stream_id) DO UPDATE SET
            vod_audience = CASE WHEN ${kept} <= ${heard} THEN rv.vod_audience ELSE excluded.vod_audience END,
            vod_members = CASE
                WHEN rv.vod_audience = 'people' AND excluded.vod_audience = 'people' THEN (SELECT COALESCE(jsonb_agg(m), '[]'::jsonb)
                    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rv.vod_members) = 'array' THEN rv.vod_members ELSE '[]'::jsonb END) m
                    WHERE COALESCE(m->>'id', m #>> '{}') IN (SELECT e->>'id' FROM jsonb_array_elements(excluded.vod_members) e))
                WHEN ${kept} <= ${heard} THEN rv.vod_members ELSE excluded.vod_members END,
            updated_at = excluded.updated_at
        RETURNING vod_audience`, [id, audience, JSON.stringify(list)]);
    // The Rundown pages rendered for anonymous readers follow at once.
    require('./read').forgetRenderedPages();
    return row ? row.vod_audience : null;
}

/**
 * A recording changed its visibility: the write-up of that stream follows at once. Called from Live's own pages
 * (server/media-proxy/vods.js) and from Media's event (server/media-proxy/outcomes.js).
 *
 * A stream recorded in parts has one audience here for all of them, and its takes come from every part: it is the
 * strictest of the parts (as Media's own access rule closes a recording when any part is not public). So one part's
 * change may tighten it at once, but never widen it on its own word: another part may still be stricter. A widening
 * keeps the stricter audience and asks Media about every part (recheck), once the change is readable.
 */
async function noteVodChange(vodId, streamId, mediaVisibility, members = null) {
    // Whatever the Rundown keeps, the stream's public rows and pictures follow at once too (media-proxy/hidden-streams.js).
    await require('../media-proxy/hidden-streams').forgetRecording(vodId, streamId);
    let sid = Number(streamId);
    if (!Number.isSafeInteger(sid) || sid <= 0) {
        // A later part is no episode's vod_id: its takes name it.
        const row = await db.get('SELECT stream_id FROM rundown_episodes WHERE vod_id = ?', [Number(vodId)])
            || await db.get('SELECT stream_id FROM rundown_segments WHERE vod_id = ? LIMIT 1', [Number(vodId)]);
        sid = row ? Number(row.stream_id) : null;
    }
    if (!Number.isSafeInteger(sid) || sid <= 0) return null;
    forget(sid);
    const audience = mediaAudience(mediaVisibility);
    if (audience) {
        const others = (await vodIdsFor(sid)).filter((id) => id !== Number(vodId));
        const known = others.length ? await vodAudience(sid) : null;
        // Wider than what is kept, or a second people list (only the people on both may keep access): the other
        // parts decide too.
        if (known && known !== 'public' && (STRICTNESS[audience] > STRICTNESS[known] || (audience === 'people' && known === 'people'))) {
            // What this part's word takes away applies now (a person removed from it loses access even when Media
            // cannot be asked about the others); only what it would add waits for every part.
            await tighten(sid, audience, [members]);
            const reconcile = () => recheck(sid, { fresh: true }).catch(() => null);
            let handle = null;
            try { handle = db.getDb(); } catch { handle = null; }
            if (handle && typeof handle.inTransaction === 'function' && handle.inTransaction()) { handle.afterCommit(() => { reconcile(); }); return known; }
            const heard = await reconcile();
            return heard && heard.audience ? heard.audience : known;
        }
    }
    return await noteVodVisibility(sid, mediaVisibility, members);
}

/** The recording of a stream, when there is one. */
async function vodIdFor(streamId) {
    const row = await db.get('SELECT vod_id FROM rundown_episodes WHERE stream_id = ? AND vod_id IS NOT NULL', [Number(streamId)])
        || await db.get('SELECT vod_id FROM rundown_segments WHERE stream_id = ? AND vod_id IS NOT NULL LIMIT 1', [Number(streamId)]);
    return row && row.vod_id ? Number(row.vod_id) : null;
}

/** Every part a stream's write-up was made from: the episode's recording first, then each part a take names. */
const MAX_PARTS = 50;
async function vodIdsFor(streamId) {
    const first = await vodIdFor(streamId);
    const rows = await db.all('SELECT DISTINCT vod_id FROM rundown_segments WHERE stream_id = ? AND vod_id IS NOT NULL ORDER BY vod_id LIMIT ?', [Number(streamId), MAX_PARTS + 1]);
    const ids = rows.map((r) => Number(r.vod_id)).filter((id) => id !== first);
    return first ? [first, ...ids] : ids;
}

/** A stream with no write-up still has its own recorded parts. Keep one extra to detect an incomplete read. */
async function sourceVodIdsFor(streamId) {
    const rows = await db.all("SELECT DISTINCT vod_id FROM stream_history WHERE stream_id = ? AND kind = 'part' AND vod_id IS NOT NULL ORDER BY vod_id LIMIT ?", [Number(streamId), MAX_PARTS + 1]);
    return rows.map((r) => Number(r.vod_id));
}

const RECHECK_MS = 60 * 1000;
const _rechecked = new Map();      // stream id → { at, audience }

/**
 * Ask Media what the recording is now, until its event says the same thing (design: "until the event lands, the episode
 * page re-checks the VOD's visibility through media-client when it is opened, cached 60 s").
 */
async function recheck(streamId, { fresh = false, sourceParts = null } = {}) {
    const id = Number(streamId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    // A fresh authority read (06:13) skips the 60 s cache entirely and asks Media on
    // the bypass path -- a warmed public answer must not outlive a revocation. The
    // answer still refreshes the cache and the noted visibility below.
    const hit = _rechecked.get(id);
    if (!fresh && hit && Date.now() - hit.at < RECHECK_MS) return { audience: hit.audience, watchId: hit.watchId || null, members: hit.members || [], floor: hit.floor || null };
    // Every part, not only the first: the takes (and so the episode's words) come from all of them, and one part
    // the owner made private must not be read as the stream's audience being Everyone. The strictest part decides;
    // a part Media does not answer for leaves the audience unknown, unless another is already Only me.
    const parts = sourceParts === null ? await vodIdsFor(id) : sourceParts;
    if (!parts.length) return null;
    const before = writesOf(id);
    const media = require('../media-client');
    // More parts than Media is asked about at once: the first MAX_PARTS are still asked (the episode's own recording
    // first), and the rest count as unanswered, so the audience stays unknown but what was heard still narrows it.
    const asked = parts.length > MAX_PARTS ? parts.slice(0, MAX_PARTS) : parts;
    const answers = await Promise.all(asked.map(async (vodId) => {
        try {
            const vod = await media.getVod(vodId, fresh ? { headers: { 'x-ov-fresh-read': '1' } } : undefined);
            // For a new empty-episode answer the recording itself must be the stream's current source.
            if (sourceParts !== null && (!vod || Number(vod.id) !== Number(vodId) || Number(vod.stream_id) !== id)) {
                return { audience: null, members: null, watchId: null };
            }
            // Media's `audience` is the share.v1 answer (people included); `visibility` keeps old servers working.
            const said = vod && (vod.audience || vod.visibility) ? mediaAudience(vod.audience || vod.visibility) : null;
            const list = vod && Array.isArray(vod.members) ? vod.members : (vod && Array.isArray(vod.share_members) ? vod.share_members : null);
            // The same row carries the id openvibe.video addresses the watch page by; the episode hands it to Report.
            const watch = vod && /^[A-Za-z0-9_-]{11}$/.test(String(vod.watch_id || '')) ? String(vod.watch_id) : null;
            return { audience: said, members: list, watchId: watch };
        } catch { return { audience: null, members: null, watchId: null }; }   // Media unreachable: the last thing we heard stays
    }));
    if (parts.length > MAX_PARTS) answers.push({ audience: null, members: null, watchId: null });
    let audience = null, members = null;
    const said = answers.filter((a) => a.audience);
    const strictest = said.length ? said.reduce((acc, a) => stricter(acc, a.audience), DEFAULT_AUDIENCE) : null;
    const lists = said.filter((a) => a.audience === 'people').map((a) => (a.members || []).map((m) => String(m && m.id ? m.id : m)).filter(Boolean));
    if (strictest && (said.length === answers.length || strictest === 'private')) audience = strictest;
    if (audience === 'people') {
        // Specific people on more than one part: only the people on every list.
        const ids = lists.reduce((acc, l) => acc.filter((x) => l.includes(x)));
        members = ids.map((x) => ({ id: x }));
    }
    // Another write landed while Media was asked (an owner's change, Media's event): this answer may be older than
    // it, so it only tightens what is kept and proves nothing to the caller.
    const overtaken = overtakenSince(id, before, audience, members);
    if (audience && overtaken) audience = null;
    const watchId = answers[0].watchId;
    // What the parts that answered said, for this request itself (read.js narrow): the stricter of it and what is
    // kept decides who reads the episode now, so a part that says Specific people or Only me is honoured even when
    // the write below fails, the audience is unknown (a part unanswered, too many parts) or another write overtook.
    let floor = null;
    if (strictest && strictest !== 'public') {
        floor = { audience: strictest, members: strictest === 'people'
            ? lists.reduce((acc, l) => acc.filter((x) => l.includes(x))).map((x) => ({ id: x })) : [] };
    }
    try {
        // A part Media did not answer for leaves the audience unknown, but the parts that did answer still count:
        // they may only make what is kept stricter (a stored Everyone never outlives a part that says Specific people).
        if (audience) await noteVodVisibility(id, audience, members, { recheck: true });
        else if (strictest) await tighten(id, strictest, lists);
    } catch (err) { console.warn('[Rundown] noting the recording audience failed:', err.message); }
    if (!audience && !watchId && !floor) return null;
    _rechecked.set(id, { at: Date.now(), audience, watchId, members: members || [], floor });
    // The validated snapshot (06:36): audience AND membership from this one Media
    // answer, so a fresh access decision never pairs one read's audience with
    // another read's member list.
    return { audience, watchId, members: members || [], floor };
}

/**
 * An access decision narrowed by what a re-check heard (its floor): the stricter audience wins, and when both name
 * people only the people on both lists stay. Never wider than either side.
 */
function narrow(eff, floor) {
    if (!eff || !floor || !floor.audience) return eff;
    const audience = stricter(eff.audience, floor.audience);
    if (audience === eff.audience && audience !== 'people') return eff;
    const ids = (l) => (l || []).map((m) => String(m && m.id ? m.id : m)).filter(Boolean);
    let members = [];
    if (audience === 'people') {
        const mine = eff.audience === 'people' ? ids(eff.members) : null;
        const heard = floor.audience === 'people' ? ids(floor.members) : null;
        members = mine && heard ? mine.filter((x) => heard.includes(x)) : (heard || mine || []);
    }
    return { ...eff, audience, members, member_count: members.length,
        following_vod: eff.following_vod || audience !== eff.audience, vod: stricter(eff.vod || DEFAULT_AUDIENCE, floor.audience) };
}

/** Forget the cached re-check (a visibility change Live applied itself). */
function forget(streamId) { _rechecked.delete(Number(streamId)); }

module.exports = {
    AUDIENCES, DEFAULT_AUDIENCE, LABELS, DEFAULT_SQL, OWN_AUDIENCE_SQL, AGENT_OPEN_SQL,
    stricter, mediaAudience, mediaWord, label,
    ownAudience, vodAudience, agentAudience, vodMembers, memberSubjects, effective,
    noteVodVisibility, seedVodVisibility, tighten, noteVodChange, vodIdFor, vodIdsFor, sourceVodIdsFor, recheck, narrow, forget,
};
