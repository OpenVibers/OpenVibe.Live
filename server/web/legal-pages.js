'use strict';
/**
 * Terms, Privacy and DMCA (and Refunds, Contact and the open numbers) come from openvibe-shared/legal with the
 * `streaming` profile, the same text every OpenVibe site serves (OpenVibe.Chat and OpenVibe.Network mount it the same
 * way). Live's three hand-written pages (public/tos.html, privacy.html, dmca.html) are gone since 12-24; what only they
 * said was carried into openvibe-shared first (v4.507.0 "What's generally fine", v4.511.0 privacy, #1151,
 * v4.512.0 the rest, #1154: what the code really does, checked line by line).
 *
 * The old addresses move for good: /tos, /tos.html, /privacy.html and /dmca.html answer 301 to /terms, /privacy and
 * /dmca, the query kept. /how-it-works never reaches the shared handler here: server/web/moved-pages.js sends it to
 * OpenVibe.Network first.
 *
 * Those 301s say `Cache-Control: no-cache`: a browser may keep one but asks again before it follows it. The release
 * before this one answered /terms with a 302 to /tos, so after a `deploy.sh --rollback` a browser that had kept /tos →
 * /terms for good would go round /tos → /terms → /tos until it gave up (12-24).
 *
 * The short addresses in any case (/Terms, /PRIVACY, /Dmca/ …) 301 to the lowercase one, the query kept: Live's own
 * routes matched them in any case before 12-24, and the shared handler only knows the lowercase names.
 *
 * Two additions to the shared page. Live's look before first paint (openvibe-shared/look-boot, as on every other Live
 * page), so a person on a light theme does not see the dark fallback until the deferred theme-loader.js arrives.
 * And the brand family's touch icon and manifest (server/web/brand-family.js complete()), which the shared page does
 * not name: every Live page names the same favicon, touch icon and manifest at their revisions (plan 149).
 */
const legal = require('openvibe-shared/legal');
const lookBoot = require('openvibe-shared/look-boot');
const brandFamily = require('./brand-family');

const SITE = Object.freeze({ id: 'live', service: 'live', host: 'openvibe.live', name: 'OpenVibe.Live', profile: 'streaming' });

/** Old address (lowercase) → its short one. */
const OLD = Object.freeze({ '/tos': '/terms', '/tos.html': '/terms', '/privacy.html': '/privacy', '/dmca.html': '/dmca' });
const OLD_RE = /^\/(tos|tos\.html|privacy\.html|dmca\.html)\/?$/i;
/** The shared addresses Live serves (how-it-works is moved-pages' OpenVibe.Network redirect), in any case. */
const SHORT = legal.PATHS.map((p) => p.slice(1)).filter((p) => p !== 'how-it-works');
const SHORT_RE = new RegExp(`^/(${SHORT.join('|')})/?$`, 'i');

/** The short address for an old one, with the query (`search`, '?…' or ''), or null. */
function shortAddress(pathname, search = '') {
    const m = OLD_RE.exec(String(pathname || ''));
    if (!m) return null;
    const q = typeof search === 'string' && search.startsWith('?') && search.length > 1 ? search : '';
    return OLD['/' + m[1].toLowerCase()] + q;
}

/** The lowercase address for a short one written in another case (`/Terms` → `/terms`), with the query, or null. */
function lowercaseAddress(pathname, search = '') {
    const m = SHORT_RE.exec(String(pathname || ''));
    if (!m || m[1] === m[1].toLowerCase()) return null;
    const q = typeof search === 'string' && search.startsWith('?') && search.length > 1 ? search : '';
    return '/' + m[1].toLowerCase() + q;
}

/** The shared page with Live's look-boot placed before its first stylesheet (right after the charset). */
function withLookBoot(html) {
    const themePaint = require('./theme-paint');
    if (themePaint.urls()) return themePaint.apply(html, true);
    const at = '<meta charset="utf-8">';
    return typeof html === 'string' && html.includes(at) ? html.replace(at, at + lookBoot.tag()) : html;
}

/** Mount the redirects and the documents (GET and HEAD). Before the static files and the SPA fallback. */
function register(app) {
    app.get(OLD_RE, (req, res) => {
        const q = req.originalUrl.indexOf('?');
        res.set('Cache-Control', 'no-cache');
        res.redirect(301, shortAddress(req.path, q >= 0 ? req.originalUrl.slice(q) : ''));
    });
    app.get(SHORT_RE, (req, res, next) => {
        const q = req.originalUrl.indexOf('?');
        const to = lowercaseAddress(req.path, q >= 0 ? req.originalUrl.slice(q) : '');
        return to ? res.redirect(301, to) : next();
    });
    const shared = legal.handler(SITE);
    app.get(legal.PATHS, (req, res, next) => {
        const send = res.send.bind(res);
        res.send = (body) => send(brandFamily.complete(withLookBoot(body)));
        shared(req, res, next);
    });
}

module.exports = { register, shortAddress, lowercaseAddress, withLookBoot, SITE, OLD };
