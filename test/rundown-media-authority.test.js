'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');

(async () => {
    const tokenForms = [];
    const proofRequests = [];
    let mode = 'ok';
    let redirected = 0;
    const peer = http.createServer(async (req, res) => {
        if (req.url === '/oauth/token') {
            let body = '';
            for await (const chunk of req) body += chunk;
            tokenForms.push(new URLSearchParams(body));
            return res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ access_token: 'fixture-token-live-read', expires_in: 300 }));
        }
        if (req.url === '/never-follow') { redirected++; return res.end(); }
        proofRequests.push({ url: req.url, auth: req.headers.authorization, viewer: req.headers['x-ov-user-id'] });
        if (mode === 'redirect') return res.writeHead(302, { Location: '/never-follow' }).end();
        if (mode === 'status') return res.writeHead(503).end();
        const headers = {
            'Content-Type': 'application/json',
            'Cache-Control': mode === 'cacheable' ? 'public, max-age=60' : 'no-store',
        };
        if (mode !== 'unproved') headers['x-ov-fresh-read'] = '1';
        if (mode === 'wrongType') headers['Content-Type'] = 'text/plain';
        res.writeHead(200, headers);
        if (mode === 'brokenJson') return res.end('{');
        res.end(JSON.stringify(mode === 'hidden' ? { exists: true, visibility: 'link' } : { exists: true, visibility: 'public' }));
    }).listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => peer.once('listening', resolve).once('error', reject));
    try {
        const base = 'http://127.0.0.1:' + peer.address().port;
        process.env.NODE_ENV = 'test';
        process.env.MEDIA_URL = base;
        process.env.MEDIA_APP_ID = 'live';
        process.env.OV_NETWORK_INTERNAL_URL = base;
        process.env.OV_OAUTH_CLIENT_ID = 'live';
        process.env.OV_OAUTH_CLIENT_SECRET = 'fixture-oauth-secret';
        const media = require('../server/media-client');

        assert.deepEqual(await media.rundownSourceAuthority(55, 300), { exists: true, visibility: 'public' });
        assert.equal(tokenForms.length, 1);
        assert.equal(tokenForms[0].get('grant_type'), 'client_credentials');
        assert.equal(tokenForms[0].get('client_id'), 'live');
        assert.equal(tokenForms[0].get('audience'), 'openvibe.media');
        assert.equal(tokenForms[0].get('scope'), 'media.object.read');
        assert.deepEqual(proofRequests[0], {
            url: '/api/v1/live/vods/300/rundown-authority?stream_id=55', auth: 'Bearer fixture-token-live-read', viewer: undefined,
        });
        mode = 'hidden';
        assert.deepEqual(await media.rundownSourceAuthority(55, 300), { exists: true, visibility: 'link' });
        for (mode of ['unproved', 'cacheable', 'redirect', 'status', 'wrongType', 'brokenJson']) {
            assert.equal(await media.rundownSourceAuthority(55, 300), null, mode);
        }
        assert.equal(redirected, 0, 'the bearer is never carried to a redirect');
        const before = proofRequests.length;
        assert.equal(await media.rundownSourceAuthority(55, 300, { signal: AbortSignal.abort() }), null);
        assert.equal(await media.rundownSourceAuthority(55, '300'), null);
        assert.equal(proofRequests.length, before);
        delete process.env.OV_OAUTH_CLIENT_SECRET;
        media._reset();
        assert.equal(await media.rundownSourceAuthority(55, 300), null);
        assert.equal(proofRequests.length, before, 'missing OAuth never falls back to an anonymous request');
    } finally {
        await new Promise((resolve) => peer.close(resolve));
    }
    console.log('rundown Media authority: exact IDs, scoped token, non-cacheable proof and no fallback');
})().catch((err) => { console.error(err); process.exit(1); });
