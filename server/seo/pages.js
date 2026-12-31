/**
 * SEO for the SPA — per-route server-side meta / Open Graph / Twitter / JSON-LD injection (tags
 * built with openvibe-shared/seo) and a no-JS crawlable content snapshot. Cached throughout.
 * The sitemap, robots.txt and llms files are in ./discovery.js.
 *
 * The app is a client-rendered SPA (server/index.js serves public/index.html for every route),
 * so crawlers/AI scrapers see an empty shell. This middleware intercepts the HTML routes we
 * care about (home, the vods/clips/pastes lists, channels and recaps; VODs, clips and pastes themselves are on
 * openvibe.video and openvibe.community, linked there), and rewrites the
 * <head> with route-specific machine-readable metadata + drops a <noscript> content snapshot so
 * no-JS scrapers get real content. Everything is cached so it adds ~no per-request DB cost.
 *
 * AI Moments (auto-clips, AI moment pastes, AI recaps) are labelled AI-made, credited to no
 * person, noindex,follow, canonical to their source VOD and left out of the sitemap (see
 * "AI Moments" below). People's work keeps normal, indexable pages.
 */
'use strict';
const seo = require('openvibe-shared/seo');
const kit = require('openvibe-shared/kit');
const glyphs = require('openvibe-shared/glyphs');
const { esc } = seo;
const { setRobotsHeader } = require('../web/robots-header');
const { finishHtml } = require('../web/document-response');
const aiTraining = require('../auth/ai-training');
// A page about one person (a channel, its sections, a stream report) carries who they are on Network, so their AI
// training switch is asked on every request, the kept page included (server/auth/ai-training.js).
const _owner = (subject) => (aiTraining.enabled() ? { trainSubject: subject ?? null } : {});
/** The page's `train` now: undefined for a page about nobody, or while the switch is off here. */
const _train = (m) => (m && Object.prototype.hasOwnProperty.call(m, 'trainSubject') ? aiTraining.trainNow(m.trainSubject) : undefined);
const db = require('../db/database');
const media = require('../media-client');
let config = null; try { config = require('../config'); } catch { /* */ }
// Registry terms in public prose (plan-link-graph-1218 piece 5): openvibe-shared's server-side linker reads Network's
// /api/v1/terms in the background and holds every rule; this site only says which pages are public prose, the page's
// own subject and its opt-out. Made on first use, so nothing starts at load (and never a read in a restore drill).
let _termsLinker = null;
function _terms() {
    if (!_termsLinker) {
        _termsLinker = require('openvibe-shared/ov-terms-linker').createLinker({
            url: (config && config.openvibeToolsInternalUrl) || process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000',
            site: 'live', drill: () => require('../drill').enabled,
        });
    }
    return _termsLinker;
}

// ── Short-cached Media content (VODs/clips/pastes live in OpenVibe.Media now) ──
const _mc = new Map(); // key → { v, at }
const MC_TTL_MS = 60_000;
async function _cached(key, fn, keep = null) {
    const e = _mc.get(key);
    if (e && Date.now() - e.at < MC_TTL_MS) return e.v;
    let v;
    try { v = await fn(); } catch (err) {
        // A missing id is remembered too: otherwise every request for a dead link (the SPA fallback
        // then answers it 404, see server/web/page-status.js) is another round trip to Media.
        if (!err || (err.status !== 404 && err.status !== 410)) return e ? e.v : null;
        v = null;
    }
    // An answer `keep` refuses (an incomplete feed page) is used once, not kept: the next request asks again.
    if (keep && !keep(v)) return v;
    _mc.set(key, { v, at: Date.now() });
    if (_mc.size > 300) _mc.delete(_mc.keys().next().value);
    return v;
}
const _vodList = async (limit, offset = 0) => await _cached(`vl:${limit}:${offset}`, async () => (await media.listVods({ limit, offset }, { whole: true }))?.vods || []);
// People's clips and pastes: the AI's are listed on /moments (server/content/feed.js).
const _clipList = async (limit, offset = 0) => await _cached(`cl:${limit}:${offset}`, async () => (await media.listClips({ limit, offset, auto_generated: 0 }))?.clips || []);
const _pasteList = async (limit, offset = 0) => await _cached(`pl:${limit}:${offset}`, async () => (await require('../pastes-client').listPastes({ limit, offset, visibility: 'public', origin: 'user' }))?.pastes || []);
/**
 * Page `page` of the Content or Moments feed, as list-page items: { items, more, incomplete }. The feed pages by
 * cursor, so page N follows N-1 `next` cursors (each page cached; at most FEED_MAX_PAGE deep), which
 * gives crawlers plain ?page=N links (roadmap D44) while the SPA keeps its infinite scroll.
 * `incomplete` when a source behind any of those pages did not answer (the feed's `partial`, or a source not 'ok',
 * the same test server/seo/feeds.js makes): its list is not the whole list, and an empty one is not "nothing yet".
 */
const FEED_MAX_PAGE = 20;
const FEED_PAGE_SIZE = 24;
const _feedPage = async (feed, page = 1) => await _cached(`feed:${feed}:${page}`, async () => {
    const f = require('../content/feed');
    let cursor = null, out = null, incomplete = false;
    for (let n = 1; n <= page; n++) {
        out = await f.page(feed, { limit: FEED_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
        if (!out || !Array.isArray(out.items)) return { items: [], more: false, incomplete: true };
        if (out.partial === true || Object.values(out.sources || {}).some((status) => status !== 'ok')) incomplete = true;
        if (n < page) { if (!out.next) return { items: [], more: false, incomplete }; cursor = out.next; }
    }
    const kindLabel = { vod: 'VOD', clip: 'clip', paste: 'paste', recap: 'recap' };
    return {
        items: (out.items || []).map((it) => ({
            url: it.kind === 'paste' ? pasteHref(it.id) : it.href, name: it.title, by: it.channel ? it.channel.display_name : null,
            meta: [kindLabel[it.kind], it.duration_seconds ? _fmtDur(it.duration_seconds) : null].filter(Boolean).join(' · '),
            desc: it.excerpt,
        })),
        more: Boolean(out.next) && page < FEED_MAX_PAGE,
        incomplete,
    };
}, (v) => !(v && v.incomplete));
const _feedList = async (feed) => (await _feedPage(feed, 1)).items;
const lookups = require('../media-proxy/lookups');
const pageStatus = require('../web/page-status');
const { videoUrl, VIDEO_BASE } = require('../web/video-url');

// ── One item (VOD, clip, paste) ──
// Fetched at most once at a time per id and kept a minute (a missing id 30 s, a failure not at
// all). A page waits at most DETAIL_WAIT_MS for it, so a slow Media or Community never holds a
// page, or a crawler, for its whole timeout; the fetch keeps running and fills the cache. What a
// fresh fetch learned is handed to the SPA fallback's status check (server/web/page-status.js):
// a page this renderer passes on (missing, or private to this visitor) costs one upstream call.
const DETAIL_WAIT_MS = Math.max(0, pageStatus.LOOKUP_DEADLINE_MS - 500);
const DETAIL_FOUND_TTL_MS = 60_000;
const DETAIL_MISSING_TTL_MS = 30_000;
const _items = new Map();   // key → { at, ttl, state: 'found'|'missing'|null, row, pending }
function _detail(key, load) {
    let e = _items.get(key);
    if (e && !e.pending && e.state && Date.now() - e.at < e.ttl) return Promise.resolve({ state: e.state, row: e.row, fresh: false });
    if (!e || !e.pending) {
        const entry = { at: 0, ttl: 0, state: null, row: null, pending: null };
        entry.pending = Promise.resolve().then(load).then(
            (row) => { if (row && typeof row === 'object') { entry.state = 'found'; entry.row = row; entry.ttl = DETAIL_FOUND_TTL_MS; } else { entry.state = 'missing'; entry.ttl = DETAIL_MISSING_TTL_MS; } },
            (err) => { if (err && (err.status === 404 || err.status === 410)) { entry.state = 'missing'; entry.ttl = DETAIL_MISSING_TTL_MS; } },
        ).then(() => {
            entry.at = Date.now();
            entry.pending = null;
            if (!entry.state && _items.get(key) === entry) _items.delete(key);   // a failure is not remembered
            return { state: entry.state || 'unknown', row: entry.row, fresh: true };
        });
        _items.delete(key);
        _items.set(key, entry);
        if (_items.size > 1000) _items.delete(_items.keys().next().value);
        e = entry;
    }
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, DETAIL_WAIT_MS, { state: 'unknown', row: null, fresh: false }); });
    return Promise.race([e.pending, late]).finally(() => clearTimeout(timer));
}
// Callers may annotate the row they get (AI state overlay), so each gets its own copy.
const _copy = (r) => (r.row ? { ...r.row } : null);
async function _vodGet(id) {
    const r = await _detail(`v:${id}`, async () => await media.getVod(id));
    if (r.fresh && r.state !== 'unknown') pageStatus.primeMediaItem('vod', String(id), r.row);
    return _copy(r);
}
async function _clipGet(id) {
    const r = await _detail(`c:${id}`, async () => await media.getClip(id));
    if (r.fresh && r.state !== 'unknown') pageStatus.primeMediaItem('clip', String(id), r.row);
    return _copy(r);
}
async function _pasteGet(slug) {
    const r = await _detail(`p:${slug}`, async () => await require('../pastes-client').getPaste(slug));
    if (r.fresh && r.state !== 'unknown') pageStatus.primePaste(slug, r.state === 'found');
    return _copy(r);
}

// The Rundown's topic, episode and streamer pages and the after-show report are each one read of Live's database
// (OPS-06): it had no limit, so a stalled pool held the page, and its Markdown twin, for as long as it hung. Now the
// page waits at most DETAIL_WAIT_MS for it. A read that hung or failed is UNAVAILABLE, never "not found": the page
// answers 503 with its navigation and links (_unavailableMeta). null is a read that answered there is nothing, which
// the SPA fallback answers as before.
// A read is never handed to a request that came after it started (the page cache's rule, #1748: a later render reads
// what is there now, so a deletion, a hide or a withdrawal since is seen). Once a read has hung past DETAIL_WAIT_MS,
// though, no second one is started for that page while it hangs: the page, its twin and its HEAD are UNAVAILABLE at
// once (they name nothing), so a stalled pool is not handed one more read per visitor. An episode's share-image check
// (_episodePicture) is such a read too, with its own key and a shorter wait (`waitMs`).
const UNAVAILABLE = Symbol('unavailable');
const _hungReads = new Map();   // page read key → its read that has not answered within its wait (gone when it settles)
const HUNG_READS_MAX = 1000;
async function _pageRead(key, load, waitMs = DETAIL_WAIT_MS) {
    if (_hungReads.has(key)) return UNAVAILABLE;
    const read = Promise.resolve().then(load);
    const r = await _within(read.then((row) => ({ row }), (err) => (err && (err.status === 404 || err.status === 410) ? { row: null } : _FAILED)), waitMs);
    if (r === _TIMED_OUT) {
        if (!_hungReads.has(key) && _hungReads.size < HUNG_READS_MAX) {
            _hungReads.set(key, read);
            const clear = () => { if (_hungReads.get(key) === read) _hungReads.delete(key); };
            read.then(clear, clear);
        }
        return UNAVAILABLE;
    }
    if (r === _FAILED || r == null) return UNAVAILABLE;
    return r.row && typeof r.row === 'object' ? r.row : null;
}
/** A page whose one read did not answer: real navigation and links, kept nowhere, and a 503 so nothing indexes it. */
function _unavailableMeta(selfPath, heading, what, links) {
    return {
        title: `${heading} | ${SITE_NAME}`, description: `We could not load ${what} just now. Try again in a minute.`,
        canonicalPath: selfPath, ogType: 'website', robots: 'noindex,follow', jsonLd: [], unavailable: true, cacheTtlMs: 0,
        snapshot: `<h1>${esc(heading)}</h1><p>We could not load ${esc(what)} just now. <a href="${esc(abs(selfPath))}">Try again</a> in a minute.</p>`
            + `<p>${links.map(([href, label]) => `<a href="${esc(abs(href))}">${esc(label)}</a>`).join(' · ')}</p>`,
    };
}
const RUNDOWN_LINKS = [['/rundown', 'The Rundown'], ['/rundown/topics', 'All topics'], ['/docs/rundown', 'How The Rundown works']];

// Lists (a channel's VODs, a VOD's clips, the home rails) are extras on a page: each waits at
// most LIST_WAIT_MS, and a page rendered without one is cached briefly so it fills in soon.
const LIST_WAIT_MS = 1500;
const SHORT_CACHE_MS = 30_000;
// How long the home page waits for the hero build that draws its stat board, counted from the request's arrival
// (an object so a test can shorten it).
const HOME_BOARD_WAIT = { ms: 250 };
const _TIMED_OUT = Symbol('timed out');
function _within(promise, ms) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, _TIMED_OUT); });
    return Promise.race([Promise.resolve(promise).catch(() => null), late]).finally(() => clearTimeout(timer));
}
// A read that threw. _within answers null for it, the same as a read that found nothing; _settle keeps the two apart,
// so a page never says "nothing" (no videos, offline) for what it could not read.
const _FAILED = Symbol('failed');
/** `fn`'s answer within `ms`, or _TIMED_OUT, or _FAILED when it threw. */
const _settle = (fn, ms) => _within(Promise.resolve().then(fn).catch(() => _FAILED), ms);
const _unresolved = (v) => v === _TIMED_OUT || v === _FAILED;
/** A cached list call, or null (and `partial` set on the tracker) when it did not answer in time. */
async function _listWithin(key, fn, track) {
    const r = await _within(_cached(key, fn), LIST_WAIT_MS);
    if (r === _TIMED_OUT || r == null) { if (track) track.partial = true; return null; }
    return r;
}
// Listed for everyone: Media's lists hold rows shared only with named people or by link while their visibility column
// still says public, so the current audience decides too (lookups.isPublic, as feeds.js and content/feed.js ask).
const _pub = (row) => !!row && lookups.isPublic(row);

// Pastes live on openvibe.community: /p/<slug> is a redirect there (server/web/paste-handover.js,
// mounted before this middleware), and every paste link Live renders, here and in the SPA (which
// reads the base from the ov-pastes-base meta on every shell), points straight at Community, the
// paste's one canonical page. Live's sitemap never lists /p/ (roadmap 32.2).
const PASTES_BASE = (process.env.OV_COMMUNITY_URL || 'https://openvibe.community').replace(/\/$/, '');
const PASTES_META = `<meta name="ov-pastes-base" content="${esc(PASTES_BASE)}">`;
const pasteHref = (slug) => `${PASTES_BASE}/p/${encodeURIComponent(slug)}`;
// Recordings and clips live on openvibe.video: the SPA reads the base from the ov-video-base meta on every shell
// (public/js/app.js videoHref) and /vod/<id>, /clip/<id> 301 there (server/web/video-handover.js).
const VIDEO_META = `<meta name="ov-video-base" content="${esc(VIDEO_BASE)}">`;

const SITE_NAME = 'OpenVibe.Live';
// Share cards (openvibe-shared/social, served at /shared/social/<id>.jpg by server/index.js): the site's card, and a page
// card for the big pages. They replaced /og-image.png (a logo on purple, "Free & Open Live Streaming") on 2026-10-20,
// after a friend said openvibe.quest's preview "looks way cooler than openvibe.live".
const social = require('openvibe-shared/social');
const shareCard = (id) => social.url(id) || social.url('live') || '/og-image.png';
const DEFAULT_OG_IMAGE = shareCard('live');
const LIST_CARDS = { content: 'live-content', vods: 'live-content', clips: 'live-content', pastes: 'live-content', moments: 'live-moments' };

function baseUrl() {
    let b = (config && config.baseUrl) || 'https://openvibe.live';
    if (/localhost|127\.0\.0\.1/.test(b)) b = 'https://openvibe.live'; // never emit localhost in public meta
    return b.replace(/\/+$/, '');
}
/** The site's address with its slash, as the home's canonical: every page names one WebSite, `${siteRoot()}#site` (12-28). */
function siteRoot() { return `${baseUrl()}/`; }
function abs(url) {
    if (!url) return '';
    if (/^https?:\/\//i.test(url)) return url;
    return baseUrl() + (url.startsWith('/') ? url : '/' + url);
}
// Collapse to a clean single-line meta-description-safe string.
function clean(s, max) {
    let t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    if (max && t.length > max) t = t.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
    return t;
}
function isoDate(dt) {
    try {
        if (!dt) return null;
        const d = new Date(String(dt).includes('T') ? dt : String(dt).replace(' ', 'T') + 'Z');
        return isNaN(d.getTime()) ? null : d.toISOString();
    } catch { return null; }
}
// Seconds → ISO-8601 duration (PT#H#M#S) for VideoObject.
function iso8601Duration(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return 'PT' + (h ? h + 'H' : '') + (m ? m + 'M' : '') + (s || (!h && !m) ? s + 'S' : '');
}

// ── Build the per-route metadata object ────────────────────────────────────────────────────
// Returns { title, description, canonicalPath, image, ogType, robots, jsonLd:[...], snapshot }
// or null to fall through (unknown / private / not found).

async function _pageMeta(routePath, { page = 1, query = null, identity = null } = {}) {
    const p = routePath.replace(/\/+$/, '') || '/';
    const bu = baseUrl();

    // Home
    if (p === '/') return await _homeMeta();
    if (p === '/glossary') return _glossaryMeta(await require('./glossary').get());
    // List pages (content sourced from OpenVibe.Media, canonical URLs stay on openvibe.live)
    if (p === '/vods') return await _listMeta('vods', 'VODs', 'Watch recorded streams free on OpenVibe.Live: broadcasts kept as VODs to rewatch online, with AI overviews, searchable transcripts and clips. No account needed to watch.', async () => (await _vodList(30))?.filter(_pub).map(v => ({ url: videoUrl('vod', v.id, null, v.watch_id), name: v.title || 'VOD', by: v.display_name || v.username, meta: _fmtDur(v.duration_seconds || v.duration), desc: v.ai_overview_short })));
    if (p === '/clips') return await _listMeta('clips', 'Clips', 'Watch free clips from live streams on OpenVibe.Live: the best moments viewers clipped, linked to their source recording when there is one. No account needed.', async () => (await _clipList(30))?.filter(_pub).map(c => ({ url: videoUrl('clip', c.id, null, c.watch_id), name: c.title || 'Clip', by: c.display_name || c.username || c.streamer_username, meta: _fmtDur(c.duration_seconds || c.duration), desc: c.ai_overview_short })));
    if (p === '/content') return await _listMeta('content', 'Content', 'Watch VODs, clips and pastes from OpenVibe.Live streams online free: recorded broadcasts, the moments viewers clipped, and code, notes and screenshots people shared.', async () => await _feedPage('content', page), { page });
    if (p === '/moments') return await _listMeta('moments', 'AI Moments', 'AI Moments on OpenVibe.Live: free AI-picked highlights from live streams — auto-clips when chat erupted, standout frames and AI after-show recaps. All labelled AI-generated.', async () => await _feedPage('moments', page), { page });
    if (p === '/pastes') return await _listMeta('pastes', 'Pastes', 'Free code, text and screenshot pastes on OpenVibe.Live: a Pastebin built into the streaming network, with AI summaries. Share a paste, get a link.', async () => (await _pasteList(30))?.map(x => ({ url: pasteHref(x.slug), name: x.title || 'Paste', by: x.username || 'anon', meta: x.type === 'screenshot' ? 'image' : (x.language || 'text'), desc: x.ai_summary })));

    // Detail pages
    let m;
    // /vod/<id> and /clip/<id> 301 to OpenVibe.Video before this runs (server/web/video-handover.js).
    if ((m = p.match(/^\/p\/([A-Za-z0-9_-]+)$/))) return await _pasteMeta(m[1]);
    if ((m = p.match(CHANNEL_PATH_RE))) {
        const section = query && typeof query.section === 'string' ? query.section : '';
        return ['videos', 'clips', 'clips-taken', 'pastes'].includes(section)
            ? await _channelSectionMeta(m[1], section, page, identity) : await _channelMeta(m[1], page, identity);
    }
    if ((m = p.match(/^\/recap\/(\d+)$/))) return await _recapMeta(parseInt(m[1], 10));
    if (p === '/rundown' || p.startsWith('/rundown/')) return await _rundownMeta(p, query, page);
    // Search results (public/js/app-search.js) are never indexed; the page itself is findable.
    if (p === '/search') return { title: `Search | ${SITE_NAME}`, description: 'Search free VODs, clips and live channels on OpenVibe.Live.', canonicalPath: '/search', ogType: 'website', robots: 'noindex,follow', jsonLd: [] };
    // The global chat room: its own title and canonical (the shell left it with neither; browser check, WS-Q task 3).
    if (p === '/chat') {
        const description = 'Free live chat on OpenVibe.Live: the global chat room open to everyone on the OpenVibe network, plus chat beside every live stream. Read without an account; post free with one.';
        return { title: `Free live chat rooms online | ${SITE_NAME}`, description, canonicalPath: '/chat', image: shareCard('live-chat'), ogType: 'website', robots: 'index,follow',
            jsonLd: [seo.jsonLd.webPage({ name: 'Free live chat rooms online', url: abs('/chat'), description, siteUrl: siteRoot() }), _breadcrumb([{ name: 'Home', url: '/' }, { name: 'Chat', url: '/chat' }])] };
    }
    // The API docs and the deploy log had the home page's title and description and no canonical: duplicates of "/".
    if (p === '/documentation') {
        const description = 'The free OpenVibe.Live API: sign-in and tokens, streams and channels, WebRTC and WHIP broadcasting, chat bots, robots, AI, VODs, clips and webhooks.';
        return { title: `API docs | ${SITE_NAME}`, description, canonicalPath: '/documentation', ogType: 'website', robots: 'index,follow',
            jsonLd: [seo.jsonLd.webPage({ name: 'OpenVibe.Live API docs', url: abs('/documentation'), description, siteUrl: siteRoot() })] };
    }
    if (p === '/updates') {
        const description = 'Every change deployed to OpenVibe.Live, newest first: each line is a commit from its open-source repository on GitHub.';
        return { title: `Updates | ${SITE_NAME}`, description, canonicalPath: '/updates', ogType: 'website', robots: 'index,follow',
            jsonLd: [seo.jsonLd.webPage({ name: 'OpenVibe.Live updates', url: abs('/updates'), description, siteUrl: siteRoot() })] };
    }

    return null;
    void bu;
}

// ── Channel page: /@<username>, with ?page=N over the channel's videos ─────────────────────
// The client's channel-name rule (CHANNEL_USERNAME_RE in public/js/app.js, CHANNEL_RE in
// server/web/page-status.js): anything else is never a channel.
const CHANNEL_PATH_RE = /^\/@([A-Za-z0-9_]{3,24})$/;
const CHANNEL_PAGE_SIZE = 12;
function _channelRailHtml(rows, kind) {
    if (!rows.length) return '<p class="muted">Nothing here yet.</p>';
    return rows.map((row) => {
        const url = kind === 'paste' ? pasteHref(row.slug) : videoUrl(kind, row.id, null, row.watch_id);
        const title = clean(row.title || (kind === 'paste' ? 'Untitled paste' : 'Untitled video'), 120);
        const image = kind === 'paste' ? row.screenshot_url : row.thumbnail_url;
        const when = isoDate(row.created_at);
        const thumb = image ? `<img src="${esc(abs(image))}" alt="" loading="lazy" width="320" height="180">` : '';
        if (kind === 'paste') return `<a class="ch-paste-card" href="${esc(url)}"><div class="ch-paste-thumb">${thumb}</div><div class="ch-paste-info"><div class="ch-paste-title">${esc(title)}</div><time class="ch-paste-meta" datetime="${esc(when || '')}">${esc(_day(row.created_at) || '')}</time></div></a>`;
        return `<a class="stream-card" href="${esc(url)}"><div class="stream-card-thumb">${thumb}</div><div class="stream-card-info"><div class="stream-card-title">${esc(title)}</div><time class="stream-card-streamer muted" datetime="${esc(when || '')}">${esc(_day(row.created_at) || '')}</time></div></a>`;
    }).join('');
}
const SECTIONS = { videos: 'Videos', clips: 'Clips', 'clips-taken': 'Clips taken', pastes: 'Pastes' };
/** A section's first page as the channel page reads it (and keeps it, _cached): the same answer, and its total for a tab. */
function _railRead(acct, section, track, offset = 0) {
    const id = acct.userId;
    if (section === 'videos') return _listWithin(`chv:${id}:${offset}`, async () => await media.listVods({ user_id: id, order: 'newest', limit: CHANNEL_PAGE_SIZE, offset }, { timeoutMs: 5000, whole: true }), track);
    if (section === 'clips') return _listWithin(`chc:${id}`, async () => await media.listClips({ channel_user_id: id, auto_generated: 0, limit: CHANNEL_PAGE_SIZE }, { timeoutMs: 5000 }), track);
    if (section === 'clips-taken') return _listWithin(`cht:${id}`, async () => await media.listClips({ user_id: id, auto_generated: 0, limit: CHANNEL_PAGE_SIZE }, { timeoutMs: 5000 }), track);
    return _listWithin(`chp:${id}`, async () => await require('../media-proxy/lookups').userPastes({ id, username: acct.username }, { limit: CHANNEL_PAGE_SIZE, strict: true }), track);
}
const _count = (n) => (n > 999 ? `${Math.floor(n / 100) / 10}k` : String(n));
async function _channelSectionMeta(username, section, page, identity) {
    const acct = await _channelAccount(username, identity);
    if (!acct || acct.banned) return null;
    page = Math.min(CHANNEL_MAX_PAGE, Math.max(1, Math.floor(Number(page) || 1)));
    const offset = (page - 1) * CHANNEL_PAGE_SIZE;
    const name = acct.displayName;
    const title = SECTIONS[section];
    const read = async () => {
        try {
            if (section === 'videos') return await media.listVods({ user_id: acct.userId, order: 'newest', limit: CHANNEL_PAGE_SIZE, offset }, { timeoutMs: 5000, whole: true });
            if (section === 'clips') return await media.listClips({ channel_user_id: acct.userId, auto_generated: 0, limit: CHANNEL_PAGE_SIZE, offset }, { timeoutMs: 5000 });
            if (section === 'clips-taken') return await media.listClips({ user_id: acct.userId, auto_generated: 0, limit: CHANNEL_PAGE_SIZE, offset }, { timeoutMs: 5000 });
            return await require('../media-proxy/lookups').userPastes({ id: acct.userId, username: acct.username }, { limit: CHANNEL_PAGE_SIZE, offset, strict: true });
        } catch { return null; }
    };
    // The page, whether the channel is live (the listed streams only, as on the channel page) and each tab's count, at once.
    const track = { partial: false };
    const [result, liveRows, ...firsts] = await Promise.all([read(), _settle(() => db.getChannelLiveStreams(acct.userId), LIST_WAIT_MS),
        ...Object.keys(SECTIONS).map((s) => (s === section && page === 1 ? null : _railRead(acct, s, track)))]);
    const rows = ((result && (result.vods || result.clips || result.pastes)) || []).filter(_pub);
    const total = result && Number.isFinite(Number(result.total)) ? Number(result.total) : null;
    const pages = total == null ? null : Math.max(1, Math.ceil(total / CHANNEL_PAGE_SIZE));
    const basePath = `/@${acct.username}?section=${section}`;
    const canonicalPath = page > 1 ? `${basePath}&page=${page}` : basePath;
    const items = rows.map((row) => ({
        url: section === 'pastes' ? pasteHref(row.slug) : videoUrl(section === 'videos' ? 'vod' : 'clip', row.id, null, row.watch_id),
        name: row.title || (section === 'pastes' ? 'Untitled paste' : 'Untitled video'),
        at: isoDate(row.created_at),
    }));
    const ld = [{ '@context': 'https://schema.org', '@type': 'ItemList', name: `${name}'s ${title.toLowerCase()}`, itemListElement: items.map((item, i) => ({ '@type': 'ListItem', position: offset + i + 1, url: abs(item.url), name: clean(item.name, 110) })) }];
    const href = (n) => esc(abs(n > 1 ? `${basePath}&page=${n}` : basePath));
    const hasNext = pages ? page < pages : rows.length === CHANNEL_PAGE_SIZE;
    const pager = `<nav class="pagination ch-list-pager" aria-label="Pages">${page > 1 ? `<a class="btn btn-outline" rel="prev" href="${href(page - 1)}">${glyphs.svg('arrow-left', { size: 16 })} Previous</a>` : ''}<span>Page ${page}${pages ? ` of ${pages}` : ''}</span>${hasNext ? `<a class="btn btn-outline" rel="next" href="${href(page + 1)}">Next ${glyphs.svg('arrow-right', { size: 16 })}</a>` : ''}</nav>`;
    const list = items.length ? `<ol class="ch-list-grid">${rows.map((row, i) => `<li>${_sectionCard(row, section, items[i])}</li>`).join('')}</ol>` : '<p>No items on this page.</p>';
    // The head: the channel's picture and name (its link), live when it is, Follow (the channel page without JavaScript;
    // public/js/channel-list.js follows in place), and the sections as tabs with their counts, this one marked.
    const live = Array.isArray(liveRows) && liveRows.length > 0;
    const channel = esc(abs(`/@${acct.username}`));
    const pic = acct.avatarUrl ? `<img class="ch-list-avatar" src="${esc(abs(acct.avatarUrl))}" alt="" width="56" height="56">`
        : `<span class="ch-list-avatar" aria-hidden="true">${esc(name.slice(0, 1).toUpperCase())}</span>`;
    const counts = Object.keys(SECTIONS).map((s, i) => (s === section && page === 1 ? total : (firsts[i] && Number.isFinite(Number(firsts[i].total)) ? Number(firsts[i].total) : null)));
    const tabs = Object.entries(SECTIONS).map(([s, label], i) => `<a class="ch-list-tab" href="${esc(abs(`/@${acct.username}?section=${s}`))}"${s === section ? ' aria-current="page"' : ''}>${label}${counts[i] != null ? ` <span class="ch-list-n">${_count(counts[i])}</span>` : ''}</a>`).join('');
    const head = `<header class="ch-list-head"><a class="ch-list-who" href="${channel}">${pic}<h1>${esc(name)}<span class="ch-list-sr"> · ${esc(title)}</span></h1></a>`
        + (live ? `<a class="ch-list-live" href="${channel}">Live</a>` : '')
        + `<a class="btn ch-list-follow" href="${channel}" data-follow="${esc(acct.username)}">${glyphs.svg('heart', { size: 16 })} <span>Follow</span></a></header>`
        + `<nav class="ch-list-tabs" aria-label="${esc(name)}'s sections">${tabs}</nav>`;
    const url = page > 1 ? `/@${acct.username}?section=${section}&page=${page}` : basePath;
    return {
        title: `${name} — ${title}, page ${page} | ${SITE_NAME}`, description: `Browse ${name}'s ${title.toLowerCase()} on ${SITE_NAME}.`,
        canonicalPath, robots: page > 1 && !rows.length ? 'noindex,follow' : 'index,follow',
        jsonLd: ld, cacheTtlMs: track.partial ? SHORT_CACHE_MS : CHANNEL_CACHE_MS, ..._owner(acct.subject),
        feeds: channelFeedLinks(acct.username, section, name),
        // Drawn in the site's own page (render: #page-channel-list), with its bar, menu, footer and phone bar; the route
        // loads the channelList feature (public/features.json), not the channel page's.
        channelList: { url, body: `<div class="content-container ch-list-content" data-for="${esc(url)}">${head}${list}${pager}</div>` },
        routePath: `/@${acct.username}?section=${section}`,
        saysLive: live,
    };
}
/** "3 days ago": how long ago, in words (the page is kept a minute, CHANNEL_CACHE_MS). */
function _ago(dt, now = Date.now()) {
    const at = Date.parse(isoDate(dt) || '');
    if (!Number.isFinite(at)) return '';
    const min = Math.floor(Math.max(0, now - at) / 60000);
    const say = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
    if (min < 1) return 'just now';
    if (min < 60) return say(min, 'minute');
    if (min < 1440) return say(Math.floor(min / 60), 'hour');
    if (min < 43200) return say(Math.floor(min / 1440), 'day');
    if (min < 525600) return say(Math.floor(min / 43200), 'month');
    return say(Math.floor(min / 525600), 'year');
}
/** "28 August 2026": the exact day a card's "4 months ago" means (its title). */
const _exactDay = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
/** One card of a channel's section page: the picture (or a paste's first lines), its length, views and age. */
function _sectionCard(row, section, item) {
    const n = Number(row.counts?.views ?? row.view_count ?? row.views);
    const meta = [Number.isFinite(n) && n >= 0 ? `${n.toLocaleString('en-US')} view${n === 1 ? '' : 's'}` : null,
        item.at ? `<time datetime="${esc(item.at)}" title="${esc(_exactDay(item.at))}">${esc(_ago(row.created_at))}</time>` : null].filter(Boolean).join(' · ');
    let thumb, attrs = '';
    if (section !== 'pastes') {
        const len = _fmtDur(row.duration_seconds ?? row.duration);
        thumb = (row.thumbnail_url ? `<img src="${esc(abs(row.thumbnail_url))}" alt="" loading="lazy" decoding="async" width="320" height="180">` : glyphs.svg(section === 'videos' ? 'video' : 'scissors', { size: 32 }))
            + (len ? `<span class="ch-list-len">${esc(len)}</span>` : '');
    } else {
        const preview = require('../../public/js/paste-preview').previewOf(row);
        if (preview) {
            attrs = ` data-ov-preview="${esc(JSON.stringify(preview))}"`;
            const code = preview.kind !== 'text' && preview.kind !== 'markdown';
            thumb = code ? `<span class="ch-list-lang">${esc(preview.language)}</span><code>${esc(preview.lines.slice(0, 5).join('\n'))}</code>`
                : `<span class="ch-list-prose">${esc(clean(preview.lines.join(' '), 220))}</span>`;
            thumb = `<span class="ch-list-lines${code ? ' is-code' : ''}">${thumb}</span>`;
        } else if (row.type === 'screenshot' && row.screenshot_url && _pastePublic(row)) {
            thumb = `<img src="${esc(abs(row.screenshot_url))}" alt="" loading="lazy" decoding="async" width="320" height="180">`;
        } else thumb = glyphs.svg(row.type === 'screenshot' ? 'image' : 'code', { size: 32 });
    }
    return `<a class="ch-list-card" href="${esc(abs(item.url))}"${attrs}><span class="ch-list-thumb">${thumb}</span>`
        + `<span class="ch-list-title">${esc(clean(item.name, 120))}</span>${meta ? `<span class="ch-list-meta">${meta}</span>` : ''}</a>`;
}
/** A paste anyone may open: what its picture may be shown for (an adult or one-read screenshot is not drawn). */
const _pastePublic = (row) => row.visibility === 'public' && !row.locked && !row.burn_after_read && !row.is_nsfw && (row.audience == null || row.audience === 'public');
const CHANNEL_MAX_PAGE = 500;
const CHANNEL_CACHE_MS = 60_000;   // the page says who is live, so it is kept a minute, not five

// The account is the one read a channel page, its twin and its feeds cannot do without: when the database has not
// answered it in ACCOUNT_WAIT_MS, or answered with an error, they answer 503 "try again" at once instead of holding the
// request or saying "not found" (plan 79 OPS-06). A failed read is never "no account" and never "not banned". A late
// answer is dropped; nothing is cached from it.
const ACCOUNT_WAIT_MS = 1500;
class ChannelAccountTimeout extends Error {
    constructor(cause) {
        super(cause ? 'channel account lookup failed' : 'channel account lookup timed out', cause ? { cause } : undefined);
        this.name = 'ChannelAccountTimeout'; this.status = 503;
    }
}
function _accountWithin(read) {
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new ChannelAccountTimeout()), ACCOUNT_WAIT_MS); });
    const answer = Promise.resolve().then(read).catch((err) => { throw new ChannelAccountTimeout(err); });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/** The account behind /@<name>: its channel row, or just the account when it has none yet. Throws ChannelAccountTimeout. */
async function _channelAccount(username, identity) {
    const { ch, user } = await _accountWithin(async () => {
        const ch = await (identity ? db.getPublicChannelByUserId(identity.userId) : db.getChannelByUsername(username)) || null;
        // With no channel row the account row comes straight from its name (one read, not that and then its id again).
        const user = await (identity || ch ? db.getUserById(identity ? identity.userId : ch.user_id) : db.getUserByUsername(username)) || null;
        return { ch, user };
    });
    if (identity && (!user || user.username.toLowerCase() !== username.toLowerCase()
        || (ch && (ch.user_id !== identity.userId || ch.username.toLowerCase() !== username.toLowerCase())))) return null;
    if (!ch && !user) return null;
    return {
        userId: ch ? ch.user_id : user.id,
        username: (ch && ch.username) || user.username,
        displayName: (ch && ch.display_name) || (user && user.display_name) || (ch && ch.username) || user.username,
        avatarUrl: (ch && ch.avatar_url) || (user && user.avatar_url) || null,
        bio: (ch && ch.bio) || (user && user.bio) || '',
        banned: !!(user && (user.is_banned === 1 || user.is_banned === true)),
        channel: ch,
        // Its owner on Network, for the AI training switch (only read while LIVE_AI_TRAINING_SIGNALS is on). That read
        // waits at most ACCOUNT_WAIT_MS too: one that does not answer in time counts as failed, so the page says no.
        ...(aiTraining.enabled() ? { subject: identity ? identity.subject : await _accountWithin(() => aiTraining.subjectOf(ch ? ch.user_id : user.id)).catch(() => null) } : {}),
        // The streamer's offline picture (channels.offline_screen_*, uploaded as /data/offline/<name>.webp): an offline
        // channel page's largest paint, preloaded with the page (2026-11-19).
        offlineImage: ch && ch.offline_screen_type === 'image' && /^\/data\/offline\/[A-Za-z0-9._-]{1,120}$/.test(String(ch.offline_screen_url || '')) ? ch.offline_screen_url : null,
    };
}

async function _channelMeta(username, page = 1, identity) {
    const acct = await _channelAccount(username, identity);
    if (!acct) return null;
    page = Math.min(CHANNEL_MAX_PAGE, Math.max(1, Math.floor(Number(page) || 1)));
    const name = acct.displayName;
    const handle = '@' + acct.username;
    const basePath = `/${handle}`;
    // The overview, the follower count and the live state are extras too (OPS-06: each waited, one after another, for
    // as long as its read hung): they start with the lists below and each waits at most LIST_WAIT_MS.
    // A read that hung or failed is unknown, not empty: the page is kept briefly, and says nothing it did not read.
    let slow = false;
    const extra = async (fn) => {
        const r = await _settle(fn, LIST_WAIT_MS);
        if (_unresolved(r)) { slow = true; return null; }
        return r;
    };
    // What the channel has made: its videos (this page of them), the clips people took of its
    // streams, then what the AI cut from them, labelled (roadmap 33.6: made, then derived).
    const track = { partial: false };
    const offset = (page - 1) * CHANNEL_PAGE_SIZE;
    const [[ov, followerCount, liveRows, linkSet], [vr, cr, ar, tr, pr]] = await Promise.all([Promise.all([
        // Through hidden-streams (overviewShown): an overview written while a stream that is hidden now was public is
        // withheld, and so is one the streamer set to hide, as on the browser's page.
        extra(() => (db.getStreamerOverview ? require('../media-proxy/hidden-streams').overviewShown(acct.userId) : null)),
        extra(() => require('../social/network-follows').followerCount(acct.userId)),
        // The listed live streams only: an unlisted one is shown at its own address, never on the channel page.
        acct.banned ? [] : extra(() => db.getChannelLiveStreams(acct.userId)),
        // The links a viewer can follow the channel on (its OpenVibe profile, the platforms it restreams to, and
        // the links the streamer saved): the same list the channel page renders as pills, for the Markdown twin.
        acct.channel ? extra(() => require('../social/links').channelSocialLinks(acct.channel, db)) : null,
    ]), acct.banned ? [null, null, null, null, null] : Promise.all([
        _railRead(acct, 'videos', track, offset),
        page === 1 ? _railRead(acct, 'clips', track) : null,
        page === 1 ? _listWithin(`cha:${acct.userId}`, async () => await media.listClips({ channel_user_id: acct.userId, auto_generated: 1, limit: 6 }, { timeoutMs: 5000 }), track) : null,
        page === 1 ? _railRead(acct, 'clips-taken', track) : null,
        page === 1 ? _railRead(acct, 'pastes', track) : null,
    ])]);
    const followers = Number(followerCount) || 0;
    const live = Array.isArray(liveRows) ? liveRows : [];
    // Live, offline, or unknown when the live read did not answer: an unknown channel is never drawn as offline
    // (no offline picture, no "offline" anywhere), and the SPA fills the state in from its own read.
    const liveStatus = acct.banned ? 'offline' : !Array.isArray(liveRows) ? 'unknown' : (live.length ? 'live' : 'offline');
    const followLinks = (linkSet && linkSet.links) || [];
    const bio = clean(acct.bio || '', 300);
    const aiShort = clean((ov && (ov.overview_short || ov.overview)) || '', 220);
    const vods = ((vr && vr.vods) || []).filter((v) => _pub(v) && !v.is_recording && v.status !== 'failed');
    const vodTotal = vr && Number.isFinite(Number(vr.total)) ? Number(vr.total) : null;
    const pages = vodTotal != null ? Math.max(1, Math.ceil(vodTotal / CHANNEL_PAGE_SIZE)) : null;
    const clips = ((cr && cr.clips) || []).filter((c) => _pub(c) && !isAiClip(c));
    // An auto-clip follows the recording it was cut from as that recording is now (made private, shared, deleted: gone),
    // as /moments does (content/feed.js). Media's answer waits at most LIST_WAIT_MS; no answer lists none of them.
    const aiClips = await require('../media-proxy/recording-shown').aiClipsShown(((ar && ar.clips) || []).filter((c) => _pub(c) && isAiClip(c)), { waitMs: LIST_WAIT_MS, track });
    const taken = ((tr && tr.clips) || []).filter((c) => _pub(c) && !isAiClip(c));
    const pastes = ((pr && pr.pastes) || []).filter(_pub);
    // A page past the end has nothing on it: not a page to index, and its canonical is page 1.
    const pastEnd = page > 1 && !track.partial && (!vods.length || (pages != null && page > pages));
    const canonicalPath = page > 1 && !pastEnd ? `${basePath}?page=${page}` : basePath;
    const pageLabel = page > 1 ? ` — videos, page ${page}` : '';
    // The bio is the channel's public prose, linked never to the channel itself. Live has no per-channel switch for term
    // links: a page opts out by being noindex (suspended, past the end), and is then left byte for byte. A registry that
    // has not answered yet (or is down) leaves the bio plain and adds no mentions.
    const noindex = !!(acct.banned || pastEnd);
    const linkedBio = _terms().link(esc(bio), { noindex, self: [abs(basePath)] });
    const bioMentions = _terms().jsonLd(linkedBio.mentions);

    const about = clean(bio || aiShort || `${name} (${handle}) streams live on ${SITE_NAME}. Watch their live streams, VODs and clips.`, 200);
    const avatar = acct.avatarUrl ? abs(acct.avatarUrl) : null;
    // A live channel's shared link shows the stream as it is now (16:9) and says so; offline, the avatar. The page is
    // kept a minute (CHANNEL_CACHE_MS), so the card follows the stream going live or ending.
    const liveNow = live.length ? live[0] : null;
    const image = (liveNow && liveNow.thumbnail_url ? abs(liveNow.thumbnail_url) : null) || avatar || DEFAULT_OG_IMAGE;
    const desc = liveNow ? clean(`Live now: ${liveNow.title || `${name} is streaming`}. ${about}`, 200) : about;
    const person = {
        '@type': 'Person', name: clean(name, 80), alternateName: handle, url: abs(basePath),
        image: avatar || undefined,
        description: about,
        interactionStatistic: followers ? { '@type': 'InteractionCounter', interactionType: 'https://schema.org/FollowAction', userInteractionCount: followers } : undefined,
    };
    const lastMade = [vods, clips, taken, pastes].flat().map((row) => isoDate(row && row.created_at)).filter(Boolean).sort().pop();
    const profile = { ...seo.jsonLd.webPage({ type: 'ProfilePage', name: `${name} (${handle})`, url: abs(canonicalPath), dateModified: lastMade, siteUrl: siteRoot() }), mainEntity: person,
        ...(bioMentions.length ? { mentions: bioMentions } : {}) };
    const ld = [profile];
    const liveStart = liveNow && isoDate(liveNow.started_at);
    if (page === 1 && liveNow && liveStart && !acct.banned) {
        ld.push({
            '@type': 'VideoObject', name: clean(liveNow.title || `${name} is streaming`, 110),
            description: desc, url: abs(basePath), embedUrl: abs(basePath),
            ...(liveNow.thumbnail_url ? { thumbnailUrl: [abs(liveNow.thumbnail_url)] } : {}),
            uploadDate: liveStart, startDate: liveStart, isLiveBroadcast: true,
            author: { '@type': 'Person', name: clean(name, 80), url: abs(basePath) },
            creator: { '@type': 'Person', name: clean(name, 80), url: abs(basePath) },
        });
    }
    const mediaRows = [
        ...vods.map((v) => ({ url: videoUrl('vod', v.id, null, v.watch_id), name: v.title || 'Stream recording' })),
        ...[['Clips', clips], ['Clips taken', taken], ['Pastes', pastes]].flatMap(([, rows]) => rows.map((row) => ({
            url: row.slug && row.slug !== undefined && !row.watch_id && !row.id ? pasteHref(row.slug) : (row.slug && pasteHref(row.slug)) || videoUrl('clip', row.id, null, row.watch_id),
            name: row.title || 'Untitled media',
        }))),
    ].filter((r) => r && r.url);
    if (mediaRows.length) {
        ld.push({ '@context': 'https://schema.org', '@type': 'ItemList', name: clean(`${name} (${handle})`, 110),
            itemListElement: mediaRows.map((row, i) => ({ '@type': 'ListItem', position: (page - 1) * CHANNEL_PAGE_SIZE + i + 1, url: abs(row.url), name: clean(row.name, 110) })) });
    }
    ld.push(_breadcrumb([{ name: 'Home', url: '/' }, { name, url: basePath }, ...(page > 1 ? [{ name: `Videos, page ${page}`, url: canonicalPath }] : [])]));

    // The page body, for crawlers and for anyone reading without JavaScript.
    let body = `<article><h1>${esc(`${name} (${handle})`)}</h1>`;
    const facts = [followers ? `${followers} follower${followers === 1 ? '' : 's'} on ${SITE_NAME}` : null];
    if (live.length) {
        const category = clean(require('../streaming/category').shownCategory(live[0]).category || '', 40);
        facts.push(`Live now: ${clean(live[0].title || 'streaming', 100)}${category ? ` · ${category}` : ''}`);
    } else if (liveStatus === 'unknown') facts.push('Live status unknown just now');
    if (facts.filter(Boolean).length) body += `<p class="byline">${esc(facts.filter(Boolean).join(' · '))}</p>`;
    if (acct.banned) body += '<p>This account is suspended.</p>';
    if (bio) body += `<p>${linkedBio.html}</p>`;
    if (page === 1 && ov && ov.overview && String(ov.overview).trim()) {
        body += `<section><h2>AI overview</h2><p class="ai-disclosure">Written by OpenVibe's AI from ${esc(name)}'s past streams.</p><p>${esc(clean(ov.overview, 1200))}</p></section>`;
    }
    body += _itemSection(page > 1 ? `Videos, page ${page}` : 'Videos', vods.map((v) => ({
        url: videoUrl('vod', v.id, null, v.watch_id), name: v.title || 'Stream recording',
        at: isoDate(v.created_at),
        meta: [_fmtDur(v.duration_seconds ?? v.duration), _day(v.created_at)].filter(Boolean).join(' · '),
    })), vods.length || page > 1 ? null : (track.partial ? null : 'No videos yet.'));
    if (vods.length || page > 1) body += _pager(basePath, page, pages, vods.length === CHANNEL_PAGE_SIZE, 'videos');
    if (clips.length) body += _itemSection('Clips', (await Promise.all(clips.map(async (c) => ({ url: videoUrl('clip', c.id, null, c.watch_id), name: c.title || 'Clip', meta: [await _clipperOf(c) ? `clipped by ${await _clipperOf(c)}` : null, _fmtDur(c.duration_seconds ?? c.duration)].filter(Boolean).join(' · ') })))));
    if (taken.length) body += _itemSection('Clips taken', taken.map((c) => ({ url: videoUrl('clip', c.id, null, c.watch_id), name: c.title || 'Clip', at: isoDate(c.created_at), meta: [_day(c.created_at), _fmtDur(c.duration_seconds ?? c.duration)].filter(Boolean).join(' · ') })));
    if (pastes.length) body += _itemSection('Pastes', pastes.map((p) => ({ url: pasteHref(p.slug), name: p.title || 'Paste', at: isoDate(p.created_at), meta: _day(p.created_at) })));
    if (aiClips.length) {
        body += _itemSection('AI Moments', aiClips.map((c) => ({ url: videoUrl('clip', c.id, null, c.watch_id), name: c.title || 'AI clip', meta: ['AI clip', _fmtDur(c.duration_seconds ?? c.duration)].filter(Boolean).join(' · ') })),
            null, `<p class="ai-disclosure">Clips OpenVibe's AI cut from ${esc(name)}'s streams when chat reacted. No one clipped these.</p>`);
    }
    if (followLinks.length) {
        body += `<section><h2>Follow ${esc(name)}</h2><ul>`
            + followLinks.map((l) => `<li><a href="${esc(l.url)}">${esc(l.label || l.name || l.kind)}</a></li>`).join('')
            + '</ul></section>';
    }
    body += `<p><a href="${esc(abs(basePath))}">Visit ${esc(name)}'s channel</a> on ${SITE_NAME}.</p></article>`;

    // The Ask your agent chip (openvibe-shared 4.135.0, plan Z3): the stream while live, the channel offline.
    const askText = liveNow
        ? `About this stream on OpenVibe.Live: ${name} — ${clean(liveNow.title || `${name} is streaming`, 110)}. `
        : `About ${name}'s channel on OpenVibe.Live. `;

    return {
        title: `${name} (${handle})${pageLabel} — ${SITE_NAME}`, description: desc,
        canonicalPath, image, ogType: 'profile',
        robots: noindex ? 'noindex,follow' : 'index,follow',
        jsonLd: ld, snapshot: body, askText,
        // It says who is live (the byline, the description, on every page of it): never sent as a stale copy.
        saysLive: live.length > 0,
        // A live channel's player library starts downloading with the page, not after the stream's data has come back
        // and the player has started (2026-11-19: a live picture took 8-10 s at p75; the library was the last step).
        playerPreload: page === 1 && liveNow && !acct.banned ? (PLAYER_PRELOAD[liveNow.protocol] ? liveNow.protocol : null) : null,
        // The live picture's shape (streaming/live-shape.js): the player box starts in it, so a portrait stream does not
        // lay the page out again a few seconds in (2026-11-28: the chat moved 238 px on phones).
        playerShape: page === 1 && liveNow && !acct.banned ? require('../streaming/live-shape').liveShape(liveNow.thumbnail_url) : null,
        feeds: acct.banned ? null : channelFeedLinks(acct.username, 'videos', name),
        // The channel's own data starts with the page too (CHANNEL_EARLY), and an offline channel's picture with it.
        channelEarly: page === 1 && !acct.banned,
        channelSubject: identity?.subject,
        heroImage: page === 1 && liveStatus === 'offline' && !acct.banned && acct.offlineImage ? acct.offlineImage : null,
        liveStatus,
        rails: page === 1 ? {
            'ch-vods-grid': _channelRailHtml(vods, 'vod'),
            'ch-clips-of-grid': _channelRailHtml(clips, 'clip'),
            'ch-clips-grid': _channelRailHtml(taken, 'clip'),
            'ch-pastes-grid': _channelRailHtml(pastes, 'paste'),
        } : null,
        railCounts: page === 1 ? {
            videos: vodTotal ?? vods.length,
            clips: Number(cr?.total) || clips.length,
            'clips-taken': Number(tr?.total) || taken.length,
            pastes: Number(pr?.total) || pastes.length,
        } : null,
        channelUsername: acct.username,
        ..._owner(acct.subject),
        cacheTtlMs: track.partial || slow ? SHORT_CACHE_MS : CHANNEL_CACHE_MS,
    };
}

/** "Page 2 of 5" with newer/older links (?page=N), the crawlable form of the channel's video list. */
function _pager(basePath, page, pages, maybeMore, noun) {
    const href = (n) => esc(abs(n > 1 ? `${basePath}?page=${n}` : basePath));
    const parts = [];
    if (page > 1) parts.push(`<a rel="prev" href="${href(page - 1)}">Newer ${noun}</a>`);
    parts.push(`Page ${page}${pages ? ` of ${pages}` : ''}`);
    if (pages ? page < pages : maybeMore) parts.push(`<a rel="next" href="${href(page + 1)}">Older ${noun}</a>`);
    return `<nav class="pagination" aria-label="Pages">${parts.join(' · ')}</nav>`;
}
/** A heading and a list of links with their details; `empty` when there is nothing, `intro` above. */
function _itemSection(heading, items, empty = null, intro = '') {
    if (!items.length && !empty) return '';
    const li = items.map((it) => `<li><a href="${esc(abs(it.url))}">${esc(clean(it.name, 120))}</a>${it.meta ? ` — ${it.at ? `<time datetime="${esc(it.at)}">${esc(it.meta)}</time>` : esc(it.meta)}` : ''}</li>`).join('');
    return `<section><h2>${esc(heading)}</h2>${intro}${items.length ? `<ul>${li}</ul>` : `<p>${esc(empty)}</p>`}</section>`;
}
/** What a page says when a list behind it did not answer in time: the page is real, the list comes back soon. */
function _slowNote(selfPath, what, more = '') {
    return `<p class="muted">We could not load ${esc(what)} just now. <a href="${esc(abs(selfPath))}">Try again</a> in a minute${more}.</p>`;
}
const _day = (dt) => { const d = isoDate(dt); return d ? d.slice(0, 10) : null; };
/** A person's clip's clipper, from Live's accounts (Media rows carry ids only). */
async function _clipperOf(c) { return c.display_name || c.username || _nameOf(await _channelOwner(c.user_id)); }

// The Rundown (server/rundown/): what streamers talked about, written up by the desk. The front page and the topic index
// are collection pages people browse, so they are indexed; a topic, an episode and a streamer's page are AI-written text
// about real people, so they are noindex,follow, like the AI recap and the Wiki's AI pages until a person reviews them.
/**
 * A filtered or searched view of The Rundown is never indexed: the words a reader typed and the filters they
 * picked would give a crawler an endless space of the same page. The canonical points at the nearest page a
 * crawler may keep: the plain front page, the one streamer's page or the one topic's page (design 2026-11-06).
 */
function _rundownCanonical(p, query) {
    const q = query || {};
    const has = (k) => String(q[k] || '').trim() !== '';
    const filters = ['q', 'streamer', 'topic', 'when', 'show', 'sort', 'video', 'following', 'mentions', 'kind'].filter(has);
    if (!filters.length) return null;
    let m;
    if ((m = p.match(/^\/rundown\/t\/([a-z0-9-]{1,80})$/))) return '/rundown/t/' + m[1];
    if ((m = p.match(/^\/rundown\/(?:s\/)?([A-Za-z0-9_.-]{1,64})$/))) return '/rundown/' + m[1];
    if (filters.length === 1 && filters[0] === 'topic') {
        const slug = String(q.topic || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 80);
        if (slug) return '/rundown/t/' + slug;
    }
    if (filters.length === 1 && filters[0] === 'streamer') {
        const name = String(q.streamer || '').split(',')[0].trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
        if (name) return '/rundown/' + name;
    }
    return '/rundown';
}

/** The parts of a query that change a Rundown page's head. The words of a search do not: every search has the
 *  same head (noindex, and the canonical of the plain page). */
function _rundownKey(query) {
    const q = query || {};
    const parts = [];
    for (const k of ['topic', 'streamer', 'show', 'kind']) if (String(q[k] || '').trim()) parts.push(k + '=' + String(q[k]).trim().slice(0, 80));
    for (const k of ['q', 'when', 'sort', 'video', 'following', 'mentions']) if (String(q[k] || '').trim()) parts.push(k);
    return parts.join('&');
}
/**
 * An episode's share image (og:image): the picture its cards show (rundown_pictures, 1200×630, docs/rundown.md), as
 * the card in a chat or a feed. That is read.js's rule (EPISODE_COLS picture_url): the stored picture, kept through a
 * remake until the new one replaces it, none when the words were refused. The Rundown's generic card stays when there
 * is none yet, when it was refused, when the stream or its channel is NSFW (the cards never show those either), when
 * that check cannot be made, or when the stored address is not a web address.
 *
 * _pictureNow reads all of that in one query. A kept head that carries a picture asks it again on every hit
 * (`recheck`): a stream or channel marked NSFW, a refused remake or a new picture replacing it changes the head at
 * once, not when the five minutes run out. Throws when it cannot be read; the callers read that as "no picture".
 */
async function _pictureNow(streamId) {
    const row = await db.get(`SELECT p.media_url, s.is_nsfw, COALESCE(c.force_nsfw, 0) AS channel_force_nsfw FROM streams s
        LEFT JOIN channels c ON c.user_id = s.user_id LEFT JOIN rundown_pictures p ON p.stream_id = s.id AND p.media_url IS NOT NULL AND p.status <> 'refused' WHERE s.id = ?`, [streamId]);
    if (!row || !row.media_url || Number(row.is_nsfw) || Number(row.channel_force_nsfw)) return null;
    const url = media.publicUrl(String(row.media_url));
    return url && /^https?:\/\/[^\s"'<>]+$/i.test(url) ? url : null;
}
// Each ask waits at most LIST_WAIT_MS, as the Rundown's other reads (OPS-06): one that stalls or fails is "no picture".
// It is one of the page's bounded reads (_pageRead, #1827): while one ask for a stream hangs, no second one is started
// for it (a kept head's recheck, the head built again after it, the next visitor's): they are "no picture" at once.
async function _picturePageRead(streamId) {
    const r = await _pageRead(`rp:${streamId}`, async () => ({ url: await _pictureNow(streamId) }), LIST_WAIT_MS);
    return r && r !== UNAVAILABLE && typeof r.url === 'string' ? r.url : null;
}
async function _episodePicture(d) {
    if (!(d && d.episode && d.episode.picture_url && d.stream)) return null;
    return await _picturePageRead(d.stream.id);
}
async function _rundownMeta(p, query, page = 1, includeToday = true) {
    const read = require('../rundown/read');
    const crumbs = [{ name: 'Home', url: '/' }, { name: 'The Rundown', url: '/rundown' }];
    const base = { image: shareCard('live-rundown'), ogType: 'website' };
    let m;
    const combo = _rundownCanonical(p, query);
    if (combo) {
        const plain = await _rundownMeta(p, null, page, false);
        if (!plain || plain.unavailable) return plain;
        return { ...plain, canonicalPath: combo, robots: 'noindex,follow', jsonLd: [], snapshot: null };
    }
    if (p === '/rundown') {
        // Its reads start together and each waits at most LIST_WAIT_MS (OPS-06: a stalled database held the page for
        // as long as it hung). Without them the page keeps its heading, what it is and its links, and is kept briefly.
        const today = require('../rundown/today');
        // The page is partial when any of them did not answer (hung or failed), not only the feed: a page drawn without
        // its trending topics or its Today card is kept briefly too, so the missing part fills in soon.
        const got = await Promise.all([
            _settle(() => read.home({}), LIST_WAIT_MS),
            _settle(() => require('../rundown/browse').browse({ page }), LIST_WAIT_MS),
            includeToday && page === 1 ? _settle(() => today.get(new Date().toISOString().slice(0, 10)), LIST_WAIT_MS) : null,
        ]);
        const partial = got.some(_unresolved) || !got[1];
        const [home, feed, card] = got.map((v) => (_unresolved(v) ? null : v));
        const topics = (home && home.trending || []).map((t) => t.title);
        const eps = (home && home.streams || []).filter((x) => x.episode).map((x) => ({ title: x.episode.title, stream_id: x.stream_id }));
        const title = 'The Rundown — What Streamers Talked About';
        const desc = clean(`Topics, takes and episodes from OpenVibe.Live streams, in the streamers' own words.${topics.length ? ` Trending: ${topics.slice(0, 4).join(', ')}.` : ''}`, 200);
        const takes = feed && feed.takes || [];
        const episodes = feed && feed.episodes || [];
        // The AI Today card (server/rundown/today.js): the day in a few sentences, each highlight a link to its take.
        let todayHtml = '';
        try { todayHtml = card ? today.ssrHtml(card) : ''; } catch { todayHtml = ''; }
        const mast = `<header class="rd-mast"><h1 class="rd-title">The Rundown</h1><p class="rd-tagline">${esc(desc)}</p></header>`;
        const body = feed ? `${mast}${todayHtml}<main class="rd-ssr-feed"><h2 class="rd-h2">Latest takes</h2>${takes.map((s) => `<article class="rd-card rd-take"><p class="rd-meta">${esc(s.user && (s.user.display_name || s.user.username) || '')} · ${esc(s.topic && s.topic.title || '')}</p><h3 class="rd-h3"><a href="/rundown/e/${s.stream_id}#rd-take-${s.id}">${esc(s.title)}</a></h3><p class="rd-what">${esc((s.quotes && s.quotes[0] && s.quotes[0].text) || s.what || '')}</p></article>`).join('')}<h2 class="rd-h2">Episodes</h2>${episodes.map((e) => `<article class="rd-card rd-episode"><h3 class="rd-h3"><a href="/rundown/e/${Number(e.stream_id)}">${esc(e.title)}</a></h3><p class="rd-logline">${esc(e.logline || '')}</p></article>`).join('')}${feed.next_page ? `<a class="rd-next" rel="next" href="/rundown?page=${feed.next_page}">More takes and episodes</a>` : ''}</main>`
            : `${mast}<main class="rd-ssr-feed">${_slowNote(page > 1 ? `/rundown?page=${page}` : '/rundown', 'the latest takes and episodes', `, or read <a href="${esc(abs('/docs/rundown'))}">how The Rundown works</a>`)}</main>`;
        return { ...base, title: `${title} | ${SITE_NAME}`, description: desc, canonicalPath: page > 1 ? `/rundown?page=${page}` : '/rundown', robots: 'index,follow', rundownBody: body,
            ...(partial ? { cacheTtlMs: SHORT_CACHE_MS, partial: true } : {}),
            jsonLd: [seo.jsonLd.webPage({ type: 'CollectionPage', name: title, url: abs('/rundown'), description: desc, siteUrl: siteRoot() }),
                ...(takes.length ? [seo.jsonLd.itemList('Latest takes', takes.map((s) => ({ name: clean(s.title, 110), url: abs(`/rundown/e/${s.stream_id}#rd-take-${s.id}`) })))] : []),
                ...(episodes.length ? [seo.jsonLd.itemList('Latest episodes', episodes.map((e) => ({ name: clean(e.title, 110), url: abs(`/rundown/e/${e.stream_id}`) })))] : []),
                _breadcrumb(crumbs)],
            snapshot: page === 1 && body ? body : null };
    }
    if (p === '/rundown/topics') {
        const plain = await _rundownMeta('/rundown', null, page, false);
        if (plain) return { ...plain, canonicalPath: '/rundown', robots: 'noindex,follow', jsonLd: [], snapshot: null };
        let list = [];
        try { list = (await read.topics({})).topics; } catch { list = []; }
        const desc = clean(`Every topic streamers on OpenVibe.Live talked about, with each streamer's take.${list.length ? ` Lately: ${list.slice(0, 5).map((t) => t.title).join(', ')}.` : ''}`, 200);
        return { ...base, title: `Topics — The Rundown | ${SITE_NAME}`, description: desc, canonicalPath: '/rundown/topics', robots: 'index,follow',
            jsonLd: [seo.jsonLd.webPage({ type: 'CollectionPage', name: 'Topics', url: abs('/rundown/topics'), description: desc, siteUrl: siteRoot() }), _breadcrumb([...crumbs, { name: 'Topics', url: '/rundown/topics' }])] };
    }
    if ((m = p.match(/^\/rundown\/t\/([a-z0-9-]{1,80})$/))) {
        const d = await _pageRead(`rt:${m[1]}`, () => read.topic(m[1]));
        if (d === UNAVAILABLE) return _unavailableMeta(`/rundown/t/${m[1]}`, 'The Rundown', 'this topic', RUNDOWN_LINKS);
        if (!d) return null;
        const t = d.topic;
        const desc = clean(t.summary || t.headline || `${t.streamers} streamer${t.streamers === 1 ? '' : 's'} on ${t.title}.`, 200);
        return { ...base, title: `${clean(t.title, 80)} — The Rundown | ${SITE_NAME}`, description: desc, canonicalPath: `/rundown/t/${t.slug}`, robots: 'index,follow',
            jsonLd: [seo.jsonLd.webPage({ name: clean(t.title, 110), url: abs(`/rundown/t/${t.slug}`), description: desc, siteUrl: siteRoot() }), _breadcrumb([...crumbs, { name: 'Topics', url: '/rundown/topics' }, { name: t.title, url: `/rundown/t/${t.slug}` }])],
            snapshot: `<article><h1>${esc(clean(t.title, 110))}</h1><p>${esc(desc)}</p><p><a href="${esc(abs('/rundown/topics'))}">Every topic</a> · <a href="${esc(abs('/rundown'))}">The Rundown</a></p></article>` };
    }
    if ((m = p.match(/^\/rundown\/e\/(\d{1,12})$/))) {
        const d = await _pageRead(`re:${m[1]}`, () => read.episode(m[1]));
        if (d === UNAVAILABLE) return _unavailableMeta(`/rundown/e/${Number(m[1])}`, 'The Rundown', 'this episode', RUNDOWN_LINKS);
        if (!d) return null;
        const who = d.stream.user ? (d.stream.user.display_name || d.stream.user.username) : 'A streamer';
        const title = d.episode ? d.episode.title : `${who}'s stream`;
        const desc = clean((d.episode && (d.episode.logline || d.episode.recap)) || `What ${who} talked about on stream.`, 200);
        const picture = await _episodePicture(d);
        const streamId = d.stream.id;
        const recheck = picture ? async () => (await _picturePageRead(streamId)) === picture : undefined;
        return { ...base, ...(picture ? { image: picture, recheck } : {}), title: `${clean(title, 80)} — ${clean(who, 40)} | The Rundown`, description: desc, canonicalPath: `/rundown/e/${d.stream.id}`, robots: 'noindex,follow',
            jsonLd: [_breadcrumb([...crumbs, { name: title, url: `/rundown/e/${d.stream.id}` }])] };
    }
    if ((m = p.match(/^\/rundown\/(?:s\/)?([A-Za-z0-9_.-]{1,64})$/))) {
        const d = await _pageRead(`rs:${m[1].toLowerCase()}`, () => read.streamer(m[1]));
        if (d === UNAVAILABLE) return _unavailableMeta(`/rundown/${encodeURIComponent(m[1])}`, 'The Rundown', "this streamer's page", RUNDOWN_LINKS);
        if (!d) return null;
        const who = d.user.display_name || d.user.username;
        const desc = clean(d.opted_out ? `${who} keeps themselves out of The Rundown.` : `What ${who} talks about on stream: ${d.topics.slice(0, 5).map((t) => t.title).join(', ') || 'episodes and takes'}.`, 200);
        return { ...base, title: `${clean(who, 40)} — The Rundown | ${SITE_NAME}`, description: desc, canonicalPath: `/rundown/${encodeURIComponent(d.user.username)}`, robots: 'index,follow',
            jsonLd: [_breadcrumb([...crumbs, { name: who, url: `/rundown/${encodeURIComponent(d.user.username)}` }])] };
    }
    return null;
}

// A head built from a stream's words is kept no longer than hidden-streams.js keeps its answer. It is never sent as a
// last good copy (noStaleCopy): when Media or the database does not answer, nothing says the stream is still everyone's.
const HIDDEN_CHECK_MS = 60_000;

// After-show report: /recap/:streamId
// The AI-written report is an AI Moment: labelled, attributed to no person (the streamer did not
// write it), noindex,follow and canonical to the stream's VOD when there is one. A template report
// (stats only, no model) is not AI writing and keeps its own indexable page; it has no Person
// author either, since the streamer did not write that one.
async function _recapMeta(streamId) {
    // A report a stranger may not read tells nothing in the page head either (recap.shownToEveryone). The check is part
    // of the page's one bounded read, so a stalled check is the unavailable page (which names nobody), not a wait.
    const recap = require('../recap/recap');
    const r = await _pageRead(`rc:${streamId}`, async () => {
        const found = await recap.getRecap(streamId);
        // Asked of the stored report the page would show (exact), so a broadcast that resumes past it does not approve it.
        if (found && !(found.stream && await recap.shownToEveryone(found.stream.id, { exact: true }).catch(() => false))) return null;
        // Its headline, summary and tags name only clips Media lists as public now (withClipsNow; Media silent: none),
        // as on the report page: crawlers, link previews and the Markdown twin read this head. And the recording's picture
        // as Media names it now (a name stored before it was made private is gone).
        return found && await recap.vodPictureNow(await recap.withClipsNow(found));
    });
    if (r === UNAVAILABLE) return _unavailableMeta(`/recap/${streamId}`, 'After-show report', 'this report', [['/moments', 'AI Moments'], ['/content', 'Content']]);
    if (!r) return null;
    const ai = r.ai === true || Number(r.ai) === 1;
    const name = r.streamer.display_name || r.streamer.username;
    const title = clean(`${r.write.headline || r.stream.title}`, 90);
    const desc = clean(ai
        ? `AI-written after-show report on ${name}'s stream "${r.stream.title}". ${r.write.summary || ''}`
        : (r.write.summary || `After-show report for ${name}'s stream "${r.stream.title}" on ${SITE_NAME}.`), 200);
    const image = r.vod && r.vod.thumbnail_url ? media.publicUrl(r.vod.thumbnail_url) : (r.streamer.avatar_url ? abs(r.streamer.avatar_url) : DEFAULT_OG_IMAGE);
    const selfPath = `/recap/${streamId}`;
    const source = ai && r.vod ? await _sourceMoment(r.vod.id, 0) : null;
    const article = {
        ...seo.jsonLd.article({ headline: title, url: abs(selfPath), description: desc, image: [image], datePublished: isoDate(r.stream.ended_at) || undefined }),
        keywords: ai ? AI_KEYWORDS : undefined,
        isBasedOn: source ? abs(source.path) : undefined,
        publisher: { '@type': 'Organization', name: SITE_NAME, url: baseUrl() },
    };
    const byline = `${ai ? 'AI recap · from' : 'Report on'} ${name}'s stream · ${Math.round((r.stream.duration_seconds || 0) / 60)} min · grade ${r.write.grade}`;
    const extraHtml = (ai ? '<p class="ai-disclosure">Written automatically by OpenVibe\'s after-show report workflow from the stream\'s stats, chat and transcript. The streamer did not write it.</p>' : '')
        + `<p class="source">${source ? `<a href="${esc(abs(source.path))}">Watch the stream</a> · ` : ''}<a href="${esc(abs(`/@${r.streamer.username}`))}">${esc(name)}'s channel</a></p>`;
    const snapshot = _detailSnapshot({ title: `After-show report: ${r.stream.title}`, byline, desc, extraHtml, overview: r.write.summary, transcript: null, canonicalPath: selfPath, watchLabel: 'Read the report' });
    return {
        title: `${title} — ${ai ? 'AI recap of ' : ''}${name}'s stream${ai ? '' : ' report'} | ${SITE_NAME}`, description: desc,
        canonicalPath: source ? source.path : selfPath, ogUrlPath: selfPath, image, ogType: 'article',
        robots: ai ? AI_ROBOTS : 'index,follow', cacheTtlMs: HIDDEN_CHECK_MS, noStaleCopy: true,
        ...(aiTraining.enabled() ? _owner(await aiTraining.subjectOf(r.streamer.id)) : {}),
        jsonLd: [article, _breadcrumb([{ name: 'Home', url: '/' }, { name, url: `/@${r.streamer.username}` }, { name: ai ? 'AI recap' : 'Report', url: selfPath }])],
        snapshot,
    };
}

// A crawlable <section> listing media items with real detail (title, streamer, meta).
function _mediaSection(heading, items) {
    if (!items || !items.length) return '';
    const li = items.map(it => {
        const bits = [];
        if (it.by) bits.push('by ' + esc(it.by));
        if (it.meta) bits.push(esc(it.meta));
        return `<li><a href="${esc(abs(it.url))}">${esc(clean(it.name, 120))}</a>${bits.length ? ' — ' + bits.join(' · ') : ''}${it.desc ? `<br><small>${esc(clean(it.desc, 160))}</small>` : ''}</li>`;
    }).join('');
    return `<section><h2>${esc(heading)}</h2><ul>${li}</ul></section>`;
}
// m:ss, or h:mm:ss from an hour up; '' for nothing.
function _fmtDur(sec) {
    sec = Math.floor(Number(sec) || 0);
    if (!sec) return '';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

async function _homeMeta() {
    // Going live from the browser (no OBS, no downloads, no follower minimum) leads: it is what people ask
    // search engines and AI assistants for, and what they recommend OpenVibe.Live for (2026-09-28).
    const title = 'OpenVibe.Live — Free Live Streaming From Your Browser, With or Without OBS';
    const description = 'Free live streaming from your browser or phone, with or without OBS: sub-second WebRTC, WHIP, free RTMP and JSMPEG. No downloads, no follower minimum. Open source, with chat, VODs, clips and multistreaming to Twitch, YouTube and Kick.';

    // Each read waits at most LIST_WAIT_MS, all at once: a slow upstream leaves its part out, never the page. Live's own
    // database counts as one (OPS-06): a stalled pool held the home's first byte for every read in turn, while the
    // heading, the go-live steps and the docs links below need none of them. A read that timed out, failed or came back
    // empty-handed is UNKNOWN, not "nothing there": it sets `partial` (the page is cached for SHORT_CACHE_MS, so it fills
    // in soon) and the page makes no claim about it. Only a read that answered says there is nothing live.
    const track = { partial: false };
    const settle = async (promise) => {
        let failed = false;
        const r = await _within(Promise.resolve(promise).catch(() => { failed = true; return null; }), LIST_WAIT_MS);
        if (r === _TIMED_OUT || r == null || failed) { track.partial = true; return null; }
        return r;
    };
    // Pull the actual live content so the source has real, crawlable text. The home page is the owner's clean
    // page (L1): a stream labelled 18+ is never listed here, whatever a viewer's prefs say.
    const liveRead = settle((async () => require('../streaming/media-seen').withMedia(await db.getListedStreams() || []).filter((s) => !(require('../labels').labelsOf(s).labels.includes('18+'))).slice(0, 12))());
    // VODs, clips and pastes are counted by the services that hold them (Media, Community), not Live's frozen tables.
    // The viewer count is its own bounded read: when it stalls the stored sum stays and the stats still render.
    const statsRead = settle((async () => ({ ...await db.getHomeStats() }))());
    // Whether OpenVibe is taking money at all: Billing's answer, the same gate the browser board uses. No answer
    // counts as closed, so the board carries no money figure while payments are off.
    const paymentsRead = settle((async () => await require('../monetization/payments').open())());
    const viewersRead = settle((async () => await require('../streaming/viewer-totals').liveTotal())());
    let [live, homeStats, viewersNow, vods, clips, pastes, paymentsOpen] = await Promise.all([liveRead, statsRead, viewersRead, settle(_vodList(12)), settle(_clipList(12)), settle(_pasteList(12)), paymentsRead]);
    if (homeStats) homeStats.paymentsOpen = paymentsOpen === true;
    const liveKnown = Array.isArray(live);
    live = live || []; vods = (vods || []).filter(_pub); clips = (clips || []).filter(_pub); pastes = pastes || [];
    if (homeStats && viewersNow != null) homeStats.viewersNow = viewersNow;
    // The second round, all at once under one bound: the archive counts (they need the stats) and the names of the
    // channels behind the VODs and clips. Reads here used to follow one another (5.76 s against a 4 s budget).
    const named = (row) => row.display_name || row.username;
    const ownerIds = [...new Set([...vods, ...clips].filter((row) => !named(row) && row.user_id != null && row.user_id !== '').map((row) => row.user_id))];
    const [stats, owners] = await Promise.all([
        homeStats ? settle(require('../media-proxy/lookups').withArchiveStats(homeStats)) : null,
        Promise.all(ownerIds.map(async (id) => [id, _nameOf(await settle(_channelOwner(id)))])),
    ]);
    const ownerOf = new Map(owners);
    const ownerName = (row, id) => named(row) || ownerOf.get(id) || null;

    const liveItems = live.map(s => ({ url: `/@${s.username}`, name: s.title || `${s.display_name || s.username} live`, by: s.display_name || s.username, meta: s.category || 'live' }));
    const vodItems = (vods.map(v => ({ url: videoUrl('vod', v.id, null, v.watch_id), name: v.title || 'VOD', by: ownerName(v, v.user_id), meta: _fmtDur(v.duration_seconds || v.duration), desc: v.ai_overview_short })));
    const clipItems = (clips.map(c => ({ url: videoUrl('clip', c.id, null, c.watch_id), name: c.title || 'Clip', by: ownerName(c, c.user_id), meta: _fmtDur(c.duration_seconds || c.duration) })));
    const pasteItems = pastes.map(x => ({ url: pasteHref(x.slug), name: x.title || 'Paste', by: x.username || 'anon', meta: x.type === 'screenshot' ? 'image' : (x.language || 'text') }));

    const statLine = stats ? `<p>${SITE_NAME} hosts ${stats.streamers || 0} streamers, ${stats.vods || 0} VODs, ${stats.clips || 0} clips, ${stats.pastes || 0} pastes.</p>` : '';
    const snapshot =
        `<h1>${SITE_NAME} — go live from your browser, no OBS needed</h1>` +
        `<p>${esc(description)}</p>` +
        '<section><h2>Go live in your browser</h2><ol>' +
        '<li>Open openvibe.live in Chrome, Edge, Firefox or Safari — on a Chromebook, laptop or phone.</li>' +
        '<li>Sign in or make an account; your channel exists right away.</li>' +
        '<li>Press Go Live and allow your camera and microphone.</li>' +
        '<li>Add a title and start: you are live with your own channel and chat.</li>' +
        '</ol><p>No OBS, no plug-ins, no capture card, and no follower, subscriber or past-stream requirement. ' +
        `<a href="${abs('/docs/go-live-in-your-browser')}">How browser streaming works</a> · ` +
        `<a href="${abs('/docs/broadcasting')}">OBS, RTMP, WHIP and ffmpeg</a></p></section>` +
        statLine +
        // Only a read that answered may say nobody is live; an unanswered one leaves the section out.
        (liveItems.length ? _mediaSection('Live now', liveItems) : liveKnown ? '<section><h2>Live now</h2><p>No one is streaming right now — be the first to go live.</p></section>' : '') +
        _mediaSection('Recent VODs', vodItems) +
        _mediaSection('Recent clips', clipItems) +
        _mediaSection('Recent pastes', pasteItems);

    // Rich JSON-LD: WebSite + one ItemList per section of the snapshot, named by that section's visible
    // heading (structured data names what a visitor sees; the browser check compares them).
    const itemList = (name, items) => seo.jsonLd.itemList(name, items.slice(0, 10).map((it) => ({ url: abs(it.url), name: clean(it.name, 110) })));
    const mediaSections = [['Live now', liveItems], ['Recent VODs', vodItems], ['Recent clips', clipItems]];
    const shownMedia = mediaSections.find(([, items]) => items.some((it) => it && it.url));
    const lists = shownMedia ? [itemList(shownMedia[0], shownMedia[1])] : [];
    const jsonLd = [
        seo.jsonLd.website({ name: SITE_NAME, url: siteRoot(), description: clean(description, 300) }),
        {
            ...seo.jsonLd.softwareApp({ name: SITE_NAME, url: baseUrl(), category: 'MultimediaApplication',
                description: 'Live streaming you start from a web browser: no OBS, no downloads and no follower minimum.' }),
            browserRequirements: 'A current Chrome, Edge, Firefox or Safari with camera and microphone access',
            featureList: [
                'Go live from the browser with no OBS or other software (WebRTC, under one second of delay)',
                'No follower, subscriber or past-stream requirement to go live',
                'Works on Chromebooks, laptops and phones',
                'Screen, window and tab sharing with a camera picture-in-picture',
                'Free RTMP streaming from OBS, Streamlabs, vMix or ffmpeg, and WHIP ingest',
                'JSMPEG playback that works in nearly any browser, in-game (CEF) and embedded browsers included',
                'Phone live streaming from the mobile browser, front or back camera',
                'Live chat, VODs, clips and restreaming to Twitch, YouTube and Kick',
                'Open source and community run',
            ],
            isAccessibleForFree: true,
            offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD', availability: 'https://schema.org/InStock', url: baseUrl() },
        },
        // The OpenVibe organisation every site names (openvibe-shared/seo); sameAs is how a search
        // engine learns these properties are one brand rather than unrelated sites sharing a name.
        seo.jsonLd.organization({
            description: 'An open-source network of live streaming, media and developer tools, built and run by the people who use it.',
            sameAs: ['https://github.com/OpenVibers', 'https://discord.gg/M6MuRUaeJj', 'https://openvibe.tools', 'https://openvibe.network', baseUrl()],
        }),
        ...lists,
    ];
    // The hero's first AI-moment frame is put in when the page is sent (_homeHeroFrame), never kept with this cached page.
    return { title, description, canonicalPath: '/', image: DEFAULT_OG_IMAGE, ogType: 'website', robots: 'index,follow', jsonLd, snapshot, homeStats, liveNow: liveKnown ? live.length : null, saysLive: live.length > 0, cacheTtlMs: track.partial ? SHORT_CACHE_MS : undefined };
}

/** The site glossary from the network term registry (plan-link-graph-1218 piece 7): indexable, with DefinedTerm JSON-LD. */
function _glossaryMeta(g) {
    const glossary = require('./glossary');
    const terms = Array.isArray(g && g.terms) ? g.terms : [];
    const fallbackSummary = glossary.DEFAULT_SUMMARY || 'Official page on the OpenVibe network.';
    const b = baseUrl();
    const description = 'OpenVibe.Live glossary: the OpenVibe sites, tools and streaming terms linked across the network, each with a plain summary and its official page.';
    const ld = {
        '@context': 'https://schema.org', '@type': 'DefinedTermSet', '@id': `${b}/glossary#termset`,
        name: 'OpenVibe.Live glossary', url: `${b}/glossary`, description,
        ...(terms.length ? { hasDefinedTerm: terms.map((t) => ({
            '@type': 'DefinedTerm', '@id': `${b}/glossary#${encodeURIComponent(t.id)}`, name: clean(t.label, 120),
            description: clean(t.summary || fallbackSummary, 240), url: t.url, ...(t.sameAs ? { sameAs: t.sameAs } : {}),
        })) } : {}),
    };
    const items = terms.map((t) => `<div class="glossary-term"><dt><a href="${esc(t.url)}" rel="noopener">${esc(t.label)}</a></dt>`
        + `<dd>${esc(t.summary || fallbackSummary)}</dd></div>`).join('');
    const snapshot = `<article class="glossary-page"><h1>OpenVibe.Live glossary</h1>`
        + `<p>${esc(description)}</p>`
        + (terms.length ? `<dl class="glossary-list">${items}</dl>` : '<p>The glossary is being rebuilt from the OpenVibe term registry. Try again in a few minutes.</p>')
        + '<p>Every term links to its official page on the OpenVibe network. See also the <a href="https://openvibe.network/agents">OpenVibe network for agents</a> and <a href="/llms.txt">llms.txt</a>.</p>'
        + '</article>';
    // Use the singleton's actual expiry, including the stale cutoff. Keep the
    // absolute limit so rendering HTML cannot restart the glossary's clock.
    const checkedAt = Date.now();
    const cacheTtlMs = terms.length ? Math.min(CACHE_TTL_MS, glossary.cacheTtlMs(g)) : 0;
    return {
        title: `Glossary — ${SITE_NAME}`, description, canonicalPath: '/glossary', ogType: 'website', robots: 'index,follow',
        jsonLd: [ld, _breadcrumb([{ name: 'Home', url: '/' }, { name: 'Glossary', url: '/glossary' }])],
        snapshot, cacheTtlMs, cacheExpiresAt: checkedAt + cacheTtlMs, registryExpiresAt: glossary.registryExpiresAt(g),
    };
}

/**
 * A list page. `itemsFn` gives an array, or { items, more } for a paged list (page N of it: ?page=N,
 * self-canonical, with newer/older links; a page past the end is not rendered here).
 */
async function _listMeta(slug, label, description, itemsFn, { page = 1 } = {}) {
    let items = [], more = null;
    // The list waits at most LIST_WAIT_MS (OPS-06: the Content and Moments feeds waited up to their 4 s source deadline,
    // and forever on a stalled row lookup). Without it the page keeps its heading, text and links, and is kept briefly.
    // A list that hung, failed, answered nothing or came back incomplete is unavailable, not empty: it says so, apart
    // from a list that is really empty ("No content yet.").
    const got = await _settle(itemsFn, LIST_WAIT_MS);
    const partial = _unresolved(got) || got == null || (typeof got === 'object' && !Array.isArray(got) && got.incomplete === true);
    if (Array.isArray(got)) items = got.slice(0, 24);
    else if (got && typeof got === 'object') { items = (got.items || []).slice(0, 24); more = Boolean(got.more); }
    if (page > 1 && !items.length && !partial) return null;
    const what = /^[A-Z][a-z]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label;
    const basePath = '/' + slug;
    const selfPath = page > 1 ? `${basePath}?page=${page}` : basePath;
    const pageLabel = page > 1 ? `, page ${page}` : '';
    const list = {
        ...seo.jsonLd.webPage({ type: 'CollectionPage', name: `${label}${pageLabel} — ${SITE_NAME}`, url: abs(selfPath), description, siteUrl: siteRoot() }),
        mainEntity: {
            '@type': 'ItemList',
            itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: (page - 1) * 24 + i + 1, url: abs(it.url), name: clean(it.name, 110) })),
        },
    };
    let snapshot = `<h1>${esc(label)} on ${SITE_NAME}${page > 1 ? ` — page ${page}` : ''}</h1><p>${esc(description)}</p>` +
        _mediaSection(page > 1 ? `${label}, page ${page}` : `Latest ${label.toLowerCase()}`, items);
    if (partial) snapshot += _slowNote(selfPath, `the latest ${what}`);
    else if (!items.length) snapshot += `<p>No ${esc(what)} yet.</p>`;
    if (more !== null && (page > 1 || more)) snapshot += _pager(basePath, page, null, more, label.toLowerCase());
    // The <title> says what people search for; the label still names the page in its H1 and breadcrumbs.
    // Page 2+ keeps the short label form so the page suffix fits the 60-character title budget.
    const LIST_TITLES = { vods: 'Free VODs: Recorded Live Streams to Watch', clips: 'Free Clips: Best Moments From Live Streams', content: 'Watch VODs, Clips and Streams Online Free', moments: 'AI Moments: Best Live Stream Highlights', pastes: 'Shared Pastes: Code and Text to Share Free' };
    return {
        title: `${page > 1 ? label : (LIST_TITLES[slug] || label)}${pageLabel} — ${SITE_NAME}`, description, canonicalPath: selfPath,
        image: shareCard(LIST_CARDS[slug] || 'live'), ogType: 'website', robots: 'index,follow',
        jsonLd: [list, _breadcrumb([{ name: 'Home', url: '/' }, { name: label, url: basePath }, ...(page > 1 ? [{ name: `Page ${page}`, url: selfPath }] : [])])],
        snapshot,
        ...(LIST_FEEDS.has(slug) ? { feeds: listFeedLinks(slug, label) } : {}),
        ...(partial ? { cacheTtlMs: SHORT_CACHE_MS, partial: true } : {}),
    };
}

// RSS/Atom discovery links for the public listings (server/seo/feeds.js serves the matching XML).
const LIST_FEED_PATHS = { content: ['/feed.xml', '/feed.atom'], vods: ['/vods/feed.xml', '/vods/feed.atom'], clips: ['/clips/feed.xml', '/clips/feed.atom'], pastes: ['/pastes/feed.xml', '/pastes/feed.atom'] };
const LIST_FEEDS = new Set(Object.keys(LIST_FEED_PATHS));
function listFeedLinks(slug, label) {
    const b = baseUrl();
    const paths = LIST_FEED_PATHS[slug] || LIST_FEED_PATHS.content;
    return { rss: b + paths[0], atom: b + paths[1], title: `${SITE_NAME} — ${label}` };
}
function channelFeedLinks(username, section, name) {
    const b = baseUrl();
    const q = section && section !== 'videos' ? `?section=${encodeURIComponent(section)}` : '';
    const label = { videos: 'Videos', clips: 'Clips', 'clips-taken': 'Clips taken', pastes: 'Pastes' }[section || 'videos'] || 'Videos';
    return { rss: `${b}/@${encodeURIComponent(username)}/feed.xml${q}`, atom: `${b}/@${encodeURIComponent(username)}/feed.atom${q}`, title: `${name} — ${label}` };
}

function _authorLd(name) { return name ? { '@type': 'Person', name: clean(name, 80) } : undefined; }

// ── AI Moments (roadmap §33.4, §33.8) ───────────────────────────────────────────────────────
// What the AI made from a stream (auto-clips, AI moment pastes, AI after-show recaps) is labelled
// as AI-made, attributed to no person, kept out of search (noindex,follow: the page still passes
// its links on) and made canonical to its source: the VOD at the moment it came from, when that
// VOD is known and public. The store decides what is AI (Media's auto_generated, Community's
// origin, the recap's own ai flag); nothing is inferred here. People's clips keep their normal,
// indexable pages; pastes are link-shared and noindex (SEO-29), and their canonical page is
// OpenVibe.Community's.
const AI_ROBOTS = 'noindex,follow';
const AI_KEYWORDS = 'AI-generated';
const VOD_MOMENT_RE = /^\/vod\/(\d+)(?:\?t=(\d+(?:\.\d+)?))?$/;

const isAiClip = (c) => !!c && (c.auto_generated === true || Number(c.auto_generated) === 1);
const isAiPaste = (p) => !!p && p.origin === 'ai';
function _json(v) {
    if (!v) return null;
    if (typeof v === 'object') return v;
    try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : null; } catch { return null; }
}
/** The Live account a stream-derived item belongs to (the channel, never a viewer). */
async function _channelOwner(userId) {
    if (userId == null || userId === '') return null;
    try { return await db.getUserById(Number(userId)) || null; } catch { return null; }
}
const _nameOf = (u) => (u ? (u.display_name || u.username) : null);

/**
 * The recording at the moment an item came from (its OpenVibe.Video page), or null when the VOD is unknown, gone or
 * not public (a canonical must never point at a page that answers 404 to the crawler).
 */
async function _sourceMoment(vodId, seconds) {
    if (vodId == null || !/^\d+$/.test(String(vodId))) return null;
    const v = await _vodGet(Number(vodId));
    if (!v || !_pub(v)) return null;
    const t = Math.max(0, Math.floor(Number(seconds) || 0));
    // The moment on the recording's canonical page, OpenVibe.Video (web/video-url.js).
    return { path: videoUrl('vod', vodId, t, v.watch_id), vod: v };
}

async function _pasteMeta(slug) {
    const p = await _pasteGet(slug);
    if (!p) return null;
    if (isAiPaste(p)) return await _aiPasteMeta(p, slug);
    const isScreenshot = p.type === 'screenshot';
    // A paste is link-shared content, not a page meant to be found (SEO-29): noindex whether or
    // not it is public. In production /p/:slug 301s to OpenVibe.Community before this runs; this
    // keeps the answer right if the mount order ever changes.
    const author = p.display_name || p.username;
    const title = clean(p.title || (isScreenshot ? 'Screenshot' : 'Paste'), 80);
    const desc = clean(p.ai_summary || (isScreenshot ? `A screenshot shared on ${SITE_NAME}.` : String(p.content || '').slice(0, 220)) || `A paste on ${SITE_NAME}.`, 200);
    let image = DEFAULT_OG_IMAGE;
    if (isScreenshot && p.screenshot_url) image = media.publicUrl(p.screenshot_url);
    const canonicalPath = `/p/${slug}`;
    let tags = [];
    try { tags = p.ai_tags ? JSON.parse(p.ai_tags) : []; } catch { tags = []; }
    const ld = isScreenshot
        ? { '@context': 'https://schema.org', '@type': 'ImageObject', name: title, description: desc, contentUrl: image, uploadDate: isoDate(p.created_at) || undefined, author: _authorLd(author) }
        : { '@context': 'https://schema.org', '@type': 'SoftwareSourceCode', name: title, description: desc, programmingLanguage: p.language && p.language !== 'text' ? p.language : undefined, dateCreated: isoDate(p.created_at) || undefined, author: _authorLd(author), keywords: (Array.isArray(tags) && tags.length) ? tags.join(', ') : undefined };
    const snapshot = _detailSnapshot({
        title, byline: author ? `Shared by ${author}` : null, desc,
        overview: p.ai_summary, transcript: (!isScreenshot ? String(p.content || '').slice(0, 1200) : null),
        canonicalPath, watchLabel: 'View this paste',
    });
    return {
        title: `${title} — paste | ${SITE_NAME}`, description: desc,
        canonicalPath, image, ogType: isScreenshot ? 'article' : 'article', robots: 'noindex',
        jsonLd: [ld, _breadcrumb([{ name: 'Home', url: '/' }, { name: 'Pastes', url: '/pastes' }, { name: title, url: canonicalPath }])],
        snapshot,
    };
}

/** The VOD recorded from a stream (the longest public one), for items that know only their stream. */
const _vodOfStream = async (streamId) => await _cached(`vs:${streamId}`, async () => {
    const r = await media.listVods({ stream_id: streamId, limit: 3 }, { whole: true });
    const rows = (r && r.vods) || [];
    return rows.filter(_pub)
        .sort((a, b) => (Number(b.duration_seconds ?? b.duration) || 0) - (Number(a.duration_seconds ?? a.duration) || 0))[0] || null;
});

/**
 * An AI moment paste (a frame the AI picked from a VOD, or one it "caught live"):
 * "AI note · from <stream>", canonical to the VOD at that second when the VOD is known.
 */
async function _aiPasteMeta(p, slug) {
    const meta = _json(p.metadata) || {};
    const streamId = p.stream_id || meta.stream_id || null;
    let stream = null;
    try { stream = streamId ? await db.getStreamById(Number(streamId)) : null; } catch { stream = null; }
    const owner = stream ? await _channelOwner(stream.user_id) : (meta.username ? await db.getUserByUsername(String(meta.username)).catch(() => null) : null);
    const streamer = _nameOf(owner);
    const streamTitle = stream && stream.title ? clean(stream.title, 90) : null;
    const from = streamTitle ? `"${streamTitle}"` : (streamer ? `${streamer}'s stream` : 'a live stream');
    // The source: the VOD link the job recorded, else the VOD of the stream it was caught on.
    let source = null;
    const link = typeof meta.vod_link === 'string' ? meta.vod_link.match(VOD_MOMENT_RE) : null;
    // A note from a stream or a recording strangers may not watch tells nothing (media-proxy/hidden-streams.js).
    if (streamId && await require('../media-proxy/hidden-streams').isHidden(streamId).catch(() => true)) return null;
    if (link) {
        source = await _sourceMoment(link[1], link[2]);
        if (!source) return null;   // its recording is not everyone's (or Media cannot say)
    } else if (streamId) {
        let v = null;
        try { v = await _vodOfStream(Number(streamId)); } catch { v = null; }
        if (v) source = await _sourceMoment(v.id, meta.offset);
    }
    const isScreenshot = p.type === 'screenshot';
    const title = clean(p.title || 'AI moment', 80);
    const desc = clean(`AI-generated note from ${from} on ${SITE_NAME}. ${p.ai_summary || ''}`, 200);
    let image = DEFAULT_OG_IMAGE;
    if (isScreenshot && p.screenshot_url) image = media.publicUrl(p.screenshot_url);
    const selfPath = `/p/${slug}`;
    const ld = {
        '@context': 'https://schema.org', '@type': isScreenshot ? 'ImageObject' : 'CreativeWork',
        name: title, description: desc, contentUrl: isScreenshot ? image : undefined,
        dateCreated: isoDate(p.created_at) || undefined,
        // No author: the AI wrote it, and it is not a person.
        keywords: AI_KEYWORDS,
        isBasedOn: source ? abs(source.path) : undefined,
        publisher: { '@type': 'Organization', name: SITE_NAME, url: baseUrl() },
    };
    const at = meta.offset != null && Number.isFinite(Number(meta.offset)) ? ` at ${_fmtDur(Number(meta.offset)) || '0:00'}` : '';
    const sourceLink = source
        ? `<p class="source"><a href="${esc(abs(source.path))}">Watch this moment in the full stream${esc(at)}</a>${owner ? ` · <a href="${esc(abs(`/@${owner.username}`))}">${esc(streamer)}'s channel</a>` : ''}</p>`
        : (owner ? `<p class="source"><a href="${esc(abs(`/@${owner.username}`))}">${esc(streamer)}'s channel</a></p>` : '');
    const snapshot = _detailSnapshot({
        title, byline: `AI note · from ${from}${at}`, desc,
        extraHtml: `<p class="ai-disclosure">Written automatically by OpenVibe's AI moments workflow${meta.live ? ' while the stream was live' : ' from the recording'}. No person wrote it.</p>${sourceLink}`,
        overview: null, transcript: null, canonicalPath: selfPath, watchLabel: 'View this AI note',
    });
    return {
        title: `${title} — AI note from ${from} | ${SITE_NAME}`, description: desc,
        canonicalPath: source ? source.path : selfPath, ogUrlPath: selfPath, image, ogType: 'article', robots: AI_ROBOTS, cacheTtlMs: HIDDEN_CHECK_MS, noStaleCopy: true,
        jsonLd: [ld, _breadcrumb([{ name: 'Home', url: '/' }, { name: 'AI Moments', url: '/moments' }, { name: title, url: selfPath }])],
        snapshot,
    };
}

function _breadcrumb(items) {
    return seo.jsonLd.breadcrumbs(items.map((it) => ({ name: clean(it.name, 90), url: abs(it.url) })));
}
// `extraHtml` is markup the caller built (and escaped) itself.
function _detailSnapshot({ title, byline, desc, extraHtml, overview, transcript, canonicalPath, watchLabel }) {
    let html = `<article><h1>${esc(title)}</h1>`;
    if (byline) html += `<p class="byline">${esc(byline)}</p>`;
    if (desc) html += `<p>${esc(desc)}</p>`;
    if (extraHtml) html += extraHtml;
    if (overview && String(overview).trim()) html += `<section><h2>AI overview</h2><p>${esc(clean(overview, 1200))}</p></section>`;
    if (transcript && String(transcript).trim()) html += `<section><h2>Transcript</h2><p>${esc(clean(transcript, 1500))}</p></section>`;
    html += `<p><a href="${esc(abs(canonicalPath))}">${esc(watchLabel || 'Open')}</a> on ${SITE_NAME}.</p></article>`;
    return html;
}

// ── Inject metadata into the base index.html ────────────────────────────────────────────────
// The base document comes from server/web/assets.js: index.html with its asset URLs rewritten to
// content hashes, re-read when index.html or any asset it references changes (checked at most
// every 2s). A change that only touches public/ therefore goes live with a git pull and no
// restart — and a restart drops every live RTMP stream, because RTMP ingest is owned by this
// process (socket activation only covers HTTP).
const assets = require('../web/assets');
let _baseVersion = null;
function _base() {
    let doc = null;
    try { doc = assets.document('index.html'); } catch { doc = null; }
    if (!doc) return '';
    if (doc.version !== _baseVersion) {
        _baseVersion = doc.version;
        // Pages rendered from the old document reference old asset versions.
        if (typeof _cache !== 'undefined') _cache.clear();
    }
    return doc.html;
}

function oneGraph(nodes) {
    return { '@context': 'https://schema.org', '@graph': nodes.map(({ '@context': _context, ...node }) => node) };
}

// The live player's library per stream protocol (public/js/stream-player.js loads the same files; vendor-players.test.js
// checks the names match). WebRTC imports mediasoup-client as a module; an RTMP stream plays as HLS through hls.js,
// except where the browser plays HLS itself and has no MediaSource (an iPhone: the player's own test, 12-10: Chrome says
// it plays HLS now and still gets hls.js), so that hint is a two-line script.
const PLAYER_PRELOAD = {
    webrtc: '<link rel="modulepreload" href="/js/vendor/mediasoup-client-3.18.7.min.js">',
    rtmp: `<script>(function(){try{if(typeof window.MediaSource!=='function'&&document.createElement('video').canPlayType('application/vnd.apple.mpegurl'))return;var l=document.createElement('link');l.rel='preload';l.as='script';l.href='/js/vendor/hls-1.7.4.min.js';document.head.appendChild(l)}catch(e){}})()</script>`,
};

// A channel page's first two questions (public/js/app-channel.js loadChannelPage: the channel with its first videos and
// clips, and its most watched), asked by the page itself while it is still being read, in parallel with its scripts,
// instead of after they all ran (2026-11-19, a phone at 4x: the channel's data was asked at 1.95 s and came back at
// 2.6 s; its content painted at 3.1 s). Only for a visitor with no stored sign-in (any token: the app's own call goes
// as before), only on /@name itself, and only the exact paths loadChannelPage asks (channel-early.test.js holds the
// page sizes to app-channel.js's). Static, so its hash is the same on every page (the report-only CSP lists it).
// …and when that answer says the channel is live with one WebRTC stream on this site, the viewer's socket opens and asks
// to watch at once (12-15: the player opened it only after every script ran, 2.9 s in at 4x CPU, though the channel's
// data was in at 1.4 s; real phones began their WebRTC session 6.4 s in). The player takes it (stream-player.js
// _takeEarlySocket) with the same address, the times it opened and was answered, and what the server said meanwhile;
// one it does not take is closed after 20 s. It asks on the server's 'broadcaster-ready' (a studio is connected), else on
// its 'welcome' (it listens from then on), once, as the player does; and only where the player would watch this very
// stream: exactly one live stream (more: the player may pick another), WebRTC on Live's own signaling (not
// OpenRestream's), no ?stream= choice, a page in front, a browser with WebSocket and WebRTC.
const VIEWER_EARLY = "function(d){try{var L=d&&(d.streams||(d.stream?[d.stream]:[])).filter(function(s){return s&&s.is_live});if(!L||L.length!==1||/[?&]stream=/.test(location.search)||!window.WebSocket||!window.RTCPeerConnection||document.visibilityState==='hidden')return;var s=L[0];if(s.protocol!=='webrtc'||(s.endpoint&&s.endpoint.signalingUrl))return;try{import('/js/vendor/mediasoup-client-3.18.7.min.js').catch(function(){})}catch(x){}var url=(location.protocol==='https:'?'wss':'ws')+'://'+location.hostname+(location.port?':'+location.port:'')+'/ws/broadcast?streamId='+s.id+'&role=viewer&token=',w=new WebSocket(url),k=E.ws={url:url,ws:w,at:Date.now(),buf:[],openAt:0,watchAt:0};w.onopen=function(){k.openAt=performance.now()};w.onmessage=function(e){var t='';try{t=JSON.parse(e.data).type}catch(x){}k.buf.push({ev:e,t:performance.now(),answered:!k.watchAt&&t==='broadcaster-ready'});if(!k.watchAt&&(t==='broadcaster-ready'||t==='welcome')){w.send('{\"type\":\"watch\"}');k.watchAt=Date.now()}};setTimeout(function(){if(E.ws===k){delete E.ws;try{w.close()}catch(x){}}},20000)}catch(x){}}";

const CHANNEL_EARLY = `<script>(function(){try{var m=/^\\/@([A-Za-z0-9_]{3,24})\\/?$/.exec(location.pathname);if(!m||!window.fetch)return;try{if(localStorage.getItem('token')||localStorage.getItem('ov_token'))return}catch(e){return}if(/(?:^|; )ov_token=/.test(document.cookie))return;var u=m[1],b=document.querySelector&&document.querySelector('meta[name="ov-channel-subject"]'),s=b&&b.content,E=window.__ovEarly=window.__ovEarly||{},a=Date.now();function g(p){E[p]={at:a,p:fetch('/api'+p,{headers:{'Content-Type':'application/json'}}).then(function(r){return r.ok?r.json():null}).catch(function(){return null})};return E[p].p}var c=g('/streams/channel/'+(s?'by-subject/'+encodeURIComponent(s):u)+'?vodLimit=12&vodOffset=0&clipLimit=12&clipOffset=0');g('/streams/channel/'+encodeURIComponent(u)+'/popular');c.then(${VIEWER_EARLY})}catch(e){}})();</script>`;

const SITE_DESCRIPTION = 'Go live, watch streams, and watch what people made on OpenVibe.Live.';
/** Every page says which site it belongs to and that the site is part of OpenVibe; a page that says so itself is left alone. */
function _siteGraph(meta) {
    const nodes = meta.jsonLd && meta.jsonLd.length ? meta.jsonLd : [];
    const typed = (t) => nodes.some((n) => n && (n['@type'] === t || (Array.isArray(n['@type']) && n['@type'].includes(t))));
    return [
        ...(typed('Organization') ? [] : [seo.jsonLd.organization()]),
        ...(typed('WebSite') ? [] : [seo.jsonLd.website({ name: SITE_NAME, url: siteRoot(), description: SITE_DESCRIPTION, searchUrl: abs('/search?q={q}') })]),
        ...nodes,
    ];
}

function _headBlock(meta) {
    const canonical = abs(meta.canonicalPath || '/');
    let tags = seo.headTags({
        title: meta.title, description: meta.description, canonical,
        // One English page per URL (the SPA translates in place): the page is its own en and x-default.
        // (Only when the canonical is on this site: a recording's or clip's canonical is on OpenVibe.Video.)
        alternates: canonical.startsWith(`${baseUrl()}/`) || canonical === baseUrl() ? [{ hreflang: 'en', href: canonical }, { hreflang: 'x-default', href: canonical }] : [],
        image: abs(meta.image || DEFAULT_OG_IMAGE), type: meta.ogType || 'website', siteName: SITE_NAME,
        robots: meta.robots || 'index,follow', jsonLd: oneGraph(_siteGraph(meta)),
        ...(meta.train !== undefined ? { train: meta.train } : {}),
    });
    // og:url is the page itself: a shared AI clip previews as that clip, while its canonical names the source.
    if (meta.ogUrlPath) tags = tags.replace(`<meta property="og:url" content="${esc(canonical)}">`, `<meta property="og:url" content="${esc(abs(meta.ogUrlPath))}">`);
    const parts = [PASTES_META, VIDEO_META, ...tags.split('\n'), seo.linkHeaderTags(canonical, `${baseUrl()}/llms.txt`).head];
    if (meta.video && meta.video.duration) {
        parts.push(`<meta property="og:video:duration" content="${meta.video.duration}">`);
        parts.push(`<meta property="video:duration" content="${meta.video.duration}">`);
    }
    // Every indexable page names a feed: the channel's own on a channel, the site's elsewhere.
    if (!/noindex/.test(meta.robots || '')) {
        const who = meta.channelUsername ? `/@${encodeURIComponent(meta.channelUsername)}/feed` : '/feed';
        parts.push(seo.feedLinkTags(meta.feeds || { rss: `${baseUrl()}${who}.xml`, atom: `${baseUrl()}${who}.atom`, title: meta.channelUsername ? `${meta.channelUsername} on ${SITE_NAME}` : `${SITE_NAME} — new content` }));
    }
    if (meta.snapshot) parts.push(NOJS_STYLE);
    if (meta.channelSubject) parts.push(`<meta name="ov-channel-subject" content="${esc(meta.channelSubject)}" data-channel="${esc(meta.channelUsername)}">`);
    if (meta.channelEarly) parts.push(CHANNEL_EARLY);
    // An offline channel's picture is preloaded as the page will ask for it: its sized copies (offline-sizes.js), so a
    // phone fetches one ~100 KB copy, once, instead of the ~300 KB upload.
    const sized = meta.heroImage ? require('../web/offline-sizes') : null;
    if (meta.heroImage && sized.isPicture(meta.heroImage)) parts.push(`<link rel="preload" as="image" href="${esc(meta.heroImage)}" imagesrcset="${esc(sized.srcset(meta.heroImage))}" imagesizes="${esc(sized.SIZES)}" fetchpriority="high">`);
    else if (meta.heroImage) parts.push(`<link rel="preload" as="image" href="${esc(meta.heroImage)}" fetchpriority="high">`);
    if (meta.playerPreload && PLAYER_PRELOAD[meta.playerPreload]) parts.push(PLAYER_PRELOAD[meta.playerPreload]);
    return '\n' + parts.map(x => '    ' + x).join('\n') + '\n';
}

/**
 * The home's Live Now grid at first paint, the size it will be (2026-11-28; tablets' field CLS p75 was 0.345): the
 * fragment holds four placeholder cards, two rows on a tablet, and when no one was live they gave way to the 209 px
 * "No one is streaming" panel about a second in, moving everything under them up by 340 px. The server knows how many
 * streams are live, so the grid starts with that many placeholders (at most four) or with the panel itself, and says so
 * (data-live-now) so app-home.js adds none of its own. A count up to five minutes old (the page cache) only sizes them.
 */
const LIVE_GRID_OPEN = '<div class="stream-grid" id="stream-grid-live" data-fold="live">';
const NO_LIVE_HIDDEN = '<div class="empty-state" id="no-live-streams" style="display:none">';
function _liveGrid(html, liveNow) {
    const open = html.indexOf(LIVE_GRID_OPEN);
    const empty = open === -1 ? -1 : html.indexOf(NO_LIVE_HIDDEN, open);
    if (empty === -1) return html;
    const n = Math.max(0, Math.min(4, Math.floor(liveNow) || 0));
    const from = open + LIVE_GRID_OPEN.length;
    let kept = 0;
    const cards = html.slice(from, empty).split('\n').filter((line) => !line.includes('ovsk-card') || ++kept <= n).join('\n');
    const panel = n ? NO_LIVE_HIDDEN : '<div class="empty-state" id="no-live-streams">';
    return `${html.slice(0, open)}<div class="stream-grid" id="stream-grid-live" data-fold="live" data-live-now="${n}">${cards}${panel}${html.slice(empty + NO_LIVE_HIDDEN.length)}`;
}

// The page body below is visually hidden while the SPA boots (it removes it, public/js/app.js).
// Without JavaScript nothing boots, so the body is shown instead of the empty app shell.
const PRERENDER_STYLE = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:normal;border:0;';
const NOJS_STYLE = '<noscript><style>#seo-prerender{position:static!important;width:auto!important;height:auto!important;margin:0 auto!important;padding:16px!important;overflow:visible!important;clip:auto!important;max-width:960px;line-height:1.5}#seo-prerender nav{margin:8px 0 16px}#app{display:none!important}</style></noscript>';
// The site's own links, for a reader without JavaScript (the navbar is built by a script).
const NOJS_NAV = `<nav aria-label="${SITE_NAME}"><a href="/">${SITE_NAME}</a> · <a href="/content">Content</a> · <a href="/moments">AI Moments</a> · <a href="/chat">Chat</a> · <a href="/documentation">API docs</a></nav>`;
/**
 * One <h1> a page (12-01, plan AD.39 item 6: the home, channel and Rundown pages carried two, the snapshot's and the
 * app shell's). When the shell already has its heading, the snapshot's becomes an <h2>, and a shell heading that is
 * only a placeholder until the app fills it (the channel page's "Channel") takes the snapshot's words, so a reader
 * without JavaScript and a crawler that runs it both find the page's real name in its one <h1>.
 */
function _oneH1(html, snapshot) {
    if (!/<h1\b/i.test(html)) return { html, snapshot };
    const top = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(snapshot);
    if (!top) return { html, snapshot };
    html = html.replace(/(<h1 id="ch-display-name-offline">)Channel(<\/h1>)/, (m, open, close) => `${open}${top[1]}${close}`);
    return { html, snapshot: snapshot.replace(/<h1\b([^>]*)>([\s\S]*?)<\/h1>/gi, '<h2$1>$2</h2>') };
}
function _prerender(html, snapshot) {
    ({ html, snapshot } = _oneH1(html, snapshot));
    // The snapshot is the page's <main> on the server, so openvibe-shared/agent-layer's Markdown twin (which
    // reads <main>) carries the page's own headings, links and language, and the SPA's empty placeholders stay
    // out of it. The app keeps its id and gets role="main"; the SPA removes #seo-prerender when it boots.
    html = html.replace(/<main id="app">/i, '<div id="app" role="main">').replace(/<\/main>/i, '</div>');
    const block = `<div id="seo-prerender" style="${PRERENDER_STYLE}">${NOJS_NAV}<main>${snapshot}</main></div>`;
    return html.replace(/(<body[^>]*>)/i, `$1\n${block}`);
}
// The page's one-paragraph summary (openvibe-shared/seo pageSummary): a hidden, machine-readable
// <section data-ov-summary> after the snapshot, the same on every OpenVibe site.
function _summary(meta) {
    return seo.pageSummary({ title: meta.title, summary: meta.description, url: abs(meta.ogUrlPath || meta.canonicalPath || '/') }).html;
}

/**
 * The home's first AI-moment frame, the page's largest paint: named in the HTML, it is fetched with it and painted with
 * the first render instead of after app-home.js asks /api/home/hero for it (LCP 2.9 s → ~FCP). It is read for each page
 * sent (home/routes.js heroFrames: only a moment that may be shown at this instant, the hero's and the pulse's own
 * decision, without waiting on the names), never kept with the cached page, so a moment past its 48 hours, withdrawn or
 * opted out is not painted from a page built before. heroFrames goes through heroMomentFrames, so a selected local
 * frame (/data/ai-moments/hero/…, ai/moment-frames.js) is named only while it is still current. → a plain https URL,
 * such a local frame, or null.
 */
async function _homeHeroImage() {
    try {
        const first = (await require('../home/routes').heroFrames())[0];
        const url = first && first.thumbnail;
        return url && (require('../ai/moment-frames').isHeroFrameUrl(url) || /^https:\/\/[^\s"'()<>\\]+$/.test(url)) ? url : null;
    } catch { return null; }
}
/** The first hero layer showing a frame (the same background app-home.js gives it). */
function _heroLayer(html, image) {
    return html.replace('<div class="hero-bg-layer"></div>', () => `<div class="hero-bg-layer active" style="background-image:linear-gradient(var(--hero-veil,rgba(0,0,0,0.5)),var(--hero-veil,rgba(0,0,0,0.5))),url(&quot;${esc(image)}&quot;)"></div>`);
}
/** The home page as sent: its first hero frame preloaded in the head and on the first layer, when there is one. */
function _homeHeroFrame(html, image) {
    if (!image) return html;
    return _heroLayer(html.replace(/<\/head>/i, () => `    <link rel="preload" as="image" href="${esc(image)}" fetchpriority="high">\n</head>`), image);
}

// The home stat board as the browser draws it (public/js/app-home.js, _renderHeroStats): "Right now" with its 24-hour
// viewers line beside the grid of totals, each with its week. The server drew the older three-row board, so every load
// redrew it in another shape and grew it about 100 px once the browser took over. Numbers and pills match app-home.js;
// test/home-hero-first-paint.test.js compares the two boards. Charts and tooltips come with the browser's board.
const _statCount = (n) => { n = Number(n) || 0; return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : String(n); };
function _statFmt(n) {
    n = Math.max(0, Math.round(Number(n) || 0));
    if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace(/\.0$/, '') + 'M';
    return n >= 100000 ? Math.round(n / 1000) + 'k' : n.toLocaleString('en-US');
}
const _half = (cls, html) => ({ cls, html });
const _pair = (tip, left, right) => `<span class="hero-stat-delta hero-stat-pair" title="${esc(tip)}">${[left, right].filter(Boolean).map((h) => `<span class="hsp ${h.cls}">${h.html}</span>`).join('')}</span>`;
function _trendHalf(w, pw) {
    w = Number(w); pw = Number(pw);
    if (!Number.isFinite(w) || !Number.isFinite(pw)) return null;
    if (pw === 0) return w > 0 ? _half('is-new', 'new') : null;
    const pct = Math.round(((w - pw) / pw) * 100);
    return pct === 0 ? _half('is-flat', '<i></i>0%') : _half(pct > 0 ? 'is-up' : 'is-down', `<i></i>${Math.abs(pct)}%`);
}
function _baselinePill(now, avg, peak, shownNow = now) {
    const n = Number(now) || 0, a = Number(avg);
    const shown = Number.isFinite(Number(shownNow)) ? Number(shownNow) : n;
    const fmtAvg = (v) => (v < 10 ? String(Math.round(v * 10) / 10) : _statCount(Math.round(v)));
    const words = `${_statCount(shown)} right now${shown !== n ? ` (${_statCount(n)} with all AI viewers)` : ''}`;
    if (!Number.isFinite(a) || a <= 0) {
        return _pair(n > 0 ? `${words} — nothing recorded in the last 24h` : 'Nothing in the last 24h', _half('is-flat', '24 h'), _half(n > 0 ? 'is-up' : 'is-flat', n > 0 ? 'first' : 'quiet'));
    }
    const tip = [words, `${fmtAvg(a)} on average over the last 24h`, ...(Number.isFinite(Number(peak)) ? [`peak ${_statCount(Math.round(peak))}`] : [])].join(' · ');
    const left = _half('is-flat', `avg ${fmtAvg(a)}`);
    if (n === 0) return _pair(tip, left, _half('is-flat', 'quiet'));
    const pct = Math.round(((n - a) / a) * 100);
    return _pair(tip, left, _half(pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : 'is-flat', `<i></i>${Math.abs(pct)}%`));
}
function _windowPill(w, pw) {
    if (w == null || pw == null || !Number.isFinite(Number(w)) || !Number.isFinite(Number(pw))) return '';
    const trend = _trendHalf(w, pw);
    return trend ? _pair(`${_statCount(w)} in the last 7 days, against ${_statCount(pw)} the seven days before`, _half('is-flat', '7 days'), trend) : '';
}
function _recentPill(rec, u = '') {
    const w = rec?.w == null ? NaN : Number(rec.w), pw = rec?.pw == null ? NaN : Number(rec.pw);
    if (!Number.isFinite(w) || (w === 0 && !Number.isFinite(pw))) return '';
    const prev = Number.isFinite(pw) ? `, against ${_statCount(pw)}${u} the seven days before` : '';
    const amount = w === 0 ? '0' : `${w > 0 ? '+' : '-'}${_statCount(Math.abs(w))}${u}`;
    return _pair(`${_statCount(Math.abs(w))}${u} in the last 7 days${prev}`, _half(w === 0 ? 'is-flat' : w > 0 ? 'is-up' : 'is-down', `<b>${amount}</b>`), _trendHalf(w, pw));
}
function _homeStatBoard(stats) {
    const R = stats.recent || {}, CC = stats.concurrency || {};
    // A number at rest is plain text on the board's own line height, here as in the browser (ov-odometer.js), so nothing moves.
    const cell = ({ key, icon, num, label, cls = '', pill, ai }) => {
        const chat = key === 'chatMessages' || key === 'weeklyActive';
        const unknown = chat && !Number.isFinite(num);
        // A known Chat count carries its number, so the browser can keep it as the last confirmed count during an outage.
        const count = unknown ? ' aria-label="Unavailable"' : `${chat ? ` data-n="${Math.max(0, Math.round(num))}"` : ''}`;
        const aiSpan = ai == null ? '' : ` <span class="hero-stat-ai" data-ai="${ai}"${ai > 0 ? '' : ' hidden'}>· ${ai} AI</span>`;
        return `<div class="hero-stat ${cls}"${key ? ` data-stat="${key}"` : ''}><i class="fa-solid ${icon}" aria-hidden="true"></i><div class="hero-stat-meta"><span class="hero-stat-num"${count}>${unknown ? '—' : _statFmt(num)}</span><span class="hero-stat-label">${label}${aiSpan}</span></div>${unknown ? '' : pill}</div>`;
    };
    const total = (key, icon, label, num, rec, unit = '') => cell({ key, icon, num, label, pill: _recentPill(rec, unit) });
    const live = (n) => (n > 0 ? 'hero-stat--live' : '');
    const ai = Number(stats.aiViewersNow) || 0;
    const now = [
        cell({ key: 'liveNow', icon: stats.liveNow > 0 ? 'fa-circle' : 'fa-circle-dot', num: stats.liveNow, label: 'Live', cls: live(stats.liveNow), pill: _baselinePill(stats.liveNow, CC.liveAvg24h, CC.livePeak24h) }),
        cell({ key: 'viewersNow', icon: 'fa-user-group', num: stats.viewersNow, label: 'Watching', cls: live(stats.viewersNow), ai, pill: _baselinePill(stats.viewersAnalyticsNow ?? stats.viewersNow, CC.viewersAvg24h, CC.viewersPeak24h, stats.viewersNow) }),
        cell({ key: 'weeklyActive', icon: 'fa-fire', num: stats.weeklyActive, label: 'Chatted', pill: _windowPill(stats.weeklyActive, stats.prevWeeklyActive) }),
    ];
    const trend = Array.isArray(stats.viewerTrend) ? stats.viewerTrend : [];
    let spark = '';
    if (trend.length >= 2 && trend.some((t) => (t.viewers || 0) > 0)) {
        const max = Math.max(...trend.map((t) => t.viewers || 0), 1);
        const aiNow = Math.max(0, Number(trend[trend.length - 1].ai_viewers) || 0);
        const W = 220, H = 34;
        const xy = trend.map((t, i) => [(i / (trend.length - 1) * W).toFixed(1), (H - 2 - ((t.viewers || 0) / max) * (H - 6)).toFixed(1)]);
        spark = `<div class="hero-stat hero-stat--spark"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="M0,${H} L${xy.map((p) => p.join(',')).join(' L')} L${W},${H} Z" class="hero-spark-area"/><polyline points="${xy.map((p) => p.join(',')).join(' ')}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg><span class="hero-stat-label">Viewers · 24h · peak ${max}${aiNow > 0 ? ` · ${aiNow} AI now` : ''}</span></div>`;
    }
    // The economy cell: tips once there are any, else the coins the wallet reported, else channel points. While
    // Billing says payments are closed the board carries no money figure, so the tips never stand there either.
    const moneyOpen = stats.paymentsOpen === true;
    const economy = (moneyOpen && Number(stats.vibesTipped) > 0) ? total('', 'fa-hand-holding-dollar', 'Vibes tipped', stats.vibesTipped, R.vibes)
        : stats.coinsEarned != null ? total('', 'fa-circle-dollar-to-slot', 'Coins earned', stats.coinsEarned, R.coinsEarned)
            : stats.pointsEarned != null ? total('', 'fa-coins', 'Points earned', stats.pointsEarned, R.points) : '';
    const grid = [
        total('anons', 'fa-user-plus', 'Visitors', stats.anons, R.anons), total('users', 'fa-user-group', 'Accounts', stats.users, R.users),
        total('streamers', 'fa-satellite-dish', 'Streamers', stats.streamers, R.streamers), total('', 'fa-heart', 'Follows', stats.follows, R.follows),
        total('chatMessages', 'fa-comments', 'Messages', stats.chatMessages, R.messages), total('hoursWatched', 'fa-couch', 'Watch hrs', stats.hoursWatched, R.hoursWatched, 'h'),
        total('liveSessions', 'fa-tower-broadcast', 'Streams', stats.liveSessions, R.sessions), total('', 'fa-film', 'VODs', stats.vods, R.vods),
        total('', 'fa-scissors', 'Clips', stats.clips, R.clips), total('', 'fa-brain', 'AI moments', stats.aiMemories, R.aiMoments),
        total('', 'fa-clock', 'Hours archived', stats.streamHours, R.hours, 'h'), economy,
    ];
    // With nobody live the section tells what there is instead (home-hero-copy.js `now`, the browser's renderer too).
    const nowSection = require('../../public/js/home-hero-copy').now.section(now.join(''), spark, stats.quiet || null);
    return `<div class="hero-stat-strip hsd">${nowSection}<section class="hsd-grid" aria-label="People and all time">${grid.join('')}</section></div>`;
}

function _homeHero(html, batch, stats) {
    if (batch?.state === 'disabled') {
        html = html.replace('id="hero-tagline-static"', `id="hero-tagline-static" data-hero-observed-at="${batch.observed_at}" data-hero-withdrawn="true"`);
    }
    if (batch?.state === 'ready') {
        const homeCopy = require('../../public/js/home-hero-copy');
        html = html.replace('id="hero-tagline-static"', `id="hero-tagline-static" data-hero-revision="${batch.updated_at}" data-hero-observed-at="${batch.observed_at}"`);
        const audience = batch.audiences[0];
        const quip = batch.quips[0];
        if (audience) {
            const activity = homeCopy.activity(batch.activities, audience);
            const compact = homeCopy.compactActivity(activity) ? ' data-compact' : '';
            html = html.replace('id="hero-tagline-static"', 'id="hero-tagline-static" class="is-standby" aria-hidden="true"')
                .replace('id="hero-tagline-generated" hidden', 'id="hero-tagline-generated"')
                .replace('id="hero-activity">Live streaming<', () => `id="hero-activity"${compact}>${esc(activity)}<`)
                .replace('<span class="hero-rotate" id="hero-rotate"></span>', () =>
                    `<span class="hero-rotate" id="hero-rotate">${esc(audience)}</span>`);
        }
        if (quip) {
            html = html.replace('class="hero-say" id="hero-say"', 'class="hero-say is-ai" id="hero-say"')
                .replace(/(<p class="hero-quip visible" id="hero-quip"[^>]*>)[^<]*/, (_, open) => open + esc(quip));
        }
        if (batch.audiences.length > 1 || batch.quips.length > 1) {
            html = html.replace('aria-label="Pause hero text" aria-pressed="false" hidden',
                'aria-label="Pause hero text" aria-pressed="false"');
        }
        const remaining = batch.next_at - Date.now();
        if (remaining >= -homeCopy.overdueHideMs) {
            const line = remaining > 0 ? `new memes in <b data-clock>${homeCopy.clock(remaining)}</b>` : 'brewing fresh slogans…';
            html = html.replace('<div class="hero-slogan-timer" id="hero-slogan-timer" aria-hidden="true"></div>',
                `<div class="hero-slogan-timer" id="hero-slogan-timer" data-next-at="${batch.next_at}">${line}</div>`);
        } else {
            html = html.replace('id="hero-slogan-timer"', `id="hero-slogan-timer" data-next-at="${batch.next_at}"`);
        }
    }
    if (stats) {
        html = html.replace('<div class="hero-stats" id="hero-stats" aria-label="Site stats"></div>',
            `<div class="hero-stats" id="hero-stats" aria-label="Site stats">${_homeStatBoard(stats)}</div>`);
    }
    return html;
}

function render(meta, urlPath) {
    let html = _base();
    if (!html) return null;
    html = assets.renderRoute(html, meta.routePath || urlPath || meta.canonicalPath || '/');
    // A channel's section page (?section=): its page of the shell, shown from the first paint, with or without JavaScript.
    if (meta.channelList) {
        html = html.replace('<section id="page-home" class="page active"', '<section id="page-home" class="page"')
            .replace('<section id="page-channel-list" class="page"></section>', () => `<section id="page-channel-list" class="page active">${meta.channelList.body}</section>`);
    }
    if (typeof meta.liveNow === 'number') html = _homeHero(_liveGrid(html, meta.liveNow), null, meta.homeStats);
    if (meta.rundownBody) {
        // The fragment's loading state is the shared spinner (an ov-mark since the 2026-11 loading look); replace the
        // one inside #page-rundown only, since the shell holds the same spinner for other pages.
        html = html.replace(/(<section id="page-rundown"[^>]*>[\s\S]*?)<div class="loading-spinner"><span class="ov-mark"[^>]*><\/span><\/div>/, (m, pre) => pre + meta.rundownBody);
    }

    // The channel page's Ask your agent chip (openvibe-shared 4.135.0, plan Z3): the channel fragment leaves a slot,
    // filled here where the channel and its stream are known. kit.askAgent escapes the text; other routes have no slot.
    if (meta.askText) html = html.replace('<span id="ch-ask-slot"></span>', `<span id="ch-ask-slot">${kit.askAgent({ text: meta.askText })}</span>`);
    // An offline channel's picture drawn with the page (11-29): it is the page's largest paint, and it waited for the
    // channel's data (the offline screen is hidden until .ch-data) though the picture itself was preloaded. The same
    // sized copies the preload names; channel.css lets this one show before the data, app-channel.js keeps it.
    if (meta.heroImage && meta.channelUsername && require('../web/offline-sizes').isPicture(meta.heroImage)) {
        const sized = require('../web/offline-sizes');
        html = html.replace('<div class="ch-offline-screen" id="ch-offline-screen"></div>', () => `<div class="ch-offline-screen" id="ch-offline-screen"><img class="ch-offline-media ch-offline-early" src="${esc(meta.heroImage)}" srcset="${esc(sized.srcset(meta.heroImage))}" sizes="${esc(sized.SIZES)}" alt="Offline" fetchpriority="high"></div>`);
    }
    // The live player's first shape (player-shape.js reads it for this channel only).
    if (meta.playerShape > 0 && meta.channelUsername) html = html.replace('<div class="video-container" id="video-container" tabindex="-1">', `<div class="video-container" id="video-container" tabindex="-1" data-shape-hint="${Number(meta.playerShape).toFixed(4)}" data-shape-key="${esc(meta.channelUsername)}">`);
    if (meta.rails) {
        for (const [id, cards] of Object.entries(meta.rails)) {
            const open = new RegExp(`<div[^>]*\\bid="${id}"[^>]*>`).exec(html);
            if (!open) continue;
            const contentStart = open.index + open[0].length;
            const contentEnd = html.indexOf('</div>', contentStart);
            if (contentEnd !== -1) html = html.slice(0, contentStart) + cards + html.slice(contentEnd);
        }
        // Each section's View all is an icon button with its words for readers and crawlers; the count sits beside the
        // heading (ask 355, 2026-11-11).
        for (const [section, id, countId] of [['videos', 'ch-vods-all', 'ch-vods-n'], ['clips', 'ch-clips-of-all', 'ch-clips-of-n'], ['clips-taken', 'ch-clips-taken-all', 'ch-clips-taken-n'], ['pastes', 'ch-pastes-all', 'ch-pastes-n']]) {
            const count = Number(meta.railCounts[section]) || 0;
            html = html.replace(`id="${id}" href="#"`, `id="${id}" href="/@${esc(meta.channelUsername)}?section=${section}"`);
            if (count > 0) html = html.replace(`<span class="ch-sec-n" id="${countId}" hidden></span>`, `<span class="ch-sec-n" id="${countId}">${count > 999 ? `${Math.floor(count / 100) / 10}k` : count}</span>`);
        }
    }

    // Only the <head> is rewritten, so only the <head> is scanned.
    //
    // These six patterns used to run over the whole document. index.html is ~378KB and the head
    // is the first ~8.5KB of it, so five /ig regexes were scanning 370KB of page markup that
    // cannot contain a <title> or an og: tag — measured at 60ms of blocking CPU per uncached
    // render, against 0.73ms for the head alone. That cost lands on every cache miss, and the
    // sitemap advertises far more URLs than the 500-entry cache holds, so a crawler walking it
    // misses every time.
    const headEnd = html.search(/<\/head>/i);
    let head = headEnd === -1 ? html : html.slice(0, headEnd);
    const rest = headEnd === -1 ? '' : html.slice(headEnd);

    // Strip the hardcoded homepage tags we're replacing (title, description, canonical, all
    // og:/twitter:, robots) so there are no duplicates.
    head = head
        .replace(/\s*<title>[\s\S]*?<\/title>/i, '')
        .replace(/\s*<meta\s+name=["']description["'][^>]*>/ig, '')
        .replace(/\s*<meta\s+name=["']robots["'][^>]*>/ig, '')
        .replace(/\s*<link\s+rel=["']canonical["'][^>]*>/ig, '')
        .replace(/\s*<meta\s+property=["']og:[^"']*["'][^>]*>/ig, '')
        .replace(/\s*<meta\s+name=["']twitter:[^"']*["'][^>]*>/ig, '')
        .replace(/\s*<script type="application\/ld\+json">[\s\S]*?<\/script>/ig, '');

    // Insert the fresh head block just before </head>.
    html = headEnd === -1
        ? head.replace(/<\/head>/i, _headBlock(meta) + '</head>')
        : head + _headBlock(meta) + rest;
    // Server-rendered crawlable content, right after <body>. It's REAL content (so AI text
    // extractors read it — unlike <noscript>, which many strip), but visually-hidden so users
    // never see a flash, and the SPA removes #seo-prerender on boot (see app.js). Not cloaking:
    // it summarises the same content the SPA renders.
    if (meta.snapshot) html = _prerender(html, meta.snapshot + _summary(meta));
    // The first hero layer shows that frame already (the same background app-home.js gives it).
    if (meta.heroImage) html = _heroLayer(html, meta.heroImage);
    return html;
}

/**
 * The SPA shell the fallback sends (server/index.js, server/web/page-status.js) for a page this
 * renderer did not answer. The shell's own head describes the home page, and a page that is not
 * the home page must not claim to be it:
 *   404 → "Page not found", robots noindex, no canonical, no og:url, no structured data, and a
 *         not-found body for readers without JavaScript;
 *   503 → the same, titled "Try again in a moment", with a link back to `retryUrl` (sendChannelUnavailable);
 *   200 → the home canonical and og:url dropped (a channel slot, /@user/<slot>, names /@user).
 */
async function shellHtml(urlPath, status, retryUrl = null) {
    let html = _base();
    if (!html) return null;
    const p = String(urlPath || '/');
    html = assets.renderRoute(html, p).replace(/<\/head>/i, `${PASTES_META}${VIDEO_META}</head>`);
    if (p === '/' && status !== 404) return html;
    const headEnd = html.search(/<\/head>/i);
    if (headEnd === -1) return html;
    let head = html.slice(0, headEnd);
    const rest = html.slice(headEnd);
    head = head
        .replace(/\s*<link\s+rel=["']canonical["'][^>]*>/ig, '')
        .replace(/\s*<meta\s+property=["']og:url["'][^>]*>/ig, '')
        .replace(/\s*<meta\s+name=["']twitter:url["'][^>]*>/ig, '');
    if (status === 404 || status === 503) {
        head = head
            .replace(/\s*<title>[\s\S]*?<\/title>/i, '')
            .replace(/\s*<meta\s+name=["']description["'][^>]*>/ig, '')
            .replace(/\s*<meta\s+name=["']robots["'][^>]*>/ig, '')
            .replace(/\s*<meta\s+property=["']og:[^"']*["'][^>]*>/ig, '')
            .replace(/\s*<meta\s+name=["']twitter:[^"']*["'][^>]*>/ig, '')
            .replace(/\s*<script type="application\/ld\+json">[\s\S]*?<\/script>/ig, '');
        if (status === 503) {
            // The channel's account did not load in time (ChannelAccountTimeout): the navigation and a way to try again.
            head += `\n    <title>Try again in a moment — ${SITE_NAME}</title>\n    <meta name="robots" content="noindex">\n    ${NOJS_STYLE}\n`;
            return _prerender(head + rest, `<h1>Try again in a moment</h1><p>This page could not be loaded just now.</p><p><a href="${esc(retryUrl || p)}">Try again</a> · <a href="/">Go to the home page</a></p>`);
        }
        head += `\n    <title>Page not found — ${SITE_NAME}</title>\n    <meta name="description" content="There is nothing at this address on ${SITE_NAME}.">\n    <meta name="robots" content="noindex">\n    ${NOJS_STYLE}\n`;
        return _prerender(head + rest, `<h1>Page not found</h1><p>There is nothing at this address on ${SITE_NAME}. It may have been deleted or made private, or the link may be mistyped.</p><p><a href="/">Go to the home page</a></p>`);
    }
    const slot = p.match(/^\/@([A-Za-z0-9_]{3,24})\/[^/]+\/?$/);
    if (slot) {
        // At most ACCOUNT_WAIT_MS: a stalled database costs the slot page its canonical, never a held request.
        const user = await _accountWithin(() => db.getUserByUsername(slot[1])).catch(() => null);
        if (user) head += `\n    <link rel="canonical" href="${esc(abs(`/@${user.username}`))}">\n`;
        // A stream slot is its channel's page: it says no to AI training when the channel's owner did (sendShell adds the
        // header). Its owner's read waits at most ACCOUNT_WAIT_MS as well; one that runs out says no.
        if (user && aiTraining.enabled() && aiTraining.trainNow(await _accountWithin(() => aiTraining.subjectOf(user.id)).catch(() => null)) !== true) head = require('openvibe-shared/agent-layer').noTrainingMeta(head);
    }
    return head + rest;
}

// ── Cache (rendered HTML per path, short TTL) ───────────────────────────────────────────────
const _cache = new Map(); // path (with ?page=N) -> rendered page and its cache deadlines
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 500;
function _cacheGet(key) { const e = _cache.get(key); return e && (Date.now() - e.at) < e.ttl ? e : null; }
// path -> when the latest render that found nothing there (deleted, private, banned) started. Kept apart from _cache so
// a run of unknown paths never pushes real pages out; bounded like it.
const _gone = new Map();
function _cacheSet(key, entry) {
    // A render that started earlier read older data: its result never replaces the copy of one that started later
    // (a stalled render can finish after a newer one has been cached), nor comes back after a render that started
    // later (or at the same moment) found the page gone.
    const held = _cache.get(key);
    if (held && held.startedAt > entry.startedAt) return;
    const goneAt = _gone.get(key);
    if (goneAt !== undefined && goneAt >= entry.startedAt) return;
    _gone.delete(key);
    if (_cache.size >= CACHE_MAX) { const first = _cache.keys().next().value; _cache.delete(first); }
    _cache.set(key, entry);
}
/** A render that started at `startedAt` found nothing to show: the copy it would have replaced is dropped with it. */
function _cacheDrop(key, startedAt) {
    const held = _cache.get(key);
    if (held && held.startedAt > startedAt) return;
    if (held) _cache.delete(key);
    const goneAt = _gone.get(key);
    if (goneAt !== undefined && goneAt >= startedAt) return;
    _gone.delete(key);
    if (_gone.size >= CACHE_MAX) _gone.delete(_gone.keys().next().value);
    _gone.set(key, startedAt);
}

// ── The last good copy (plan card 79 OPS-06; off unless LIVE_SEO_STALE=1, config.seoStale) ──
// An expired entry stays in _cache until it is replaced or pushed out. When a fresh render throws or has not answered
// after afterMs, a signed-out visitor gets that copy (at most maxAgeMs old), marked stale and not cached, rather than
// the empty app page or an endless wait. A page that answered "not found" or "private" is never replaced by a copy
// (that answer drops it, _cacheDrop, and no render that started before it puts it back), and a copy that says a
// stream is live is never sent (it may have ended): the live JSON-LD, or the home's Live now and a channel's byline
// (meta.saysLive). Nor is a copy about a person whose AI training answer changed since it was rendered (_train, the
// kept page's rule): its robots meta would say the old answer. Nor is a page built from a stream's words, which is kept
// only HIDDEN_CHECK_MS (meta.noStaleCopy: a recap, an AI note); and a channel whose account read failed answers 503
// (ChannelAccountTimeout), copy or not.
// setTimeout fires at once for a delay past 2^31-1 ms, so a larger afterMs is as invalid as NaN.
const _MAX_TIMER_MS = 2 ** 31 - 1;
const _okMs = (n, min, max) => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
/** The switch's settings, or null when it is off or a bound is not a usable number (an unset or garbled env var). */
function _staleSettings() {
    const s = config && config.seoStale;
    if (!s || s.enabled !== true) return null;
    if (!_okMs(s.afterMs, 0, _MAX_TIMER_MS) || !_okMs(s.maxAgeMs, 1, Number.MAX_SAFE_INTEGER)) return null;
    return s;
}
/** When a cached copy's data was read: the start of its render (a late render read its data that long ago). */
const _copyTime = (e) => (e.startedAt ?? e.at);
/** True when a copy read at `time` is still within maxAgeMs now; false for a time that is not a valid past instant. */
function _youngEnough(time, s) {
    const age = Date.now() - time;
    return typeof time === 'number' && Number.isFinite(age) && age >= 0 && age <= s.maxAgeMs;
}
/**
 * A kept page whose share image may have been taken down since (meta.recheck: a Rundown episode's picture, _pictureNow)
 * is sent only when that check says it still stands: as a fresh kept page, as a newer one found after a wait, or as the
 * last good copy. A check that fails or stalls says no. The check is awaited, so a withdrawal (invalidateRundown, a
 * hide, an opt-out, an episode no longer Everyone's) or a newer render may land while it runs: the page is sent only
 * when it is still the one kept under `key` once the check has answered, and otherwise the page is read again.
 */
const _stillShown = async (key, e) => !e.recheck || ((await e.recheck()) === true && _cache.get(key) === e);
function _staleCopy(key, s) {
    const e = _cache.get(key);
    if (!e || !e.html || e.saysLive || e.noStaleCopy || !_youngEnough(_copyTime(e), s) || e.html.includes('"isLiveBroadcast":true') || _train(e) !== e.train) return null;
    return e;
}
/**
 * Marks a copy stale: a <meta name="ov-stale"> in the head, and a note at the top of the page's first <main> (the
 * no-JS snapshot's, the shell's own, or any other), or right after <body> when it has none, so a reader
 * without JavaScript sees it whatever the page's markup.
 */
function _markStale(html, at) {
    const when = new Date(at);
    const note = `<p role="status" data-ov-stale>This is a saved copy from ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC. Some parts may be out of date.</p>`;
    html = html.replace(/<\/head>/i, `    <meta name="ov-stale" content="${when.toISOString()}">\n</head>`);
    const body = /<body\b[^>]*>/i.exec(html);
    const from = body ? body.index + body[0].length : 0;
    const main = /<main\b[^>]*>/i.exec(html.slice(from));
    const cut = main ? from + main.index + main[0].length : (body ? from : -1);
    return cut === -1 ? html : html.slice(0, cut) + note + html.slice(cut);
}

const SEO_ROUTE_RE = /^\/(?:$|content$|moments$|vods$|clips$|pastes$|rundown(?:\/(?:topics|s\/[A-Za-z0-9_.-]{1,64}|t\/[a-z0-9-]{1,80}|e\/\d{1,12}|[A-Za-z0-9_.-]{1,64}))?$|chat$|search$|documentation$|updates$|glossary$|vod\/\d+$|clip\/\d+$|recap\/\d+$|p\/[A-Za-z0-9_-]+$|@[A-Za-z0-9_]{3,24}$)/;

/** ?page=N on a channel, Content, Moments or the Rundown; 1 on other pages. */
function _pageParam(p, query) {
    const feed = p === '/content' || p === '/moments';
    const rundown = p === '/rundown';
    if (!feed && !rundown && !CHANNEL_PATH_RE.test(p)) return 1;
    const raw = query && typeof query.page === 'string' ? query.page : '';
    return /^\d{1,4}$/.test(raw) ? Math.min(rundown ? 100 : (feed ? FEED_MAX_PAGE : CHANNEL_MAX_PAGE), Math.max(1, parseInt(raw, 10))) : 1;
}

/** Glossary twins need the same hard cache limit as the page; the generic agent layer uses 300s. */
async function glossaryTwin(req, res, next) {
    if (!['GET', 'HEAD'].includes(req.method)) return next();
    let url;
    try { url = new URL(req.url, 'https://agent.invalid'); } catch { return next(); }
    // Normalize the same aliases as the Shared twin and Live's page renderer.
    // Otherwise /glossary/.md can fall through to Shared's longer cache lifetime.
    const p = url.pathname.replace(/\.md$/, '').replace(/\/+$/, '');
    if (p !== '/glossary') return next();
    const named = url.pathname.endsWith('.md') || url.searchParams.get('format') === 'markdown';
    if (!named && req.accepts(['html', 'text/markdown']) !== 'text/markdown') return next();
    try {
        url.searchParams.delete('format');
        const twin = require('openvibe-shared/agent-layer');
        const descriptor = require('../agent-descriptor');
        const { home, llms } = twin.agentManifest(descriptor);
        const canonical = new URL(p + url.search, home).href;
        const agents = descriptor.forAgents === false ? null : { ...descriptor, home };
        const glossary = require('./glossary');
        const decorate = (g) => {
            const meta = _glossaryMeta(g);
            const html = render(meta, '/glossary');
            if (!html) return null;
            const body = twin.markdownTwin({ html, title: meta.title, canonical, agents });
            const digest = require('node:crypto').createHash('sha1').update(body).digest('base64url').slice(0, 22);
            return { body, tag: `W/"md-${digest}"`, meta };
        };
        let page = decorate(await glossary.get());
        if (!page) return next();
        const now = Date.now();
        const expired = now >= page.meta.registryExpiresAt;
        if (expired) page = decorate(glossary.fallbackAnswer());
        const until = Math.min(page.meta.cacheExpiresAt, page.meta.registryExpiresAt);
        const age = expired ? 0 : Math.max(0, Math.floor((until - now) / 1000));
        res.set('Link', twin.linkHeaderTags(p + url.search, llms).header + `, <${canonical}>; rel="canonical"`);
        res.set('Vary', 'Accept');
        res.set('Cache-Control', `${named ? 'public' : 'private'}, max-age=${age}, must-revalidate`);
        res.set('ETag', page.tag);
        res.set('Content-Signal', 'search=yes, ai-input=yes, ai-train=yes');
        res.set('X-Markdown-Tokens', String(Math.ceil(page.body.length / 4)));
        const tags = String(req.headers['if-none-match'] || '').split(/,\s*/);
        if (tags.includes(page.tag) || tags.includes('*')) return res.status(304).end();
        res.set('Content-Type', 'text/markdown; charset=utf-8');
        return res.end(req.method === 'HEAD' ? undefined : page.body);
    } catch (err) {
        return next(err);
    }
}

async function middleware(req, res, next) {
    const p = (req.path || '/').replace(/\/+$/, '') || '/';
    if (req.method !== 'GET' && !(req.method === 'HEAD' && p === '/glossary')) return next();
    // A Markdown twin request (openvibe-shared/agent-layer answers it after this middleware). `<path>.md` is one too: The
    // Rundown's /rundown/<name> pattern lets a dot in, and no username has one.
    if (p.endsWith('.md') || (req.query && req.query.format === 'markdown') || req.accepts(['html', 'text/markdown']) === 'text/markdown') return next();
    // A recording or clip page a crawler fetched (Task 11, 12-16): /vod/<id>, /clip/<id> (and the old /vods, /clips
    // shapes) normally 301s to OpenVibe.Video before this runs; if one reaches the SEO renderer, it still counts one
    // public bot view, fire and forget. Person browsers send nothing.
    const botItem = /^\/(vods?|clips?)\/([0-9]{1,15})\/?$/.exec(p);
    if (botItem) require('../web/bot-views').noteBotView(req, botItem[1].startsWith('vod') ? 'vod' : 'clip', botItem[2]);
    if (!SEO_ROUTE_RE.test(p)) return next();
    // A paste Community owns is never rendered here (the handover answers it first; this keeps it
    // so if the mount order ever changes).
    if (p.startsWith('/p/')) return next();
    // Every client gets the same page, whatever it sends as Accept: browsers, crawlers, curl and
    // monitors. (It used to be skipped unless Accept named text/html, so a crawler or tool that sent
    // */* got the home page's title and canonical for every channel, VOD and clip.) Nothing fetches
    // these paths for data: the API is under /api.
    const page = _pageParam(p, req.query);
    const combo = p.startsWith('/rundown') ? _rundownKey(req.query) : '';
    const section = CHANNEL_PATH_RE.test(p) && ['videos', 'clips', 'clips-taken', 'pastes'].includes(req.query.section) ? req.query.section : '';
    const keyQuery = [combo || (section && 'section=' + section), page > 1 && 'page=' + page].filter(Boolean).join('&');
    const key = keyQuery ? p + '?' + keyQuery : p;
    // This renderer and the SPA fallback's status check share one wait on upstreams (page-status.js).
    req.ovLookupDeadlineAt = Date.now() + pageStatus.LOOKUP_DEADLINE_MS;
    let noStore = req.liveIdentity || req.liveLocalProfile || (p === '/rundown' && page === 1);
    // A Rundown page stops being Everyone's the moment a hide, an opt-out or a stricter audience lands
    // (invalidateRundown): only this server can drop its copy then, so no shared cache (Cloudflare, a proxy) is
    // allowed to keep one; the reader's own browser asks again before every use (max-age=0), since a take its streamer
    // deletes the next moment may be on the page.
    const rundownPage = p === '/rundown' || p.startsWith('/rundown/');
    // A channel page read while its AI overview was hidden (invalidateChannels ran in between) is treated the same way.
    const channelPage = p.startsWith('/@');
    const gen = () => (rundownPage ? _rundownGeneration : channelPage ? _channelGeneration : 0);
    const homeCopy = p === '/' ? _within(require('../home/routes').heroSlogans(), LIST_WAIT_MS) : null;
    const homeCounts = homeCopy ? require('../chat/chat-reads').homeCounts() : null;
    // "Right now" with nobody live: read for each page sent (never kept with a stored copy), bounded like the counts.
    const homeQuiet = homeCopy ? _within(require('../home/quiet-now').current(), LIST_WAIT_MS) : null;
    const homeFrame = homeCopy ? _within(_homeHeroImage(), LIST_WAIT_MS) : null;
    // The board's numbers come from the same cached build as the browser's /api/home/hero, so the two boards agree. A cold
    // build (just after a restart) is not waited for: the page's own stats draw the board until it is ready. The wait
    // ends HOME_BOARD_WAIT.ms after the request arrived, but a build that lands later, while the page is still being
    // rendered, still draws the board: the deadline used to throw it away and draw the page's stats.
    let homeBuilt = null;
    const homeBuild = homeCopy ? Promise.resolve().then(() => require('../home/routes').heroPayload()).then((built) => { homeBuilt = built; return built; }, () => null) : null;
    const homeBoard = homeCopy ? _within(homeBuild, HOME_BOARD_WAIT.ms) : null;
    const staleSettings = noStore ? null : _staleSettings();
    const send = async ({ html, ttl, homeStats, train, cacheExpiresAt = Infinity, registryExpiresAt = Infinity, unavailable = false }, maxAgeMs = ttl, staleAt = 0) => {
        const link = seo.linkHeaderTags(abs(key), `${baseUrl()}/llms.txt`).header;
        // Keep the home shell cached independently of the current copy, clock and Chat counts.
        if (homeCopy) {
            const [batch, waited] = await Promise.all([homeCopy, homeBoard]);
            const board = homeBuilt || waited;
            const built = board?.payload?.stats || homeStats;
            const quiet = await homeQuiet;
            const stats = built ? { ...built, ...await homeCounts, quiet: quiet === _TIMED_OUT ? null : quiet } : null;
            html = _homeHero(html, batch, stats);
            const frame = await homeFrame;
            html = _homeHeroFrame(html, frame === _TIMED_OUT ? null : frame);
        }
        if (staleAt) html = _markStale(html, staleAt);
        // The bar is printed and the CSP hashed before the deadline below is read: either may cross it.
        html = finishHtml(html, p);
        const csp = assets.cspReportOnly(html);
        // Rendering (or preparing a cached page) may have crossed the glossary's
        // hard deadline. Zeroing max-age alone still sends the expired body.
        const now = Date.now();
        if (now >= registryExpiresAt) return false;
        // A copy may cross maxAgeMs while the render or the home's extras are awaited: it is not sent then.
        if (staleAt && !(staleSettings && _youngEnough(staleAt, staleSettings))) return false;
        const remaining = Math.min(maxAgeMs, cacheExpiresAt - now, registryExpiresAt - now, require('../web/theme-paint').remainingMs(html));
        setRobotsHeader(res, html);
        if (train !== undefined && train !== true) require('openvibe-shared/agent-layer').noTraining(res);
        if (unavailable) res.status(503).set('Retry-After', '30');
        res.set('Cache-Control', staleAt || noStore || p === '/' || unavailable ? 'no-store' : (rundownPage ? 'private, max-age=0, must-revalidate' : `public, max-age=${Math.max(0, Math.floor(remaining / 1000))}, must-revalidate`));
        if (staleAt) res.set('Age', String(Math.max(0, Math.floor((now - staleAt) / 1000))));
        res.set('Link', link);
        res.set('Vary', 'Accept');
        res.set('Content-Security-Policy-Report-Only', csp);
        res.type('html').send(html);
        return true;
    };
    try {
        // Check for a changed index.html before trusting the page cache: a cache hit would otherwise
        // skip the check and keep serving pages that point at the previous asset versions.
        _base();
        let cached = noStore ? null : _cacheGet(key);
        // A kept head whose share image was taken down since (_pictureNow) is built again, never sent.
        // One dropped or replaced while it was asked is not sent either (and a newer one kept meanwhile stays kept).
        if (cached && !await _stillShown(key, cached)) { if (_cache.get(key) === cached) _cache.delete(key); cached = null; }
        if (cached) {
            if (!cached.html.includes('"isLiveBroadcast":true') && _train(cached) === cached.train && await send(cached, cached.ttl - (Date.now() - cached.at))) return;
            _cache.delete(key);
        }
        const stale = staleSettings ? _staleCopy(key, staleSettings) : null;
        // Asked again as it is kept (send or the late refill may wait): a Rundown withdrawal or a channel's hidden AI
        // overview (invalidateChannels) that landed after the read is not undone, and a page read while one landed is
        // never kept.
        const keepable = (entry) => !noStore && entry.ttl > 0 && !entry.raced && !entry.unavailable && !((rundownPage || channelPage) && gen() !== entry.generation);
        const rendering = (async () => {
            const startedAt = Date.now();
            // A Rundown page whose words were withdrawn while it was read (invalidateRundown ran in between) may carry
            // them: it is read again, once, and one still raced is sent to this reader alone and never kept.
            let meta, html, generation, train, raced = false;
            for (let attempt = 0; attempt < 2; attempt++) {
                generation = gen();
                meta = await _pageMeta(p, { page, query: req.query, identity: req.liveIdentity });
                // Deleted, private or banned now: its copy is never sent again (a later stall or failure would). Only a
                // signed-out render says so: a signed-in visitor's answers for their own account (another's channel is
                // null to them) and the public copy is not theirs to drop.
                if (!meta) { if (!noStore) _cacheDrop(key, startedAt); return { meta: null }; }
                train = _train(meta);
                html = render(p === '/' ? { ...meta, homeStats: null } : train === undefined ? meta : { ...meta, train }, p);
                if (!html) return { meta, entry: null };
                // A page whose read hung or failed carries no words to withdraw: it is not read (and waited for) again.
                raced = (rundownPage || channelPage) && !meta.unavailable && generation !== gen();
                if (!raced) break;
            }
            const at = Date.now();
            const { cacheExpiresAt = Infinity, registryExpiresAt } = meta;
            const ttl = Math.min(meta.cacheTtlMs ?? CACHE_TTL_MS, Math.max(0, cacheExpiresAt - at));
            return { meta, entry: { html, at, startedAt, ttl, homeStats: meta.homeStats, cacheExpiresAt, registryExpiresAt, generation, raced, unavailable: meta.unavailable === true, saysLive: meta.saysLive === true, noStaleCopy: meta.noStaleCopy === true, train, recheck: meta.recheck, ...(Object.prototype.hasOwnProperty.call(meta, 'trainSubject') ? { trainSubject: meta.trainSubject } : {}) } };
        })();
        let done = stale ? await _within(rendering, staleSettings.afterMs) : await rendering;
        // A Rundown page or report whose one read hung or failed (meta.unavailable, its 503) is a failed render too: the
        // last good copy, when there is one, is sent instead of the 503.
        const unread = done !== _TIMED_OUT && done != null && done.entry != null && done.entry.unavailable;
        if (stale && (done === _TIMED_OUT || done == null || unread)) {
            // A channel whose account read failed: main's 503 "try again", never a copy (it would say the account is
            // there and not banned on a read that did not answer) and never the app page.
            if (done == null) {
                const failure = await rendering.then(() => null, (err) => err);
                if (failure instanceof ChannelAccountTimeout) return await sendChannelUnavailable(req, res, p);
            }
            // The render keeps going; when it finishes it refills the cache (unless a later render already did, or a
            // Rundown withdrawal landed since it read), so the next visitor gets a fresh page.
            const refill = () => rendering.then((r) => { if (r && r.entry && keepable(r.entry)) _cacheSet(key, r.entry); }, () => {});
            // While this request waited, another may have cached a newer page, and the copy may have aged past
            // maxAgeMs: what is sent is read from the cache now, never the entry looked at before the wait.
            const newer = _cacheGet(key);
            if (newer && !newer.html.includes('"isLiveBroadcast":true') && _train(newer) === newer.train && await _stillShown(key, newer) && await send(newer, newer.ttl - (Date.now() - newer.at))) { refill(); return; }
            const copy = _staleCopy(key, staleSettings);
            if (copy && await _stillShown(key, copy) && await send(copy, 0, _copyTime(copy))) {
                refill();
                console.warn('[SEO] render', done === _TIMED_OUT ? 'too slow' : unread ? 'unavailable' : 'failed', 'for', p, '- sent the copy from', new Date(_copyTime(copy)).toISOString());
                return;
            }
            // No copy young enough any more: as if there had been none (a failed render reaches the app page, a slow
            // one is awaited, an unavailable read is its 503).
            if (done == null) return next();
            done = await rendering;
        }
        const { meta, entry } = done;
        if (!meta) return next(); // unknown, private or not found: the SPA fallback answers (404 when it names nothing)
        if (!entry) return next();
        if (entry.raced) noStore = true;
        const { html, at, ttl } = entry;
        if (await send(entry, html.includes('"isLiveBroadcast":true') ? 0 : ttl)) {
            // Asked again as it is kept (send may wait): a withdrawal that landed after the read is not undone.
            if (keepable(entry)) _cacheSet(key, entry);
            return;
        }
        // Only glossary metadata carries a hard deadline. If it expired during
        // this response, render curated terms once without caching or retrying.
        const fallback = render(_glossaryMeta(require('./glossary').fallbackAnswer()), p);
        if (!fallback) return next();
        await send({ html: fallback, at, ttl: 0 });
    } catch (e) {
        if (e instanceof ChannelAccountTimeout) return await sendChannelUnavailable(req, res, p);
        console.warn('[SEO] render failed for', p, '-', e.message);
        return next();
    }
}

/** 503 for a channel whose account did not load in time: the shell with the navigation and "Try again", never cached. */
async function sendChannelUnavailable(req, res, p) {
    console.warn('[SEO] channel account lookup timed out for', p);
    let html = null;
    // "Try again" reloads this address (its ?section= and ?page=), never one on another host (//… or /\…).
    const here = String(req.originalUrl || '');
    try { html = await shellHtml(p, 503, /^\/(?![/\\])/.test(here) ? here : p); } catch { html = null; }
    res.status(503).set('Retry-After', '30').set('Cache-Control', 'no-store');
    if (!html) return res.type('text/plain').send('This page could not be loaded just now. Try again in a moment.');
    html = finishHtml(html, p);
    setRobotsHeader(res, html);
    res.set('Content-Security-Policy-Report-Only', assets.cspReportOnly(html));
    return res.type('html').send(html);
}

let _channelGeneration = 0;   // counts invalidateChannels: a channel page read before one is not kept after it
// _clearCache: for tests (the cache is keyed by path and page, so a query string does not pass it).
function invalidateChannels() {
    _channelGeneration++;
    for (const key of _cache.keys()) if (key.startsWith('/@')) _cache.delete(key);
}
// The Rundown's pages (/rundown, its topics, episodes and streamers): staff hid something or a streamer kept
// themself out (server/rundown/read.js), so a kept page may still carry the words in its description. Its last good
// copy is in _cache too, so a withdrawal drops that as well.
let _rundownGeneration = 0;   // counts withdrawals: a render that started before one is not kept after it
function invalidateRundown() {
    _rundownGeneration++;
    for (const key of _cache.keys()) if (key === '/rundown' || key.startsWith('/rundown/') || key.startsWith('/rundown?')) _cache.delete(key);
}
module.exports = { _headBlock, _siteGraph, _train, invalidateChannels, invalidateRundown, CHANNEL_EARLY, ChannelAccountTimeout, sendChannelUnavailable, middleware, glossaryTwin, shellHtml, _pageMeta, _pageParam, _channelAccount, _pub, pasteHref, _clearCache: () => _cache.clear(), _terms, _homeBoardWait: HOME_BOARD_WAIT, _markStale, render, _homeHeroImage, _homeHeroFrame, SITE_NAME, baseUrl, isAiClip, isoDate, SEO_ROUTE_RE };
