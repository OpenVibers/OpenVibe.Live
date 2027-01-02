'use strict';

const path = require('path');
const assets = require('./assets');
const themePaint = require('./theme-paint');
const frame = require('openvibe-shared/frame');
const { applyStandaloneCsp, documentProfile } = require('./standalone-csp');

const OWN_LINKS = [
    { id: 'home', label: 'Home', href: '/', icon: 'fa-house' },
    { id: 'content', label: 'Content', href: '/content', icon: 'fa-photo-film' },
    { id: 'moments', label: 'Moments', href: '/moments', icon: 'fa-sparkles' },
    { id: 'chat', label: 'Chat', href: '/chat', icon: 'fa-comments' },
    { id: 'rundown', label: 'Rundown', href: '/rundown', icon: 'fa-newspaper' },
    { id: 'broadcast', label: 'Go Live', href: '/broadcast', icon: 'fa-tower-broadcast' },
];
let _finishFailed = false;

/**
 * Print the finished navigation bar into a document's empty #navbar-mount (Shared frame.finishDocument). The path is
 * read the way the page renderer reads it (server/seo/pages.js), so /content/ marks Content like /content. A document
 * without a mount comes back unchanged, and so does one whose mount finishDocument refuses (it throws unless the
 * mount is empty): the page then paints with the bar the client draws, never as an error. A page already finished
 * (its data-ov-first-nav style) is sent as it is: finishDocument's mount pattern would reach past the printed bar.
 */
function finishHtml(html, urlPath) {
    html = themePaint.apply(html);
    const source = String(html);
    if (!source.includes('id="navbar-mount"') || source.includes('<style data-ov-first-nav')) return html;
    const here = String(urlPath || '/').replace(/\/+$/, '') || '/';
    const links = OWN_LINKS.map(l => ({ ...l, active: here === l.href }));
    try {
        return frame.finishDocument(html, {
            name: 'OpenVibe.Live', service: 'live', home: '/', url: `https://openvibe.live${here}`,
            navbar: { service: 'live', className: 'navbar', auth: 'external', links, networkLinks: 0,
                loginUrl: '/api/auth/sso/login?next={path}', silentLogin: false, adminLink: false },
        });
    } catch (err) {
        if (!_finishFailed) { _finishFailed = true; console.warn('[document] first-paint navigation not printed:', err.message); }
        return html;
    }
}

/**
 * Send an HTML document from public/ with its asset URLs content-versioned. Returns false when the
 * file does not exist so a caller can fall through. Documents are never cached (they name the asset
 * versions), unless the route already chose a stricter policy.
 */
function sendDocument(res, relPath, urlPath) {
    let doc = null;
    try { doc = assets.document(relPath); } catch { doc = null; }
    if (!doc) return false;
    if (!res.getHeader('Cache-Control')) assets.setNoCache(res);
    // The SPA shell carries only the assets of the route being opened (see public/features.json).
    let html = relPath === 'index.html' ? assets.renderRoute(doc.html, urlPath || '/') : doc.html;
    if (relPath === 'index.html') html = finishHtml(html, urlPath);
    else if (!/^obs\//.test(relPath)) html = themePaint.apply(html);
    try { res.setHeader('Content-Security-Policy-Report-Only', assets.cspReportOnly(html)); } catch { /* */ }
    applyStandaloneCsp(res, documentProfile(path.normalize(relPath)));
    res.type('html').send(html);
    return true;
}

/** Warm the versioned static home assets, fragments and first-paint CSS before accepting requests.
 * Keep only the existing file/asset caches: no page data, account data, request, or generated HTML is cached here.
 * Missing/unreadable files must not prevent the server from starting; the normal renderer can try again later.
 */
function warmHomeShell() {
    try {
        const doc = assets.document('index.html');
        if (!doc) return false;
        finishHtml(assets.renderRoute(doc.html, '/'), '/');
        return true;
    } catch (err) {
        console.warn('[document] static home warmup skipped:', err.message);
        return false;
    }
}

module.exports = { sendDocument, finishHtml, warmHomeShell };
