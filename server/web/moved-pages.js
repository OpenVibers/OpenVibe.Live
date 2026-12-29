'use strict';
/**
 * Pages that moved, to another OpenVibe site or to another page here, and addresses people guess: a permanent redirect
 * from Live's old or guessed address, so what people type and what our own notes name keeps working. This is the one
 * list of them; the SPA holds no copy (an in-app move to an address no route knows asks the server once,
 * public/js/app.js routeFromURL), and page-status.js never sees these paths, because this is mounted before the SEO
 * middleware and the SPA fallback (server/index.js).
 *
 *   /how-it-works, /how-openvibe-works   → OpenVibe.Network's How OpenVibe works page
 *   /feed                                → OpenVibe.Network's feed (the same address Live's home links when the menu
 *                                          is not there, public/js/app-home.js openHomeFeed)
 *   /videos, /recordings                 → /content here, the Content feed (the phone's bottom bar calls it "Videos",
 *                                          public/js/ov-navbar-live.js appBar; 12-23 both were a 404)
 *
 * /vods and /clips are real pages (the Content feed with a filter), not entries here.
 *
 * One trailing slash is allowed, case does not matter, and the query goes along. The host is never taken from the
 * request: a page on the Network gets the Network's configured address, a page here a path on this site, so no
 * address can send a visitor anywhere else.
 */

const networkUrl = () => {
    let url = '';
    try { url = require('../config').openvibeToolsUrl || ''; } catch { /* the default below */ }
    return String(url || process.env.OV_NETWORK_URL || 'https://openvibe.network').replace(/\/+$/, '');
};

/** Live's path (lowercase, no slashes) → the path on OpenVibe.Network. */
const MOVED = Object.freeze({
    'how-it-works': '/how-it-works',
    'how-openvibe-works': '/how-it-works',
    feed: '/feed',
});

/** Live's path (lowercase, no slashes) → the page on this site that has what was wanted. */
const ON_SITE = Object.freeze({
    videos: '/content',
    recordings: '/content',
});

const PATH_RE = new RegExp(`^/(${[...Object.keys(MOVED), ...Object.keys(ON_SITE)].join('|')})/?$`, 'i');

/** The address `pathname` moved to (absolute for the Network, a path for this site), with `search` (the query, '?…'
 *  or ''), or null when it did not move. */
function movedTo(pathname, search = '') {
    const m = PATH_RE.exec(String(pathname || ''));
    if (!m) return null;
    const key = m[1].toLowerCase();
    const q = typeof search === 'string' && search.startsWith('?') && search.length > 1 ? search : '';
    if (Object.prototype.hasOwnProperty.call(ON_SITE, key)) return `${ON_SITE[key]}${q}`;
    return `${networkUrl()}${MOVED[key]}${q}`;
}

/** Mount the redirects (GET and HEAD). */
function register(app) {
    app.get(PATH_RE, (req, res, next) => {
        const q = req.originalUrl.indexOf('?');
        const to = movedTo(req.path, q >= 0 ? req.originalUrl.slice(q) : '');
        return to ? res.redirect(301, to) : next();
    });
}

module.exports = { register, movedTo, MOVED, ON_SITE };
