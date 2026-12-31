'use strict';
// The owner's /unban in global chat (Chat → POST /internal/chat-effects/ban, action unban, stream_id null) lifts a
// site ban the way the staff console does: the account's site rows, its flag, and the address row written with the
// ban (`<reason> (IP of <handle>)`), so the person can come back in. Another person banned by the same moderator with
// the same reason stays banned. A failure part way changes nothing, answers 500, and the retry works. A channel
// unban (a stream id) still lifts only that stream's row. Runs the real ban and the real effect on the test database.
const assert = require('assert');
const database = require('../server/db/database');
const delivery = require('../server/chat/chat-delivery');

const IP = { 9411: '203.0.113.151', 9412: '203.0.113.152', 9414: '203.0.113.154' };
delivery.getConnectedUserIp = (id) => IP[id] || null;
delivery.disconnect = async () => {};
delivery.logModeration = async () => {};
const modRouter = require('../server/admin/mod-routes');
const { effectsRouter } = require('../server/chat/live-context-routes');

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
    const ids = [9410, 9411, 9412, 9413, 9414];
    const clean = async () => {
        await database.run('DELETE FROM bans WHERE banned_by = ANY(?::int[]) OR user_id = ANY(?::int[])', [ids, ids]);
        await database.run('DELETE FROM streams WHERE user_id = ANY(?::int[])', [ids]);
        await database.run('DELETE FROM users WHERE id = ANY(?::int[])', [ids]);
    };
    await clean();
    for (const [id, username, role, owner] of [
        [9410, 'cunban_owner', 'admin', 1], [9411, 'cunban_a', 'user', 0], [9412, 'cunban_b', 'user', 0],
        [9413, 'cunban_mod', 'global_mod', 0], [9414, 'cunban_c', 'user', 0],
    ]) {
        await database.run('INSERT INTO users (id, username, role, is_owner, password_hash) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, ?)',
            [id, username, role, owner, 'x']);
    }
    const mod = await database.getUserById(9413);
    const ban = handler(modRouter, 'post', '/global-ban');
    for (const id of [9411, 9412, 9414]) {
        const r = await call(ban, { user: mod, body: { user_id: id } });
        assert.strictEqual(r.status, 200, `ban ${id}: ${JSON.stringify(r.body)}`);
    }
    const siteRows = (ip) => database.all('SELECT user_id, ip_address, reason FROM bans WHERE ip_address = ? AND stream_id IS NULL ORDER BY id', [ip]);
    const banned = async (id) => {
        database.invalidateIpBanCache();
        return { account: (await database.getUserById(id)).is_banned, address: await database.isIpBanned(IP[id], null) };
    };
    for (const id of [9411, 9412, 9414]) assert.strictEqual((await siteRows(IP[id])).length, 2, `the ban of ${id} wrote two rows`);
    const bRows = await siteRows(IP[9412]);
    const effect = handler(effectsRouter, 'post', '/ban');
    const unban = (userId, extra = {}) => call(effect, { body: { action: 'unban', actor_user_id: 9410, stream_id: null, user_id: userId, ...extra } });

    // The owner types /unban cunban_a in global chat: A's account row, flag and address row all go.
    const ra = await unban(9411);
    assert.deepStrictEqual([ra.status, ra.body], [200, { ok: true }]);
    assert.deepStrictEqual(await siteRows(IP[9411]), [], 'A\'s address row is gone with A\'s account row');
    assert.deepStrictEqual(await banned(9411), { account: 0, address: false }, 'A can come back in');

    // B, banned by the same moderator with the same reason, is untouched.
    assert.deepStrictEqual(await siteRows(IP[9412]), bRows, 'B keeps both rows');
    assert.deepStrictEqual(await banned(9412), { account: 1, address: true }, 'B is still banned');

    // A channel unban (a stream id) lifts only that stream's row: B's site ban stays.
    const sid = Number((await database.get("INSERT INTO streams (user_id, title) VALUES (?, 'cunban room') RETURNING id", [9410])).id);
    await database.run('INSERT INTO bans (stream_id, user_id, reason, banned_by) VALUES (?, ?, ?, ?)', [sid, 9412, 'chan', 9410]);
    assert.strictEqual((await unban(9412, { stream_id: sid, moderation_stream_id: sid })).status, 200);
    assert.deepStrictEqual(await siteRows(IP[9412]), bRows, 'a channel unban leaves B\'s site rows');
    assert.ok(!(await database.get('SELECT 1 FROM bans WHERE user_id = ? AND stream_id = ?', [9412, sid])), 'the channel row is gone');

    // C: the handle read fails part way. Chat is told 500 (never ok), every row and the flag stay, the retry works.
    const cRows = await siteRows(IP[9414]);
    const realAll = database.all;
    database.all = async (sql, params) => {
        if (/username_history/.test(sql)) throw new Error('history read failed');
        return realAll(sql, params);
    };
    const failed = await unban(9414);
    database.all = realAll;
    assert.strictEqual(failed.status, 500, JSON.stringify(failed.body));
    assert.deepStrictEqual(await siteRows(IP[9414]), cRows, 'a failed unban leaves every row');
    assert.strictEqual((await database.getUserById(9414)).is_banned, 1, 'a failed unban leaves the flag');
    const both = await Promise.all([unban(9414), unban(9414)]);
    assert.deepStrictEqual(both.map((r) => r.status), [200, 200], 'the same unban twice at once both answer 200');
    assert.deepStrictEqual(await banned(9414), { account: 0, address: false }, 'C can come back in after the retry');
    assert.deepStrictEqual(await siteRows(IP[9412]), bRows, 'B is still untouched');

    await clean();
    console.log('chat-unban-address-row: the owner\'s /unban in chat also lifts the address row written with the ban');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
