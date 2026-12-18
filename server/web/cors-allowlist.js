'use strict';
// The credentialed CORS allow-list (server/index.js mounts it for every request). A page whose Origin is not on the
// list gets no credentialed grant: its cross-site reads and writes are refused with 403 before any route runs.
//
// Three kinds of path sit outside it, because they take no cookie and answer nothing personal:
//   /whip and /whep       keyed by the stream key or a view ticket, open to every origin by design (docs/whip.md)
//   POST /api/csp-report  a browser's CSP violation report, counted per directive and blocked origin and nothing else.
//                         A report is sent by the browser itself, from whatever origin the page had: the site's own,
//                         or "null" for a sandboxed frame, a file:// page, a privacy redirect or a crawler that renders
//                         the page in its own context. The allow-list refused those (12-10 to 12-16: 8,442 reports from
//                         Applebot, each a 403 in the log that said nothing). A report is not a credentialed read, so it
//                         is counted whatever Origin it carries: one from an origin that is not on the list is let
//                         through with no grant in the answer, one from an origin on the list goes through as before.
const cors = require('cors');

// isAllowedOrigin(origin) decides the list; onRejected(origin) is told once per refusal (server/index.js logs it).
function createAllowlistedCors({ isAllowedOrigin, onRejected = () => {} }) {
    const allowlisted = cors({
        origin(origin, callback) {
            if (!origin) return callback(null, true);
            if (isAllowedOrigin(origin)) return callback(null, true);
            onRejected(origin);
            return callback(new Error('Origin not allowed by CORS'));
        },
        credentials: true,
    });
    return (req, res, next) => {
        if (req.path === '/whip' || req.path.startsWith('/whip/')) return next();
        if (req.path === '/whep' || req.path.startsWith('/whep/')) return next();
        const origin = String(req.get('origin') || '');
        if (req.method === 'POST' && req.path === '/api/csp-report' && origin && !isAllowedOrigin(origin)) return next();
        return allowlisted(req, res, next);
    };
}

module.exports = { createAllowlistedCors };
