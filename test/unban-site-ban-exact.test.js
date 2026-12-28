'use strict';
// Lifting one site-wide ban (DELETE /api/mod/ban/:id) removes that person's rows and the one address row written with
// their ban. Another person banned by the same moderator with the same reason stays banned, address row included.
// Runs the real routes (performGlobalBan and the unban) on the test database; only Chat delivery is stubbed.
const assert = require('assert');
const database = require('../server/db/database');
const delivery = require('../server/chat/chat-delivery');

const IP = { 9301: '203.0.113.31', 9302: '203.0.113.32', 9304: '203.0.113.34' };
delivery.getConnectedUserIp = (id) => IP[id] || null;
delivery.disconnect = async () => {};
delivery.logModeration = async () => {};
const router = require('../server/admin/mod-routes');

function handler(method, path) {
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
    const ids = [9300, 9301, 9302, 9303, 9304];
    const clean = async () => {
        await database.run('DELETE FROM bans WHERE banned_by = ANY(?::int[]) OR user_id = ANY(?::int[])', [ids, ids]);
        await database.run('DELETE FROM username_history WHERE user_id = ANY(?::int[])', [ids]);
        await database.run('DELETE FROM users WHERE id = ANY(?::int[])', [ids]);
    };
    await clean();
    for (const [id, username, role, owner] of [
        [9300, 'unban_owner', 'admin', 1], [9301, 'unban_a', 'user', 0], [9302, 'unban_b', 'user', 0], [9303, 'unban_mod', 'global_mod', 0],
        [9304, 'unban_c', 'user', 0],
    ]) {
        await database.run('INSERT INTO users (id, username, role, is_owner, password_hash) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, ?)',
            [id, username, role, owner, 'x']);
    }
    const mod = await database.getUserById(9303);
    const owner = await database.getUserById(9300);
    const ban = handler('post', '/global-ban');
    for (const id of [9301, 9302, 9304]) {
        const r = await call(ban, { user: mod, body: { user_id: id } });
        assert.strictEqual(r.status, 200, `ban ${id}: ${JSON.stringify(r.body)}`);
    }
    const rowsOf = () => database.all('SELECT id, user_id, ip_address, reason FROM bans WHERE banned_by = 9303 AND stream_id IS NULL ORDER BY id');
    const before = await rowsOf();
    assert.strictEqual(before.length, 6, 'each ban wrote an account row and an address row');

    const aRow = before.find((r) => r.user_id === 9301);
    const r = await call(handler('delete', '/ban/:id'), { user: owner, params: { id: String(aRow.id) } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));

    const after = await rowsOf();
    assert.deepStrictEqual(after.map((x) => [x.user_id, x.ip_address, x.reason]), [
        [9302, IP[9302], 'Banned by moderator'],
        [null, IP[9302], 'Banned by moderator (IP of unban_b)'],
        [9304, IP[9304], 'Banned by moderator'],
        [null, IP[9304], 'Banned by moderator (IP of unban_c)'],
    ], 'B keeps the account ban and the address ban');
    assert.strictEqual((await database.getUserById(9301)).is_banned, 0, 'A is unbanned');
    assert.strictEqual((await database.getUserById(9302)).is_banned, 1, 'B is still banned');
    assert.ok(!after.some((x) => x.ip_address === IP[9301]), 'A\'s own address row is gone');

    // C is renamed while banned (Network owns handles; the profile event renames the Live account). Lifting C's ban
    // still lifts the address row written with it, which names C's old handle: C is not left banned by address.
    assert.strictEqual(await require('../server/auth/usernames').syncUsername(9304, 'unban_c_new'), true, 'C is renamed');
    const cRow = after.find((x) => x.user_id === 9304);
    const rc = await call(handler('delete', '/ban/:id'), { user: owner, params: { id: String(cRow.id) } });
    assert.strictEqual(rc.status, 200, JSON.stringify(rc.body));
    const afterC = await rowsOf();
    assert.ok(!afterC.some((x) => x.ip_address === IP[9304]), 'C\'s address row is gone after the rename: ' + JSON.stringify(afterC));
    database.invalidateIpBanCache();
    assert.strictEqual(await database.isIpBanned(IP[9304], null), false, 'C\'s address is not banned');
    assert.strictEqual(afterC.filter((x) => x.ip_address === IP[9302]).length, 2, 'B is untouched by C\'s unban');

    await clean();
    console.log('unban-site-ban-exact: lifting one site ban keeps the other bans by the same moderator');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
