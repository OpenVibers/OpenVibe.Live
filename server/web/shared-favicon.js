'use strict';
/**
 * The tab icons Shared serves by itself (plan 7.9, 12-09): /shared/favicon/<site>.svg (every head Shared writes names
 * it, Shared 4.379.0) and /shared/favicon.ico (nginx sends each site's /favicon.ico there: the icon of the host asked).
 * Registered before Live's own /shared file list (server/index.js), which would take favicon/live.svg for a file named
 * live.svg and answer 503.
 */
const FAVICON = /^\/shared\/favicon(?:\.ico|\/[a-z0-9-]+(?:\.[0-9a-f]{12})?\.svg)$/;

function register(app) {
    const handler = require('openvibe-shared/serve').handler();
    const assets = require('./assets');
    app.use('/shared', (req, res, next) => {
        if (!FAVICON.test(`/shared${req.path}`)) return next();
        // Hashed filenames are accepted and handed to the pinned shared handler as its one-release ?v= alias.
        const parsed = assets.parseHashedPath('/shared' + req.path);
        if (parsed && parsed.logical.endsWith('.svg')) {
            const originalUrl = req.url;
            const originalQuery = req.query;
            const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            req.url = `${parsed.logical.slice('/shared'.length)}?v=${parsed.hash}${query}`;
            req.query = { ...(originalQuery || {}), v: parsed.hash };
            const restore = () => { req.url = originalUrl; req.query = originalQuery; };
            const end = res.end;
            res.end = function (...args) { restore(); return end.apply(this, args); };
        }
        return handler(req, res, () => res.status(404).type('text/plain').send('Not found'));
    });
}

module.exports = { register, FAVICON };
