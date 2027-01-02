'use strict';
// The channel answer and the restream status answer carry only what a page of this release or the one before it reads
// (test/fixtures/n-1, recorded from the release that stopped reading them): no `rs_restream`, no `robotstreamer`.
// The chat preview and the restream problem catalog know Twitch, Kick and YouTube and the rest; a platform they no
// longer list reads as a plain line or as "the destination".
//   node --import ./test/helpers/pg-preload.mjs test/channel-restream-answers.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
        VALUES (9771, 'answersplain', 'Answers Plain', ?)`).run('p'.repeat(32));
    await db.ensureChannel(9771);
    const ch = await db.getChannelByUserId(9771);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at)
        OVERRIDING SYSTEM VALUE VALUES (97710, 9771, ?, 'Answers live', 'irl', 'rtmp', 1, 2, ov_now())`).run(ch.id);

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => (u ? next() : res.status(401).json({ error: 'Authentication required' }))).catch(next); };
    auth.optionalAuth = (req, res, next) => { signIn(req).then(() => next()).catch(next); };

    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const get = async (p, user) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: user ? { 'x-test-user': String(user) } : {} });
        return { status: res.status, json: await res.json() };
    };
    const GONE = /"(rs_restream|robotstreamer)"\s*:/;
    try {
        // The channel answer, to an anon and to its owner: the rest is there, the two fields are not.
        for (const user of [null, 9771]) {
            const chan = await get('/api/streams/channel/answersplain', user);
            assert.strictEqual(chan.status, 200, JSON.stringify(chan.json).slice(0, 300));
            assert.ok(Object.hasOwn(chan.json, 'restream_links') && Array.isArray(chan.json.streams), 'restream links and streams stay');
            assert.strictEqual(chan.json.stream && chan.json.stream.id, 97710, 'the live stream is in it');
            assert.ok(!Object.hasOwn(chan.json, 'rs_restream'), `no rs_restream (${user ? 'owner' : 'anon'})`);
            assert.doesNotMatch(JSON.stringify(chan.json), GONE);
        }

        // The restream status answer: statuses, slots and the server's clock stay.
        const status = await get('/api/restream/status', 9771);
        assert.strictEqual(status.status, 200);
        assert.deepStrictEqual(Object.keys(status.json.statuses), ['97710']);
        assert.deepStrictEqual(status.json.slots, { 97710: null });
        assert.strictEqual(typeof status.json.serverTime, 'number');
        assert.ok(!Object.hasOwn(status.json, 'robotstreamer'), 'no robotstreamer in the status answer');
        assert.doesNotMatch(JSON.stringify(status.json), GONE);
        assert.strictEqual((await get('/api/restream/status')).status, 401, 'an anon still gets no status');
    } finally {
        server.close();
    }

    // The home chat preview marks the platforms it relays; a line with an unlisted platform is a plain line.
    const { publicChatPreviewMessage } = require('../server/web/serializers');
    const line = (id, username, platform) => publicChatPreviewMessage({ id, username, message: 'hi', message_type: 'chat', source_platform: platform });
    assert.deepStrictEqual([line(1, '[Twitch] tw', 'twitch').badges, line(1, '[Twitch] tw', 'twitch').name], [['twitch'], 'tw']);
    assert.deepStrictEqual(line(2, 'kick:kk', '').badges, ['kick']);
    assert.deepStrictEqual(line(3, 'yt', 'youtube').badges, ['youtube']);
    for (const p of ['rs', 'robotstreamer']) {
        const plain = line(4, '[RS] someone', p);
        assert.deepStrictEqual(plain.badges, [], `${p}: no relay badge`);
        assert.notStrictEqual(plain.color, '#7dd3fc', `${p}: no relay colour`);
    }

    // The restream problem catalog: the platforms that stay, and "the destination" for any other.
    const issues = require('../server/streaming/restream-issues');
    assert.deepStrictEqual(Object.keys(issues.PLATFORMS), ['youtube', 'twitch', 'kick', 'facebook', 'x', 'custom']);
    const other = issues.issue('key_rejected', 'robotstreamer');
    assert.strictEqual(other.platform, 'custom');
    assert.match(other.title, /^The destination didn't accept the stream key$/);
    assert.strictEqual(issues.issue('key_rejected', 'twitch').action.href, 'https://dashboard.twitch.tv/settings/stream');

    console.log('channel-restream-answers: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
