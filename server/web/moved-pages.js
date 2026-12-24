'use strict';
/**
 * Pages that moved to another OpenVibe site: a permanent redirect from Live's old or guessed address, so what people type
 * and what our own notes name keeps working. This is the one list of them; the SPA holds no copy (an in-app move to an
 * address no route knows asks the server once, public/js/app.js routeFromURL), and page-status.js never sees these
 * paths, because this is mounted before the SEO middleware and the SPA fallback (server/index.js).
 *
 *   /how-it-works, /how-openvibe-works   → OpenVibe.Network's How OpenVibe works page
 *   /feed                                → OpenVibe.Network's feed (the same address Live's home links when the menu
 *                                          is not there, public/js/app-home.js openHomeFeed)
 *
 * One trailing slash is allowed, case does not matter, and the query goes along. The host is never taken from the
 * request, so no address can send a visitor anywhere but the Network.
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

const PATH_RE = new RegExp(`^/(${Object.keys(MOVED).join('|')})/?$`, 'i');

/** The absolute address `pathname` moved to, with `search` (the query, '?…' or ''), or null when it did not move. */
function movedTo(pathname, search = '') {
    const m = PATH_RE.exec(String(pathname || ''));
    if (!m) return null;
    const q = typeof search === 'string' && search.startsWith('?') && search.length > 1 ? search : '';
    return `${networkUrl()}${MOVED[m[1].toLowerCase()]}${q}`;
}

/** Mount the redirects (GET and HEAD). */
function register(app) {
    app.get(PATH_RE, (req, res, next) => {
        const q = req.originalUrl.indexOf('?');
        const to = movedTo(req.path, q >= 0 ? req.originalUrl.slice(q) : '');
        return to ? res.redirect(301, to) : next();
    });
}

module.exports = { register, movedTo, MOVED };
