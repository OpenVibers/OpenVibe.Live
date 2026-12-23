'use strict';
/**
 * The shell, on the server's side: the early hints (openvibe-shared/sw, Shared 4.164.0) and the manifest the shared worker
 * reads.
 *
 * The hints: the page's Link header names the navbar, the theme loader, the first paint CSS and the site's own app
 * script as preloads, and Cloudflare's Early Hints turn that header into a 103 at the edge. Live never sends the 103
 * itself: nginx 1.28 (the host's) takes an upstream 103 as the final response and sends the real page as its body
 * (tried against nginx:1.28-alpine, 11-09). A 103 from here waits for nginx 1.29+ with `early_hints`.
 *
 * The manifest: the files the shared worker (openvibe-sw.js) keeps in its cache, by content hash, so the worker warms the
 * shell without downloading a second copy of a file the page already asks for.
 *
 * The shared helper lands with the next openvibe-shared pin; until then this file does the same things by hand, and the
 * pin makes the shared one take over (the same answer, one place).
 */
const assets = require('./assets');

let shared = null;
try { shared = require('openvibe-shared/sw'); } catch { /* the pin that carries the shared helper has not landed yet */ }

/**
 * What a page hints, by hashed filename: the first paint CSS only. The shell's scripts are deferred, so the first paint never
 * waits for them, but preloaded they took the line from the CSS it does wait for: on a throttled phone (1.6 Mbps, 4x CPU,
 * interleaved runs against production, 2026-11-19) the home painted at 2,272 ms without them against 2,560 ms with them.
 * The page names them itself a moment later, and the shared worker (manifest() below) keeps them for the next visit.
 */
function shellLinks() {
    return [
        { href: assets.versioned('/css/style.core.css'), as: 'style' },
    ].filter((l) => l && l.href);
}

/** The hints for a response, as its Link header (never a 103: see above). Returns true when the header was set. */
function earlyHints(res, links) {
    const list = (links || []).filter((l) => l && l.href);
    if (!list.length || !res || res.headersSent) return false;
    const header = list.map((l) => '<' + l.href + '>; rel=preload' + (l.as ? '; as=' + l.as : '')).join(', ');
    // A page sets its own Link later (the Markdown twin, llms.txt) and replaces the header: the preloads are merged back
    // in when the head goes out (11-09: production's pages carried only the page's own links).
    if (typeof res.writeHead === 'function' && typeof res.getHeader === 'function' && !res.ovHintsMerged) {
        res.ovHintsMerged = true;
        const writeHead = res.writeHead;
        res.writeHead = function (...args) {
            try {
                const cur = res.getHeader('Link');
                const now = Array.isArray(cur) ? cur.join(', ') : String(cur || '');
                if (now.indexOf('rel=preload') < 0) res.setHeader('Link', now ? now + ', ' + header : header);
            } catch { /* a hint is never worth a page */ }
            return writeHead.apply(this, args);
        };
    }
    try { res.setHeader('Link', header); return true; } catch { return false; }
}

/**
 * Express middleware: hint a page, never a file. A file request already knows its own URL, and the API is none of the
 * browser's business.
 */
function hints() {
    return function liveEarlyHints(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const p = String(req.path || '');
        if (p.startsWith('/api/') || p.startsWith('/shared/') || p.startsWith('/js/') || p.startsWith('/css/')) return next();
        const accept = String(req.headers.accept || '');
        if (accept && accept.indexOf('text/html') < 0) return next();
        try { earlyHints(res, shellLinks()); } catch { /* a hint is never worth a page */ }
        return next();
    };
}

/**
 * The shell the worker keeps: the shared files every Live page loads, by content hash. The worker asks for this once and
 * puts the answers in its cache, so a later visit does not wait for the network at all.
 */
function manifest() {
    const files = [
        '/shared/navbar.js',
        '/shared/theme-loader.js',
        '/shared/web-runtime.js',
        '/shared/footer.js',
        '/shared/nav-icons.js',
    ];
    return { version: shared && shared.VERSION ? shared.VERSION : null, shell: files.map((f) => assets.versioned(f)).filter(Boolean) };
}

module.exports = { shellLinks, manifest, earlyHints, hints };
