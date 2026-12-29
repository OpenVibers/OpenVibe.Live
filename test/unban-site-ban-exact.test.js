'use strict';
// Lifting one site-wide ban (DELETE /api/mod/ban/:id) removes that person's rows and the address rows written with
// their bans. Another person banned by the same moderator with the same reason stays banned, address row included.
// An account banned twice, once per address, is lifted from both addresses whichever row the owner picks; a handle
// changed since (renamed, or only its case) still matches; a failure part way changes nothing, so the retry works.
// Runs the real routes (performGlobalBan and the unban) on the test database; only Chat delivery is stubbed.
const assert = require('assert');
const database = require('../server/db/database');
const delivery = require('../server/chat/chat-delivery');

const IP = { 9301: '203.0.113.31', 9302: '203.0.113.32', 9304: '203.0.113.34', 9305: '203.0.113.35' };
const E_IPS = ['203.0.113.36', '203.0.113.37'];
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
    const ids = [9300, 9301, 9302, 9303, 9304, 9305, 9306];
    const clean = async () => {
        await database.run('DELETE FROM bans WHERE banned_by = ANY(?::int[]) OR user_id = ANY(?::int[])', [ids, ids]);
        await database.run('DELETE FROM username_history WHERE user_id = ANY(?::int[])', [ids]);
        await database.run('DELETE FROM users WHERE id = ANY(?::int[])', [ids]);
    };
    await clean();
    for (const [id, username, role, owner] of [
        [9300, 'unban_owner', 'admin', 1], [9301, 'unban_a', 'user', 0], [9302, 'unban_b', 'user', 0], [9303, 'unban_mod', 'global_mod', 0],
        [9304, 'unban_c', 'user', 0], [9305, 'Unban_D', 'user', 0], [9306, 'unban_e', 'user', 0],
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

    const unban = handler('delete', '/ban/:id');
    const ownRows = (uid, ips) => database.all(`SELECT id, user_id, ip_address, reason FROM bans WHERE stream_id IS NULL
                                                 AND (user_id = ? OR (user_id IS NULL AND ip_address = ANY(?::text[]))) ORDER BY id`, [uid, ips]);

    // D's handle changes only in case (Unban_D → unban_d): syncUsername writes no history for that, and the address
    // row still says "IP of Unban_D". Lifting D's ban lifts it too.
    assert.strictEqual((await call(ban, { user: mod, body: { user_id: 9305 } })).status, 200);
    assert.strictEqual(await require('../server/auth/usernames').syncUsername(9305, 'unban_d'), true, 'D\'s case changes');
    assert.strictEqual((await database.get('SELECT COUNT(*)::int AS n FROM username_history WHERE user_id = 9305')).n, 0, 'no history for a case change');
    const dRow = (await ownRows(9305, [IP[9305]])).find((x) => x.user_id === 9305);
    assert.strictEqual((await call(unban, { user: owner, params: { id: String(dRow.id) } })).status, 200);
    assert.deepStrictEqual(await ownRows(9305, [IP[9305]]), [], 'D\'s address row is gone after a case-only change');
    database.invalidateIpBanCache();
    assert.strictEqual(await database.isIpBanned(IP[9305], null), false, 'D\'s address is not banned');

    // E is banned twice by the same moderator with the default reason, once per address.
    for (const ip of E_IPS) assert.strictEqual((await call(ban, { user: mod, body: { user_id: 9306, ip_address: ip } })).status, 200);
    const eBefore = await ownRows(9306, E_IPS);
    assert.strictEqual(eBefore.length, 4, 'two account rows and two address rows: ' + JSON.stringify(eBefore));
    const eRow = eBefore.find((x) => x.user_id === 9306 && x.ip_address === E_IPS[0]);

    // The handle-history read fails part way: the owner is told, and nothing was removed, so the same id still works.
    const realAll = database.all;
    database.all = async (sql, params) => {
        if (/username_history/.test(sql)) throw new Error('history read failed');
        return realAll(sql, params);
    };
    const failed = await call(unban, { user: owner, params: { id: String(eRow.id) } });
    database.all = realAll;
    assert.strictEqual(failed.status, 500, JSON.stringify(failed.body));
    assert.deepStrictEqual(await ownRows(9306, E_IPS), eBefore, 'a failed lift leaves every row');
    assert.strictEqual((await database.getUserById(9306)).is_banned, 1, 'a failed lift leaves the account flag');

    const retried = await call(unban, { user: owner, params: { id: String(eRow.id) } });
    assert.strictEqual(retried.status, 200, 'the same id is lifted on the retry: ' + JSON.stringify(retried.body));
    assert.deepStrictEqual(await ownRows(9306, E_IPS), [], 'both of E\'s address rows are gone, not just the picked one');
    database.invalidateIpBanCache();
    for (const ip of E_IPS) assert.strictEqual(await database.isIpBanned(ip, null), false, `${ip} is not banned`);
    assert.strictEqual((await database.getUserById(9306)).is_banned, 0, 'E is unbanned');
    assert.strictEqual((await rowsOf()).filter((x) => x.ip_address === IP[9302]).length, 2, 'B is still untouched');

    await clean();
    console.log('unban-site-ban-exact: lifting one site ban keeps the other bans by the same moderator');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
