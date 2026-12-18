'use strict';

const path = require('path');
const assets = require('./assets');
const { applyStandaloneCsp, documentProfile } = require('./standalone-csp');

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
    const html = relPath === 'index.html' ? assets.renderRoute(doc.html, urlPath || '/') : doc.html;
    try { res.setHeader('Content-Security-Policy-Report-Only', assets.cspReportOnly(html)); } catch { /* */ }
    applyStandaloneCsp(res, documentProfile(path.normalize(relPath)));
    res.type('html').send(html);
    return true;
}

module.exports = { sendDocument };
