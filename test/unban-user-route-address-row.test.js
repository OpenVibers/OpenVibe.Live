'use strict';
// Lifting a site ban by user (DELETE /api/mod/users/:id/ban and DELETE /api/admin/users/:id/ban) also removes the
// address row written with that ban (same address, moderator, and `<reason> (IP of <handle>)`), so the person can
// come back in. Another person banned by the same moderator with the same reason stays banned, address row included.
// Two unbans at once both answer 200 and leave nothing behind; a failure part way changes nothing, and the retry works.
// Runs the real routes (performGlobalBan and both unbans) on the test database; only Chat delivery is stubbed.
const assert = require('assert');
const database = require('../server/db/database');
const delivery = require('../server/chat/chat-delivery');

const IP = { 9401: '203.0.113.141', 9402: '203.0.113.142', 9404: '203.0.113.144', 9405: '203.0.113.145' };
delivery.getConnectedUserIp = (id) => IP[id] || null;
delivery.disconnect = async () => {};
delivery.logModeration = async () => {};
const modRouter = require('../server/admin/mod-routes');
const adminRouter = require('../server/admin/routes');

function handler(router, method, path) {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${path} exists`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}
async function call(fn, req) {
    let status = 200, body = null;
    const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
    await fn(req, res);
    return { status, body };
}

(async () => {
    await database.initDb();
    const ids = [9400, 9401, 9402, 9403, 9404, 9405];
    const clean = async () => {
        await database.run('DELETE FROM bans WHERE banned_by = ANY(?::int[]) OR user_id = ANY(?::int[])', [ids, ids]);
        await database.run('DELETE FROM users WHERE id = ANY(?::int[])', [ids]);
    };
    await clean();
    for (const [id, username, role, owner] of [
        [9400, 'uaddr_owner', 'admin', 1], [9401, 'uaddr_a', 'user', 0], [9402, 'uaddr_b', 'user', 0],
        [9403, 'uaddr_mod', 'global_mod', 0], [9404, 'uaddr_c', 'user', 0], [9405, 'uaddr_d', 'user', 0],
    ]) {
        await database.run('INSERT INTO users (id, username, role, is_owner, password_hash) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, ?)',
            [id, username, role, owner, 'x']);
    }
    const mod = await database.getUserById(9403);
    const owner = await database.getUserById(9400);
    const ban = handler(modRouter, 'post', '/global-ban');
    for (const id of [9401, 9402, 9404, 9405]) {
        const r = await call(ban, { user: mod, body: { user_id: id } });
        assert.strictEqual(r.status, 200, `ban ${id}: ${JSON.stringify(r.body)}`);
    }
    const siteRows = (ip) => database.all('SELECT user_id, ip_address, reason FROM bans WHERE ip_address = ? AND stream_id IS NULL ORDER BY id', [ip]);
    const banned = async (id) => {
        database.invalidateIpBanCache();
        return { account: (await database.getUserById(id)).is_banned, address: await database.isIpBanned(IP[id], null) };
    };
    for (const id of [9401, 9402, 9404, 9405]) {
        assert.strictEqual((await siteRows(IP[id])).length, 2, `the ban of ${id} wrote an account row and an address row`);
    }
    const bRows = await siteRows(IP[9402]);

    // The staff console's unban (mod router) lifts A: the account, and the address row written with A's ban.
    const modUnban = handler(modRouter, 'delete', '/users/:id/ban');
    const ra = await call(modUnban, { user: owner, params: { id: '9401' } });
    assert.strictEqual(ra.status, 200, JSON.stringify(ra.body));
    assert.deepStrictEqual(await siteRows(IP[9401]), [], 'A\'s address row is gone with A\'s account row');
    assert.deepStrictEqual(await banned(9401), { account: 0, address: false }, 'A can come back in');

    // The admin panel's unban lifts C the same way.
    const adminUnban = handler(adminRouter, 'delete', '/users/:id/ban');
    const rc = await call(adminUnban, { user: owner, params: { id: '9404' } });
    assert.strictEqual(rc.status, 200, JSON.stringify(rc.body));
    assert.deepStrictEqual(await siteRows(IP[9404]), [], 'C\'s address row is gone with C\'s account row');
    assert.deepStrictEqual(await banned(9404), { account: 0, address: false }, 'C can come back in');

    // B was banned by the same moderator with the same reason: neither unban touched B's rows.
    assert.deepStrictEqual(await siteRows(IP[9402]), bRows, 'B keeps the account row and the address row');
    assert.deepStrictEqual(await banned(9402), { account: 1, address: true }, 'B is still banned');

    // A bad id is refused before anything is read or removed.
    assert.strictEqual((await call(adminUnban, { user: owner, params: { id: '94x' } })).status, 400, 'a bad id answers 400');

    // D: the handle read fails part way through the admin unban. The owner is told, every row stays, the retry works.
    const dRows = await siteRows(IP[9405]);
    const realAll = database.all;
    database.all = async (sql, params) => {
        if (/username_history/.test(sql)) throw new Error('history read failed');
        return realAll(sql, params);
    };
    for (const [name, fn] of [['admin', adminUnban], ['mod', modUnban]]) {
        const failed = await call(fn, { user: owner, params: { id: '9405' } });
        assert.strictEqual(failed.status, 500, `${name}: ${JSON.stringify(failed.body)}`);
        assert.deepStrictEqual(await siteRows(IP[9405]), dRows, `${name}: a failed unban leaves every row`);
        assert.strictEqual((await database.getUserById(9405)).is_banned, 1, `${name}: a failed unban leaves the account flag`);
    }
    database.all = realAll;

    // The same unban sent twice at once (a double click, or both consoles): both answer 200 and nothing is left.
    const both = await Promise.all([
        call(adminUnban, { user: owner, params: { id: '9405' } }),
        call(modUnban, { user: owner, params: { id: '9405' } }),
    ]);
    assert.deepStrictEqual(both.map((r) => r.status), [200, 200], JSON.stringify(both.map((r) => r.body)));
    assert.deepStrictEqual(await siteRows(IP[9405]), [], 'D\'s address row is gone after the retry');
    assert.deepStrictEqual(await banned(9405), { account: 0, address: false }, 'D can come back in');
    assert.deepStrictEqual(await siteRows(IP[9402]), bRows, 'B is still untouched');

    await clean();
    console.log('unban-user-route-address-row: lifting a ban by user also lifts the address row written with it');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
