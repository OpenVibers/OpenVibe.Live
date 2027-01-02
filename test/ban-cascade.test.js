/** Site bans must not sweep up staff on a shared IP. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const database = require('../server/db/database');
const ROOT = path.join(__dirname, '..');

(async () => {
    await database.initDb();
    const d = database.getDb();
    const freshDb = async () => {
        await database.run('DELETE FROM bans');
        await database.run('DELETE FROM ip_log');
        await database.run('DELETE FROM users WHERE id IN (1, 2, 3, 4, 5)');
        for (const [id, username, role] of [
            [1, 'owner', 'admin'], [2, 'mod', 'global_mod'], [3, 'troll', 'user'],
            [4, 'trollalt', 'user'], [5, 'bystander', 'streamer'],
        ]) await d.prepare('INSERT INTO users (id, username, role, password_hash) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)').run(id, username, role, 'x');
        for (const id of [1, 3, 4, 5]) await d.prepare('INSERT INTO ip_log (user_id, ip_address) VALUES (?, ?)').run(id, '203.0.113.7');
        await d.prepare('INSERT INTO ip_log (user_id, ip_address) VALUES (?, ?)').run(2, '198.51.100.2');
        await d.prepare('INSERT INTO ip_log (user_id, ip_address) VALUES (?, ?)').run(3, '198.51.100.2');
    };
    const wrap = {
        all: (sql, p = []) => database.all(sql, p),
        get: (sql, p = []) => database.get(sql, p),
        run: (sql, p = []) => database.run(sql, p),
    };
    const flag = async (id) => (await database.get('SELECT is_banned FROM users WHERE id = ?', [id])).is_banned;

    const src = fs.readFileSync(path.join(ROOT, 'server/db/database.js'), 'utf8');
    const m = src.match(/async function banAllAccountsOnIp\([^)]*\) \{[\s\S]*?\n\}/);
    assert(m, 'banAllAccountsOnIp should exist');
    await freshDb();
    const fn = new Function('all', 'run', `${m[0]}; return banAllAccountsOnIp;`)(wrap.all, wrap.run);
    const banned = await fn('203.0.113.7', { reason: 'test', bannedBy: 5, expires: null });
    assert.strictEqual(await flag(1), 0, 'the admin on the shared IP must not be banned');
    assert.strictEqual(await flag(5), 0, 'the moderator issuing the ban must not ban themselves');
    assert.strictEqual(await flag(3), 1, 'the troll is banned');
    assert.strictEqual(await flag(4), 1, 'the alt is banned');
    assert.deepStrictEqual([...banned].sort(), [3, 4]);
    assert.deepStrictEqual([...banned.skippedStaff].sort(), [1, 5]);
    console.log('  ok - IP-wide ban skips staff and the acting moderator');

    const modSrc = fs.readFileSync(path.join(ROOT, 'server/admin/mod-routes.js'), 'utf8');
    const modFn = modSrc.match(/async function performGlobalBan\([^)]*\) \{[\s\S]*?\n\}/);
    assert(modFn, 'performGlobalBan should exist');
    const routes = modSrc.slice(modSrc.indexOf("router.post('/global-ban'"), modSrc.indexOf("router.delete('/users/:id/ban'"));
    assert(/performGlobalBan\(req, res/.test(routes) && (routes.match(/performGlobalBan\(req, res/g) || []).length === 2,
        'both ban routes must go through performGlobalBan');
    const RANK = { user: 0, streamer: 1, global_mod: 2, admin: 3 };
    const permissions = { roleRank: (r) => RANK[r] ?? 0, isStaff: (u) => (RANK[u && u.role] ?? 0) >= 2 };
    const run = async (actorId, targetId) => {
        await freshDb();
        const closed = { users: [], addresses: [] };   // what OpenRestream's RTMP door is asked to close
        const rtmpDoor = { soon: (start) => start({ endForUser: (id) => closed.users.push(Number(id)), endForAddress: (ip) => closed.addresses.push(ip) }) };
        const db = {
            ...wrap,
            getUserById: (id) => database.get('SELECT * FROM users WHERE id = ?', [id]),
            getLatestIpForUser: (id) => database.get('SELECT ip_address FROM ip_log WHERE user_id = ? ORDER BY id DESC LIMIT 1', [id]),
            getLinkedAccounts: (uid) => database.all(`SELECT DISTINCT u.id, u.username, u.role, u.is_banned FROM ip_log mine
                JOIN ip_log shared ON mine.ip_address = shared.ip_address AND shared.user_id != ?
                JOIN users u ON shared.user_id = u.id WHERE mine.user_id = ?`, [uid, uid]),
            logModerationAction: async () => {},
        };
        const delivery = { getConnectedUserIp: () => '203.0.113.7', disconnect: async () => {}, logModeration: async () => {} };
        const perform = new Function('db', 'delivery', 'permissions', 'rtmpDoor', 'console', `${modFn[0]}; return performGlobalBan;`)(db, delivery, permissions, rtmpDoor, { log() {} });
        let status = 200, body = null;
        const res = { status(c) { status = c; return this; }, json(b) { body = b; return this; } };
        const actor = await db.getUserById(actorId);
        await perform({ user: actor }, res, { userId: targetId, reason: 'test' });
        return { status, body, flag, closed };
    };
    const r1 = await run(2, 3);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(await r1.flag(3), 1, 'target banned');
    assert.strictEqual(await r1.flag(4), 1, 'alt on the shared IP banned');
    assert.strictEqual(await r1.flag(1), 0, 'admin on shared IP untouched');
    assert.strictEqual(await r1.flag(2), 0, 'moderator untouched');
    const bannedNow = (await database.all('SELECT id FROM users WHERE is_banned = 1 AND id IN (1, 2, 3, 4, 5)')).map((u) => Number(u.id)).sort();
    assert.deepStrictEqual(bannedNow, [3, 4, 5], 'everyone on the shared IP who is not staff');
    assert.deepStrictEqual(r1.closed.users.sort(), bannedNow, 'the OBS of exactly those is closed at the door, never of staff');
    assert.deepStrictEqual(r1.closed.addresses, ['203.0.113.7'], 'and whatever OBS sends from the banned address');
    console.log('  ok - global ban cascade bans alts but never staff');
    const r2 = await run(2, 1);
    assert.strictEqual(r2.status, 403, 'a moderator cannot ban higher-ranked staff');
    assert.deepStrictEqual(r2.closed, { users: [], addresses: [] }, 'a refused ban closes nothing');
    assert.strictEqual(await r2.flag(1), 0);
    const r3 = await run(2, 2);
    assert.strictEqual(r3.status, 400, 'nobody can ban themselves');
    console.log('  ok - staff-rank and self-ban checks hold');

    // Through the real routes: once a ban (single, cascade or IP-wide) has landed, the banned channels are evicted
    // from the warm channel pages and the sitemap, after every account it banned is flagged.
    const auth = require('../server/auth/auth');
    auth.requireAuth = (req, res, next) => {
        database.getUserById(Number(req.headers['x-test-user'] || 0)).then((u) => {
            if (!u) return res.status(401).json({ error: 'Authentication required' });
            req.user = u; req.authSource = 'network'; next();
        }).catch(next);
    };
    const chatDelivery = require('../server/chat/chat-delivery');
    chatDelivery.getConnectedUserIp = () => null;
    chatDelivery.disconnect = async () => {};
    chatDelivery.logModeration = async () => {};
    const usernames = require('../server/auth/usernames');
    const evictions = [];
    usernames.invalidateChannels = () => { evictions.push(Promise.all([3, 4].map(flag))); };
    const http = require('http');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/mod', require('../server/admin/mod-routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const post = (p, body) => new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method: 'POST',
            headers: { 'content-type': 'application/json', 'x-test-user': '2' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject);
        req.end(data);
    });
    try {
        for (const [p, body] of [['/api/mod/global-ban', { user_id: 3, reason: 'test' }], ['/api/mod/users/3/ban', { reason: 'test' }],
            ['/api/mod/ip/ban-all', { ip: '203.0.113.7', reason: 'test' }]]) {
            await freshDb();
            evictions.length = 0;
            assert.strictEqual(await post(p, body), 200, `${p} answers`);
            assert.ok(evictions.length >= 1, `${p} evicts the banned channels from the warm pages and the sitemap`);
            assert.deepStrictEqual(await evictions[evictions.length - 1], [1, 1], `${p} evicts after the target and its alt are banned`);
        }
    } finally {
        server.close();
    }
    console.log('  ok - every site ban route evicts the banned channels once the bans have landed');
    console.log('\n4 checks passed');
    // The real routes load modules that keep timers alive; the checks are done.
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
