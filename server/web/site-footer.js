'use strict';
/**
 * The network's footer in the page the server sends (the owner, 12-27): every OpenVibe site linked once, Live's own
 * columns, the legal links, for people and crawlers alike and before any script runs. openvibe-shared's footer.ssr
 * prints it (what /news or /chat of the other sites do); public/js/footer-live.js holds Live's links and which variant
 * a path gets, for this file and for the browser, whose OpenVibeFooter.init() then draws the same markup in place.
 */
const sharedFooter = require('openvibe-shared/footer');
const footerLive = require('../../public/js/footer-live.js');

/** The empty element index.html carries for it. */
const EMPTY = '<footer id="ov-footer" class="ovf"></footer>';

/** The footer's HTML for a request path (its stylesheet link, the footer, its structured data). */
function footerFor(urlPath) {
    const p = String(urlPath || '/').split(/[?#]/)[0] || '/';
    return sharedFooter.ssr(footerLive.footerConfig(p, sharedFooter));
}

/**
 * The page with its empty footer filled for this path; a page without one is returned as it is. A footer that cannot be
 * printed never costs the page: it goes out with the empty element, which the browser's footer.js fills as before.
 */
let warned = false;
function fill(html, urlPath) {
    if (typeof html !== 'string' || !html.includes(EMPTY)) return html;
    let footer;
    try { footer = footerFor(urlPath); } catch (err) {
        if (!warned) { warned = true; console.warn('[footer] server footer not printed:', err && err.message); }
        return html;
    }
    return html.replace(EMPTY, () => footer);
}

module.exports = { fill, footerFor, EMPTY };
