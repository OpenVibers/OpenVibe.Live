'use strict';
// Network owns alias expiry/suppression and reassignment. Live routes by linked
// identity only and never lets an old session or a reused name claim a channel.
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.LIVE_NETWORK_HANDLES = '1';
delete process.env.LIVE_LEGACY_PROFILE_STRICT;
delete process.env.NETWORK_USERNAME_ENABLED;
delete process.env.OV_OAUTH_CLIENT_SECRET;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

(async () => {
    // Public discovery can resolve the new owner. Only the authenticated legacy
    // resolver decides that an old unbound wallet URL is still unambiguous.
    const names = Object.create(null);
    const unsafe = new Set();
    const calls = [];
    let offline = false, noMarker = false, missingToken = false, oldNetwork = false, stall = false;
    let statusOverride = 0;
    let rejectOnce = false, dropped = 0, subjectOverride = {};
    const net = http.createServer((req, res) => {
        const { pathname, searchParams: params } = new URL(req.url, 'http://localhost');
        calls.push(req.url);
        if (offline) return res.writeHead(503).end();
        if (stall) return; // the real resolver deadline must abort this loopback request
        if (pathname === '/internal/identity/resolve') {
            if (statusOverride) return res.writeHead(statusOverride).end();
            if (rejectOnce || req.headers.authorization !== 'Bearer fixture') {
                rejectOnce = false;
                return res.writeHead(401).end();
            }
            const sid = params.get('subject_id'), key = params.get('legacy_username');
            assert.strictEqual(params.size, 1);
            if (oldNetwork && key) return res.writeHead(400).end();
            const row = sid ? Object.values(names).find(x => x.subject_id === sid && !x.renamed)
                : !unsafe.has(key) && names[key];
            if (!row) return res.writeHead(404).end();
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify(sid ? { subject: { type: 'user', id: sid },
                username: row.current, network_user_id: row.network_id, banned: false, ...subjectOverride }
                : { ...row, legacy_link: noMarker ? undefined : true }));
        }
        const m = /^\/api\/v1\/users\/names\/([^/?]+)/.exec(req.url);
        const rec = m && names[decodeURIComponent(m[1]).toLowerCase()];
        res.writeHead(rec ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec || { error: 'not_found' }));
    });
    await new Promise((r) => net.listen(0, '127.0.0.1', r));
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${net.address().port}`;

    const express = require('express');
    const db = require('../server/db/database');
    await db.initDb();
    const principal = require('../server/net/network-principal');
    principal.headersFor = async (path) => {
        assert.strictEqual(path, '/internal/identity/resolve');
        if (missingToken) return principal.serviceHeaders('openvibe.network'); // no OAuth secret in this fixture
        return { Authorization: 'Bearer fixture' };
    };
    principal.tokenRejected = () => { dropped++; };
    const usernames = require('../server/auth/usernames');
    const auth = require('../server/auth/auth');
    const pageStatus = require('../server/web/page-status');
    const add = async (name, networkId) => {
        const { lastInsertRowid: id } = await db.getDb().prepare("INSERT INTO users (username, password_hash, display_name) VALUES (?, 'x', ?) RETURNING id").run(name, name);
        if (networkId) await db.getDb().prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (?, 'network', ?, ?)").run(id, String(networkId), name);
        return id;
    };
    const ann = await add('ann_old', 57), bob = await add('bob', 58), carl = await add('carl', 88);

    const app = express();
    app.use(usernames.channelGuard);
    app.use((req, res, next) => {
        if (req.liveIdentity) res.set('X-Test-Subject', req.liveIdentity.subject);
        next();
    });
    app.use('/api/streams', require('../server/streaming/routes'));
    app.get('*', pageStatus.spaFallback((res) => { res.type('html').send('<shell>'); return true; }));
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const request = (p, method = 'GET') => fetch(`http://127.0.0.1:${srv.address().port}${p}`, { redirect: 'manual', method });
    const get = (p) => request(p).then((r) => ({ status: r.status, location: r.headers.get('location'), cache: r.headers.get('cache-control') }));
    const verifyLanding = async (url, sid) => {
        const r = await request(url);
        assert.strictEqual(r.status, 200, url);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.strictEqual(r.headers.get('x-test-subject'), sid);
    };
    const failsClosed = async (url, status = 404, method = 'GET') => {
        const r = await request(url, method);
        assert.strictEqual(r.status, status, url);
        assert.strictEqual(r.headers.get('location'), null);
        assert.strictEqual(r.headers.get('x-test-subject'), null);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.strictEqual(await r.text(), method === 'HEAD' ? '' : status === 404 ? 'Channel not found' : 'Channel temporarily unavailable');
    };
    try {
        const annSubject = 'usr_01JZ00000000000000000000D1';
        const otherSubject = 'usr_01JZ00000000000000000000D2';
        const p = require('../server/auth/subject-projection');
        const event = (revision, name, display = name) => p.apply({ subject: { id: annSubject, type: 'user' },
            network_user_id: 57, role: 'user', banned: false, revision, username: name, display_name: display });
        const session = () => auth.resolveNetworkUser({ sub: 57, subject_id: annSubject, username: 'ann_old', role: 'user' });
        assert.strictEqual((await session()).id, ann);
        names.ann_old = { network_id: 57, subject_id: annSubject, current: 'ann_old', renamed: false };
        await verifyLanding('/@ann_old', annSubject);
        const original = await get('/u/' + annSubject);
        assert.deepStrictEqual(original, { status: 302, location: '/@ann_old?ov_subject=' + annSubject, cache: 'no-store' });
        await verifyLanding(original.location, annSubject);
        assert.deepStrictEqual(calls.slice(-3), [
            '/internal/identity/resolve?legacy_username=ann_old',
            '/internal/identity/resolve?subject_id=' + annSubject,
            '/internal/identity/resolve?subject_id=' + annSubject,
        ]);

        // The pasted %40 spelling traverses the same authority before a
        // same-origin canonical hop. Preserve the query bytes, including duplicates.
        const rawQuery = '?at=12%3A34&ref=two%20words&ref=literal%2Bplus&stream=42';
        const normalized = await get('/%40ann_old/' + rawQuery);
        assert.deepStrictEqual(normalized, { status: 302, location: '/@ann_old' + rawQuery, cache: 'no-store' });
        await verifyLanding(normalized.location, annSubject);
        const head = await request('/%40ann_old' + rawQuery, 'HEAD');
        assert.strictEqual(head.status, 302);
        assert.strictEqual(head.headers.get('location'), '/@ann_old' + rawQuery);
        assert.strictEqual(await head.text(), '');
        assert.deepStrictEqual(await get('/%40ann_old?ov_subject=' + annSubject), original);
        const beforeUnrelated = calls.length;
        for (const path of ['/%40ann_old/slot', '/%40ann_old/popout', '/%2540ann_old', '/%40ann%5Fold',
            '/%40ann_old%2Fslot', '/api/%40ann_old', '/stream/42', '/ann_old']) {
            const untouched = await get(path);
            assert.strictEqual(untouched.status, 404, path);
            assert.strictEqual(untouched.location, null, path);
        }
        for (const path of ['/admin', '/chat', '/vods']) {
            const ordinary = await get(path);
            assert.strictEqual(ordinary.status, 200, path);
            assert.strictEqual(ordinary.location, null, path);
        }
        assert.strictEqual((await request('/%40ann_old', 'POST')).status, 404);
        assert.strictEqual(calls.length, beforeUnrelated, 'only the exact encoded public profile shape calls Network');
        await failsClosed('/%40notfound');

        assert.strictEqual(await event(1, 'ann_new', 'Ann_New'), 'updated');
        assert.strictEqual((await session()).username, 'ann_new', 'old token did not rename the channel');
        assert.strictEqual((await session()).display_name, 'Ann_New');
        assert.strictEqual(await event(2, 'ann_new', 'ANN_NEW'), 'updated');
        assert.strictEqual(await event(1, 'ann_old'), 'stale');
        assert.strictEqual((await db.get('SELECT count(*)::int AS n FROM username_history WHERE user_id = ?', [ann])).n, 1);
        assert.strictEqual(await usernames.syncUsername(bob, 'ann_new'), false);
        await assert.rejects(event(3, 'bob'), /projection conflict/);
        assert.strictEqual((await p.get(annSubject)).revision, 2, 'conflicting update rolled back');
        assert.strictEqual((await session()).display_name, 'ANN_NEW');
        assert.strictEqual((await auth.resolveNetworkUser({ sub: 57, username: 'ann_old', role: 'admin' })).role, 'user');
        assert.strictEqual(await event(3, 'ann_latest', 'Someone Else'), 'updated');
        assert.strictEqual((await session()).display_name, 'ann_latest');
        names.ann_old = { network_id: 57, subject_id: annSubject, current: 'ann_latest', renamed: true };
        names.ann_latest = { ...names.ann_old, renamed: false };
        assert.deepStrictEqual(await get('/@Ann_Old/slot2?ref=hat'), { status: 302, location: '/@ann_latest/slot2?ref=hat', cache: 'no-store' });
        const currentA = '/@ann_latest?ov_subject=' + annSubject;
        assert.deepStrictEqual(await get('/@Ann_Latest'), { status: 302, location: currentA, cache: 'no-store' });
        await verifyLanding('/@ann_latest', annSubject);
        const held = await get('/@Ann_Old/?sub=success');
        assert.deepStrictEqual(held, { status: 302, location: '/@ann_latest?sub=success&ov_subject=' + annSubject, cache: 'no-store' });
        assert.deepStrictEqual(await get('/%40Ann_Old/?sub=success'), held, 'the alias takes the existing subject-pinned redirect');
        await verifyLanding(held.location, annSubject);
        assert.deepStrictEqual(await get(`/u/${annSubject}?ref=hat&ov_subject=${otherSubject}&ov_subject=x`),
            { status: 302, location: '/@ann_latest?ref=hat&ov_subject=' + annSubject, cache: 'no-store' });
        await failsClosed(original.location);
        rejectOnce = true;
        await verifyLanding('/@ann_latest', annSubject);
        assert.strictEqual(dropped, 1);
        oldNetwork = true;
        await failsClosed('/@ann_latest', 503);
        await failsClosed('/%40ann_latest', 503);
        delete process.env.LIVE_NETWORK_HANDLES;
        assert.deepStrictEqual(await get('/@Ann_Latest/?ref=fixture'), { status: 200, location: null, cache: 'no-store' });
        assert.deepStrictEqual(await get('/%40Ann_Latest/?ref=fixture'), { status: 302, location: '/@Ann_Latest?ref=fixture', cache: 'no-store' });
        const legacyLocal = await request('/@Ann_Latest?ref=fixture');
        assert.strictEqual(legacyLocal.status, 200);
        assert.strictEqual(legacyLocal.headers.get('x-test-subject'), null, 'compatibility renders a page, not a Network identity');
        oldNetwork = false;
        offline = true;
        assert.deepStrictEqual(await get('/@ann_latest'), { status: 200, location: null, cache: 'no-store' });
        assert.deepStrictEqual(await get('/%40ann_latest'), { status: 302, location: '/@ann_latest', cache: 'no-store' });
        process.env.NETWORK_USERNAME_ENABLED = '1';
        await failsClosed('/@ann_latest', 503);
        await failsClosed('/%40ann_latest', 503);
        delete process.env.NETWORK_USERNAME_ENABLED;
        offline = false;
        for (statusOverride of [429, 502]) {
            assert.deepStrictEqual(await get('/@ann_latest'), { status: 200, location: null, cache: 'no-store' });
            await failsClosed(currentA, 503);
            process.env.LIVE_LEGACY_PROFILE_STRICT = '1';
            await failsClosed('/@ann_latest', 503);
            await failsClosed('/%40ann_latest', 503);
            delete process.env.LIVE_LEGACY_PROFILE_STRICT;
        }
        statusOverride = 404;
        await failsClosed('/@ann_latest'); // linked
        await failsClosed('/%40ann_latest');
        await failsClosed('/@bob'); // linked even without a subject
        await add('localonly');
        assert.deepStrictEqual(await get('/@LocalOnly?ref=old'), { status: 200, location: null, cache: 'no-store' });
        assert.deepStrictEqual(await get('/%40LocalOnly?ref=old'), { status: 302, location: '/@LocalOnly?ref=old', cache: 'no-store' });
        await failsClosed('/@localonly?ov_subject=' + annSubject);
        process.env.LIVE_LEGACY_PROFILE_STRICT = '1';
        await failsClosed('/@localonly');
        delete process.env.LIVE_LEGACY_PROFILE_STRICT;
        await db.run("INSERT INTO username_history (user_id, old_username, new_username) VALUES (?, 'before', 'LocalOnly')", [bob]);
        await failsClosed('/@localonly'); // another holder appears in the local audit trail
        statusOverride = 0;
        process.env.LIVE_NETWORK_HANDLES = '0';
        missingToken = true;
        assert.deepStrictEqual(await get('/@ann_latest'), { status: 200, location: null, cache: 'no-store' });
        await failsClosed(currentA, 503);
        missingToken = false;
        stall = true;
        assert.deepStrictEqual(await get('/@ann_latest'), { status: 200, location: null, cache: 'no-store' });
        stall = false;
        noMarker = true;
        assert.deepStrictEqual(await get('/@ann_latest'), { status: 200, location: null, cache: 'no-store' });
        names.ann_latest.subject_id = otherSubject;
        await failsClosed('/@ann_latest'); // even an old projection may not contradict the known subject
        names.ann_latest.subject_id = annSubject;
        await failsClosed('/@ann_old'); // no unverified alias redirect
        process.env.LIVE_NETWORK_HANDLES = '1';
        await failsClosed('/@ann_latest', 503);
        process.env.LIVE_LEGACY_PROFILE_STRICT = '1';
        noMarker = false;
        missingToken = true;
        await failsClosed('/@ann_latest', 503);
        await failsClosed(currentA, 503);
        missingToken = false;
        for (const [overrides, status] of [
            [{ subject: { type: 'user', id: otherSubject } }, 503], [{ network_user_id: 71 }, 404],
            [{ deleted: true }, 404], [{ banned: true }, 404], [{ username: 'ann_pending' }, 503],
        ]) {
            subjectOverride = overrides;
            await failsClosed('/u/' + annSubject, status);
        }
        subjectOverride = {};
        assert.strictEqual(await usernames.activeUser('ann_old'), null, 'aliases cannot receive actions');
        assert.strictEqual((await usernames.activeUser('Ann_Latest', annSubject)).id, ann);
        assert.strictEqual(await usernames.activeUser('Ann_Latest', otherSubject), null);
        const channel = await fetch(`http://127.0.0.1:${srv.address().port}/api/streams/channel/by-subject/${annSubject}?pollOnly=1`).then(r => r.json());
        assert.strictEqual(channel.channel?.subject_id, annSubject);
        assert.strictEqual(channel.channel?.username, 'ann_latest');
        assert.strictEqual(channel.channel?.stream_key, undefined);
        const live = await fetch(`http://127.0.0.1:${srv.address().port}/api/streams/channel/ann_latest/live`).then(r => r.json());
        assert.strictEqual(live.channel?.subject_id, annSubject);
        assert.strictEqual((await get('/api/streams/channel/ann_old/live')).status, 404);
        assert.strictEqual((await get(`/api/streams/channel/by-subject/${otherSubject}`)).status, 404);
        assert.strictEqual((await get('/ann_old')).status, 404);
        delete names.ann_old;
        await failsClosed('/@ann_old');
        unsafe.add('ann_old');
        names.ann_old = { network_id: 71, subject_id: otherSubject, current: 'ann_old', renamed: false };
        assert.strictEqual((await get('/@ann_old')).status, 404, 'neither alias nor link');
        const incoming = { sub: 71, subject_id: otherSubject, username: 'ann_old', role: 'user', display_name: 'Unrelated' };
        const newUser = await auth.resolveNetworkUser(incoming);
        assert.notStrictEqual(newUser.id, ann);
        assert.strictEqual(newUser.display_name, 'ann_old');
        const currentB = '/@ann_old?ov_subject=' + otherSubject;
        for (const flag of ['0', '1']) {
            process.env.LIVE_NETWORK_HANDLES = flag;
            for (const path of ['/@ann_old', '/@ANN_OLD/?sub=cancel', '/@@ann_old///', original.location,
                '/@ann_old?ov_subject=', currentB + '&ov_subject=' + annSubject, '/%40ann_old', '/%40ANN_OLD/?sub=cancel',
                '/%40ann_old?ov_subject=', '/%40ann_old?ov_subject=' + otherSubject + '&ov_subject=' + annSubject]) await failsClosed(path);
            await failsClosed('/@ann_old', 404, 'HEAD');
            await failsClosed('/%40ann_old', 404, 'HEAD');
            assert.strictEqual((await get('/u/' + annSubject)).location, currentA);
            assert.strictEqual((await get('/u/' + otherSubject)).location, currentB);
            await verifyLanding(currentA, annSubject);
            await verifyLanding(currentB, otherSubject);
            await verifyLanding('/@ann_latest', annSubject);
            offline = true;
            for (const path of ['/@ann_old', '/u/' + annSubject, currentA, currentB]) await failsClosed(path, 503);
            if (flag === '0') {
                delete process.env.LIVE_LEGACY_PROFILE_STRICT;
                await failsClosed('/@ann_old'); // local history can veto reuse, not rediscover a person
                await failsClosed(currentB, 503);
                process.env.LIVE_LEGACY_PROFILE_STRICT = '1';
            }
            offline = false;
        }
        assert.strictEqual((await usernames.activeUser('ann_old', otherSubject)).id, newUser.id, 'fresh current discovery still works');
        assert.strictEqual(await usernames.activeUser('ann_old', annSubject), null, 'stale page cannot target the new owner');
        assert.strictEqual((await session()).id, ann);
        assert.strictEqual(await auth.resolveNetworkUser({ ...incoming, sub: 57 }), null, 'mismatched subject');
        assert.strictEqual(await auth.resolveNetworkUser({ sub: 88, username: 'ann_old' }).then(u => u.id), carl);
        assert.strictEqual(await auth.resolveNetworkUser({ sub: 89, username: 'BOB' }), null);
        const legacy = await add('legacy');
        assert.strictEqual(await auth.resolveNetworkUser({ sub: 90, username: 'legacy' }), null, 'legacy name is not a link');
        assert.strictEqual((await db.getUserById(legacy)).username, 'legacy');
        assert.strictEqual(await db.bootstrapOwner('ann_old'), false);
        assert.strictEqual(await db.bootstrapOwner(annSubject), true);
        assert.strictEqual(await db.bootstrapOwner(otherSubject), false);
        assert.strictEqual((await session()).is_owner, 1);
        assert.strictEqual((await auth.resolveNetworkUser(incoming)).role, 'user');
        assert.strictEqual((await db.getChannelIdentity(ann)).subject_id, annSubject);
        assert.strictEqual((await db.getChannelIdentity(newUser.id)).subject_id, otherSubject);
        names.ann_latest = { ...names.ann_latest, current: 'bad/name' };
        assert.strictEqual((await get('/@ann_latest')).status, 503, 'malformed authority result fails closed');
    } finally {
        srv.close(); net.close();
    }
    quiet('renamed channels: all checks passed');
})().catch((e) => { console.error = quiet; quiet(e); process.exit(1); });
