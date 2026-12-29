'use strict';
// The first stream's follow-up (server/streaming/first-stream-followup.js): one notification after someone's first
// stream ends (settled for 5 minutes), never twice, never for a second stream or a test under 30 seconds; it links the
// public recording when Media has it, else the after-show report (8 minutes and up), else the channel; it counts the
// signed-in viewers who watched (watch_time, the streamer left out), never peak_viewers. It names up to three people
// who chatted (never one who only watched), links the most-viewed public clip, and carries the recording's thumbnail.
const assert = require('assert');
const db = require('../server/db/database');
const followup = require('../server/streaming/first-stream-followup');

const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

(async () => {
    await db.initDb();
    const NOW = Date.now();
    const mkUser = async (name) => (await db.createUser({ username: name, email: `${name}@x`, password_hash: 'x', display_name: name, stream_key: name.padEnd(32, '0') })).lastInsertRowid
        || (await db.get('SELECT id FROM users WHERE username = ?', [name])).id;
    const mkStream = async (userId, { endedAgoMin, seconds, live = false }) => {
        const ended = NOW - endedAgoMin * 60000;
        const r = await db.run(`INSERT INTO streams (user_id, title, protocol, is_live, started_at, ended_at, duration_seconds) VALUES (?, 't', 'webrtc', ?, ?, ?, ?) RETURNING id`,
            [userId, live ? 1 : 0, sqlTime(ended - seconds * 1000), live ? null : sqlTime(ended), seconds]);
        return Number(r.lastInsertRowid);
    };

    const ana = await mkUser('fs_ana');      // first stream, 6 minutes, recording on Video
    const bo = await mkUser('fs_bo');        // first stream, 20 minutes, no public recording yet: the report
    const cy = await mkUser('fs_cy');        // a 12-second test
    const di = await mkUser('fs_di');        // ended 2 minutes ago: not settled yet
    const ed = await mkUser('fs_ed');        // a second stream: their first was days ago
    const anaStream = await mkStream(ana, { endedAgoMin: 10, seconds: 360 });
    const boStream = await mkStream(bo, { endedAgoMin: 30, seconds: 1200 });
    await mkStream(cy, { endedAgoMin: 15, seconds: 12 });
    await mkStream(di, { endedAgoMin: 2, seconds: 600 });
    await mkStream(ed, { endedAgoMin: 5000, seconds: 900 });
    await mkStream(ed, { endedAgoMin: 20, seconds: 900 });

    // Ana's stream: two signed-in viewers watched, and her own row (watching herself) is not one of them.
    const v1 = await mkUser('fs_v1');
    const v2 = await mkUser('fs_v2');
    for (const u of [v1, v2, ana]) await db.run('INSERT INTO watch_time (user_id, stream_id, minutes_watched) VALUES (?, ?, 3)', [u, anaStream]);
    await db.run('UPDATE streams SET peak_viewers = 40 WHERE id = ?', [boStream]);

    const sent = [];
    const vodFor = async (s) => (s.id === anaStream ? { id: 77, url: 'https://openvibe.video/v/77', thumbnail: 'https://openvibe.media/t/77.jpg' } : null);
    const clipsAsked = [];
    const clipFor = async (s, vodId) => { clipsAsked.push([s.id, vodId]); return s.id === anaStream ? 'https://openvibe.video/c/9' : null; };
    const chattersFor = async (s) => (s.id === anaStream ? ['fs_v1', 'fs_v2'] : []);
    const out = await followup.run({ now: () => NOW, push: (n) => sent.push(n), vodFor, clipFor, chattersFor });
    assert.strictEqual(out.sent, 2, JSON.stringify(sent));
    const byUser = Object.fromEntries(sent.map((n) => [n.user_id, n]));
    assert.deepStrictEqual(Object.keys(byUser).map(Number).sort(), [ana, bo].map(Number).sort());
    assert.strictEqual(byUser[ana].url, 'https://openvibe.video/v/77');
    assert.match(byUser[ana].message, /^6 minutes live, watched by 2 signed-in viewers\. @fs_v1 and @fs_v2 chatted with you\. The recording is on OpenVibe\.Video/);
    assert.match(byUser[ana].message, /A clip of it is up too: openvibe\.video\/c\/9\./);
    assert.deepStrictEqual(byUser[ana].rich_content, { thumbnail: 'https://openvibe.media/t/77.jpg', context: { stream_id: anaStream, vod_url: 'https://openvibe.video/v/77', clip_url: 'https://openvibe.video/c/9' } });
    assert.deepStrictEqual(clipsAsked.find(([id]) => id === anaStream), [anaStream, 77], 'clips are asked by the stream and its recording');
    assert.deepStrictEqual(byUser[bo].rich_content, { thumbnail: null, context: { stream_id: boStream, vod_url: null, clip_url: null } });
    assert.ok(!/chatted|clip of it/.test(byUser[bo].message), 'nobody chatted and no clip: neither is mentioned');
    assert.match(byUser[ana].message, /share openvibe\.live\/@fs_ana before you go live/);
    assert.strictEqual(byUser[bo].url, `https://openvibe.live/recap/${boStream}`, 'no public recording yet: the after-show report');
    assert.strictEqual(byUser[ana].type, 'STREAM_SUMMARY');
    assert.ok(!/viewer/i.test(byUser[bo].message), 'no signed-in viewer watched Bo: nothing said, and peak_viewers (not a person count) is never used');

    // Never twice; the test stream was marked too, so it never comes back either.
    assert.strictEqual((await followup.run({ now: () => NOW, push: (n) => sent.push(n), vodFor, clipFor, chattersFor })).sent, 0);
    assert.ok(await db.getState(followup.stateKey(cy)), 'a test stream is marked, so a later run does not reconsider it');

    // Once settled, the stream that had just ended is notified too.
    // A recording, clip or Chat that fails names nothing and still sends.
    const fail = async () => { throw new Error('down'); };
    const later = await followup.run({ now: () => NOW + 4 * 60000, push: (n) => sent.push(n), vodFor: fail, clipFor: fail, chattersFor: fail });
    assert.strictEqual(later.sent, 1);
    assert.strictEqual(sent[sent.length - 1].user_id, di);

    // Short first stream with no recording: the channel.
    const m = followup.messageFor({ username: 'zed', seconds: 90, vodUrl: null });
    assert.match(m.message, /^2 minutes live\. The recording appears on your channel/);
    assert.match(followup.messageFor({ username: 'zed', seconds: 90, vodUrl: null, watchers: 1 }).message, /^2 minutes live, watched by 1 signed-in viewer\. /);
    assert.deepStrictEqual([['a'], ['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd']].map(followup.names), ['@a', '@a and @b', '@a, @b and @c', '@a, @b, @c and others']);
    // An old stand-in answering the URL alone still links it (no picture).
    const legacy = [];
    const u = await mkUser('fs_fy');
    await mkStream(u, { endedAgoMin: 10, seconds: 120 });
    await followup.run({ now: () => NOW, push: (n) => legacy.push(n), vodFor: async () => 'https://openvibe.video/v/5', clipFor: async () => null, chattersFor: async () => [] });
    assert.strictEqual(legacy[0].url, 'https://openvibe.video/v/5');
    assert.strictEqual(legacy[0].rich_content.thumbnail, null);

    // Who is named (the real chattersOf, Chat stubbed): signed-in accounts that still stand, by their Live handle.
    // An AI viewer's line, a guest's and a relayed one carry no user id, so "@fs_v1" from a bot or from Twitch is not
    // the OpenVibe account fs_v1; the streamer, a banned, a deleted and a test account are left out too.
    const chatReads = require('../server/chat/chat-reads');
    const host = await mkUser('fs_host');
    const ids = {};
    for (const n of ['fs_good', 'fs_old', 'fs_banned', 'fs_gone', 'fs_tester']) ids[n] = await mkUser(n);
    await db.run("UPDATE users SET username = 'fs_new' WHERE id = ?", [ids.fs_old]);
    await db.run('UPDATE users SET is_banned = 1 WHERE id = ?', [ids.fs_banned]);
    await db.run('UPDATE users SET deleted_at = NOW() WHERE id = ?', [ids.fs_gone]);
    await db.run('UPDATE users SET is_test = 1 WHERE id = ?', [ids.fs_tester]);
    const hostStream = await mkStream(host, { endedAgoMin: 10, seconds: 300 });
    const asked = [];
    chatReads.topChatters = async (q) => { asked.push(q); return [
        { user_id: null, username: 'fs_v1', count: 40 },                 // an AI viewer (source_platform 'ai') named like a real account
        { user_id: ids.fs_banned, username: 'fs_banned', count: 30 },
        { user_id: host, username: 'fs_host', count: 25 },               // the streamer
        { user_id: ids.fs_old, username: 'fs_old', count: 20 },          // renamed since: Live's handle wins
        { user_id: null, username: 'twitch_guest', count: 15 },          // relayed or anonymous
        { user_id: ids.fs_gone, username: 'fs_gone', count: 12 },
        { user_id: ids.fs_tester, username: 'fs_tester', count: 11 },
        { user_id: ids.fs_good, username: 'fs_good', count: 10 },
        { user_id: ids.fs_good, username: 'fs_good', count: 1 },
    ]; };
    assert.deepStrictEqual(await followup.chattersOf({ id: hostStream, user_id: host }), ['fs_new', 'fs_good']);
    assert.strictEqual(asked[0].streamId, hostStream, 'chatters are asked for this stream only');
    const named = [];
    await followup.run({ now: () => NOW, push: (n) => named.push(n), vodFor: async () => null, clipFor: async () => null });
    const hostNote = named.find((n) => n.user_id === host);
    assert.ok(hostNote, JSON.stringify(named));
    assert.match(hostNote.message, / @fs_new and @fs_good chatted with you\. /);
    assert.ok(!/fs_v1|twitch_guest|fs_banned|fs_gone|fs_tester|fs_host chatted/.test(hostNote.message), hostNote.message);
    chatReads.topChatters = async () => [];

    // A streamer banned or deleted after the stream is not told: before the run, and while its lookups wait.
    const bannedHost = await mkUser('fs_bh');
    const goneHost = await mkUser('fs_gh');
    const lateHost = await mkUser('fs_lh');
    for (const u of [bannedHost, goneHost, lateHost]) await mkStream(u, { endedAgoMin: 10, seconds: 300 });
    await db.run('UPDATE users SET is_banned = 1 WHERE id = ?', [bannedHost]);
    await db.run('UPDATE users SET deleted_at = NOW() WHERE id = ?', [goneHost]);
    const quiet = [];
    const banWhileWaiting = async (s) => { if (s.user_id === lateHost) await db.run('UPDATE users SET deleted_at = NOW() WHERE id = ?', [lateHost]); return null; };
    await followup.run({ now: () => NOW, push: (n) => quiet.push(n), vodFor: banWhileWaiting, clipFor: async () => null, chattersFor: async () => [] });
    assert.deepStrictEqual(quiet.map((n) => n.user_id), [], JSON.stringify(quiet));
    assert.ok(await db.getState(followup.stateKey(lateHost)), 'the one withdrawn while waiting is marked, never sent later');

    // Two runs at once (a deploy's old and new process): one notification, not two.
    const twin = await mkUser('fs_twin');
    await mkStream(twin, { endedAgoMin: 10, seconds: 300 });
    const both = [];
    const slow = async () => { await new Promise((r) => setTimeout(r, 20)); return null; };
    await Promise.all([1, 2].map(() => followup.run({ now: () => NOW, push: (n) => both.push(n), vodFor: slow, clipFor: async () => null, chattersFor: async () => [] })));
    assert.strictEqual(both.filter((n) => n.user_id === twin).length, 1, JSON.stringify(both));

    // A ban on OpenVibe.Network is kept in subject_projection and never copied onto users.is_banned
    // (server/auth/subject-projection.js); the person can no longer sign in. Such a chatter is not named and such a
    // streamer is not told, before the run and while its lookups wait; an unbanned projection changes nothing.
    let nid = 9100;
    const link = async (userId, banned) => {
        nid += 1;
        const subject = `usr_${String(nid).padStart(26, '0')}`;
        await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)", [userId, String(nid), subject]);
        await db.run("INSERT INTO subject_projection (subject_id, network_user_id, revision, username, role, banned) VALUES (?, ?, 1, 'p', 'user', ?)", [subject, nid, banned ? 1 : 0]);
        return subject;
    };
    const nbHost = await mkUser('fs_nbhost');
    const nbChat = await mkUser('fs_nbchat');
    const fineChat = await mkUser('fs_finechat');
    await link(nbChat, true);
    await link(fineChat, false);
    chatReads.topChatters = async () => [{ user_id: nbChat, username: 'fs_nbchat', count: 9 }, { user_id: fineChat, username: 'fs_finechat', count: 3 }];
    assert.deepStrictEqual(await followup.chattersOf({ id: 1, user_id: nbHost }), ['fs_finechat'], 'a chatter banned on Network is not named');
    chatReads.topChatters = async () => [];
    const nbStreamer = await mkUser('fs_nbs');
    const nbLate = await mkUser('fs_nbl');
    await link(nbStreamer, true);
    const lateSubject = await link(nbLate, false);
    for (const u of [nbStreamer, nbLate]) await mkStream(u, { endedAgoMin: 10, seconds: 300 });
    const nbSent = [];
    const banOnNetwork = async (s) => { if (s.user_id === nbLate) await db.run('UPDATE subject_projection SET banned = 1 WHERE subject_id = ?', [lateSubject]); return null; };
    await followup.run({ now: () => NOW, push: (n) => nbSent.push(n), vodFor: banOnNetwork, clipFor: async () => null, chattersFor: async () => [] });
    assert.deepStrictEqual(nbSent.map((n) => n.user_id), [], JSON.stringify(nbSent));

    console.log('first-stream follow-up: once, settled, recording/report/channel links, chatters, clip, picture, no test streams, only standing signed-in chatters, no deleted or banned streamer (on Live or on Network), once under two runs');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
