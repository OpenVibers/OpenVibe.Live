'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');

process.env.NODE_ENV = 'test';
const issuer = 'https://openvibe.network';
const capability = 'live.episodes.status.read';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-rundown-status-'));
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.OV_NETWORK_PUBLIC_KEY = path.join(tmp, 'network.pem');
process.env.OV_NETWORK_URL = issuer;
fs.writeFileSync(process.env.OV_NETWORK_PUBLIC_KEY, publicKey.export({ type: 'spki', format: 'pem' }));
const { createStatusRouter } = require('../server/rundown/status-routes');
const db = require('../server/db/database');

let jti = 0;
function token({ sub = 'svc:media-hub', aud = 'openvibe.live', cap = [capability], signer = privateKey, onBehalfOf, ns } = {}) {
    const iat = Math.floor(Date.now() / 1000);
    return serviceAuth.signServiceToken({
        iss: issuer, sub, actor_type: 'service', aud: Array.isArray(aud) ? aud : [aud], cap, iat, exp: iat + 300,
        ...(onBehalfOf ? { on_behalf_of: onBehalfOf } : {}),
        ...(ns ? { ns } : {}),
        jti: 'tok_rundown_case_' + String(++jti).padStart(4, '0'),
    }, signer);
}

(async () => {
    const local = { audience: 'public', has_episode: false, has_segment: false };
    const remote = { exists: true, visibility: 'public' };
    let linked = true;
    let localDown = false;
    let remoteDown = false;
    let missingProof = false;
    let afterAuthority = null;
    const mediaCalls = [];
    const localCalls = [];
    // Capture the actual route SQL / args while keeping the test small and
    // exercising the real service-token guard and public Express route.
    db.get = async (sql, args) => {
        localCalls.push({ sql, args });
        assert.match(sql, /s\.is_live = 0/);
        assert.match(sql, /stream_history.+h\.kind = 'part'/s);
        assert.match(sql, /h\.stream_id <> s\.id OR h\.end_sec IS NULL/);
        assert.match(sql, /rundown_episodes.+AS has_episode/s);
        assert.match(sql, /rundown_segments.+AS has_segment/s);
        if (localDown) throw new Error('private DB error');
        return linked && args.join(',') === '55,300,300' ? { ...local } : null;
    };
    const readCurrentSourcePublic = async (streamId, vodId, opts) => {
        mediaCalls.push({ streamId, vodId, opts });
        if (remoteDown) throw new Error('private Media error');
        if (afterAuthority) afterAuthority();
        if (missingProof) return null;
        return { ...remote };
    };

    const legacyRead = require('../server/rundown/read');
    legacyRead.episode = async () => null;
    // A legacy 404 could mean absent or denied; identical outer response.
    db.getSetting = async () => null;
    const app = express();
    app.use('/api/rundown', require('../server/rundown/routes'));
    app.use('/internal/rundown', createStatusRouter({ readCurrentSourcePublic }));
    app.use('/unwired/rundown', createStatusRouter());
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    try {
        const base = 'http://127.0.0.1:' + server.address().port;
        const internal = '/internal/rundown/episodes/55/status';
        const publicUrl = '/api/rundown/e/55?fresh=1';
        const accepted = token();
        const get = async (url, bearer = null, headers = {}) => {
            if (bearer) headers = { ...headers, authorization: 'Bearer ' + bearer };
            const r = await fetch(base + url, { headers });
            return { status: r.status, cache: r.headers.get('cache-control'), proof: r.headers.get('x-ov-fresh-read'), body: await r.json() };
        };
        const status = async (wantedStatus, reason, bearer = accepted, suffix = '?vod_id=300') => {
            const r = await get(internal + suffix, bearer);
            assert.equal(r.status, wantedStatus);
            assert.equal(r.cache, 'no-store');
            assert.deepEqual(r.body, { reason });
        };

        for (const [bearer, wanted] of [
            [null, 401],
            [token({ cap: ['live.lineage.resolve'] }), 403],
            [token({ sub: 'svc:media' }), 403],
            [token({ cap: [capability, 'live.lineage.resolve'] }), 403],
            [token({ onBehalfOf: 'usr_01JZ00000000000000000000D1' }), 403],
            [token({ aud: 'openvibe.media' }), 401],
            [token({ aud: ['openvibe.live', 'openvibe.media'] }), 403],
            [token({ ns: ['live'] }), 403],
            [token({ signer: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }), 401],
        ]) {
            const r = await get(internal + '?vod_id=300', bearer);
            assert.equal(r.status, wanted);
            assert.equal(r.cache, 'no-store');
            assert.ok(!('reason' in r.body), 'guard failure contains no episode result');
        }
        const viaProxy = await get(internal + '?vod_id=300', accepted, { 'x-forwarded-for': '203.0.113.4' });
        assert.equal(viaProxy.status, 403);
        await status(404, 'not_allowed', accepted, '');
        await status(404, 'not_allowed', accepted, '?vod_id=300&vod_id=300');
        assert.equal(localCalls.length, 0, 'unverified or invalid calls do not reach Live DB');
        assert.equal(mediaCalls.length, 0, 'unverified or invalid calls do not reach Media');

        const publicBefore = await get(publicUrl);
        assert.deepEqual(publicBefore, { status: 404, cache: null, proof: null, body: { error: 'No such episode' } });
        await status(200, 'no_episode');
        assert.equal(localCalls.length, 2, 'recheck the source binding and local state after Media');
        assert.deepEqual(localCalls.at(-1).args, [55, 300, 300]);
        assert.equal(mediaCalls.at(-1).streamId, 55);
        assert.equal(mediaCalls.at(-1).vodId, 300);
        assert.ok(mediaCalls.at(-1).opts.signal instanceof AbortSignal);

        const unwired = await get(internal.replace('/internal/', '/unwired/') + '?vod_id=300', accepted);
        assert.deepEqual(unwired.body, { reason: 'unavailable' });
        assert.equal(unwired.status, 503);
        await status(404, 'not_allowed', accepted, '?vod_id=999');
        linked = false;
        await status(404, 'not_allowed');
        linked = true;

        local.audience = 'private';
        await status(404, 'not_allowed');
        assert.deepEqual(await get(publicUrl), publicBefore, 'public Rundown is still indistinguishable');
        local.audience = 'public';
        local.has_episode = true;
        await status(404, 'not_allowed');
        local.has_episode = false;
        local.has_segment = true;
        await status(404, 'not_allowed');
        local.has_segment = false;

        afterAuthority = () => { linked = false; };
        await status(404, 'not_allowed');
        linked = true;
        afterAuthority = () => { local.has_episode = true; };
        await status(404, 'not_allowed');
        local.has_episode = false;
        afterAuthority = null;

        remote.visibility = 'link';
        await status(404, 'not_allowed');
        remote.visibility = 'unrecognized';
        await status(503, 'unavailable');
        remote.visibility = 'public';
        remote.exists = false;
        remote.visibility = null;
        await status(404, 'not_allowed');
        remote.exists = true;
        remote.visibility = 'public';
        remote.unexpected = 'not part of the wire';
        await status(503, 'unavailable');
        delete remote.unexpected;
        missingProof = true;
        await status(503, 'unavailable');
        missingProof = false;
        remoteDown = true;
        await status(503, 'unavailable');
        remoteDown = false;
        localDown = true;
        await status(503, 'unavailable');
        localDown = false;
        await status(200, 'no_episode');
        assert.deepEqual(await get(publicUrl), publicBefore, 'internal success does not change the public 404');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('rundown episode status: verified scoped auth, binding and absence; no proof, stale, hidden or broken fail closed');
})().catch((err) => { console.error(err); process.exit(1); });
