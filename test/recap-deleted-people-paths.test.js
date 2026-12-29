'use strict';
// After-show reports name only people who still have an account, on every path (review of 5f65dc63):
//   1. an account erased while the report's write-up is made (the AI call) is not stored: the channel list reads the
//      stored headline as it is;
//   2. the chat announcement checks again right before it is sent;
//   3. a report from before the ids, naming a person who renamed and then erased their account, loses them, by the
//      handle they held then; whoever took that handle after them is not touched;
//   4. a report from before the ids, naming a person erased before this release, does not name them when read or
//      listed or shown in the feed, even once a newer account holds the freed handle; a standing person stays;
//   5. a guest (user_id null) whose relayed name equals an erased account's handle stays.
//   node --import ./test/helpers/pg-preload.mjs test/recap-deleted-people-paths.test.js
const assert = require('assert');
console.log = ((log) => (...a) => { if (!/^\[/.test(String(a[0]))) log(...a); })(console.log);
console.warn = () => {};
const db = require('../server/db/database');
const recap = require('../server/recap/recap');
const accountData = require('../server/auth/account-data');
const ts = (minsAgo) => new Date(Date.now() - minsAgo * 60000).toISOString().replace('T', ' ').slice(0, 19);
const iso = (minsAgo) => new Date(Date.now() - minsAgo * 60000).toISOString();

(async () => {
    await db.initDb();
    const d = db.getDb();
    const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    const mk = async (name, createdMinsAgo = 0) => Number((await db.run('INSERT INTO users (username, email, password_hash, display_name, stream_key, created_at) VALUES (?, NULL, ?, ?, ?, ?) RETURNING id',
        [`${name}${run}`, 'x', `${name[0].toUpperCase()}${name.slice(1)}${run}`, `${name}${run}`.padEnd(32, '0'), ts(createdMinsAgo)])).lastInsertRowid);
    const nameOf = async (id) => (await db.get('SELECT username, display_name FROM users WHERE id = ?', [id]));
    const host = await mk('qhost', 9000);
    const mkStream = async (title, endedMinsAgo) => Number((await db.run("INSERT INTO streams (user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, peak_viewers, end_reason, deliberate_end) VALUES (?,?,?,?,0,?,?,?,?,'streamer',1) RETURNING id",
        [host, title, 'irl', 'webrtc', ts(endedMinsAgo + 60), ts(endedMinsAgo), 3600, 4])).lastInsertRowid);
    const chatReads = require('../server/chat/chat-reads');
    chatReads.streamStats = async () => ({ messages: 30, chatters: 2, sounds: 0 });
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });
    const llm = require('../server/ai/llm');
    llm.isEnabled = async () => true;
    llm.withinBudget = async () => true;
    const ai = require('../server/ai/ai-service');
    const legacyReport = (streamId, who, minsAgo, headline) => ({
        stream: { id: streamId, title: 'Older night', duration_seconds: 3600, peak_viewers: 3 }, streamer: { id: host, username: 'h', display_name: 'h' },
        chat: { messages: 5, chatters: 2, top: who.map((w) => ({ username: w.username, display_name: w.display_name, avatar_url: null, profile_color: null, n: 3 })) },
        love: { tips: 0, tips_total: 0, top_tipper: null }, takes: [], clips: [], vod: null,
        write: { headline, summary: 'Chat was busy.', moment: '', grade: 'B' }, ai: true, generated_at: iso(minsAgo),
    });
    const store = async (streamId, r) => db.run('INSERT INTO stream_recaps (stream_id, user_id, json, ai) VALUES (?, ?, ?, 1)', [streamId, host, JSON.stringify(r)]);
    const storedJson = async (streamId) => (await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [streamId])).json;

    // 1. Erased while the AI writes the headline, which names them.
    const fan = await mk('qfan'); const fanName = await nameOf(fan);
    const sid1 = await mkStream('Night talk', 10);
    chatReads.topChatters = async () => [{ user_id: fan, username: fanName.username, display_name: fanName.display_name, count: 20 }];
    ai.structured = async () => {
        await accountData.eraseUsers(d, [fan]);
        return { headline: `${fanName.display_name} ruled the chat`, summary: `Led by ${fanName.display_name}.`, moment: '', grade: 'A' };
    };
    const built = await recap.buildRecap(sid1, { ai: true });
    assert.ok(built.ai, 'the AI wrote this one');
    assert.deepStrictEqual(built.chat.top, [], 'the person erased during the write-up is not in the built report');
    assert.ok(!(await storedJson(sid1)).includes(fanName.display_name), 'nor in the stored row');
    const listed = (await recap.listRecaps(host, 6)).find((x) => Number(x.stream_id) === sid1);
    assert.strictEqual(listed.headline, 'a viewer ruled the chat', 'the channel list does not name them');

    // 2. The announcement: a report read before an erase, sent after it.
    const pal = await mk('qpal'); const palName = await nameOf(pal);
    const sid2 = await mkStream('Late night', 12);
    chatReads.topChatters = async () => [{ user_id: pal, username: palName.username, display_name: palName.display_name, count: 9 }];
    ai.structured = async () => ({ headline: `${palName.display_name} carried it`, summary: 'Busy.', moment: '', grade: 'B' });
    await recap.buildRecap(sid2, { ai: true });
    const before = JSON.parse(await storedJson(sid2));
    assert.ok(before.write.headline.includes(palName.display_name));
    require('../server/rundown/visibility').effective = async () => ({ audience: 'public', vod: 'public' });
    require('../server/media-proxy/hidden-streams').forUser = async () => {
        await accountData.eraseUsers(d, [pal]);   // the erase lands while the audience is asked
        return { hidden: new Set(), complete: true };
    };
    const sent = [];
    require('../server/chat/chat-delivery').event = async (_to, frame) => { sent.push(frame.message); return { ok: true }; };
    await recap.announce(before);
    assert.strictEqual(sent.length, 1, 'the report is announced');
    assert.ok(!sent[0].includes(palName.display_name), 'without the name of the person erased meanwhile');

    // 3. Renamed, then erased: an old report under the earlier handle.
    const ren = await mk('qren', 5000); const renOld = await nameOf(ren);
    const sid3 = await mkStream('Old show', 3000);
    await store(sid3, legacyReport(sid3, [renOld], 3000, `${renOld.display_name} won the night`));
    await db.run('INSERT INTO username_history (user_id, old_username, new_username, changed_at) VALUES (?, ?, ?, ?)', [ren, renOld.username, `r${renOld.username}`, ts(2000)]);
    await db.run('UPDATE users SET username = ? WHERE id = ?', [`r${renOld.username}`, ren]);
    // Someone else takes the freed handle and is named in a later old report.
    const next = Number((await db.run('INSERT INTO users (username, email, password_hash, display_name, stream_key, created_at) VALUES (?, NULL, ?, ?, ?, ?) RETURNING id',
        [renOld.username, 'x', 'Next Holder', `n${run}`.padEnd(32, '0'), ts(1500)])).lastInsertRowid);
    const sid3b = await mkStream('Later show', 1000);
    await store(sid3b, legacyReport(sid3b, [{ username: renOld.username, display_name: 'Next Holder' }], 1000, 'Next Holder won the night'));
    await accountData.eraseUsers(d, [ren]);
    const s3 = JSON.parse(await storedJson(sid3));
    assert.deepStrictEqual(s3.chat.top, [], 'the old report loses the person by the handle they held then');
    assert.strictEqual(s3.write.headline, 'a viewer won the night');
    const s3b = JSON.parse(await storedJson(sid3b));
    assert.deepStrictEqual(s3b.chat.top.map((e) => e.display_name), ['Next Holder'], 'the later holder of that handle is not taken out');
    assert.deepStrictEqual((await recap.getRecap(sid3b)).chat.top.map((e) => e.display_name), ['Next Holder'], 'and is still named when read');
    assert.ok(next > 0);

    // 4. Erased before this release: the tombstone, and an old report that still names them.
    const old = await mk('qold', 5000); const oldName = await nameOf(old);
    const stay = await mk('qstay', 5000); const stayName = await nameOf(stay);
    const sid4 = await mkStream('Archive show', 4000);
    await store(sid4, legacyReport(sid4, [oldName, stayName], 4000, `${oldName.display_name} and ${stayName.display_name} ran chat`));
    await db.run('UPDATE users SET username = ?, display_name = NULL, deleted_at = ? WHERE id = ?', [`deleted-${old}`, iso(3000), old]);
    const read4 = await recap.getRecap(sid4);
    assert.deepStrictEqual(read4.chat.top.map((e) => e.username), [stayName.username], 'the erased person is left out when read; the standing one stays');
    assert.strictEqual(read4.write.headline, `a viewer and ${stayName.display_name} ran chat`);
    const list4 = (await recap.listRecaps(host, 12)).find((x) => Number(x.stream_id) === sid4);
    assert.strictEqual(list4.headline, `a viewer and ${stayName.display_name} ran chat`, 'and in the channel list');
    // The feed's recap card shows the headline and the summary of the stored row.
    require('../server/media-proxy/recording-shown').streamShown = async () => true;
    const realShown = recap.shownToEveryone;
    recap.shownToEveryone = async () => true;
    const card = await require('../server/content/feed')._items.recapItem({ stream_id: sid4, user_id: host, json: await storedJson(sid4), created_at: ts(4000) });
    recap.shownToEveryone = realShown;
    assert.ok(card && !card.title.includes(oldName.display_name), 'and in the feed');
    // A newer account takes the freed handle: the old report still does not name the erased person.
    await db.run('INSERT INTO users (username, email, password_hash, display_name, stream_key) VALUES (?, NULL, ?, ?, ?)', [oldName.username, 'x', 'Someone New', `o${run}`.padEnd(32, '0')]);
    assert.deepStrictEqual((await recap.getRecap(sid4)).chat.top.map((e) => e.username), [stayName.username], 'a handle taken after the report does not bring the name back');
    // A failed lookup of the handles names nobody from before the ids.
    const all = db.all;
    db.all = async (sql, params) => { if (/lower\(u\.username\) = ANY/.test(sql)) throw new Error('database down'); return all(sql, params); };
    let failed;
    try { failed = await recap.getRecap(sid4); } finally { db.all = all; }
    assert.deepStrictEqual(failed.chat.top, [], 'a lookup that failed is not read as "all still here"');

    // 5. A relayed guest with an erased account's handle.
    const twin = await mk('qtwin'); const twinName = await nameOf(twin);
    const sid5 = await mkStream('Relay night', 14);
    chatReads.topChatters = async () => [{ user_id: null, username: twinName.username, display_name: twinName.username, count: 9 }];
    ai.structured = async () => null;
    await recap.buildRecap(sid5, { ai: false });
    await accountData.eraseUsers(d, [twin]);
    assert.deepStrictEqual((await recap.getRecap(sid5)).chat.top.map((e) => e.username), [twinName.username], 'the guest stays');

    console.log('recap leaves out erased people on every path: OK');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
