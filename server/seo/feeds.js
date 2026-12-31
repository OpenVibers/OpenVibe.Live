'use strict';
/**
 * RSS and Atom feeds for Live's public listings (plan seo-agents-1216: feeds on every listing), built with
 * openvibe-shared/seo.feedXml:
 *
 *   /feed.xml, /feed.atom                  newest public Content: VODs, people's clips and people's pastes
 *   /vods/feed.xml, /vods/feed.atom        newest public VODs
 *   /clips/feed.xml, /clips/feed.atom      newest public clips people took
 *   /pastes/feed.xml, /pastes/feed.atom    newest public pastes (canonically on OpenVibe.Community)
 *   /@<username>/feed.xml, .atom           a channel's videos, or ?section=clips|clips-taken|pastes
 *
 * Public, ready, finished items only: current share audience must be public (not just legacy visibility), and
 * pending/failed VODs never enter (the content feed requires ready too). AI clips/moments stay out of these
 * people-first listings (they have /moments). Each response carries an ETag (If-None-Match → 304); listing feeds
 * are public, max-age=300, while channel feeds are always no-store (revocation-safe). An incomplete
 * upstream answer is a retryable 503 (Retry-After) with no-store, never a cached empty feed. The matching
 * <link rel="alternate"> tags are emitted on the listing pages by server/seo/pages.js.
 *
 * AI training (the owner's switch on OpenVibe.Network, server/auth/ai-training.js; only while LIVE_AI_TRAINING_SIGNALS is
 * on): a feed says no to AI training (Content-Signal ai-train=no and X-Robots-Tag noai, noimageai) unless every person in
 * it is known to say yes. A channel feed names its owner, so an owner who said no has a feed that says no, empty or not;
 * an open feed says no when anyone listed in it said no. A person with no Network account, or a lookup that failed, is a
 * no. The feeds keep every item: people reading them lose nothing.
 */
const crypto = require('node:crypto');
const seo = require('openvibe-shared/seo');
const media = require('../media-client');
const pastesClient = require('../pastes-client');
const lookups = require('../media-proxy/lookups');
const { videoUrl } = require('../web/video-url');
const { SITE_NAME, baseUrl, _channelAccount, pasteHref, isAiClip } = require('./pages');
const aiTraining = require('../auth/ai-training');

const MAX_ITEMS = 30;
const SECTIONS = new Set(['videos', 'clips', 'clips-taken', 'pastes']);
const SECTION_LABEL = { videos: 'Videos', clips: 'Clips', 'clips-taken': 'Clips taken', pastes: 'Pastes' };
const clean = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return n && t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const iso = (v) => { if (!v) return undefined; const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`); return Number.isNaN(d.getTime()) ? undefined : d.toISOString(); };
const duration = (s) => {
    const sec = Math.max(0, Math.round(Number(s) || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h ? `${h}h ${String(m).padStart(2, '0')}m` : (sec ? `${m}m` : '');
};
const itemOf = (fields) => {
    const out = { title: clean(fields.title, 200) || 'OpenVibe.Live', link: fields.link, guid: fields.guid, description: clean(fields.description || '', 500) };
    const at = iso(fields.at);
    if (at) { out.published = at; out.updated = at; }
    return out;
};
/** Current audience must be public, not only legacy visibility/is_public (lookups.isPublic also checks visibility). */
const publicMedia = (row) => !!row && lookups.isPublic(row) && (row.audience == null || row.audience === 'public');
const publicPaste = (p) => !!p && lookups.isPublic(p) && !p.burn_after_read && !!p.slug;

/** The Network subject of each Live user id, while the switch is on here (else null: nothing is read). A failed read knows nobody. */
async function subjectsOf(userIds) {
    if (!aiTraining.enabled()) return null;
    try { return await require('../auth/identity-sync').subjectsOf(userIds); } catch { return new Map(); }
}
// Without a map (the switch was off while the list loaded) nobody is known: a no if the switch is on by the answer.
const subjectsIn = (map, userIds) => userIds.map((id) => (map && id != null ? map.get(Number(id)) || null : null));
/** May these people's feed be used for AI training now? undefined while the switch is off here; true only when everyone said yes. */
function trainOf(subjects) {
    if (!aiTraining.enabled()) return undefined;
    return [...new Set(subjects)].every((s) => aiTraining.trainNow(s) === true);
}
const pasteSubject = (p) => (typeof p.subject_id === 'string' && p.subject_id) || (typeof p.owner_subject === 'string' && p.owner_subject) || null;

/** An upstream source was unavailable/incomplete: never serve (or cache) it as a valid empty feed. */
class FeedUnavailable extends Error {
    constructor(message) { super(message || 'Feed source incomplete'); this.name = 'FeedUnavailable'; this.retryable = true; }
}
function listOf(r, key) {
    if (!r || !Array.isArray(r[key])) throw new FeedUnavailable(`Feed source ${key} incomplete`);
    return r[key];
}

async function contentItems() {
    const out = await require('../content/feed').page('content', { limit: MAX_ITEMS, sort: 'new' });
    if (!out || !Array.isArray(out.items) || out.partial
        || Object.values(out.sources || {}).some((status) => status !== 'ok')) {
        throw new FeedUnavailable('Content feed source incomplete');
    }
    return out.items.slice(0, MAX_ITEMS).map((it) => {
        const link = it.kind === 'paste' ? pasteHref(it.id) : seo.absolute(it.href, baseUrl());
        const subjects = it.kind === 'vod' ? [it.creator_subject_id] : it.kind === 'clip' ? [it.channel_subject_id, it.creator_subject_id]
            : [it.channel && it.channel.subject_id];
        return { ...itemOf({ title: it.title || (it.kind === 'paste' ? 'Paste' : 'Stream recording'), link, guid: `urn:openvibe.live:${it.kind}:${it.id}`,
            description: it.excerpt || (it.channel && it.channel.display_name ? `By ${it.channel.display_name}` : ''), at: it.created_at }),
        subjects: subjects.map((s) => (typeof s === 'string' && s) || null) };
    }).filter((x) => x.link);
}

async function vodItems(filter = null) {
    const q = filter || {};
    const r = await media.listVods({ limit: MAX_ITEMS, offset: 0, order: 'newest', ...q }, { timeoutMs: 5000, whole: true });
    const shown = listOf(r, 'vods').filter((v) => publicMedia(v) && v.status === 'ready' && !v.is_recording && !v.clips_only).slice(0, MAX_ITEMS);
    const subjects = await subjectsOf(shown.map((v) => v.user_id));
    return shown.map((v) => ({ ...itemOf({
        title: v.title || 'Stream recording', link: videoUrl('vod', v.id, null, v.watch_id), guid: `urn:openvibe.live:vod:${v.id}`,
        description: [v.display_name || v.username, duration(v.duration_seconds ?? v.duration), v.description].filter(Boolean).join(' · '), at: v.created_at,
    }), subjects: subjectsIn(subjects, [v.user_id]) })).filter((x) => x.link);
}

async function clipItems(filter = null) {
    const q = filter || {};
    const r = await media.listClips({ limit: MAX_ITEMS, offset: 0, auto_generated: 0, status: 'ready', ...q }, { timeoutMs: 5000 });
    const shown = listOf(r, 'clips').filter((c) => publicMedia(c) && c.status === 'ready' && !isAiClip(c)).slice(0, MAX_ITEMS);
    // A clip is the streamer's stream and the clipper's pick: both have a say.
    const people = (c) => [c.channel_user_id != null ? c.channel_user_id : c.user_id, c.user_id];
    const subjects = await subjectsOf(shown.flatMap(people));
    return shown.map((c) => ({ ...itemOf({
        title: c.title || 'Clip', link: videoUrl('clip', c.id, null, c.watch_id), guid: `urn:openvibe.live:clip:${c.id}`,
        description: [c.display_name || c.username || c.streamer_username, duration(c.duration_seconds ?? c.duration), c.description].filter(Boolean).join(' · '), at: c.created_at,
    }), subjects: subjectsIn(subjects, people(c)) })).filter((x) => x.link);
}

async function pasteItems(filter = null) {
    const q = filter || {};
    const r = await pastesClient.listPastes({ limit: MAX_ITEMS, offset: 0, visibility: 'public', origin: 'user', ...q });
    const rows = listOf(r, 'pastes');
    return rows.filter(publicPaste).slice(0, MAX_ITEMS).map((p) => ({ ...itemOf({
        title: p.title || 'Paste', link: pasteHref(p.slug), guid: `urn:openvibe.live:paste:${p.slug}`,
        description: [p.username || p.author, p.language, p.type === 'screenshot' ? 'image paste' : clean(p.content || '', 260)].filter(Boolean).join(' · '), at: p.created_at,
    }), subjects: [pasteSubject(p)] })).filter((x) => x.link);
}

async function channelFeed(username, sectionName, identity = null) {
    const acct = await _channelAccount(username, identity);
    if (!acct || acct.banned) return null;
    const section = SECTIONS.has(sectionName) ? sectionName : 'videos';
    let items;
    if (section === 'videos') items = await vodItems({ user_id: acct.userId });
    else if (section === 'clips') items = await clipItems({ channel_user_id: acct.userId });
    else if (section === 'clips-taken') items = await clipItems({ user_id: acct.userId });
    else {
        // Ask Community directly (not lookups.userPastes, which swallows outages as an empty list) so an outage is retryable.
        const r = await pastesClient.request('GET', '', { query: { username: acct.username, limit: MAX_ITEMS, offset: 0 }, timeoutMs: 5000 });
        const rows = listOf(r, 'pastes');
        items = rows.filter(publicPaste).slice(0, MAX_ITEMS).map((p) => ({ ...itemOf({
            title: p.title || 'Paste', link: pasteHref(p.slug), guid: `urn:openvibe.live:paste:${p.slug}`,
            description: [p.language, clean(p.content || '', 260)].filter(Boolean).join(' · '), at: p.created_at,
        }), subjects: [pasteSubject(p)] })).filter((x) => x.link);
    }
    const b = baseUrl();
    const query = section === 'videos' ? '' : `?section=${section}`;
    return {
        title: `${acct.displayName} — ${SECTION_LABEL[section]} on ${SITE_NAME}`,
        link: `${b}/@${encodeURIComponent(acct.username)}${query}`,
        description: `New ${SECTION_LABEL[section].toLowerCase()} from ${acct.displayName} (@${acct.username}) on ${SITE_NAME}.`,
        selfBase: `${b}/@${encodeURIComponent(acct.username)}/feed`,
        selfQuery: query,
        items,
        // The owner has their say on their channel's feed, whatever is in it (acct.subject: null when it has none or the read failed).
        owners: [acct.subject ?? null],
    };
}

const LISTINGS = {
    content: () => ({ title: `${SITE_NAME} — new content`, link: `${baseUrl()}/content`, description: 'New recordings, clips and pastes from the people of OpenVibe.Live.', selfBase: `${baseUrl()}/feed`, selfQuery: '', items: contentItems }),
    vods: () => ({ title: `${SITE_NAME} — new VODs`, link: `${baseUrl()}/vods`, description: 'New recorded live streams (VODs) on OpenVibe.Live.', selfBase: `${baseUrl()}/vods/feed`, selfQuery: '', items: vodItems }),
    clips: () => ({ title: `${SITE_NAME} — new clips`, link: `${baseUrl()}/clips`, description: 'New clips people took from live streams on OpenVibe.Live.', selfBase: `${baseUrl()}/clips/feed`, selfQuery: '', items: clipItems }),
    pastes: () => ({ title: `${SITE_NAME} — new pastes`, link: `${baseUrl()}/pastes`, description: 'New public pastes shared by the people of OpenVibe.Live.', selfBase: `${baseUrl()}/pastes/feed`, selfQuery: '', items: pasteItems }),
};

async function feedXmlFor(kind, format, req) {
    let spec = null;
    if (kind === 'channel') {
        const username = String(req.params && req.params.username || '');
        const section = req.query && typeof req.query.section === 'string' ? req.query.section : 'videos';
        if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) return null;
        // The identity guard resolves the request's channel first (req.liveIdentity); resolve the same account, never a
        // second independent username lookup that could name another holder.
        spec = await channelFeed(username, section, req.liveIdentity || null);
    } else {
        const make = LISTINGS[kind];
        if (!make) return null;
        const base = make();
        spec = { ...base, items: await base.items() };
    }
    if (!spec) return null;
    const items = (await spec.items).filter((x) => x && x.link).slice(0, MAX_ITEMS);
    // Asked after every read above, right before the answer goes: an "off" that came in while the lists loaded counts.
    const train = trainOf([...(spec.owners || []), ...items.flatMap((x) => x.subjects || [null])]);
    return {
        xml: seo.feedXml({
            title: spec.title, link: spec.link, description: spec.description, language: 'en',
            selfUrl: `${spec.selfBase}.${format === 'atom' ? 'atom' : 'xml'}${spec.selfQuery || ''}`,
            publisher: { name: SITE_NAME, url: baseUrl() }, items,
        }, { format }),
        format,
        train,
    };
}

function handler(kind, format) {
    return async (req, res) => {
        try {
            const out = await feedXmlFor(kind, format, req);
            if (!out) {
                res.set('Cache-Control', 'no-store');
                return res.status(404).type('text/plain').send('Not found');
            }
            // Channel feeds are always no-store (revocation/rename safety, including the guard's flags-off path).
            // A feed that says no is a different answer from the same bytes that said yes: its ETag differs, so no 304 keeps the yes.
            const etag = `"${crypto.createHash('sha256').update(out.train === false ? `${out.xml}\nai-train=no` : out.xml).digest('hex').slice(0, 32)}"`;
            if (out.train === false) {
                const agentLayer = require('openvibe-shared/agent-layer');
                res.set('Content-Signal', agentLayer.NO_TRAIN_SIGNAL);
                agentLayer.noTraining(res);
            }
            res.type(format === 'atom' ? 'application/atom+xml; charset=utf-8' : 'application/rss+xml; charset=utf-8');
            res.set('Cache-Control', kind === 'channel' ? 'no-store' : 'public, max-age=300');
            res.set('ETag', etag);
            const inm = req.headers && req.headers['if-none-match'];
            if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
            return res.send(out.xml);
        } catch (err) {
            console.warn('[SEO] feed failed:', err && err.message);
            res.set('Cache-Control', 'no-store');
            res.set('Retry-After', '60');
            return res.status(503).type('text/plain').send('Feeds are unavailable right now.');
        }
    };
}

function register(app) {
    app.get('/feed.xml', handler('content', 'rss'));
    app.get('/feed.atom', handler('content', 'atom'));
    app.get('/vods/feed.xml', handler('vods', 'rss'));
    app.get('/vods/feed.atom', handler('vods', 'atom'));
    app.get('/clips/feed.xml', handler('clips', 'rss'));
    app.get('/clips/feed.atom', handler('clips', 'atom'));
    app.get('/pastes/feed.xml', handler('pastes', 'rss'));
    app.get('/pastes/feed.atom', handler('pastes', 'atom'));
    app.get('/@:username/feed.xml', handler('channel', 'rss'));
    app.get('/@:username/feed.atom', handler('channel', 'atom'));
}

module.exports = { register, handler, feedXmlFor, FeedUnavailable };
