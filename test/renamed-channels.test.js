'use strict';
// Network owns alias expiry/suppression and reassignment. Live routes by linked
// identity only and never lets an old session or a reused name claim a channel.
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.LIVE_NETWORK_HANDLES = '1';
delete process.env.OV_OAUTH_CLIENT_SECRET;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

(async () => {
    // Stub Network: GET /api/v1/users/names/:name
    const names = Object.create(null);
    const net = http.createServer((req, res) => {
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
    app.use('/api/streams', require('../server/streaming/routes'));
    app.get('*', pageStatus.spaFallback((res) => { res.type('html').send('<shell>'); return true; }));
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const get = (p) => fetch(`http://127.0.0.1:${srv.address().port}${p}`, { redirect: 'manual' }).then((r) => ({ status: r.status, location: r.headers.get('location'), cache: r.headers.get('cache-control') }));
    try {
        const annSubject = 'usr_01JZ00000000000000000000D1';
        const otherSubject = 'usr_01JZ00000000000000000000D2';
        const p = require('../server/auth/subject-projection');
        const event = (revision, name, display = name) => p.apply({ subject: { id: annSubject, type: 'user' },
            network_user_id: 57, role: 'user', banned: false, revision, username: name, display_name: display });
        const session = () => auth.resolveNetworkUser({ sub: 57, subject_id: annSubject, username: 'ann_old', role: 'user' });
        assert.strictEqual((await session()).id, ann);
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
        assert.deepStrictEqual(await get('/@Ann_Latest'), { status: 302, location: '/@ann_latest', cache: 'no-store' });
        assert.strictEqual((await get('/@ann_latest')).status, 200);
        assert.deepStrictEqual(await get(`/u/${annSubject}?ref=hat`), { status: 302, location: '/@ann_latest?ref=hat', cache: 'no-store' });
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
        assert.strictEqual((await get('/@ann_old')).status, 404, 'expiry or suppression supersedes local history');
        names.ann_old = { network_id: 71, subject_id: otherSubject, current: 'ann_old', renamed: false };
        assert.strictEqual((await get('/@ann_old')).status, 404, 'neither alias nor link');
        const incoming = { sub: 71, subject_id: otherSubject, username: 'ann_old', role: 'user', display_name: 'Unrelated' };
        const newUser = await auth.resolveNetworkUser(incoming);
        assert.notStrictEqual(newUser.id, ann);
        assert.strictEqual(newUser.display_name, 'ann_old');
        assert.strictEqual((await get('/@ann_old')).status, 200);
        assert.strictEqual(await usernames.activeUser('ann_old', annSubject), null, 'stale page cannot target the new owner');
        assert.strictEqual((await get(`/u/${annSubject}`)).location, '/@ann_latest');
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
