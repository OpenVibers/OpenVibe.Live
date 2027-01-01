'use strict';
/**
 * What The Rundown's pages read (server/rundown/routes.js, docs/rundown.md). Rows come out through allow-listed shapes:
 * a person is { id, username, display_name, avatar_url, profile_color }, never a users row.
 *
 *   home({ viewer })                on air now, the lead take, stream by stream, trending topics, who's been talking
 *   streamsFeed({ before, viewer }) stream by stream: each recent stream with its episode and its best takes, newest first
 *   topics({ sort, kind })          every topic
 *   topic(slug)                     one topic and every take on it
 *   episode(streamId)               one stream written up, with its segments
 *   streamer(username)              their episodes, topics, lines and crossovers
 *   react(type, id, voter, r)       one reaction per reader per item (a reader is their account, else a salted address hash)
 *
 * Who sees what (design 2026-11-06): the gathered pages show Everyone only — the front page, the topics, the topic
 * pages, trending, who's been talking, the streamer list and the counts. The streamer sees all their own items
 * everywhere, each non-public one marked with a small audience chip. The recording decides first: an item is Everyone
 * only when its episode is Everyone and its VOD is not stricter than that.
 */
const db = require('../db/database');
const config = require('../config');
const visibility = require('./visibility');
const sharing = require('./sharing');

const REACTIONS = ['fire', 'lol', 'dead', 'cap', 'facts'];
const FEED_MIN_SCORE = 4;       // the front page: a take scored 4 or 5, a crossover or an episode
const STREAM_TAKES = 3;         // stream by stream: a stream's best takes on the front page (the episode page has them all)
const STREAMS_PAGE = 8;
const parseJson = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 19).replace('T', ' ');

/** Live's public base, never localhost in a URL a browser would get. */
function siteBase() {
    let b = config.baseUrl || 'https://openvibe.live';
    if (/localhost|127\.0\.0\.1/.test(b)) b = 'https://openvibe.live';
    return b.replace(/\/+$/, '');
}
function absolute(url) {
    if (!url) return null;
    if (/^https?:\/\//i.test(url)) return url;
    return `${siteBase()}${String(url).startsWith('/') ? '' : '/'}${url}`;
}
const isNsfw = (row) => !!(Number(row && row.is_nsfw) || Number(row && row.channel_force_nsfw));

/**
 * The reader: their account (when signed in) and their voter key. The voter key is what reactions are counted by; the
 * account is what the audience rule is counted by.
 */
function who(viewer) {
    if (!viewer) return { key: null, userId: null, subject: null };
    if (typeof viewer === 'string') return { key: viewer, userId: null, subject: null };
    return { key: viewer.key || null, userId: viewer.userId == null ? null : Number(viewer.userId), subject: viewer.subject || null };
}

/**
 * An item still kept on the Rundown by its owner and by staff, whatever its own status says: its streamer is not
 * keeping themself out (an opt-out that raced the item's insert leaves it 'live'), and staff have not hidden the
 * episode of its stream (that episode's takes go with it; ones from before that rule, or inserted while the hide
 * landed, are still 'live').
 */
const KEPT = (a) => `NOT EXISTS (SELECT 1 FROM arena_opt_outs ko WHERE ko.user_id = ${a}.user_id)
    AND NOT EXISTS (SELECT 1 FROM rundown_episodes ke WHERE ke.stream_id = ${a}.stream_id AND ke.status = 'hidden')`;

/**
 * Who may see an item on a gathered page: the reader's own items, or items that are Everyone. "Everyone" means the
 * episode's own setting is Everyone, the recording is not stricter than that (the recording decides first), and the
 * stream is no agent stream kept off Everyone (visibility.AGENT_OPEN_SQL, as the episode page asks agentAudience). An
 * episode with no share row yet (its registration failed) has its streamer's default audience
 * (visibility.DEFAULT_SQL), never Everyone by default. Either way only an item still KEPT: nobody, its streamer
 * included, sees what an opt-out or a staff hide took down.
 */
const VISIBLE = (alias) => `(${KEPT(alias)} AND (${alias}.user_id = @viewer OR (COALESCE(sh.audience, ${visibility.DEFAULT_SQL(`${alias}.user_id`)}, 'public') = 'public' AND COALESCE(v.vod_audience, 'public') = 'public'
    AND ${visibility.AGENT_OPEN_SQL(`${alias}.stream_id`)})))`;
const AUDIENCE_JOINS = (alias) => `LEFT JOIN shares sh ON sh.service = 'live' AND sh.kind = 'rundown-episode' AND sh.resource_id = CAST(${alias}.stream_id AS text)
    LEFT JOIN rundown_visibility v ON v.stream_id = ${alias}.stream_id`;

/**
 * A take everyone may see, the only kind a topic page is written from: live (not hidden by staff, not 'out'), still
 * KEPT (its streamer not keeping themself out, its episode not hidden by staff), and its episode and recording both
 * Everyone (VISIBLE above, for an anonymous reader; no share row yet, the streamer's default decides). The desk asks
 * it before it sends, applies or falls back (server/rundown/desk.js); the pages ask it through PAGE_SHOWN.
 */
const TAKE_SHOWN = (a) => `${TAKE_OWN_SHOWN(a)}
    AND NOT EXISTS (SELECT 1 FROM rundown_visibility rv WHERE rv.stream_id = ${a}.stream_id AND rv.vod_audience <> 'public')`;
/**
 * TAKE_SHOWN without the recording's last heard audience: only for a caller that asks Media afresh and accepts nothing
 * but its positive Everyone (server/rundown/chat-picture.js), so a recording made public again is not kept out by the
 * older stricter answer that is still stored.
 */
function TAKE_OWN_SHOWN(a) {
    return `${a}.status = 'live'
    AND ${KEPT(a)}
    AND ${visibility.OWN_AUDIENCE_SQL(`${a}.stream_id`, `${a}.user_id`)} = 'public'
    AND ${visibility.AGENT_OPEN_SQL(`${a}.stream_id`)}`;
}

/**
 * A topic's page (headline, summary) is shown while every take it was written from (rundown_topic_summary_takes,
 * included) is still one everyone may see. An episode or recording made non-public after the page was written (the
 * Share sheet, Media's event: neither goes through the desk), or a page an earlier release wrote from such a take, is
 * not shown to anyone; the topic and its public takes stay. A page with no record of its takes (written before 12-17)
 * is shown only while every take on the topic is.
 */
const PAGE_SHOWN = (t) => `(CASE WHEN EXISTS (SELECT 1 FROM rundown_topic_summary_takes pc WHERE pc.topic_id = ${t}.id AND pc.included)
    THEN NOT EXISTS (SELECT 1 FROM rundown_topic_summary_takes pc JOIN rundown_segments ps ON ps.id = pc.take_id WHERE pc.topic_id = ${t}.id AND pc.included AND NOT (${TAKE_SHOWN('ps')}))
    ELSE NOT EXISTS (SELECT 1 FROM rundown_segments ps WHERE ps.topic_id = ${t}.id AND NOT (${TAKE_SHOWN('ps')})) END)`;
/** The page's columns, empty when PAGE_SHOWN says no. */
const PAGE_COLS = (t) => `CASE WHEN ${PAGE_SHOWN(t)} THEN ${t}.headline END AS headline, CASE WHEN ${PAGE_SHOWN(t)} THEN ${t}.summary END AS summary`;

/**
 * stream id → card picture. A live stream shows its live frame; an ended one asks Media for its public VOD's
 * thumbnail (one batched, five-minute-cached lookup per call, media-proxy/lookups.js). NSFW channels and streams
 * never get a picture, and a Media failure leaves the ended ones null instead of failing the page.
 */
async function thumbnailsFor(rows) {
    const out = new Map();
    const vodIds = [];
    for (const r of rows || []) {
        if (!r) continue;
        const id = Number(r.id ?? r.stream_id);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        if (isNsfw(r)) { out.set(id, null); continue; }
        if (Number(r.is_live)) { out.set(id, absolute(r.thumbnail_url)); continue; }
        vodIds.push(id);
    }
    if (!vodIds.length) return out;
    try {
        const vods = await require('../media-proxy/lookups').publicVodsForStreams(vodIds);
        const media = require('../media-client');
        for (const id of vodIds) out.set(id, media.publicUrl(vods.get(id) && vods.get(id).thumbnail_url));
    } catch {
        for (const id of vodIds) out.set(id, null);
    }
    return out;
}

function person(u) {
    return u ? { id: Number(u.id), subject_id: u.subject_id || null, username: u.username, display_name: u.display_name || u.username, avatar_url: u.avatar_url || null, profile_color: u.profile_color || null } : null;
}
async function people(ids) {
    const list = [...new Set(ids.map(Number).filter(Boolean))];
    if (!list.length) return new Map();
    const rows = await db.all(`SELECT u.id, u.username, u.display_name, u.avatar_url, u.profile_color,
        (SELECT min(l.subject_id) FROM linked_accounts l WHERE l.service = 'network' AND l.user_id = u.id HAVING count(*) = 1) AS subject_id
        FROM users u WHERE u.id = ANY(?)`, [list]);
    return new Map(rows.map((r) => [Number(r.id), person(r)]));
}
async function topicsById(ids) {
    const list = [...new Set(ids.map(Number).filter(Boolean))];
    if (!list.length) return new Map();
    const rows = await db.all("SELECT id, slug, title, kind FROM rundown_topics WHERE id = ANY(?) AND status = 'live'", [list]);
    return new Map(rows.map((r) => [Number(r.id), { slug: r.slug, title: r.title, kind: r.kind }]));
}
async function reactionsFor(type, ids, voter) {
    const list = [...new Set(ids.map(Number).filter(Boolean))];
    const counts = new Map(), mine = new Map();
    if (!list.length) return { counts, mine };
    for (const r of await db.all('SELECT item_id, reaction, COUNT(*) AS n FROM rundown_reactions WHERE item_type = ? AND item_id = ANY(?) GROUP BY item_id, reaction', [type, list])) {
        const c = counts.get(Number(r.item_id)) || {};
        c[r.reaction] = Number(r.n);
        counts.set(Number(r.item_id), c);
    }
    if (voter) for (const r of await db.all('SELECT item_id, reaction FROM rundown_reactions WHERE item_type = ? AND item_id = ANY(?) AND voter = ?', [type, list, voter])) mine.set(Number(r.item_id), r.reaction);
    return { counts, mine };
}

/**
 * The audience of every stream on this page, in one batch: the episode's own setting and what the recording decides.
 * The chip a streamer sees on their own items comes from here.
 */
async function audiencesFor(streamIds) {
    const ids = [...new Set((streamIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    const out = new Map();
    if (!ids.length) return out;
    let own = [], vod = [], defaults = [];
    try {
        own = await db.all("SELECT resource_id, audience FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ANY(?)",
            [ids.map((n) => String(n))]);
    } catch { own = []; }
    // No share row yet: the streamer's default (visibility.DEFAULT_SQL), as the pages decide it.
    try {
        defaults = await db.all('SELECT s.id, p.default_audience FROM streams s JOIN rundown_prefs p ON p.user_id = s.user_id WHERE s.id = ANY(?)', [ids]);
    } catch { defaults = []; }
    try {
        vod = await db.all('SELECT stream_id, vod_audience FROM rundown_visibility WHERE stream_id = ANY(?)', [ids]);
    } catch { vod = []; }
    const ownBy = new Map(own.map((r) => [Number(r.resource_id), r.audience]));
    const vodBy = new Map(vod.map((r) => [Number(r.stream_id), r.vod_audience]));
    const defaultBy = new Map(defaults.map((r) => [Number(r.id), r.default_audience]));
    for (const id of ids) {
        const o = ownBy.get(id) || defaultBy.get(id) || visibility.DEFAULT_AUDIENCE;
        const w = vodBy.get(id) || visibility.DEFAULT_AUDIENCE;
        const audience = visibility.stricter(o, w);
        out.set(id, {
            own: o, vod: w, audience,
            chip: audience === visibility.DEFAULT_AUDIENCE ? null : visibility.label(audience),
            following_vod: audience !== o,
            following_vod_label: audience !== o ? visibility.mediaWord(w) : null,
        });
    }
    return out;
}

/**
 * The streams whose takes and episode are counted as seen and say their views (the owner, 12-25: "add the views feature
 * to everything else"): only what everyone may see. The episode's own setting and its recording are Everyone (TAKE_SHOWN's
 * rule), it is no agent stream kept to its owner, and neither the stream nor its channel is adults-only. One query, asked
 * when the page is read; a failed one counts nothing, never "public".
 */
async function countedFor(streamIds) {
    const ids = [...new Set((streamIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!ids.length) return new Set();
    try {
        const rows = await db.all(`SELECT s.id FROM streams s
            LEFT JOIN channels c ON c.user_id = s.user_id
            LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
            LEFT JOIN agent_streams av ON av.managed_stream_id = ms.id
            WHERE s.id = ANY(?) AND COALESCE(s.is_nsfw, 0) = 0 AND COALESCE(c.force_nsfw, 0) = 0
              AND (ms.kind IS DISTINCT FROM 'agent' OR av.visibility = 'public')
              AND ${visibility.OWN_AUDIENCE_SQL('s.id', 's.user_id')} = 'public'
              AND NOT EXISTS (SELECT 1 FROM rundown_visibility rv WHERE rv.stream_id = s.id AND rv.vod_audience <> 'public')`, [ids]);
        return new Set(rows.map((r) => Number(r.id)));
    } catch { return new Set(); }
}

/**
 * The refs counted takes and episodes are seen and counted under in OpenVibe.Media's view store: live:take:<key> or
 * live:episode:<key>. The key is random (144 bits), made the first time the item is counted and kept in
 * rundown_view_refs, so it is not the item's number: Media answers any ref it is asked for without asking Live (its
 * views API reads counts by ref alone), so the ref must not be something a reader can make up from a stream or take id.
 * Kept, not derived from a secret, so rotating Live's secrets leaves every ref, and the total Media keeps under it, as it
 * was. The read hands a ref out only while the item is counted (Everyone); nothing on Live counts under it once the item
 * is narrowed, so nothing seen while it is private is ever added. A failed read or write hands out none (nothing is
 * counted, never a guessable ref). → Map(item id → ref)
 */
const VIEW_KINDS = new Set(['take', 'episode']);
const VIEW_KEY_RE = /^[A-Za-z0-9_-]{24}$/;
async function viewRefsFor(kind, itemIds) {
    const ids = [...new Set((itemIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    const out = new Map();
    if (!VIEW_KINDS.has(kind) || !ids.length) return out;
    const take = (rows) => { for (const r of rows) if (VIEW_KEY_RE.test(String(r.ref_key))) out.set(Number(r.item_id), `live:${kind}:${r.ref_key}`); };
    const crypto = require('crypto');
    try {
        const ask = (list) => db.all('SELECT item_id, ref_key FROM rundown_view_refs WHERE kind = ? AND item_id = ANY(?)', [kind, list]);
        take(await ask(ids));
        const missing = ids.filter((id) => !out.has(id));
        if (missing.length) {
            // Two reads at once make one key: the first insert stands, the other is dropped and both read the one kept.
            for (let i = 0; i < missing.length; i += 200) {
                const part = missing.slice(i, i + 200);
                await db.run(`INSERT INTO rundown_view_refs (kind, item_id, ref_key) VALUES ${part.map(() => '(?, ?, ?)').join(', ')} ON CONFLICT DO NOTHING`,
                    part.flatMap((id) => [kind, id, crypto.randomBytes(18).toString('base64url')]));
            }
            take(await ask(missing));
        }
        return out;
    } catch { return new Map(); }
}
/**
 * Which of these refs are still counted now (POST /api/rundown/views/check). A page asks this just before it lets a
 * card be counted, and again while an item stays counted on it (public/js/rundown.js _rdViewsOn). A page drawn while an
 * episode was public must not go on counting under its refs once it is not, and Media counts any ref sent to it
 * without asking Live. The same rule as the read: the item is still live and KEPT, and its stream is counted
 * (countedFor). Only refs Live keeps answer. Anything that fails answers none: the page then counts nothing.
 * → Set of refs
 */
const VIEW_REF_RE = /^live:(take|episode):([A-Za-z0-9_-]{24})$/;
async function stillCounted(refs) {
    const asked = new Map();   // ref key → { kind, ref }
    for (const raw of (Array.isArray(refs) ? refs : []).slice(0, 100)) {
        const m = VIEW_REF_RE.exec(String(raw || ''));
        if (m) asked.set(m[2], { kind: m[1], ref: m[0] });
    }
    const out = new Set();
    if (!asked.size) return out;
    try {
        const rows = (await db.all('SELECT kind, item_id, ref_key FROM rundown_view_refs WHERE ref_key = ANY(?)', [[...asked.keys()]]))
            .filter((r) => asked.has(String(r.ref_key)) && asked.get(String(r.ref_key)).kind === r.kind);
        const ids = (kind) => rows.filter((r) => r.kind === kind).map((r) => Number(r.item_id));
        const takeIds = ids('take'), episodeIds = ids('episode');
        const takes = takeIds.length ? await db.all(`SELECT s.id, s.stream_id FROM rundown_segments s
            WHERE s.id = ANY(?) AND s.status = 'live' AND ${KEPT('s')}`, [takeIds]) : [];
        const episodes = episodeIds.length ? await db.all(`SELECT r.stream_id FROM rundown_episodes r
            WHERE r.stream_id = ANY(?) AND r.status = 'live' AND ${KEPT('r')}`, [episodeIds]) : [];
        const streamOf = new Map([...takes.map((t) => [`take:${Number(t.id)}`, Number(t.stream_id)]), ...episodes.map((e) => [`episode:${Number(e.stream_id)}`, Number(e.stream_id)])]);
        const counted = await countedFor([...streamOf.values()]);
        for (const r of rows) {
            const stream = streamOf.get(`${r.kind}:${Number(r.item_id)}`);
            if (stream && counted.has(stream)) out.add(asked.get(String(r.ref_key)).ref);
        }
        return out;
    } catch { return new Set(); }
}
/** One item's ref (made if it has none yet), or null. */
async function viewRef(kind, id) { return (await viewRefsFor(kind, [id])).get(Number(id)) || null; }
/** The fields a read item carries for its views: counted, and the ref only when it is. */
function viewFields(ref) { return { counted: !!ref, view_ref: ref || null }; }

/** Segments as the pages show them, with their people, topics and reactions resolved in three queries. */
async function segmentsOut(rows, voter) {
    if (!rows.length) return [];
    const ppl = await people(rows.flatMap((r) => [r.user_id, ...(r.mentions || [])]));
    const tps = await topicsById(rows.map((r) => r.topic_id));
    const rx = await reactionsFor('segment', rows.map((r) => r.id), voter);
    const aud = await audiencesFor(rows.map((r) => r.stream_id));
    const counted = await countedFor(rows.map((r) => r.stream_id));
    const refs = await viewRefsFor('take', rows.filter((r) => counted.has(Number(r.stream_id))).map((r) => r.id));
    // Segment and quote times are stream time; `sec` links into vod_id, which for a stream recorded in parts (its
    // broadcaster reconnected) starts later than the stream (streaming/stream-history.js).
    const history = require('../streaming/stream-history');
    const offsets = await history.vodOffsets(rows.map((r) => r.vod_id));
    const inVod = (r, sec) => Math.max(0, Math.floor(history.vodTime(sec, r.vod_id ? offsets.get(Number(r.vod_id)) : 0)));
    return rows.map((r) => {
        const a = aud.get(Number(r.stream_id)) || {};
        return {
            type: 'segment', id: Number(r.id), title: r.title, what: r.what, take: r.take || null, quip: r.quip || null, score: Number(r.score),
            quotes: parseJson(r.quotes_json, []).map((q) => ({ text: q.text, en: q.en || null, sec: inVod(r, q.sec) })),
            topic: tps.get(Number(r.topic_id)) || null, user: ppl.get(Number(r.user_id)) || null,
            mentions: (r.mentions || []).map((id) => ppl.get(Number(id))).filter(Boolean),
            stream_id: Number(r.stream_id), vod_id: r.vod_id ? Number(r.vod_id) : null, sec: inVod(r, r.start_sec),
            said_at: r.said_at, reactions: rx.counts.get(Number(r.id)) || {}, my_reaction: rx.mine.get(Number(r.id)) || null,
            audience: a.audience || 'public', audience_chip: a.chip || null, ...viewFields(refs.get(Number(r.id))),
        };
    });
}
async function episodesOut(rows, voter) {
    if (!rows.length) return [];
    const ppl = await people(rows.map((r) => r.user_id));
    const rx = await reactionsFor('episode', rows.map((r) => r.stream_id), voter);
    const ids = rows.map((r) => Number(r.stream_id));
    const aud = await audiencesFor(ids);
    const counted = await countedFor(ids);
    const refs = await viewRefsFor('episode', ids.filter((id) => counted.has(id)));
    const topicRows = ids.length ? await db.all(`SELECT DISTINCT ON (s.stream_id, t.id) s.stream_id, t.slug, t.title FROM rundown_segments s JOIN rundown_topics t ON t.id = s.topic_id
        WHERE s.stream_id = ANY(?) AND s.status = 'live' AND t.status = 'live' ORDER BY s.stream_id, t.id`, [ids]) : [];
    const byStream = new Map();
    for (const t of topicRows) { const l = byStream.get(Number(t.stream_id)) || []; if (l.length < 6) l.push({ slug: t.slug, title: t.title }); byStream.set(Number(t.stream_id), l); }
    return rows.map((r) => {
        const a = aud.get(Number(r.stream_id)) || {};
        return {
            type: 'episode', stream_id: Number(r.stream_id), title: r.title, logline: r.logline || null, recap: r.recap || null,
            chapters: parseJson(r.chapters_json, []).map((c) => ({ sec: Math.max(0, Math.floor(Number(c.sec) || 0)), title: c.title, segment_id: c.segment_id ? Number(c.segment_id) : null })),
            user: ppl.get(Number(r.user_id)) || null, vod_id: r.vod_id ? Number(r.vod_id) : null, minutes: r.minutes == null ? null : Number(r.minutes),
            picture_url: r.picture_url || null,
            aired_at: r.aired_at, topics: byStream.get(Number(r.stream_id)) || [],
            reactions: rx.counts.get(Number(r.stream_id)) || {}, my_reaction: rx.mine.get(Number(r.stream_id)) || null,
            audience: a.audience || 'public', audience_chip: a.chip || null,
            following_vod: !!a.following_vod, following_vod_label: a.following_vod_label || null, ...viewFields(refs.get(Number(r.stream_id))),
        };
    });
}

// The columns are qualified: the audience joins bring a second table with the same names.
const SEGMENT_COLS = 's.id, s.stream_id, s.user_id, s.topic_id, s.start_sec, s.title, s.what, s.take, s.quip, s.score, s.quotes_json, s.mentions, s.vod_id, s.said_at';
// The episode's own finished picture. A remake (or a retry after it) puts the row back to pending but keeps the last
// stored picture, which stays shown until the new one replaces it; words that cannot be pictured show none. It is cut
// from the stream's frames, so an NSFW stream or channel gets none, as with its thumbnail (thumbnailsFor).
const EPISODE_COLS = 'r.stream_id, r.user_id, r.title, r.logline, r.recap, r.chapters_json, r.vod_id, r.minutes, r.aired_at, (SELECT p.media_url FROM rundown_pictures p WHERE p.stream_id = r.stream_id AND p.media_url IS NOT NULL AND p.status <> \'refused\''
    + ' AND NOT EXISTS (SELECT 1 FROM streams st LEFT JOIN channels ch ON ch.user_id = st.user_id WHERE st.id = r.stream_id AND (COALESCE(st.is_nsfw, 0) <> 0 OR COALESCE(ch.force_nsfw, 0) <> 0))) AS picture_url';

/**
 * stream id → what it is talking about now, for a card everybody reads (the Rundown's on-air row, the home card's "Now:"):
 * the title of its latest take everyone may see (TAKE_SHOWN) and the topic of its latest such take whose topic is live.
 * An Only me episode, one staff hid, a hidden take or a hidden topic gives nothing here; a stream with none is left out.
 */
async function talkingNow(streamIds) {
    const ids = [...new Set((streamIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!ids.length) return new Map();
    const rows = await db.all(`SELECT s.id AS stream_id,
            (SELECT g.title FROM rundown_segments g WHERE g.stream_id = s.id AND ${TAKE_SHOWN('g')} ORDER BY g.start_sec DESC, g.id DESC LIMIT 1) AS talking_about,
            tp.slug AS topic_slug, tp.title AS topic_title
        FROM streams s LEFT JOIN LATERAL (SELECT t.slug, t.title FROM rundown_segments g JOIN rundown_topics t ON t.id = g.topic_id AND t.status = 'live'
            WHERE g.stream_id = s.id AND ${TAKE_SHOWN('g')} ORDER BY g.start_sec DESC, g.id DESC LIMIT 1) tp ON true
        WHERE s.id = ANY(?)`, [ids]);
    const out = new Map();
    for (const r of rows) {
        if (!r.talking_about && !r.topic_title) continue;
        out.set(Number(r.stream_id), { talking_about: r.talking_about || null, topic: r.topic_title ? { slug: r.topic_slug || null, title: r.topic_title } : null });
    }
    return out;
}

async function onAir() {
    const rows = await db.all(`SELECT s.id AS stream_id, s.user_id, s.title AS stream_title, s.is_nsfw, s.thumbnail_url,
            COALESCE(c.force_nsfw, 0) AS channel_force_nsfw
        FROM streams s LEFT JOIN channels c ON c.user_id = s.user_id
        WHERE s.is_live = 1 AND ${db.listedSql('s')} AND s.user_id NOT IN (SELECT user_id FROM arena_opt_outs) ORDER BY s.viewer_count DESC NULLS LAST LIMIT 12`);
    const [ppl, thumbs, now] = await Promise.all([
        people(rows.map((r) => r.user_id)),
        thumbnailsFor(rows.map((r) => ({ stream_id: r.stream_id, is_live: 1, is_nsfw: r.is_nsfw, channel_force_nsfw: r.channel_force_nsfw, thumbnail_url: r.thumbnail_url }))),
        talkingNow(rows.map((r) => r.stream_id)),
    ]);
    return rows.map((r) => {
        const n = now.get(Number(r.stream_id));
        return { stream_id: Number(r.stream_id), user: ppl.get(Number(r.user_id)) || null, stream_title: r.stream_title || null, thumbnail_url: thumbs.get(Number(r.stream_id)) || null, talking_about: n ? n.talking_about : null, topic: n ? n.topic : null };
    }).filter((r) => r.user);
}

/** Trending topics: only what everyone may see is counted. */
async function trending(limit = 12, days = 7) {
    const rows = await db.all(`SELECT t.id, t.slug, t.title, t.kind, ${PAGE_COLS('t')}, t.last_seen_at,
            COUNT(s.id) AS week_takes, COUNT(DISTINCT s.user_id) AS week_streamers, array_agg(DISTINCT s.user_id) AS users
        FROM rundown_topics t JOIN rundown_segments s ON s.topic_id = t.id AND s.status = 'live' AND s.said_at >= @since
        ${AUDIENCE_JOINS('s')}
        WHERE t.status = 'live' AND ${VISIBLE('s')} GROUP BY t.id ORDER BY COUNT(DISTINCT s.user_id) DESC, COUNT(s.id) DESC, MAX(s.said_at) DESC LIMIT @limit`,
    { since: daysAgo(days), limit, viewer: null });
    const ppl = await people(rows.flatMap((r) => (r.users || []).slice(0, 4)));
    return rows.map((r) => ({ slug: r.slug, title: r.title, kind: r.kind, headline: r.headline || null, summary: r.summary || null, last_seen_at: r.last_seen_at,
        takes: Number(r.week_takes), streamers: Number(r.week_streamers), people: (r.users || []).slice(0, 4).map((id) => ppl.get(Number(id))).filter(Boolean) }));
}

// The public listing's historical defaults are not permission to send a topic to AI. Only takes still KEPT: one of an
// episode staff hid is still 'live' and still Everyone, but never sent. Nor a take of a private agent stream
// (AGENT_OPEN_SQL), whatever its episode and recording say, nor of a stream on no list (db.listedSql: an unlisted slot,
// or a hidden slot deleted since, whose sessions only kept_unlisted remembers): no AI on those (migration 0078).
const SLOGAN_SOURCE_LIMIT = 12;
async function sloganTakeTitles() {
    const since = daysAgo(7);
    const read = () => db.all(`WITH recent_topics AS (
            SELECT s.topic_id, COUNT(DISTINCT s.user_id) AS recent_streamers, COUNT(*) AS recent_takes, MAX(s.said_at) AS latest
            FROM rundown_segments s JOIN rundown_topics t ON t.id = s.topic_id AND t.status = 'live'
            WHERE s.status = 'live' AND s.said_at >= @since
            GROUP BY s.topic_id
        )
        SELECT r.topic_id,
            (array_agg(s.title ORDER BY s.said_at DESC, s.id DESC))[1] AS title,
            jsonb_agg(DISTINCT jsonb_build_array(CAST(s.stream_id AS text), CAST(s.vod_id AS text))) AS sources
        FROM recent_topics r JOIN rundown_segments s ON s.topic_id = r.topic_id
        LEFT JOIN streams st ON st.id = s.stream_id AND st.user_id = s.user_id
        LEFT JOIN rundown_deleted d ON d.stream_id = s.stream_id
        LEFT JOIN arena_opt_outs ao ON ao.user_id = s.user_id
        ${AUDIENCE_JOINS('s')}
        GROUP BY r.topic_id, r.recent_streamers, r.recent_takes, r.latest
        HAVING COUNT(DISTINCT (s.stream_id, s.vod_id)) <= @limit AND bool_and(s.status = 'live' AND st.id IS NOT NULL AND d.stream_id IS NULL AND ao.user_id IS NULL
            AND s.vod_id IS NOT NULL AND sh.audience IS NOT DISTINCT FROM 'public'
            AND v.vod_audience IS NOT DISTINCT FROM 'public' AND ${KEPT('s')} AND ${visibility.AGENT_OPEN_SQL('s.stream_id')}
            AND ${db.listedSql('st')})
        ORDER BY r.recent_streamers DESC, r.recent_takes DESC, r.latest DESC, r.topic_id LIMIT @limit`, { since, limit: SLOGAN_SOURCE_LIMIT });

    const candidates = await read();
    const media = require('../media-client');
    const checks = new Map();
    const keys = (row) => row.sources.map(([stream, vod]) => `${stream}:${vod}`);
    const eligible = [];
    for (const row of candidates) {
        const missing = keys(row).filter((key) => !checks.has(key));
        if (checks.size + missing.length > SLOGAN_SOURCE_LIMIT) continue;
        for (const key of missing) {
            const [streamId, vodId] = key.split(':').map(Number);
            checks.set(key, Promise.resolve().then(() => media.rundownSourceAuthority(streamId, vodId))
                .then((p) => !!p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length === 2
                    && p.exists === true && p.visibility === 'public', () => false));
        }
        eligible.push(row);
    }
    if (!eligible.length) return [];
    const proven = new Set((await Promise.all([...checks].map(async ([key, check]) => await check ? key : null))).filter(Boolean));
    // Local sharing, moderation and membership may have changed while Media answered.
    // Use the take's own title, never the shared topic name that another source can seed.
    const checkedTopics = new Set(eligible.map((r) => String(r.topic_id)));
    const { publicOk } = require('../ai/hero-copy');
    return [...new Set((await read()).filter((r) => checkedTopics.has(String(r.topic_id)) && keys(r).every((key) => proven.has(key)))
        .map((r) => String(r.title || '').replace(/\s+/g, ' ').trim().slice(0, 65)).filter((title) => title && publicOk(title)))].slice(0, 4);
}

/** Who's been talking: only what everyone may see is counted. */
async function voices(days = 7) {
    const rows = await db.all(`SELECT s.user_id, COUNT(*) AS segments, COUNT(DISTINCT s.topic_id) AS topics, MAX(s.said_at) AS last_seen
        FROM rundown_segments s ${AUDIENCE_JOINS('s')}
        WHERE s.status = 'live' AND s.said_at >= @since AND ${VISIBLE('s')} GROUP BY s.user_id ORDER BY MAX(s.said_at) DESC LIMIT 16`, { since: daysAgo(days), viewer: null });
    const ppl = await people(rows.map((r) => r.user_id));
    // Their top topics are counted from the same takes: an Only me or staff-hidden episode adds none.
    const tops = rows.length ? await db.all(`SELECT s.user_id, t.slug, t.title, COUNT(*) AS n FROM rundown_segments s JOIN rundown_topics t ON t.id = s.topic_id
        ${AUDIENCE_JOINS('s')}
        WHERE s.status = 'live' AND t.status = 'live' AND s.said_at >= @since AND s.user_id = ANY(@users) AND ${VISIBLE('s')}
        GROUP BY s.user_id, t.slug, t.title ORDER BY COUNT(*) DESC`, { since: daysAgo(days), users: rows.map((r) => Number(r.user_id)), viewer: null }) : [];
    const byUser = new Map();
    for (const t of tops) { const l = byUser.get(Number(t.user_id)) || []; if (l.length < 3) l.push({ slug: t.slug, title: t.title }); byUser.set(Number(t.user_id), l); }
    return rows.map((r) => ({ user: ppl.get(Number(r.user_id)) || null, segments: Number(r.segments), topics: Number(r.topics), last_seen: r.last_seen, top_topics: byUser.get(Number(r.user_id)) || [] })).filter((v) => v.user);
}

/** The lead: the best take of the last day (else the week), a quoted one first. */
async function lead({ viewer = null } = {}) {
    const v = who(viewer);
    for (const days of [1, 7]) {
        const rows = await db.all(`SELECT ${SEGMENT_COLS} FROM rundown_segments s ${AUDIENCE_JOINS('s')}
            WHERE s.status = 'live' AND s.said_at >= @since AND s.score >= @score AND ${VISIBLE('s')}
            ORDER BY s.score DESC, (s.quotes_json <> '[]') DESC, s.said_at DESC LIMIT 1`, { since: daysAgo(days), score: FEED_MIN_SCORE, viewer: v.userId });
        if (rows.length) return (await segmentsOut(rows, v.key))[0];
    }
    return null;
}

/**
 * Stream by stream: the streams the desk wrote about, newest first, each with its episode (when it has ended and been
 * written up) and its best STREAM_TAKES takes in the order they were said. `skip` leaves out the lead take. Paged by the
 * time of a stream's latest take.
 */
async function streamsFeed({ before = null, limit = STREAMS_PAGE, viewer = null, skip = null } = {}) {
    const v = who(viewer);
    const cut = before ? String(before).slice(0, 19) : '9999-12-31 00:00:00';
    const groups = await db.all(`SELECT s.stream_id, MAX(s.said_at) AS last_at, COUNT(*) AS takes FROM rundown_segments s ${AUDIENCE_JOINS('s')}
        WHERE s.status = 'live' AND ${VISIBLE('s')} GROUP BY s.stream_id HAVING MAX(s.said_at) < @cut ORDER BY MAX(s.said_at) DESC LIMIT @limit`, { cut, limit, viewer: v.userId });
    const ids = groups.map((g) => Number(g.stream_id));
    if (!ids.length) return { streams: [], next: null };
    const segs = await db.all(`SELECT ${SEGMENT_COLS} FROM rundown_segments s ${AUDIENCE_JOINS('s')}
        WHERE s.status = 'live' AND s.stream_id = ANY(@ids) AND ${VISIBLE('s')}
        ORDER BY s.score DESC, cardinality(s.mentions) DESC, (s.quotes_json <> '[]') DESC, s.start_sec ASC`, { ids, viewer: v.userId });
    const best = new Map();
    for (const s of segs) {
        const l = best.get(Number(s.stream_id)) || [];
        if (l.length < STREAM_TAKES && Number(s.id) !== Number(skip)) l.push(s);
        best.set(Number(s.stream_id), l);
    }
    const chosen = [...best.values()].flat().sort((a, b) => Number(a.start_sec) - Number(b.start_sec));
    const takes = new Map();
    for (const t of await segmentsOut(chosen, v.key)) { const l = takes.get(t.stream_id) || []; l.push(t); takes.set(t.stream_id, l); }
    const eps = new Map((await episodesOut(await db.all(`SELECT ${EPISODE_COLS} FROM rundown_episodes r ${AUDIENCE_JOINS('r')}
        WHERE r.status = 'live' AND r.stream_id = ANY(@ids) AND ${VISIBLE('r')}`, { ids, viewer: v.userId }), v.key))
        .map((e) => [e.stream_id, { title: e.title, logline: e.logline, minutes: e.minutes, aired_at: e.aired_at, picture_url: e.picture_url, topics: e.topics, reactions: e.reactions, my_reaction: e.my_reaction, audience: e.audience, audience_chip: e.audience_chip, counted: e.counted, view_ref: e.view_ref }]));
    const streams = new Map((await db.all(`SELECT s.id, s.user_id, s.title, s.is_live, s.started_at, s.ended_at, s.duration_seconds,
            s.is_nsfw, s.thumbnail_url, COALESCE(c.force_nsfw, 0) AS channel_force_nsfw
        FROM streams s LEFT JOIN channels c ON c.user_id = s.user_id WHERE s.id = ANY(@ids)`, { ids })).map((s) => [Number(s.id), s]));
    const ppl = await people([...streams.values()].map((s) => s.user_id));
    const thumbs = await thumbnailsFor([...streams.values()]);
    const out = groups.map((g) => {
        const s = streams.get(Number(g.stream_id));
        if (!s) return null;
        return { stream_id: Number(g.stream_id), user: ppl.get(Number(s.user_id)) || null, title: s.title || null, thumbnail_url: thumbs.get(Number(g.stream_id)) || null,
            live: !!Number(s.is_live), started_at: s.started_at, minutes: s.duration_seconds ? Math.round(Number(s.duration_seconds) / 60) : null, last_at: g.last_at, takes_total: Number(g.takes),
            episode: eps.get(Number(g.stream_id)) || null, takes: takes.get(Number(g.stream_id)) || [] };
    }).filter((x) => x && x.user && x.takes.length);
    return { streams: out, next: groups.length >= limit ? groups[groups.length - 1].last_at : null };
}

async function home({ viewer = null } = {}) {
    const v = who(viewer);
    const top = await lead({ viewer });
    const [air, feed, topics, talk] = await Promise.all([onAir(), streamsFeed({ viewer, skip: top ? top.id : null }), trending(), voices()]);
    const counts = await db.get(`SELECT
        (SELECT COUNT(DISTINCT t.id) FROM rundown_topics t JOIN rundown_segments s ON s.topic_id = t.id AND s.status = 'live' ${AUDIENCE_JOINS('s')} WHERE t.status = 'live' AND ${VISIBLE('s')}) AS topics,
        (SELECT COUNT(*) FROM rundown_episodes r ${AUDIENCE_JOINS('r')} WHERE r.status = 'live' AND ${VISIBLE('r')}) AS episodes,
        (SELECT COUNT(*) FROM rundown_segments s ${AUDIENCE_JOINS('s')} WHERE s.status = 'live' AND ${VISIBLE('s')}) AS takes`, { viewer: v.userId });
    return { on_air: air, lead: top, streams: feed.streams, streams_next: feed.next, trending: topics, voices: talk,
        // Empty, with no query behind them: the N-1 fixture's reply still has the old river's keys (gone once it is re-recorded).
        latest: [], next: null,
        counts: { topics: Number(counts.topics), episodes: Number(counts.episodes), takes: Number(counts.takes) } };
}

const KINDS = ['news', 'games', 'tech', 'life', 'music', 'sports', 'money', 'internet', 'chat', 'other'];
/** Every topic, with the takes everyone may see counted (a topic whose takes are all non-public disappears). */
async function topics({ sort = 'recent', kind = null, limit = 60, offset = 0 } = {}) {
    const order = sort === 'most' ? 'streamers DESC, takes DESC, last_seen_at DESC' : 'last_seen_at DESC';
    const k = KINDS.includes(kind) ? kind : null;
    const rows = await db.all(`SELECT t.id, t.slug, t.title, t.kind, ${PAGE_COLS('t')}, t.first_seen_at, t.last_seen_at,
            COUNT(s.id) AS takes, COUNT(DISTINCT s.user_id) AS streamers, array_agg(DISTINCT s.user_id) AS users
        FROM rundown_topics t JOIN rundown_segments s ON s.topic_id = t.id AND s.status = 'live' ${AUDIENCE_JOINS('s')}
        WHERE t.status = 'live' AND ${VISIBLE('s')} AND (@kind::text IS NULL OR t.kind = @kind)
        GROUP BY t.id ORDER BY ${order} LIMIT @limit OFFSET @offset`, { kind: k, limit: Math.min(100, limit), offset: Math.max(0, offset), viewer: null });
    const byTopic = new Map(rows.map((u) => [Number(u.id), (u.users || []).slice(0, 4)]));
    const ppl = await people([...byTopic.values()].flat());
    return { topics: rows.map((r) => ({ slug: r.slug, title: r.title, kind: r.kind, headline: r.headline || null, summary: r.summary || null, takes: Number(r.takes), streamers: Number(r.streamers),
        first_seen_at: r.first_seen_at, last_seen_at: r.last_seen_at, people: (byTopic.get(Number(r.id)) || []).map((id) => ppl.get(Number(id))).filter(Boolean) })), kinds: KINDS };
}

/** One topic and the takes on it that everyone may see. */
async function topic(slug, { viewer = null } = {}) {
    const v = who(viewer);
    const t = await db.get(`SELECT t.id, t.slug, t.title, t.kind, ${PAGE_COLS('t')}, t.takes, t.streamers, t.first_seen_at, t.last_seen_at FROM rundown_topics t WHERE t.slug = ? AND t.status = 'live'`, [String(slug || '').slice(0, 80)]);
    if (!t) return null;
    const rows = await db.all(`SELECT ${SEGMENT_COLS} FROM rundown_segments s ${AUDIENCE_JOINS('s')}
        WHERE s.topic_id = @topic AND s.status = 'live' AND ${VISIBLE('s')} ORDER BY s.said_at DESC LIMIT 100`, { topic: t.id, viewer: v.userId });
    if (!rows.length) return null;   // every take on it is non-public: the topic is not there for this reader
    const counts = await db.get(`SELECT COUNT(*) AS takes, COUNT(DISTINCT s.user_id) AS streamers FROM rundown_segments s ${AUDIENCE_JOINS('s')}
        WHERE s.topic_id = @topic AND s.status = 'live' AND ${VISIBLE('s')}`, { topic: t.id, viewer: v.userId });
    // Related: topics that came up beside this one in an episode everyone may see, from a take everyone may see.
    const related = await db.all(`SELECT DISTINCT t2.slug, t2.title, t2.last_seen_at FROM rundown_segments s ${AUDIENCE_JOINS('s')}
        JOIN rundown_segments s2 ON s2.stream_id = s.stream_id AND s2.topic_id <> s.topic_id
        JOIN rundown_topics t2 ON t2.id = s2.topic_id AND t2.status = 'live'
        WHERE s.topic_id = @topic AND s.status = 'live' AND ${VISIBLE('s')} AND ${TAKE_SHOWN('s2')} ORDER BY t2.last_seen_at DESC LIMIT 8`, { topic: t.id, viewer: null });
    return { topic: { slug: t.slug, title: t.title, kind: t.kind, headline: t.headline || null, summary: t.summary || null, takes: Number(counts.takes), streamers: Number(counts.streamers), first_seen_at: t.first_seen_at, last_seen_at: t.last_seen_at },
        takes: await segmentsOut(rows, v.key), related: related.map((r) => ({ slug: r.slug, title: r.title })) };
}

/** The absence of a visible row is not proof that no write-up exists. */
async function hasRundownMaterial(id) {
    return !!await db.get('SELECT 1 FROM rundown_episodes WHERE stream_id = ? UNION ALL SELECT 1 FROM rundown_segments WHERE stream_id = ? LIMIT 1', [id, id]);
}

/**
 * One stream written up: the episode, its segments and the streamer's other episodes. The episode's own audience
 * decides who may open it: anybody with the link, the people it is shared with, or the streamer.
 */
async function episode(streamId, { viewer = null, fresh = false, allowEmpty = false } = {}) {
    const id = parseInt(streamId, 10);
    if (!(id > 0)) return null;
    const v = who(viewer);
    // Only what is still KEPT (an opt-out that raced the episode's insert leaves it 'live'), for every reader, the
    // streamer included, as on the gathered pages.
    const e = await db.get(`SELECT ${EPISODE_COLS} FROM rundown_episodes r ${AUDIENCE_JOINS('r')} WHERE r.stream_id = @id AND r.status = 'live' AND ${KEPT('r')}`, { id });
    const stream = await db.get('SELECT id, user_id, title, is_live, started_at, ended_at FROM streams WHERE id = ?', [id]);
    if (!stream) return null;
    // Until Media's event lands, the episode page re-checks the recording (cached 60 s). The same Media row carries
    // the watch id the episode's chapters and Report's links are addressed by.
    // Only a truly unwritten stream can answer empty: a hidden, removed, draft or opted-out
    // write-up must keep its old missing-page response. For a new empty answer, read the
    // actual source recordings fresh, not just the write-up's (absent) VOD references.
    const emptyCandidate = allowEmpty && !e && !await optedOut(stream.user_id) && !await hasRundownMaterial(id);
    const sourceParts = emptyCandidate ? await visibility.sourceVodIdsFor(id) : null;
    const currentRead = fresh || emptyCandidate;
    const recheck = await visibility.recheck(id, { fresh: currentRead, sourceParts });
    // One read decides and proves (06:26): when the fresh recheck answered, the access
    // decision is built from THAT audience and membership, combined with the episode's
    // own share -- not from a second effective() read a concurrent normal read could
    // have re-cached in between. The normal path keeps effective() as before.
    let eff;
    if (currentRead && recheck && recheck.audience != null) {
        // ownAudience returns the audience STRING (06:36). Apply the episode owner's
        // rule to the validated snapshot: stricter wins, and restricted lists
        // intersect -- exactly as effective() composes the noted state.
        const own = await visibility.ownAudience(id);
        if (own == null) return null;   // local shares lookup failed: withhold body and proof (06:42)
        // An agent stream that is not public is Only me here, as in effective(); a failed read withholds it too.
        const agent = await visibility.agentAudience(id);
        if (agent == null) return null;
        const audience = visibility.stricter(visibility.stricter(own, recheck.audience), agent);
        let members = [];
        if (audience === 'people') {
            const ownList = own === 'people' ? await visibility.memberSubjects(id) : null;
            const vodList = recheck.audience === 'people'
                ? (recheck.members || []).map((m) => String(m && m.id ? m.id : m)).filter(Boolean) : null;
            members = ownList && vodList ? ownList.filter((x) => vodList.includes(x)) : (vodList || ownList || []);
        }
        eff = { audience, members, member_count: members.length,
            following_vod: audience !== own, vod: recheck.audience };
    } else {
        eff = await visibility.effective(id);
    }
    // What the parts that answered said counts on this request too, whatever was kept (06:26 floor): a part that
    // says Specific people while another cannot be asked, or past the parts Media is asked about, or whose note
    // failed to save, keeps a reader the parts did not name out, on the fresh path and the ordinary one alike.
    if (recheck && recheck.floor) eff = visibility.narrow(eff, recheck.floor);
    const ownerUserId = e ? e.user_id : stream.user_id;
    if (!sharing.maySee(eff, { ownerUserId, viewer: v })) return null;
    const mine = v.userId != null && Number(v.userId) === Number(ownerUserId);
    // An episode with no share row (written up before the sharing system, or its registration failed) gets none from
    // the Share sheet, which answers 404 for it. The owner's first visit registers it with the audience it already
    // has (its streamer's default, visibility.ownAudience; Everyone when they chose none): nothing changes for anybody
    // else, and an "Only me" default is never widened to Everyone by the visit. A failed read registers nothing.
    if (mine && e) {
        let subject = v.subject;
        if (!subject) { try { subject = await require('../auth/identity-sync').subjectOf(ownerUserId); } catch { subject = null; } }
        const own = await visibility.ownAudience(id);
        if (own) await sharing.register(id, subject, own);
    }
    // The takes too: one of an episode staff hid before its takes went with it, or one an opt-out's sweep missed, is
    // still 'live' but never shown here (nor, with no episode left, the page at all).
    const segs = await db.all(`SELECT ${SEGMENT_COLS} FROM rundown_segments s WHERE s.stream_id = @id AND s.status = 'live' AND ${KEPT('s')} ORDER BY s.start_sec ASC LIMIT 60`, { id });
    if (!e && !segs.length) {
        if (!emptyCandidate) return null;
        const ppl = await people([stream.user_id]);
        if (await optedOut(stream.user_id) || await hasRundownMaterial(id)) return null;
        const currentParts = await visibility.sourceVodIdsFor(id);
        if (currentParts.length !== sourceParts.length || currentParts.some((part, i) => part !== sourceParts[i])) return null;
        // An absent or unavailable recording is not proof of an empty episode.
        // A stream with nothing recorded yet keeps its previous missing answer
        // on ordinary reads too (the prior-release client still asks for it).
        if (!sourceParts.length || recheck?.audience == null) return null;
        // The browser also uses stream.user when the episode is null (the
        // live stream page already supports that shape).
        const out = { mine, episode: null, stream: { id: Number(stream.id), title: stream.title || null, is_live: !!Number(stream.is_live), started_at: stream.started_at, ended_at: stream.ended_at, user: ppl.get(Number(stream.user_id)) || null }, segments: [], more: [] };
        Object.defineProperty(out, '_freshProof', { value: Boolean(fresh && recheck?.audience != null), enumerable: false });
        return out;
    }
    const others = await db.all(`SELECT ${EPISODE_COLS} FROM rundown_episodes r ${AUDIENCE_JOINS('r')}
        WHERE r.user_id = @user AND r.status = 'live' AND r.stream_id <> @id AND ${VISIBLE('r')} ORDER BY r.aired_at DESC LIMIT 6`, { user: stream.user_id, id, viewer: v.userId });
    const ppl = await people([stream.user_id]);
    const eps = e ? await episodesOut([e], v.key) : [];
    const episodeOut = eps[0] || null;
    if (episodeOut) {
        episodeOut.watch_id = (recheck && recheck.watchId) || null;
        episodeOut.following_vod = eff.following_vod;
        episodeOut.following_vod_label = eff.following_vod ? visibility.mediaWord(eff.vod) : null;
        episodeOut.audience = eff.audience;
        episodeOut.audience_chip = eff.audience === 'public' ? null : visibility.label(eff.audience, eff.member_count);
    }
    // The page's own decision (the recording asked again, the agent stream, a failed read: Only me) is the last word on
    // whether this stream's episode and takes are counted here.
    const open = eff.audience === 'public';
    const segments = (await segmentsOut(segs, v.key)).map((x) => (open ? x : { ...x, ...viewFields(null) }));
    if (episodeOut && !open) Object.assign(episodeOut, viewFields(null));
    const out = { mine, episode: episodeOut, stream: { id: Number(stream.id), title: stream.title || null, is_live: !!Number(stream.is_live), started_at: stream.started_at, ended_at: stream.ended_at, user: ppl.get(Number(stream.user_id)) || null },
        segments, more: await episodesOut(others, v.key) };
    // Authority proof (06:13): claimed only when this read actually bypassed the
    // cache and Media answered -- never on a warmed or unavailable answer.
    Object.defineProperty(out, '_freshProof', { value: Boolean(fresh && recheck && recheck.audience != null), enumerable: false });
    return out;
}

/** A streamer's own page: their episodes, topics, lines and the crossovers (takes that name them). */
async function streamer(username, { viewer = null, userId = null } = {}) {
    const v = who(viewer);
    const columns = 'id, username, display_name, avatar_url, profile_color';
    const u = userId !== null ? await db.get(`SELECT ${columns} FROM users WHERE id = ?`, [userId])
        : await db.get(`SELECT ${columns} FROM users WHERE lower(username) = lower(?)`, [String(username || '').replace(/^@/, '').slice(0, 64)]);
    if (!u) return null;
    const out = !!await db.get('SELECT 1 FROM arena_opt_outs WHERE user_id = ?', [u.id]);
    const mine = v.userId != null && Number(v.userId) === Number(u.id);
    if (out) return { mine, user: person(u), opted_out: true, episodes: [], topics: [], lines: [], crossovers: [] };
    const eps = await db.all(`SELECT ${EPISODE_COLS} FROM rundown_episodes r ${AUDIENCE_JOINS('r')}
        WHERE r.user_id = @user AND r.status = 'live' AND ${VISIBLE('r')} ORDER BY r.aired_at DESC LIMIT 30`, { user: u.id, viewer: v.userId });
    const tops = await db.all(`SELECT t.slug, t.title, t.kind, COUNT(*) AS n, MAX(s.said_at) AS last FROM rundown_segments s JOIN rundown_topics t ON t.id = s.topic_id
        ${AUDIENCE_JOINS('s')}
        WHERE s.user_id = @user AND s.status = 'live' AND t.status = 'live' AND ${VISIBLE('s')} GROUP BY t.slug, t.title, t.kind ORDER BY COUNT(*) DESC, MAX(s.said_at) DESC LIMIT 24`, { user: u.id, viewer: v.userId });
    const lines = await db.all(`SELECT ${SEGMENT_COLS} FROM rundown_segments s ${AUDIENCE_JOINS('s')}
        WHERE s.user_id = @user AND s.status = 'live' AND s.quotes_json <> '[]' AND ${VISIBLE('s')} ORDER BY s.score DESC, s.said_at DESC LIMIT 12`, { user: u.id, viewer: v.userId });
    // A take that names them is a crossover — but only when everyone may see it. A non-public take never reaches
    // another streamer's page and never tells them they were named.
    const cross = await db.all(`SELECT ${SEGMENT_COLS} FROM rundown_segments s ${AUDIENCE_JOINS('s')}
        WHERE s.status = 'live' AND (@user = ANY(s.mentions) OR (s.user_id = @user AND cardinality(s.mentions) > 0)) AND ${VISIBLE('s')} ORDER BY s.said_at DESC LIMIT 12`, { user: u.id, viewer: v.userId });
    return { mine, user: person(u), opted_out: false, episodes: await episodesOut(eps, v.key), topics: tops.map((t) => ({ slug: t.slug, title: t.title, kind: t.kind, takes: Number(t.n), last_seen_at: t.last })),
        lines: await segmentsOut(lines, v.key), crossovers: await segmentsOut(cross, v.key) };
}

/** One reaction per reader per item; the same reaction again takes it back. → { reactions, mine } */
async function react(type, id, voter, reaction) {
    if (!['segment', 'episode'].includes(type) || !REACTIONS.includes(reaction) || !voter) throw Object.assign(new Error('Unknown reaction'), { status: 400 });
    const itemId = parseInt(id, 10);
    const exists = type === 'segment' ? await db.get("SELECT 1 FROM rundown_segments WHERE id = ? AND status = 'live'", [itemId]) : await db.get("SELECT 1 FROM rundown_episodes WHERE stream_id = ? AND status = 'live'", [itemId]);
    if (!exists) throw Object.assign(new Error('Not found'), { status: 404 });
    const cur = await db.get('SELECT reaction FROM rundown_reactions WHERE item_type = ? AND item_id = ? AND voter = ?', [type, itemId, voter]);
    if (cur && cur.reaction === reaction) await db.run('DELETE FROM rundown_reactions WHERE item_type = ? AND item_id = ? AND voter = ?', [type, itemId, voter]);
    else await db.run(`INSERT INTO rundown_reactions (item_type, item_id, voter, reaction) VALUES (?, ?, ?, ?)
        ON CONFLICT (item_type, item_id, voter) DO UPDATE SET reaction = excluded.reaction, created_at = ov_now()`, [type, itemId, voter, reaction]);
    const rx = await reactionsFor(type, [itemId], voter);
    return { reactions: rx.counts.get(itemId) || {}, mine: rx.mine.get(itemId) || null };
}

/**
 * Takes left the page (staff hid them, or their streamer keeps themself out; clear): each topic they were filed under is
 * recounted, its kept rewrite cancelled (server/rundown/delete.js cancelTopicJobs: never applied, never sent again) and
 * its page cleared, as a delete does. A page written from those takes must not stay up quoting them while one other
 * take keeps the topic public; the desk writes it again from what is left (two takes or more) or leaves it empty.
 * Takes that came back (clear: false) are only recounted.
 */
async function recountTopicPages(rows, { clear = true } = {}) {
    const ids = [...new Set((rows || []).map((r) => r && r.topic_id).filter((t) => t != null).map(Number))];
    if (!ids.length) return 0;
    if (clear) await require('./delete').cancelTopicJobs(ids);
    // The topics first: this takes the rows the desk locks while it writes a page (desk.js applyTopic), so a page
    // being written is committed before it is cleared here, and its record goes after it, never before.
    await db.run(`UPDATE rundown_topics t SET
        takes = (SELECT COUNT(*) FROM rundown_segments s WHERE s.topic_id = t.id AND s.status = 'live'),
        streamers = (SELECT COUNT(DISTINCT s.user_id) FROM rundown_segments s WHERE s.topic_id = t.id AND s.status = 'live')
        ${clear ? ', headline = NULL, summary = NULL, summary_takes = 0, summary_at = NULL' : ''}
        WHERE t.id = ANY(?)`, [ids]);
    // The cleared page's record of its takes goes too: the takes left are uncovered, so the desk writes the page
    // again from them (two or more), as it does for a topic never written.
    if (clear) await db.run('DELETE FROM rundown_topic_summary_takes WHERE topic_id = ANY(?)', [ids]);
    return ids.length;
}

/**
 * Something left the public Rundown (a hide, an opt-out, an episode or recording no longer Everyone, a deleted VOD):
 * the server-rendered Rundown pages kept for anonymous readers (server/seo/pages.js, five minutes) are dropped, so
 * none of them keeps the words in its description. Called inside a transaction (Media's vod.ready seeding a private
 * recording, server/media-proxy/outcomes.js), the change is not readable yet: a page rendered after this drop and
 * before the commit reads the takes as public and is kept. So they are dropped once more when it commits.
 */
function forgetRenderedPages() {
    const drop = () => {
        try { require('../seo/pages').invalidateRundown(); } catch (e) { console.warn('[Rundown] rendered pages not dropped:', e.message); }
    };
    drop();
    try {
        const handle = db.getDb();
        if (handle && typeof handle.inTransaction === 'function' && handle.inTransaction()) handle.afterCommit(drop);
    } catch (e) { console.warn('[Rundown] rendered pages not dropped after the commit:', e.message); }
}

/** Staff take an item down (status hidden); a hidden topic leaves every list. */
async function hide(type, id) {
    if (type === 'segment') {
        const rows = await db.all("UPDATE rundown_segments SET status = 'hidden' WHERE id = ? RETURNING topic_id, stream_id", [parseInt(id, 10)]);
        await recountTopicPages(rows);
        // An episode write-up kept for later from it is cancelled, as for a deleted take: never applied, its words
        // never sent again; the desk writes the episode again from what is left.
        await require('./delete').cancelEpisodeJobs(rows.map((r) => r.stream_id));
    }
    else if (type === 'episode') {
        // The episode's takes go with it: they are its parts, and a topic page written from one is cleared as for a
        // take hidden on its own (the desk stores later takes of that stream hidden too, desk.js keepSegments).
        const streamId = parseInt(id, 10);
        const hid = await db.all("UPDATE rundown_episodes SET status = 'hidden' WHERE stream_id = ? RETURNING stream_id", [streamId]);
        if (hid.length) await recountTopicPages(await db.all("UPDATE rundown_segments SET status = 'hidden' WHERE stream_id = ? AND status = 'live' RETURNING topic_id", [streamId]));
        await require('./delete').cancelEpisodeJobs([streamId]);
    }
    else if (type === 'topic') await db.run("UPDATE rundown_topics SET status = 'hidden' WHERE slug = ?", [String(id)]);
    else throw Object.assign(new Error('Unknown item'), { status: 400 });
    forgetRenderedPages();
    return { hidden: true };
}

async function optedOut(userId) { return !!await db.get('SELECT 1 FROM arena_opt_outs WHERE user_id = ?', [userId]); }
/** Keep yourself out (or come back): out hides everything about you and the desk stops reading your streams. */
async function setOptOut(userId, out) {
    if (out) {
        await db.run('INSERT INTO arena_opt_outs (user_id) VALUES (?) ON CONFLICT DO NOTHING', [userId]);
        await recountTopicPages(await db.all("UPDATE rundown_segments SET status = 'out' WHERE user_id = ? AND status = 'live' RETURNING topic_id", [userId]));
        await db.run("UPDATE rundown_episodes SET status = 'out' WHERE user_id = ? AND status = 'live'", [userId]);
        // Their episode write-ups kept for later are cancelled now (their words blanked, never sent again).
        const held = await db.all(`SELECT j.item_id FROM rundown_ai_jobs j JOIN streams st ON st.id = j.item_id
            WHERE j.kind = 'episode' AND j.status IN ('pending', 'fallback') AND st.user_id = ?`, [userId]);
        await require('./delete').cancelEpisodeJobs(held.map((h) => h.item_id));
    } else {
        await db.run('DELETE FROM arena_opt_outs WHERE user_id = ?', [userId]);
        // Back: their takes count again (recounted; the pages are written again from them on the desk's next passes).
        await recountTopicPages(await db.all("UPDATE rundown_segments SET status = 'live' WHERE user_id = ? AND status = 'out' RETURNING topic_id", [userId]), { clear: false });
        await db.run("UPDATE rundown_episodes SET status = 'live' WHERE user_id = ? AND status = 'out'", [userId]);
    }
    forgetRenderedPages();
    return { opted_out: !!out };
}

// The bar's own module (server/rundown/browse.js) reads with the same rules as the pages: the same visibility
// helpers, the same columns and the same people.
module.exports = { home, lead, streamsFeed, topics, topic, episode, streamer, react, hide, optedOut, setOptOut, trending, sloganTakeTitles, voices, onAir, talkingNow, audiencesFor, countedFor, viewRef, viewRefsFor, stillCounted, who, REACTIONS, KINDS, person,
    forgetRenderedPages, KEPT, VISIBLE, AUDIENCE_JOINS, TAKE_SHOWN, TAKE_OWN_SHOWN, PAGE_SHOWN, PAGE_COLS, SEGMENT_COLS, EPISODE_COLS, people, segmentsOut, episodesOut };
