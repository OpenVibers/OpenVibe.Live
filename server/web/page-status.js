'use strict';
/**
 * The HTTP status of a page path, for the SPA fallback in server/index.js.
 *
 * Every page is the same shell (public/index.html) rendered by the client router, so a typo, a
 * deleted VOD and a channel that never existed all used to answer 200: soft 404s that search
 * engines index and uptime checks cannot see. The fallback now asks statusFor() and sends the same
 * shell with 404 when the path names nothing; the client router still boots and renders its
 * not-found view (showNotFound in public/js/app.js).
 *
 * The pages, mirroring routeFromURL() in public/js/app.js and the routes in public/features.json
 * (server/seo/pages.js renders the crawlable ones first and hands anything it cannot find to the
 * fallback):
 *
 *   /                                                   home
 *   /content /moments                                   the feeds (people's work, AI's)
 *   /search                                             Live's channels, VODs and clips through OpenVibe.Search
 *   /vods /clips /pastes /updates /documentation /glossary  exact path (the first three are /content filtered)
 *   /settings /admin /themes                            exact path (the client redirects them)
 *   /dashboard/… /broadcast/… /chat/… /rundown/…        any depth: these pages route sub-paths themselves (/arena/… redirects)
 *   /@user  /@user/<slot>                               a user that exists; a renamed one's old name
 *                                                       answers 302 → /@current (never a bare /name)
 *   /to/user                                            302 → /@user for a user that exists (a renamed one's old name:
 *                                                       → /@current), else 404: other sites refuse an @ in a link
 *                                                       (RobotStreamer's description, docs/restreaming.md#your-page-there)
 *   /vod/:id  /clip/:id                                 a numeric id 301s to OpenVibe.Video before this runs
 *                                                       (server/web/video-handover.js); anything else is
 *                                                       answered here (a 404)
 *   /p/:slug                                            a paste that exists
 *   /recap/:streamId  /stream/:id                       a stream that exists
 *
 * Pages that moved to another site (/how-it-works, /feed …) or that people guess (/videos, /recordings → /content) 301
 * there before this runs (server/web/moved-pages.js).
 *
 * Everything else is 404. Server routes (API, docs, overlays, popouts, legal pages, static files)
 * answer before the fallback and are not affected.
 *
 * Cost: the home page and the fixed routes are a table lookup. Users and streams are one database
 * read. Media items and pastes are fetched once per id per minute (concurrent requests share the
 * fetch) and a visitor waits at most LOOKUP_DEADLINE_MS for one. When Media or Community cannot
 * answer in time, the page answers 200: an outage upstream must never turn real pages into 404s.
 */
const db = require('../db/database');
const media = require('../media-client');
const access = require('../media-proxy/access');

const OK = 200;
const NOT_FOUND = 404;
const UNAVAILABLE = 503;   // a channel whose account the database did not answer (in time): "Try again", never a held page

// Pages that exist only at their exact path.
const EXACT = new Set(['content', 'moments', 'vods', 'clips', 'pastes', 'updates', 'documentation', 'glossary', 'settings', 'admin', 'themes', 'search']);
// Pages that route their own sub-paths (dashboard tabs, broadcast slots, chat rooms, arena fighters).
const PREFIX = new Set(['dashboard', 'broadcast', 'chat', 'arena', 'rundown']);

// The client's channel-name rule (CHANNEL_USERNAME_RE in public/js/app.js); anything else it
// never treats as a channel.
const CHANNEL_RE = /^@+([A-Za-z0-9_]{3,24})$/;
const ID_RE = /^\d{1,15}$/;
const SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;

const FOUND_TTL_MS = 60_000;        // an item's visibility may change; a minute of staleness is fine
const MISSING_TTL_MS = 30_000;      // short, so a brand-new item is not a 404 for long
const UNKNOWN_TTL_MS = 10_000;      // upstream failed: retry soon, and answer 200 meanwhile
const LOOKUP_DEADLINE_MS = 2500;
const CACHE_MAX = 2000;

const MISSING = Symbol('missing');
const UNKNOWN = Symbol('unknown');

const _cache = new Map();   // key -> { at, ttl, value, pending }

/** Only the fields the visibility rule reads — the cache never holds titles or descriptions. */
function slimMediaRow(row) {
    if (!row || typeof row !== 'object') return MISSING;
    return {
        user_id: row.user_id ?? null,
        channel_user_id: row.channel_user_id ?? null,
        stream_id: row.stream_id ?? null,
        visibility: row.visibility ?? null,
        is_public: row.is_public ?? null,
    };
}

const isMissingError = (err) => !!err && (err.status === 404 || err.status === 410);

/**
 * The cached answer for `key`, loading it at most once at a time. Resolves within
 * LOOKUP_DEADLINE_MS, or by `deadlineAt` when the request has already spent part of that budget
 * (the SEO renderer runs first and sets req.ovLookupDeadlineAt); a slower load keeps running and
 * fills the cache for the next request.
 */
function lookup(key, load, deadlineAt = null) {
    const now = Date.now();
    let entry = _cache.get(key);
    if (!entry || (!entry.pending && now - entry.at >= entry.ttl)) {
        entry = { at: now, ttl: UNKNOWN_TTL_MS, value: UNKNOWN, pending: null };
        entry.pending = Promise.resolve()
            .then(load)
            .then(
                (value) => { entry.value = value; entry.ttl = value === MISSING ? MISSING_TTL_MS : FOUND_TTL_MS; },
                (err) => {
                    entry.value = isMissingError(err) ? MISSING : UNKNOWN;
                    entry.ttl = entry.value === MISSING ? MISSING_TTL_MS : UNKNOWN_TTL_MS;
                },
            )
            .then(() => { entry.at = Date.now(); entry.pending = null; return entry.value; });
        _cache.delete(key);
        _cache.set(key, entry);
        if (_cache.size > CACHE_MAX) _cache.delete(_cache.keys().next().value);
    }
    if (!entry.pending) return Promise.resolve(entry.value);
    const wait = deadlineAt ? Math.max(0, Math.min(LOOKUP_DEADLINE_MS, deadlineAt - Date.now())) : LOOKUP_DEADLINE_MS;
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, wait, UNKNOWN); });
    return Promise.race([entry.pending, deadline]).finally(() => clearTimeout(timer));
}

/** The signed-in visitor, or null. Only asked when a private item is at stake. */
async function visitor(req) {
    if (req.user !== undefined) return req.user || null;
    try { await require('../auth/auth').optionalAuth(req, null, () => {}); } catch { /* treat as anonymous */ }
    return req.user || null;
}

async function mediaItemStatus(req, kind, id) {
    if (!ID_RE.test(id)) return NOT_FOUND;
    const row = await lookup(`${kind}:${id}`, async () => slimMediaRow(kind === 'vod'
        ? await media.getVod(id, { timeoutMs: 10_000 })
        : await media.getClip(id, { timeoutMs: 10_000 })), req.ovLookupDeadlineAt || null);
    if (row === UNKNOWN) return OK;
    if (row === MISSING) return NOT_FOUND;
    // A recording also opens to the people its private agent stream is shared with (access.canWatchVod); a clip does not.
    const viewer = await visitor(req);
    return await (kind === 'vod' ? access.canWatchVod(viewer, row) : access.canView(viewer, row)) ? OK : NOT_FOUND;
}

/** A Rundown episode (one stream written up): anyone's, else the signed-in visitor's own (a private one); else 404. */
async function rundownEpisodeStatus(req, id) {
    if (!/^\d{1,12}$/.test(id)) return NOT_FOUND;
    const read = require('../rundown/read');
    const found = await lookup(`rundown-e:${id}`, async () => ((await read.episode(id, { viewer: null })) ? true : MISSING), req.ovLookupDeadlineAt || null);
    if (found !== MISSING) return OK;
    const user = await visitor(req);
    if (!user || !user.id) return NOT_FOUND;
    try { return (await read.episode(id, { viewer: { key: null, userId: user.id, subject: null } })) ? OK : NOT_FOUND; } catch { return OK; }
}

async function pasteStatus(req, slug) {
    if (!SLUG_RE.test(slug)) return NOT_FOUND;
    const found = await lookup(`paste:${slug}`, async () => {
        const p = await require('../pastes-client').getPaste(slug);
        return p && typeof p === 'object' ? true : MISSING;
    }, req.ovLookupDeadlineAt || null);
    return found === MISSING ? NOT_FOUND : OK;
}

async function channelStatus(segment) {
    const m = CHANNEL_RE.exec(segment);
    if (!m) return NOT_FOUND;
    // As the /@user page itself (seo/pages.js _channelAccount, plan 79 OPS-06): a database that does not answer within
    // LOOKUP_DEADLINE_MS, or fails, is a 503 "try again" at once, never a held request.
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, LOOKUP_DEADLINE_MS, UNAVAILABLE); });
    const read = (async () => (await db.getChannelByUsername(m[1]) || await db.getUserByUsername(m[1])) ? OK : NOT_FOUND)()
        .catch(() => UNAVAILABLE);
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/** /@user/agents/<ags_…>: an agent stream that exists, under its owner's channel. */
async function agentStatus(segment, id) {
    const m = CHANNEL_RE.exec(segment);
    if (!m || !/^ags_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id || ''))) return NOT_FOUND;
    try {
        const row = await require('../agent-streams/service').getByPublicId(id);
        return row && String(row.username || '').toLowerCase() === m[1].toLowerCase() ? OK : NOT_FOUND;
    } catch { return OK; }
}

async function streamStatus(id) {
    if (!ID_RE.test(id)) return NOT_FOUND;
    try { return await db.getStreamById(Number(id)) ? OK : NOT_FOUND; } catch { return OK; }
}

/**
 * 200 or 404 for a GET of `req.path`, which the SPA fallback is about to answer with the shell (503 for a channel whose
 * account the database did not answer: the fallback sends the "Try again" page instead).
 * Never rejects.
 */
async function statusFor(req) {
    try {
        const segs = String(req.path || '/').split('/').filter(Boolean);
        if (!segs.length) return OK;
        const [first, second] = segs;
        if (first === 'embed' && segs.length === 2) return await channelStatus(second.startsWith('@') ? second : `@${second}`);
        if (segs.length === 1 && EXACT.has(first)) return OK;
        // A Rundown episode that does not exist is a 404, not a page saying "Nothing here" (12-09, Search Console: e.g.
        // /rundown/e/2715). Its other pages route themselves.
        if (first === 'rundown' && second === 'e' && segs.length === 3) return await rundownEpisodeStatus(req, segs[2]);
        if (PREFIX.has(first)) return OK;
        if (first.startsWith('@')) {
            if (segs.length === 3 && segs[1] === 'agents') return await agentStatus(first, segs[2]);
            return segs.length <= 2 ? await channelStatus(first) : NOT_FOUND;
        }
        if (segs.length !== 2) return NOT_FOUND;
        switch (first) {
            case 'vod': return await mediaItemStatus(req, 'vod', second);
            case 'clip': return await mediaItemStatus(req, 'clip', second);
            case 'p': return await pasteStatus(req, second);
            case 'recap':
            case 'stream': return await streamStatus(second);
            case 'to': return await channelStatus(`@${second}`);   // spaFallback sends a found one on to /@<name>
            default: return NOT_FOUND;
        }
    } catch (err) {
        console.warn('[PageStatus]', req.path, '-', err && err.message);
        return OK;
    }
}

/**
 * The SPA fallback (server/index.js mounts it last, as `app.get('*')`): the shell for every page
 * path, with the status statusFor() decides. `sendShell(res, urlPath)` sends index.html rendered
 * for that path and returns false when the shell is unavailable.
 */
function spaFallback(sendShell) {
    return async (req, res, next) => {
        // Don't serve HTML for API routes
        if (req.url.startsWith('/api/') || req.url.startsWith('/ws/')) {
            return res.status(404).json({ error: 'Not found' });
        }
        let status = await statusFor(req);
        if (res.headersSent) return;
        if (status === UNAVAILABLE) return require('../seo/pages').sendChannelUnavailable(req, res, req.path).catch(next);
        const to = /^\/to\/([A-Za-z0-9_]{3,24})\/?$/.exec(req.path);
        if (to && status === OK) return res.redirect(302, `/@${to[1]}`);
        if (status === NOT_FOUND) {
            // Aliases are temporary and privacy-sensitive; never consult local audit history.
            const m = to ? [null, to[1], undefined] : /^\/@([A-Za-z0-9_]{3,24})(\/[^/]+)?\/?$/.exec(req.path);
            if (m && !req.liveIdentity && !req.liveLocalProfile) {
                const handles = require('../auth/usernames');
                const target = await handles.channelTarget(m[1]).catch(() => null);
                if (res.headersSent) return;
                if (target && target.username !== m[1]) return handles.redirect(req, res, target.username, m[2]);
            }
        }
        try {
            res.status(status);
            // seo.shellHtml is async, so sendShell may be too; awaiting a boolean is a no-op.
            if (!(await sendShell(res, req.path))) res.status(503).type('text/plain').send('Site shell unavailable');
        } catch (err) { next(err); }   // an async handler's throw would otherwise never reach Express
    };
}

/**
 * Record what another part of the same request just fetched fresh from upstream, so the status
 * check does not ask again: the SEO renderer (server/seo/pages.js) runs first, and when it passes a
 * page on (missing, or private to this visitor) the fallback would otherwise repeat its fetch. An
 * entry that is still fresh, or a lookup in flight, is left alone.
 */
function prime(key, value) {
    const e = _cache.get(key);
    if (e && (e.pending || Date.now() - e.at < e.ttl)) return;
    _cache.delete(key);
    _cache.set(key, { at: Date.now(), ttl: value === MISSING ? MISSING_TTL_MS : FOUND_TTL_MS, value, pending: null });
    if (_cache.size > CACHE_MAX) _cache.delete(_cache.keys().next().value);
}
/** A VOD or clip row (`row` null = Media said it does not exist). Only the visibility fields are kept. */
function primeMediaItem(kind, id, row) {
    if ((kind !== 'vod' && kind !== 'clip') || !ID_RE.test(String(id))) return;
    prime(`${kind}:${id}`, row ? slimMediaRow(row) : MISSING);
}
function primePaste(slug, found) {
    if (!SLUG_RE.test(String(slug))) return;
    prime(`paste:${slug}`, found ? true : MISSING);
}

/** Forget cached lookups (tests; or after a change that must show at once). */
function clearCache() { _cache.clear(); }

module.exports = { statusFor, spaFallback, clearCache, primeMediaItem, primePaste, EXACT, PREFIX, LOOKUP_DEADLINE_MS };
