'use strict';
/**
 * Moved and guessed addresses: paths people type or old links carry that name no page of their own, each answered with a
 * 301 to the page that has what they wanted, the query kept (/videos?sort=top lands on /content?sort=top).
 *
 * One table for all of them, so a new guess is one line here and test/moved-pages.test.js checks it: every address
 * answers 301 to a page that answers 200. Mounted before the SEO middleware and the SPA fallback (server/index.js), so
 * people and crawlers get the same redirect, never the 404 the fallback gives a path it does not know
 * (server/web/page-status.js). Inside the app, a link to one of them reloads so this answers it (routeFromURL in
 * public/js/app.js).
 *
 * /vods and /clips are real pages (the Content feed with a filter), not entries here.
 */

// path (no trailing slash) → where it lives. Only paths on this site: a target never leaves it.
const MOVED = Object.freeze({
    // The phone's bottom bar calls the Content feed "Videos" (public/js/ov-navbar-live.js appBar); 12-23 it was a 404.
    '/videos': '/content',
    '/recordings': '/content',
});

/** The address `pathname` + `search` moved to, or null. A trailing slash and capitals are the same path, as Express
 *  routes them (/Videos/ is /videos). */
function movedTo(pathname, search = '') {
    const p = String(pathname || '').toLowerCase();
    const key = p.length > 1 ? p.replace(/\/$/, '') : p;
    if (!Object.prototype.hasOwnProperty.call(MOVED, key)) return null;
    const q = String(search || '');
    return MOVED[key] + (q.startsWith('?') && q.length > 1 ? q : '');
}

/** Mount the redirects (GET, and HEAD through Express's GET routing). */
function register(app) {
    app.get(Object.keys(MOVED), (req, res, next) => {
        const q = req.originalUrl.indexOf('?');
        const to = movedTo(req.path, q >= 0 ? req.originalUrl.slice(q) : '');
        return to ? res.redirect(301, to) : next();
    });
}

module.exports = { MOVED, movedTo, register };
