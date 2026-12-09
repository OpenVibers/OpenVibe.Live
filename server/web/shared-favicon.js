'use strict';
/**
 * The tab icons Shared serves by itself (plan 7.9, 12-09): /shared/favicon/<site>.svg (every head Shared writes names
 * it, Shared 4.379.0) and /shared/favicon.ico (nginx sends each site's /favicon.ico there: the icon of the host asked).
 * Registered before Live's own /shared file list (server/index.js), which would take favicon/live.svg for a file named
 * live.svg and answer 503.
 */
const FAVICON = /^\/shared\/favicon(\.ico|\/[a-z0-9-]+\.svg)$/;

function register(app) {
    const handler = require('openvibe-shared/serve').handler();
    app.use('/shared', (req, res, next) => {
        if (!FAVICON.test(`/shared${req.path}`)) return next();
        return handler(req, res, () => res.status(404).type('text/plain').send('Not found'));
    });
}

module.exports = { register, FAVICON };
