'use strict';
// The tab icons Shared serves by itself, on Live (plan 7.9, 12-09): /shared/favicon/<site>.svg and /shared/favicon.ico
// (nginx sends every site's /favicon.ico there) answer with Shared's SVG, registered before Live's own /shared file
// list, which took favicon/live.svg for a file named live.svg. Anything else falls through to that list.
const assert = require('assert');
const express = require('express');
const appIcon = require('openvibe-shared/app-icon');

(async () => {
    const app = express();
    require('../server/web/shared-favicon').register(app);
    app.use('/shared', (req, res) => res.status(418).send('the file list'));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const get = (p, headers = {}) => fetch(base + p, { headers }).then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), body: await r.text() }));
        const named = await get(appIcon.faviconUrl('live'));
        assert.strictEqual(named.status, 200, appIcon.faviconUrl('live'));
        assert.match(named.type, /^image\/svg\+xml/);
        assert.strictEqual(named.body, appIcon.favicon({ site: 'live' }), "Live's own icon (the red light)");
        assert.match(named.cache, /immutable/);
        const parsedFavicon = appIcon.faviconUrl('live').match(/^\/shared\/favicon\/(live\.svg)\?v=([0-9a-f]{12})$/);
        if (parsedFavicon) {
            const hashed = await get(`/shared/favicon/live.${parsedFavicon[2]}.svg`);
            assert.strictEqual(hashed.status, 200);
            assert.strictEqual(hashed.body, appIcon.favicon({ site: 'live' }));
            assert.match(hashed.cache, /immutable/, 'the hashed favicon filename is immutable too');
        }
        // fetch cannot set Host (this server is 127.0.0.1): the network's icon; Shared's own tests choose by host.
        const ico = await get('/shared/favicon.ico');
        assert.strictEqual(ico.status, 200);
        assert.match(ico.type, /^image\/svg\+xml/);
        assert.strictEqual(ico.body, appIcon.favicon({ site: appIcon.siteForHost('127.0.0.1') }), 'the icon of the host asked');
        assert.strictEqual((await get('/shared/navbar.js')).status, 418, 'anything else goes on to the file list');
        assert.strictEqual((await get('/shared/favicon/../index.js')).status, 418, 'never a path out of it');
        console.log("shared-favicon: Live answers the tab icons Shared names, before its own file list");
    } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
