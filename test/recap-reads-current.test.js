'use strict';
/**
 * The after-show report says what Chat and Media answer, not what a failed read stood in for:
 *   - when Chat's stats or top chatters cannot be read, no report is stored and the stream stays pending, so the job
 *     asks again on a later tick; the same for a resumed broadcast's window; once Chat answers, the report has its numbers;
 *   - a clip Media lists only for a link is not in the report, and a clip deleted or made private after the report was
 *     written is not served with it; when Media does not answer, the report is served with no clips;
 *   - an ordinary reader and the report asking the same count at once share one request to Chat, and when Chat refuses
 *     it the ordinary reader keeps the last count while the report gets none, in either order.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/recap-reads-current.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const ts = (minsAgo) => new Date(Date.now() - minsAgo * 60000).toISOString().replace('T', ' ').slice(0, 19);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const chatClient = require('../server/chat/chat-client');
    const chatReads = require('../server/chat/chat-reads');
    const media = require('../server/media-client');
    const visibility = require('../server/rundown/visibility');
    const recap = require('../server/recap/recap');

    await db.createUser({ username: 'nightowl', email: 'nightowl@example.test', password_hash: 'x', display_name: 'Nightowl', stream_key: 'nightowl'.padEnd(32, '0') });
    const host = Number((await db.get('SELECT id FROM users WHERE username = ?', ['nightowl'])).id);
    // The busiest chatter has an account on Live: a report names only people whose account still stands.
    await db.createUser({ username: 'busyfan', email: 'busyfan@example.test', password_hash: 'x', display_name: 'Busy Fan', stream_key: 'busyfan'.padEnd(32, '0') });
    const fan = Number((await db.get('SELECT id FROM users WHERE username = ?', ['busyfan'])).id);
    const addStream = async (title, startedMins, endedMins, extra = {}) => Number((await db.run(
        `INSERT INTO streams (user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, end_reason, deliberate_end, broadcast_id)
         VALUES (?, ?, 'irl', 'webrtc', 0, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [host, title, ts(startedMins), ts(endedMins), (startedMins - endedMins) * 60, extra.endReason || 'streamer', extra.deliberate == null ? 1 : extra.deliberate, extra.broadcastId || null])).lastInsertRowid);
    const sid = await addStream('Busy chat night', 240, 180);
    const stored = async (id) => await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [id]);
    const pendingIds = async () => (await recap.pending()).map((r) => Number(r.id));

    // OpenVibe.Chat is there; what its stats read answers is up to each step below.
    chatClient.available = () => true;
    let chatDown = new Set(['stream', 'channel-top', 'site']);
    // Each step starts with nothing kept from the one before (an answer Chat gave a moment ago is a good answer).
    const chatNow = (down) => { chatDown = new Set(down); chatReads._reset(); };
    const askedChat = [];
    chatClient.readStats = async (body) => {
        askedChat.push(body.kind);
        if (chatDown.has(body.kind)) return null;
        if (body.kind === 'stream') return { messages: Number(body.stream_id) === sid ? 420 : 30, chatters: 37, sounds: 2 };
        if (body.kind === 'channel-top') return { top_chatters: [{ user_id: fan, username: 'busyfan', display_name: 'Busy Fan', count: 50 }] };
        if (body.kind === 'site') return { messages: 900, chatters: 60 };
        return null;
    };

    // Media: the recording is public; four clips, one of them shared by link only.
    let clipsNow = null;
    media.listVods = async () => ({ vods: [{ id: sid + 9000, user_id: host, stream_id: sid, visibility: 'public', status: 'ready', duration_seconds: 3600 }] });
    const atBuild = [
        { id: 501, stream_id: sid, title: 'Public clip', visibility: 'public', view_count: 9 },
        { id: 502, stream_id: sid, title: 'Link clip', visibility: 'public', audience: 'link', view_count: 50 },
        { id: 503, stream_id: sid, title: 'Older public clip', is_public: 1, view_count: 3 },
        { id: 504, stream_id: sid, title: 'Made private later', visibility: 'public', view_count: 5 },
    ];
    media.listClips = async () => {
        if (clipsNow === 'down') throw new Error('Media is not answering');
        return { clips: clipsNow || atBuild };
    };

    // ── Chat's numbers cannot be read: no report, and the job tries again ──────
    assert.deepStrictEqual(await pendingIds(), [sid]);
    assert.strictEqual(await recap.buildRecap(sid), null, 'no report is written while Chat cannot answer');
    assert.ok(askedChat.includes('stream'), 'Chat was asked');
    assert.strictEqual(await stored(sid), undefined, 'nothing is stored with zero messages');
    assert.deepStrictEqual(await pendingIds(), [sid], 'the stream is still pending for the next tick');
    chatNow(['channel-top']);
    assert.strictEqual(await recap.buildRecap(sid), null, 'the totals alone are not enough: the top chatters are part of the report');
    assert.strictEqual(await stored(sid), undefined);
    await recap.tick();
    assert.strictEqual(await stored(sid), undefined, 'the job stores nothing either');

    // Chat answers: the report has its numbers.
    chatNow([]);
    const r = await recap.buildRecap(sid);
    assert.ok(r, 'once Chat answers, the report is written');
    assert.strictEqual(r.chat.messages, 420);
    assert.strictEqual(r.chat.chatters, 37);
    assert.deepStrictEqual(r.chat.top.map((t) => t.username), ['busyfan']);
    assert.ok(await stored(sid));
    assert.deepStrictEqual(await pendingIds(), []);

    // A rewrite while Chat is down keeps the report there is.
    chatNow(['stream', 'channel-top', 'site']);
    assert.strictEqual(await recap.buildRecap(sid), null);
    assert.strictEqual(JSON.parse((await stored(sid)).json).chat.messages, 420, 'the stored report keeps its numbers');

    // ── A resumed broadcast: the channel window is read the same way ───────────
    const first = await addStream('Resumed part one', 170, 140, { endReason: 'network', deliberate: 0 });
    const second = await addStream('Resumed part two', 120, 60, { broadcastId: first });
    assert.ok((await pendingIds()).includes(second));
    chatNow(['site']);
    assert.strictEqual(await recap.buildRecap(second), null, 'a window Chat did not answer is no report of the broadcast');
    assert.strictEqual(await stored(second), undefined);
    assert.ok((await pendingIds()).includes(second), 'the broadcast is still pending');
    chatNow(['channel-top']);
    assert.strictEqual(await recap.buildRecap(second), null, 'nor are top chatters Chat did not answer');
    chatNow([]);
    const resumed = await recap.buildRecap(second);
    assert.ok(resumed);
    assert.strictEqual(resumed.chat.messages, 900);
    assert.strictEqual(resumed.chat.sounds, 4);
    assert.deepStrictEqual(resumed.chat.top.map((t) => t.username), ['busyfan']);

    // ── Clips: only what Media lists for everyone ──────────────────────────────
    assert.deepStrictEqual(r.clips.map((c) => c.id).sort(), [501, 503, 504], 'a link-only clip is not in the report');

    await visibility.noteVodVisibility(sid, 'public');
    const app = express();
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const get = async () => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/recap/${sid}`);
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    try {
        let shown = await get();
        assert.strictEqual(shown.status, 200, JSON.stringify(shown.json));
        assert.deepStrictEqual(shown.json.recap.clips.map((c) => c.id).sort(), [501, 503, 504]);

        // After the report was written, 504 was made private and 503 deleted.
        clipsNow = [atBuild[0], atBuild[1], { ...atBuild[3], visibility: 'private' }];
        shown = await get();
        assert.strictEqual(shown.status, 200);
        assert.deepStrictEqual(shown.json.recap.clips.map((c) => c.id), [501], 'a clip deleted or made private since is not shown');
        assert.ok(!JSON.stringify(shown.json).includes('Made private later'), 'not even its title');

        // Made link-only since: not shown either.
        clipsNow = [{ ...atBuild[0], audience: 'link' }];
        shown = await get();
        assert.deepStrictEqual(shown.json.recap.clips, [], 'a clip shared by link only since is not shown');

        // Media does not answer: the report is served, with no clips.
        clipsNow = 'down';
        shown = await get();
        assert.strictEqual(shown.status, 200);
        assert.deepStrictEqual(shown.json.recap.clips, [], 'no clip Media cannot vouch for');
        assert.strictEqual(shown.json.recap.chat.messages, 420, 'the rest of the report is there');

        // The stored report is left as it was: a clip made public again shows again.
        clipsNow = null;
        assert.deepStrictEqual((await get()).json.recap.clips.map((c) => c.id).sort(), [501, 503, 504]);
    } finally {
        server.close();
    }

    // ── mixed-strict-and-ordinary-stats: one shared refresh, each caller's own rule ──────
    // A stream page (ordinary) and the report (strict) ask the same thing while Chat is slow and then refuses: the
    // page keeps the last count Chat gave, the report gets no number at all, whichever of the two asked first.
    const realNow = Date.now;
    const base = realNow();
    let clock = base;
    Date.now = () => clock;
    let held = null;      // the refresh Chat has not answered yet
    let answer = 42;      // what Chat answers once it does; null is a refusal
    chatClient.readStats = (body) => new Promise((resolve) => {
        const reply = () => resolve(answer == null ? null
            : body.kind === 'channel-top' ? { top_chatters: [{ user_id: 7, username: 'n' + answer, count: answer }] }
                : { messages: answer, chatters: answer, sounds: 0 });
        if (held) held.push(reply); else reply();
    });
    const reads = [
        ['stream stats', (strict) => chatReads.streamStats(sid, strict ? { strict } : undefined), (v) => v.messages],
        ['window stats', (strict) => chatReads.windowStats({ since: base - 3600e3, until: base - 60e3, channelUserId: host, strict }), (v) => v.messages],
        ['top chatters', (strict) => chatReads.topChatters({ streamId: sid, limit: 5, strict }), (v) => v[0].count],
    ];
    const outcome = (p) => p.then((v) => ({ ok: v }), (err) => ({ err }));
    for (const [what, read, count] of reads) {
        for (const order of ['ordinary first', 'strict first']) {
            chatReads._reset();
            clock = base;
            answer = 42;
            assert.strictEqual(count(await read(false)), 42, `${what}: Chat answered 42`);
            clock += 16_000;                       // past the 15 s it counts as current
            held = [];
            answer = null;                         // the refresh will be refused
            const [a, b] = order === 'ordinary first' ? [read(false), read(true)] : [read(true), read(false)];
            const [ordinary, strict] = (order === 'ordinary first' ? [a, b] : [b, a]).map(outcome);
            assert.strictEqual(held.length, 1, `${what}, ${order}: the two callers share one request to Chat`);
            const release = held; held = null;
            release.forEach((r) => r());
            const o = await ordinary;
            const s = await strict;
            assert.ok(!o.err, `${what}, ${order}: the ordinary caller is not handed the strict caller's error (${o.err && o.err.message})`);
            assert.strictEqual(count(o.ok), 42, `${what}, ${order}: the ordinary caller keeps Chat's last count`);
            assert.ok(s.err && s.err.unavailable, `${what}, ${order}: the strict caller gets no stale count (got ${JSON.stringify(s.ok)})`);
        }
        // Strict alone: Chat refuses, an error; Chat then answers a true zero, and a zero it is.
        chatReads._reset();
        answer = null;
        await assert.rejects(read(true), (err) => err.unavailable, `${what}: strict alone, Chat refusing is an error`);
        clock += 3_000;                            // past the failure's backoff
        answer = 0;
        assert.strictEqual(count(await read(true)), 0, `${what}: a zero Chat answered is a zero`);
        assert.strictEqual(count(await read(false)), 0, `${what}: and the ordinary reader sees it too`);
    }
    Date.now = realNow;

    quiet('recap reads current: a report waits for Chat\'s numbers, and shows only the clips Media lists for everyone');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
