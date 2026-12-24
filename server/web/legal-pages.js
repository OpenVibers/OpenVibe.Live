'use strict';
/**
 * Terms, Privacy and DMCA (and Refunds, Contact and the open numbers) come from openvibe-shared/legal with the
 * `streaming` profile, the same text every OpenVibe site serves (OpenVibe.Chat and OpenVibe.Network mount it the same
 * way). Live's three hand-written pages (public/tos.html, privacy.html, dmca.html) are gone since 12-24; what only they
 * said was carried into openvibe-shared first (v4.507.0 "What's generally fine", v4.511.0 privacy, #1151).
 *
 * The old addresses move for good: /tos, /tos.html, /privacy.html and /dmca.html answer 301 to /terms, /privacy and
 * /dmca, the query kept. /how-it-works never reaches the shared handler here: server/web/moved-pages.js sends it to
 * OpenVibe.Network first.
 *
 * One addition to the shared page: Live's look before first paint (openvibe-shared/look-boot, as on every other Live
 * page), so a person on a light theme does not see the dark fallback until the deferred theme-loader.js arrives.
 */
const legal = require('openvibe-shared/legal');
const lookBoot = require('openvibe-shared/look-boot');

const SITE = Object.freeze({ id: 'live', service: 'live', host: 'openvibe.live', name: 'OpenVibe.Live', profile: 'streaming' });

/** Old address (lowercase) → its short one. */
const OLD = Object.freeze({ '/tos': '/terms', '/tos.html': '/terms', '/privacy.html': '/privacy', '/dmca.html': '/dmca' });
const OLD_RE = /^\/(tos|tos\.html|privacy\.html|dmca\.html)\/?$/i;

/** The short address for an old one, with the query (`search`, '?…' or ''), or null. */
function shortAddress(pathname, search = '') {
    const m = OLD_RE.exec(String(pathname || ''));
    if (!m) return null;
    const q = typeof search === 'string' && search.startsWith('?') && search.length > 1 ? search : '';
    return OLD['/' + m[1].toLowerCase()] + q;
}

/** The shared page with Live's look-boot placed before its first stylesheet (right after the charset). */
function withLookBoot(html) {
    const at = '<meta charset="utf-8">';
    return typeof html === 'string' && html.includes(at) ? html.replace(at, at + lookBoot.tag()) : html;
}

/** Mount the redirects and the documents (GET and HEAD). Before the static files and the SPA fallback. */
function register(app) {
    app.get(OLD_RE, (req, res) => {
        const q = req.originalUrl.indexOf('?');
        res.redirect(301, shortAddress(req.path, q >= 0 ? req.originalUrl.slice(q) : ''));
    });
    const shared = legal.handler(SITE);
    app.get(legal.PATHS, (req, res, next) => {
        const send = res.send.bind(res);
        res.send = (body) => send(withLookBoot(body));
        shared(req, res, next);
    });
}

module.exports = { register, shortAddress, withLookBoot, SITE, OLD };
