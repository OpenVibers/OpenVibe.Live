'use strict';
// The featured Live Now card's chat preview (Task Y):
//   - server/web/serializers.js turns a Chat history row into the small public preview line: only
//     id, name, colour, badges, text and time; deleted, filtered/expired, non-chat and empty rows
//     never leave; markup text stays plain text; relay/role/mod/AI/VIP badges and colours are right;
//   - server/home/featured-chat.js reads OpenVibe.Chat's public stream history (the popout's source),
//     keeps only the current stream's chat, drops hidden relay users (failing closed on relayed lines
//     when Chat's hidden list is unavailable), and fails soft when Chat is away;
//   - GET /api/home/featured/chat answers that serialized preview, and GET /api/home/featured's "Now:"
//     line is the stream's ai_overview_short, else the current public Rundown topic;
//   - 18+ streams are listed (the card carries the label; Shared's ov-labels/ov-gate follows the
//     viewer's setting), not left out of the featured pick.
const assert = require('assert');
const http = require('http');
const express = require('express');

let historyRows = [];
let historyFail = false;
const historyRequests = [];
const historyAuth = [];
const chatStub = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (/^\/api\/chat\/\d+\/history$/.test(u.pathname)) {
        historyRequests.push(u.pathname + u.search);
        historyAuth.push(String(req.headers.authorization || ''));
        if (historyFail) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"down"}'); }
        // Chat's public history filters the people a signed-in viewer blocked on the Network.
        const messages = req.headers.authorization === 'Bearer viewer-token'
            ? historyRows.filter((m) => !m || Number(m.user_id) !== 999)
            : historyRows;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ messages }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
});

(async () => {
    await new Promise((ok) => chatStub.listen(0, '127.0.0.1', ok));
    process.env.NODE_ENV = 'test';
    process.env.OV_CHAT_INTERNAL_URL = `http://127.0.0.1:${chatStub.address().port}`;
    // No other service is asked by this test.
    process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
    process.env.OV_MEDIA_URL = 'http://127.0.0.1:9';
    process.env.OV_MEDIA_INTERNAL_URL = 'http://127.0.0.1:9';

    const { publicChatPreviewMessage } = require('../server/web/serializers');
    const db = require('../server/db/database');
    const chatReads = require('../server/chat/chat-reads');
    const moderation = require('../server/chat/moderation-client');
    const featuredChat = require('../server/home/featured-chat');
    await db.initDb();

    // ── 1. The serializer ───────────────────────────────────────────────
    const baseRow = {
        id: 11, stream_id: 7, user_id: 42, username: 'alice', display_name: 'Alice',
        message: '  hello   chat  ', profile_color: '#8b5cf6', role: 'user',
        timestamp: '2026-12-17 10:00:00', subject_id: 'usr_secret', metadata: null,
    };
    assert.deepStrictEqual(publicChatPreviewMessage(baseRow), {
        id: 11, name: 'Alice', color: '#8b5cf6', badges: [], text: 'hello chat', timestamp: '2026-12-17T10:00:00.000Z',
    });
    assert.deepStrictEqual(Object.keys(publicChatPreviewMessage(baseRow)).sort(), ['badges', 'color', 'id', 'name', 'text', 'timestamp'],
        'only the allow-listed preview fields leave');

    for (const [label, row] of [
        ['deleted', { ...baseRow, is_deleted: 1 }],
        ['deleted_at', { ...baseRow, deleted_at: '2026-12-17 10:00:00' }],
        ['filtered', { ...baseRow, is_filtered: 1 }],
        ['non-chat', { ...baseRow, message_type: 'system' }],
        ['expired auto-delete', { ...baseRow, auto_delete_at: '2020-01-01 00:00:00' }],
        ['bad auto-delete', { ...baseRow, auto_delete_at: 'not a time' }],
        ['empty text', { ...baseRow, message: '   ' }],
        ['bad id', { ...baseRow, id: 0 }],
        ['not a row', null],
    ]) assert.strictEqual(publicChatPreviewMessage(row), null, label);

    assert.strictEqual(publicChatPreviewMessage({ ...baseRow, auto_delete_at: '2999-01-01 00:00:00' }).id, 11, 'a future auto-delete is still live');
    const xss = publicChatPreviewMessage({ ...baseRow, message: '<img src=x onerror=alert(1)>' });
    assert.strictEqual(xss.text, '<img src=x onerror=alert(1)>', 'markup is kept as plain text for the DOM text nodes');

    const mods = new Set([42]);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'admin' }, { streamerId: 9 }).badges, ['admin']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'owner' }).badges, ['admin']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'global_mod' }).badges, ['global_mod']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'streamer' }).badges, ['streamer']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'user' }, { streamerId: 42 }).badges, ['streamer']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'mod' }).badges, ['moderator']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'user' }, { moderatorIds: mods }).badges, ['moderator']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'user' }, { moderatorIds: [42] }).badges, ['moderator']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, role: 'subscriber' }).badges, ['subscriber']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, is_ai: true }).badges, ['ai']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, source_platform: 'ai' }).badges, ['ai']);
    assert.deepStrictEqual(publicChatPreviewMessage({ ...baseRow, metadata: '{"vip_badge":{"label":"VIP"}}' }).badges, ['vip']);

    const relay = publicChatPreviewMessage({ ...baseRow, username: '[Twitch] cool_viewer', display_name: null, profile_color: null, source_platform: 'twitch', role: null });
    assert.deepStrictEqual(relay, { id: 11, name: 'cool_viewer', color: '#9146ff', badges: ['twitch'], text: 'hello chat', timestamp: '2026-12-17T10:00:00.000Z' });
    const prefixed = publicChatPreviewMessage({ ...baseRow, username: '[Kick] k', display_name: null, source_platform: null, role: null });
    assert.deepStrictEqual(prefixed.badges, ['kick']);
    assert.strictEqual(prefixed.color, '#53fc18');
    const badColor = publicChatPreviewMessage({ ...baseRow, profile_color: 'url(javascript:alert(1))' });
    assert.strictEqual(badColor.color, '#9a9a9a', 'an invalid colour falls back, never enters CSS');
    assert.ok(publicChatPreviewMessage({ ...baseRow, display_name: 'x'.repeat(200), message: 'y'.repeat(700) }).name.length <= 80);
    assert.strictEqual(publicChatPreviewMessage({ ...baseRow, message: 'y'.repeat(700) }).text.length, 600);

    // ── 2. Reading Chat's history (featured-chat.js) ────────────────────
    featuredChat._reset();
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    const row = (id, extra = {}) => ({
        id, stream_id: 7, user_id: 100 + id, username: `u${id}`, display_name: `User ${id}`,
        message: `message ${id}`, message_type: 'chat', is_deleted: 0, is_filtered: 0,
        profile_color: '#123456', role: 'user', timestamp: iso(now - (100 - id) * 1000), ...extra,
    });
    const rows = [
        row(1),                                                                         // kept
        row(2, { is_deleted: 1 }),                                                      // deleted
        row(3, { is_filtered: 1 }),                                                     // moderated
        row(4, { message_type: 'system' }),                                             // not chat
        row(5, { stream_id: 8 }),                                                       // another stream/session
        row(6, { auto_delete_at: iso(now - 1000) }),                                    // expired
        row(7, { source_platform: 'twitch', username: '[Twitch] Ghost', display_name: null }), // hidden relay
        row(8, { source_platform: 'twitch', username: '[Twitch] Keep', display_name: null }),  // relay kept
        row(9, { stream_id: null }),                                                    // offline channel line
        row(10, { message: '' }),                                                       // nothing to show
        row(11, { message: '<img src=x onerror=alert(1)>' }),                           // kept as text
        row(12, { user_id: 77 }),                                                       // channel moderator
        row(13, { user_id: 55 }),                                                       // the broadcaster
        row(14, { source_platform: 'ai', message: 'AI viewer line' }),
    ];
    const seenRelay = [];
    const options = {
        limit: 6,
        fetchImpl: async (url) => {
            assert.ok(url.endsWith('/api/chat/7/history?limit=60'), `history read asks for the last 60 rows (${url})`);
            return { ok: true, status: 200, json: async () => ({ messages: rows }) };
        },
        loadRelayUsers: async () => { seenRelay.push(true); return [{ platform: 'twitch', external_username: 'Ghost' }]; },
        moderationFor: async () => ({ moderator_ids: [77] }),
    };
    const preview = await featuredChat.recent({ id: 7, user_id: 55, channel_id: 3 }, options);
    assert.strictEqual(preview.available, true);
    assert.deepStrictEqual(preview.messages.map((m) => m.id), [1, 8, 11, 12, 13, 14], 'hidden/deleted/moderated/other-stream lines are gone; the last 6 kept in order');
    assert.deepStrictEqual(preview.messages.find((m) => m.id === 8).badges, ['twitch']);
    assert.strictEqual(preview.messages.find((m) => m.id === 8).name, 'Keep');
    assert.deepStrictEqual(preview.messages.find((m) => m.id === 12).badges, ['moderator']);
    assert.deepStrictEqual(preview.messages.find((m) => m.id === 13).badges, ['streamer']);
    assert.deepStrictEqual(preview.messages.find((m) => m.id === 14).badges, ['ai']);
    assert.strictEqual(preview.messages.find((m) => m.id === 11).text, '<img src=x onerror=alert(1)>');
    assert.strictEqual(seenRelay.length, 1);

    featuredChat._reset();
    const failed = await featuredChat.recent({ id: 7, user_id: 55, channel_id: 3 }, {
        ...options, fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    assert.deepStrictEqual(failed, { available: false, messages: [] });

    featuredChat._reset();
    const noHidden = await featuredChat.recent({ id: 7, user_id: 55, channel_id: 3 }, {
        ...options, loadRelayUsers: async () => { throw new Error('Chat internal read down'); },
    });
    assert.strictEqual(noHidden.available, true);
    assert.ok(!noHidden.messages.some((m) => m.id === 8), 'when the hidden list is unavailable, relayed lines fail closed');
    assert.ok(noHidden.messages.some((m) => m.id === 1) && noHidden.messages.some((m) => m.id === 11), 'native lines still show');

    // ── 3. The routes with a real database ──────────────────────────────
    let hiddenList = [];
    let moderatorList = [];
    chatReads.relayUsers = async () => hiddenList;
    moderation.getChannelModeration = async () => ({ settings: {}, moderator_ids: moderatorList });

    const mkUser = async (username, display_name) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name, stream_key: username.padEnd(32, '0') });
        return (await db.get('SELECT id FROM users WHERE username = ?', [username])).id;
    };
    const streamerId = await mkUser('featchatstreamer', 'Feat Streamer');
    const moderUserId = await mkUser('featchatmod', 'Feat Mod');
    await db.ensureChannel(streamerId);
    const channel = await db.getChannelByUserId(streamerId);
    const created = await db.createStream({ user_id: streamerId, channel_id: channel.id, title: 'Building things live', protocol: 'rtmp' });
    const sid = Number(created.lastInsertRowid);
    await db.run('UPDATE streams SET ai_overview_short = ? WHERE id = ?', ['Building a small robot with chat', sid]);

    // Route-level auth: a real Network session arrives as Authorization or the ov_token cookie; a
    // Live API token resolves to an account but carries no Network session token for Chat.
    const auth = require('../server/auth/auth');
    auth.optionalAuth = (req, _res, next) => {
        const h = String(req.headers.authorization || '');
        const cookie = String(req.headers.cookie || '');
        if (h === 'Bearer viewer-token' || /(?:^|;\s*)ov_token=viewer-token(?:;|$)/.test(cookie)) {
            req.user = { id: 9999, username: 'viewer' }; req.authSource = 'network';
        } else if (/^Bearer hbt_/.test(h)) {
            req.user = { id: 9998, username: 'bot' }; req.authSource = 'api_token';
        }
        next();
    };
    const app = express();
    app.use('/api/home', require('../server/home/routes'));
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (path, headers = null) => {
        const res = await fetch(base + path, headers ? { headers } : undefined);
        return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') || '' };
    };

    try {
        // Featured card pick and its "Now:" line: overview first.
        const f1 = await get('/api/home/featured');
        assert.strictEqual(f1.status, 200);
        assert.strictEqual(f1.body.stream.id, sid);
        assert.deepStrictEqual(f1.body.now, { kind: 'overview', text: 'Building a small robot with chat' });
        assert.strictEqual(f1.body.topic, null);

        // No overview: the current live Rundown topic is the Now line.
        await db.run('UPDATE streams SET ai_overview_short = NULL WHERE id = ?', [sid]);
        const topicId = (await db.run("INSERT INTO rundown_topics (slug, title, kind, first_seen_at, last_seen_at) VALUES ('robot-arms', 'Robot arms', 'tech', ov_now(), ov_now()) RETURNING id", [])).lastInsertRowid;
        await db.run("INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, said_at) VALUES (?, ?, ?, 0, 60, 'Take', 'What they said', ov_now())", [sid, streamerId, topicId]);
        const f2 = await get('/api/home/featured');
        assert.deepStrictEqual(f2.body.topic, { slug: 'robot-arms', title: 'Robot arms' });
        assert.deepStrictEqual(f2.body.now, { kind: 'topic', text: 'Robot arms' });

        // A hidden take or a later take on a non-public episode never becomes the public Now line.
        await db.run("INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, status, said_at) VALUES (?, ?, ?, 120, 180, 'Hidden', 'Hidden', 'hidden', ov_now())", [sid, streamerId, topicId]);
        assert.deepStrictEqual((await get('/api/home/featured')).body.now, { kind: 'topic', text: 'Robot arms' });
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(sid)]);
        assert.strictEqual((await get('/api/home/featured')).body.now, null, 'a private Rundown episode is not public');
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(sid)]);
        await db.run("UPDATE rundown_topics SET status = 'hidden' WHERE id = ?", [topicId]);
        assert.strictEqual((await get('/api/home/featured')).body.now, null, 'a hidden topic is not public');

        // 18+ streams stay in the featured pick; the card carries the label and Shared's gate.
        await db.run("UPDATE rundown_topics SET status = 'live' WHERE id = ?", [topicId]);
        await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ?', [sid]);
        const f3 = await get('/api/home/featured');
        assert.strictEqual(f3.body.stream.id, sid, 'an 18+ stream is still featured');
        assert.strictEqual(Number(f3.body.stream.is_nsfw), 1);
        const featuredJs = require('fs').readFileSync(require('path').join(__dirname, '..', 'public/js/home-featured.js'), 'utf8');
        assert.ok(featuredJs.includes('ovLabelsAttr(s)') && featuredJs.includes('ovLabelChips(s)'), 'the card carries the content labels');
        assert.ok(!/fa-(solid|brands|regular)/.test(featuredJs), 'the card uses data-ov-icon glyphs, not Font Awesome');
        assert.match(featuredJs, /const CHAT_POLL_MS = 5000;/, 'the chat preview polls every 5 s');
        assert.match(featuredJs, /new IntersectionObserver/, 'it polls only while the card is on screen');
        assert.match(featuredJs, /visibilitychange/, 'and only while the tab is visible');
        assert.match(featuredJs, /function chatActive\(\)[\s\S]*?document\.hidden/, 'inactive when the tab is hidden');
        await db.run('UPDATE streams SET is_nsfw = 0 WHERE id = ?', [sid]);

        // GET /api/home/featured/chat: the endpoint's filtered, serialized preview.
        historyRows = rows.map((r) => ({ ...r, ...(r.stream_id === 7 ? { stream_id: sid } : {}), ...(r.id === 12 ? { user_id: moderUserId } : {}), ...(r.id === 13 ? { user_id: streamerId } : {}) }));
        hiddenList = [{ platform: 'twitch', external_username: 'Ghost' }];
        moderatorList = [moderUserId];
        featuredChat._reset();
        const c1 = await get(`/api/home/featured/chat?stream_id=${sid}&limit=6`);
        assert.strictEqual(c1.status, 200);
        assert.strictEqual(c1.body.live, true);
        assert.strictEqual(c1.body.available, true);
        assert.deepStrictEqual(c1.body.messages.map((m) => m.id), [1, 8, 11, 12, 13, 14]);
        assert.ok(historyRequests.at(-1) === `/api/chat/${sid}/history?limit=60`, 'the endpoint reads Chat public history for the stream');
        assert.deepStrictEqual(c1.body.messages.find((m) => m.id === 12).badges, ['moderator'], 'channel moderators get their badge');
        assert.deepStrictEqual(c1.body.messages.find((m) => m.id === 13).badges, ['streamer'], 'the broadcaster gets the streamer badge');
        for (const m of c1.body.messages) assert.deepStrictEqual(Object.keys(m).sort(), ['badges', 'color', 'id', 'name', 'text', 'timestamp']);

        const c2 = await get(`/api/home/featured/chat?stream_id=${sid}&limit=1`);
        assert.deepStrictEqual(c2.body.messages.map((m) => m.id), [14], 'limit returns the newest line');

        // The hidden-relay list is re-read on every request: a hide/unhide takes effect on the next
        // poll, never 30 s later. No cache reset between these calls.
        hiddenList = [{ platform: 'twitch', external_username: 'Ghost' }];
        const rh1 = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`);
        assert.ok(!rh1.body.messages.some((m) => m.id === 7), 'hidden relay user is not shown');
        hiddenList = [];
        const rh2 = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`);
        assert.ok(rh2.body.messages.some((m) => m.id === 7), 'a hidden-relay change is visible on the next request (no stale cache)');
        hiddenList = [{ platform: 'twitch', external_username: 'Ghost' }];
        const rh3 = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`);
        assert.ok(!rh3.body.messages.some((m) => m.id === 7), 'hiding them again applies immediately too');

        // 18+ streams return no chat lines at all (and never ask Chat for them), by Mature/is_nsfw or the 18+ label.
        const reqBefore18 = historyRequests.length;
        await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ?', [sid]);
        const c18 = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`);
        assert.strictEqual(c18.status, 200);
        assert.deepStrictEqual(c18.body, { stream_id: sid, live: true, available: false, withheld: true, messages: [] });
        assert.strictEqual(historyRequests.length, reqBefore18, 'an 18+ stream never asks Chat for chat');
        await db.run('UPDATE streams SET is_nsfw = 0, content_labels = ? WHERE id = ?', [JSON.stringify({ labels: ['18+'], suggested: [] }), sid]);
        const c18b = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`);
        assert.deepStrictEqual(c18b.body, { stream_id: sid, live: true, available: false, withheld: true, messages: [] }, 'the 18+ content label hides chat too');
        assert.strictEqual(historyRequests.length, reqBefore18);
        await db.run('UPDATE streams SET is_nsfw = 0, content_labels = ? WHERE id = ?', [JSON.stringify({ labels: [], suggested: [] }), sid]);
        // The channel's admin force_nsfw is authoritative: a channel forced 18+ after go-live (stream row
        // still is_nsfw = 0) makes zero Chat calls too.
        await db.run('UPDATE channels SET force_nsfw = 1 WHERE id = ?', [channel.id]);
        const c18c = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`);
        assert.deepStrictEqual(c18c.body, { stream_id: sid, live: true, available: false, withheld: true, messages: [] }, 'a channel forced 18+ after go-live hides chat');
        assert.strictEqual(historyRequests.length, reqBefore18, 'the forced 18+ channel makes zero Chat calls');
        await db.run('UPDATE channels SET force_nsfw = 0 WHERE id = ?', [channel.id]);

        // Signed-in viewer: their Network token is passed to Chat, so Chat's block filter applies; an
        // anonymous caller and a Live API-token caller see the anonymous room; never public-cached.
        historyRows = [
            { ...row(20, { message: 'blocked by this viewer', user_id: 999 }), stream_id: sid },
            { ...row(21, { message: 'visible to this viewer', user_id: 100 }), stream_id: sid },
        ];
        hiddenList = []; moderatorList = [];
        const authStart = historyAuth.length;
        const anon = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`);
        assert.deepStrictEqual(anon.body.messages.map((m) => m.id), [20, 21]);
        assert.strictEqual(historyAuth[authStart], '', 'anonymous call asks Chat without viewer auth');
        assert.match(anon.cache, /private|no-store/, 'the per-viewer response is not public-cached');
        const signed = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`, { Authorization: 'Bearer viewer-token' });
        assert.deepStrictEqual(signed.body.messages.map((m) => m.id), [21], 'signed-in viewer gets Chat block-filtered history');
        assert.strictEqual(historyAuth[historyAuth.length - 1], 'Bearer viewer-token', 'the viewer token is passed through to Chat');
        assert.match(signed.cache, /private|no-store/);
        const cookieSigned = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`, { Cookie: 'ov_token=viewer-token' });
        assert.deepStrictEqual(cookieSigned.body.messages.map((m) => m.id), [21], 'the ov_token cookie session is passed through too');
        assert.strictEqual(historyAuth[historyAuth.length - 1], 'Bearer viewer-token');
        const apiTok = await get(`/api/home/featured/chat?stream_id=${sid}&limit=12`, { Authorization: 'Bearer hbt_not_a_network_session' });
        assert.deepStrictEqual(apiTok.body.messages.map((m) => m.id), [20, 21], 'an API token has no Network session: anonymous room');
        assert.strictEqual(historyAuth[historyAuth.length - 1], '', 'no hbt_ token is forwarded to Chat');
        assert.match(apiTok.cache, /private|no-store/);

        assert.strictEqual((await get('/api/home/featured/chat')).status, 400, 'stream_id is required');
        assert.strictEqual((await get('/api/home/featured/chat?stream_id=nope')).status, 400);

        // Chat away: fail soft, no lines.
        historyFail = true;
        featuredChat._reset();
        const c3 = await get(`/api/home/featured/chat?stream_id=${sid}`);
        assert.strictEqual(c3.status, 200);
        assert.deepStrictEqual(c3.body, { stream_id: sid, live: true, available: false, messages: [] });
        historyFail = false;

        // Restore the mixed route rows for the ending and hidden-list failure cases.
        historyRows = rows.map((r) => ({ ...r, ...(r.stream_id === 7 ? { stream_id: sid } : {}), ...(r.id === 12 ? { user_id: moderUserId } : {}), ...(r.id === 13 ? { user_id: streamerId } : {}) }));
        hiddenList = [{ platform: 'twitch', external_username: 'Ghost' }];
        moderatorList = [moderUserId];

        // Ended stream: no chat preview.
        await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [sid]);
        const c4 = await get(`/api/home/featured/chat?stream_id=${sid}`);
        assert.deepStrictEqual(c4.body, { stream_id: sid, live: false, messages: [] });
        await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [sid]);

        // Hidden relay list unavailable: relayed lines fail closed, native ones still show.
        const realRelay = chatReads.relayUsers;
        chatReads.relayUsers = async () => { throw new Error('offline'); };
        featuredChat._reset();
        const c5 = await get(`/api/home/featured/chat?stream_id=${sid}`);
        assert.strictEqual(c5.body.available, true);
        assert.ok(!c5.body.messages.some((m) => m.id === 8), 'relayed lines hide when the hidden list cannot be read');
        assert.ok(c5.body.messages.some((m) => m.id === 1), 'native lines remain');
        chatReads.relayUsers = realRelay;
    } finally {
        server.close();
        chatStub.close();
    }
    console.log('home featured chat: serialized preview, Chat history filters, hidden relay fresh/fail-closed, viewer blocks passed through, 18+ blanked, Now line and 18+ labels');
    process.exit(0);
})().catch((err) => { console.error(err); try { chatStub.close(); } catch { /* */ } process.exit(1); });
