'use strict';

const path = require('path');
const assets = require('./assets');
const frame = require('openvibe-shared/frame');
const { applyStandaloneCsp, documentProfile } = require('./standalone-csp');

/**
 * Send an HTML document from public/ with its asset URLs content-versioned. Returns false when the
 * file does not exist so a caller can fall through. Documents are never cached (they name the asset
 * versions), unless the route already chose a stricter policy.
 */
function finishHtml(html, urlPath) {
    if (String(html).includes('id="navbar-mount"')) {
        // The locked Shared release supplies finishDocument. Do not silently send an empty bar.
        const links = [
            { id: 'home', label: 'Home', href: '/', icon: 'fa-house', active: (urlPath || '/') === '/' },
            { id: 'content', label: 'Content', href: '/content', icon: 'fa-photo-film', active: (urlPath || '/') === '/content' },
            { id: 'moments', label: 'Moments', href: '/moments', icon: 'fa-sparkles', active: (urlPath || '/') === '/moments' },
            { id: 'chat', label: 'Chat', href: '/chat', icon: 'fa-comments', active: (urlPath || '/') === '/chat' },
            { id: 'rundown', label: 'Rundown', href: '/rundown', icon: 'fa-newspaper', active: (urlPath || '/') === '/rundown' },
            { id: 'broadcast', label: 'Go Live', href: '/broadcast', icon: 'fa-tower-broadcast', active: (urlPath || '/') === '/broadcast' },
        ];
        return frame.finishDocument(html, {
            name: 'OpenVibe.Live', service: 'live', home: '/', url: `https://openvibe.live${urlPath || '/'}`,
            navbar: { service: 'live', className: 'navbar', auth: 'external', links, networkLinks: 0,
                loginUrl: '/api/auth/sso/login?next={path}', silentLogin: false, adminLink: false },
        });
    }
    return html;
}

function sendDocument(res, relPath, urlPath) {
    let doc = null;
    try { doc = assets.document(relPath); } catch { doc = null; }
    if (!doc) return false;
    if (!res.getHeader('Cache-Control')) assets.setNoCache(res);
    // The SPA shell carries only the assets of the route being opened (see public/features.json).
    let html = relPath === 'index.html' ? assets.renderRoute(doc.html, urlPath || '/') : doc.html;
    if (relPath === 'index.html') html = finishHtml(html, urlPath);
    try { res.setHeader('Content-Security-Policy-Report-Only', assets.cspReportOnly(html)); } catch { /* */ }
    applyStandaloneCsp(res, documentProfile(path.normalize(relPath)));
    res.type('html').send(html);
    return true;
}

module.exports = { sendDocument, finishHtml };
