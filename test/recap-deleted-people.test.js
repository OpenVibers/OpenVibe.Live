'use strict';
// After-show report (server/recap/recap.js): the top chatters and the top tipper it names are people who still have an
// account. Each entry keeps the person's user id; one whose account is deleted is left out when the report is read and
// built, and the erase (server/auth/account-data.js eraseUsers) takes them out of the stored report, a report from
// before the ids by the handle they had then: someone who takes that handle later is not affected by it.
//   node --import ./test/helpers/pg-preload.mjs test/recap-deleted-people.test.js
const assert = require('assert');
console.log = ((log) => (...a) => { if (!/^\[/.test(String(a[0]))) log(...a); })(console.log);
console.warn = () => {};
const db = require('../server/db/database');
const recap = require('../server/recap/recap');
const accountData = require('../server/auth/account-data');
const ts = (minsAgo) => new Date(Date.now() - minsAgo * 60000).toISOString().replace('T', ' ').slice(0, 19);

(async () => {
    await db.initDb();
    const d = db.getDb();
    const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    const mk = async (name) => Number((await db.run('INSERT INTO users (username, email, password_hash, display_name, stream_key) VALUES (?, NULL, ?, ?, ?) RETURNING id',
        [`${name}${run}`, 'x', `${name[0].toUpperCase()}${name.slice(1)}${run}`, `${name}${run}`.padEnd(32, '0')])).lastInsertRowid);
    const host = await mk('rhost'), fan = await mk('rfan'), pal = await mk('rpal');
    const nameOf = async (id) => (await db.get('SELECT username, display_name FROM users WHERE id = ?', [id]));
    const fanName = await nameOf(fan), palName = await nameOf(pal);
    const sid = Number((await db.run("INSERT INTO streams (user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, peak_viewers, end_reason, deliberate_end) VALUES (?,?,?,?,0,?,?,?,?,'streamer',1) RETURNING id",
        [host, 'Night talk', 'irl', 'webrtc', ts(70), ts(10), 3600, 4])).lastInsertRowid);
    const chatReads = require('../server/chat/chat-reads');
    chatReads.streamStats = async () => ({ messages: 30, chatters: 2, sounds: 0 });
    chatReads.topChatters = async () => [
        { user_id: fan, username: fanName.username, display_name: fanName.display_name, count: 20 },
        { user_id: pal, username: palName.username, display_name: palName.display_name, count: 10 },
    ];
    await require('../server/monetization/channel-tips').record({ toUserId: host, fromUserId: fan, streamId: sid, amount: 9, source: 'vibes', ref: `live-txn:${run}` });
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });

    const built = await recap.buildRecap(sid, { ai: false });
    assert.deepStrictEqual(built.chat.top.map((e) => e.user_id), [fan, pal], 'each top chatter keeps their user id');
    assert.strictEqual(built.love.top_tipper.user_id, fan, 'the top tipper keeps their user id');
    assert.ok(built.write.summary.includes(fanName.display_name), 'the write-up names the chatter who led');

    // The account is deleted (the tombstone), and the stored report was not rewritten: it is left out when read.
    await db.run('UPDATE users SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), fan]);
    const read = await recap.getRecap(sid);
    assert.deepStrictEqual(read.chat.top.map((e) => e.user_id), [pal], 'a deleted chatter is left out when the report is read');
    assert.strictEqual(read.love.top_tipper, null, 'a deleted tipper is left out');
    assert.ok(!JSON.stringify(read).includes(fanName.username) && !JSON.stringify(read).includes(fanName.display_name), 'and is named nowhere in it, the write-up included');
    assert.ok(read.write.summary.includes('a viewer'), 'the write-up says "a viewer" instead');

    // A report built after the delete leaves them out too, before its write-up is made.
    const rebuilt = await recap.buildRecap(sid, { ai: false });
    assert.deepStrictEqual(rebuilt.chat.top.map((e) => e.user_id), [pal]);
    assert.ok(!JSON.stringify(rebuilt).includes(fanName.display_name), 'the new write-up never names them');

    // A lookup that fails is not read as "nobody deleted": the entries with an id are left out.
    await db.run('UPDATE users SET deleted_at = NULL WHERE id = ?', [fan]);
    await recap.buildRecap(sid, { ai: false });
    const all = db.all;
    db.all = async (sql, params) => { if (/FROM users WHERE id = ANY/.test(sql)) throw new Error('database down'); return all(sql, params); };
    let failed;
    try { failed = await recap.getRecap(sid); } finally { db.all = all; }
    assert.deepStrictEqual(failed.chat.top, [], 'no chatter is named when their accounts cannot be checked');
    assert.strictEqual(failed.love.top_tipper, null);

    // The erase takes the person out of the stored report itself (lists read its headline straight from the row).
    await accountData.eraseUsers(d, [fan]);
    const stored = (await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [sid])).json;
    assert.ok(!stored.includes(fanName.username) && !stored.includes(fanName.display_name), 'the stored report no longer names the erased person');
    assert.ok(stored.includes(palName.username), 'the other chatter stays');

    // A report stored before the ids were kept: matched by the handle the person has when they are erased.
    const sid2 = Number((await db.run("INSERT INTO streams (user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, peak_viewers, end_reason, deliberate_end) VALUES (?,?,?,?,0,?,?,?,?,'streamer',1) RETURNING id",
        [host, 'Older night', 'irl', 'webrtc', ts(300), ts(240), 3600, 3])).lastInsertRowid);
    const old = JSON.parse(stored);
    old.stream.id = sid2;
    old.chat.top = [
        { username: palName.username, display_name: palName.display_name, avatar_url: null, profile_color: null, n: 12 },
        { username: 'someguest', display_name: 'Some Guest', avatar_url: null, profile_color: null, n: 3 },
    ];
    old.love.top_tipper = { username: palName.username, display_name: palName.display_name, total: 4 };
    old.write.headline = `${palName.display_name} carried the night`;
    await db.run('INSERT INTO stream_recaps (stream_id, user_id, json, ai) VALUES (?, ?, ?, 1)', [sid2, host, JSON.stringify(old)]);
    await accountData.eraseUsers(d, [pal]);
    const stored2 = JSON.parse((await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [sid2])).json);
    assert.deepStrictEqual(stored2.chat.top.map((e) => e.username), ['someguest'], 'an old entry is matched by the handle the person had');
    assert.strictEqual(stored2.love.top_tipper, null);
    assert.strictEqual(stored2.write.headline, 'a viewer carried the night', 'the AI headline no longer names them');

    // Someone new takes the freed handle: the old report does not name them, and nothing of theirs is taken out.
    const taker = Number((await db.run('INSERT INTO users (username, email, password_hash, display_name, stream_key) VALUES (?, NULL, ?, ?, ?) RETURNING id',
        [palName.username, 'x', palName.display_name, `t${run}`.padEnd(32, '0')])).lastInsertRowid);
    const shown = await recap.getRecap(sid2);
    assert.ok(!JSON.stringify(shown.chat.top).includes(palName.username), 'the new holder of the handle is not named in the old report');
    assert.ok(taker > 0);
    console.log('recap names only people who still have an account: OK');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
