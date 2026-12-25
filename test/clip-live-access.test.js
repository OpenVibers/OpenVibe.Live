/**
 * A live clip is made only by someone who may see the stream (audit 12-24).
 *
 * POST /api/vods/clips with live=1 cuts a clip from the stream's active recording. It now asks what the stream-time and
 * VOD clips ask: may this caller see that recording? And an agent stream its owner keeps private or unlisted is clipped
 * by its owner only, on every way a clip is made here (the live edge, the studio's stream time, an uploaded blob, a
 * recording's window).
 *
 *   - The real router, on the test database, with Media stubbed in-process.
 *   - A stranger's clip of a private or unlisted agent stream: 404, and Media is never asked to make a clip.
 *   - A stranger's live clip of a stream whose active recording is private: 404, no clip.
 *   - The owner of a private agent stream, and any viewer of a public one (agent or not), still clip it live.
 *   - A failed read of the agent stream refuses, never makes a clip.
 *
 *   node test/clip-live-access.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  \u2713', name); } catch (e) { failures++; quiet('  \u2717', name, '\n     ', e.stack || e.message); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    const addUser = (id, username) => raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'user', '2025-01-01 00:00:00') ON CONFLICT DO NOTHING`).run(id, username, username, `${username}@x`);
    const OWNER = 4101, HOST = 4102;
    await addUser(OWNER, 'agentowner');
    await addUser(HOST, 'plainhost');
    for (let i = 4120; i < 4160; i++) await addUser(i, `stranger${i}`);   // one caller per clip: the clip cooldown is per person
    await db.ensureChannel(OWNER);
    await db.ensureChannel(HOST);

    // A live stream, optionally in an agent slot of the given visibility.
    let slugN = 0;
    async function liveStream(userId, agentVisibility) {
        const chan = await db.getChannelByUserId(userId);
        const id = Number((await db.createStream({ user_id: userId, channel_id: chan.id, title: 'Show', protocol: 'webrtc' })).lastInsertRowid);
        await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [id]);
        if (agentVisibility) {
            const slot = await db.run(
                `INSERT INTO managed_streams (user_id, channel_id, slug, title, description, category, protocol, streaming_method, stream_key, is_nsfw, content_labels, kind, public_id)
                 VALUES (?, ?, NULL, 'Agent', '', NULL, 'webrtc', 'whip', NULL, 0, '{}', 'agent', ?) RETURNING id`,
                [userId, chan.id, `agt_cliptest${++slugN}${Date.now()}`]);
            const msId = Number(slot.lastInsertRowid);
            await db.run(`INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites)
                          VALUES (?, '{}'::jsonb, ?, 'watch', 'live', '[]'::jsonb)`, [msId, agentVisibility]);
            await db.run('UPDATE streams SET managed_stream_id = ? WHERE id = ?', [msId, id]);
        }
        return id;
    }
    const privateAgent = await liveStream(OWNER, 'private');
    const unlistedAgent = await liveStream(OWNER, 'unlisted');
    const publicAgent = await liveStream(OWNER, 'public');
    const plain = await liveStream(HOST, null);
    const plainPrivateRec = await liveStream(HOST, null);

    // ── Media stand-in: each stream's active recording is VOD (1000 + stream id) ──
    const vodOf = (sid) => 1000 + sid;
    const streamOfVod = (vid) => vid - 1000;
    const ownerOf = (sid) => ([plain, plainPrivateRec].includes(sid) ? HOST : OWNER);
    // Recordings born before agent recordings followed their stream down are public; one plain stream records private.
    const media = require('../server/media-client');
    media.getVod = async (id) => {
        const sid = streamOfVod(Number(id));
        const priv = sid === plainPrivateRec;
        return { id: Number(id), user_id: ownerOf(sid), stream_id: sid, title: 'Show', visibility: priv ? 'private' : 'public', is_public: priv ? 0 : 1, status: 'ready', duration_seconds: 900 };
    };
    const asked = [];
    media.createClip = async (body) => { asked.push(body); return { id: 500 + asked.length, status: 'ready' }; };
    media.request = async (method, p) => { asked.push({ method, p }); return { id: 500 + asked.length, status: 'ready' }; };
    const recorder = require('../server/streaming/recorder');
    recorder.getActiveRecording = (id) => ({ vodId: vodOf(Number(id)), part: 1, startedAt: Date.now() - 120000, mediaStartedAt: Date.now() - 120000 });
    const history = require('../server/streaming/stream-history');
    history.partAt = async (sid) => ({ vod_id: vodOf(Number(sid)), part: 1, at: 0, end: null });
    const notify = require('../server/utils/notify');
    notify.pushNotification = () => Promise.resolve(true);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    let stranger = 4120, ip = 0;
    const url = () => `http://127.0.0.1:${server.address().port}/api/vods/clips`;
    async function clip(body, as = stranger++) {
        const r = await fetch(url(), {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(as), 'cf-connecting-ip': `10.7.0.${++ip}` }, body: JSON.stringify(body),
        });
        return { status: r.status, body: await r.json().catch(() => null) };
    }
    async function upload(streamId, as = stranger++) {
        const fd = new FormData();
        fd.append('stream_id', String(streamId));
        fd.append('video', new Blob([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])], { type: 'video/webm' }), 'clip.webm');
        const r = await fetch(url(), { method: 'POST', headers: { 'x-test-user': String(as), 'cf-connecting-ip': `10.7.0.${++ip}` }, body: fd });
        return { status: r.status, body: await r.json().catch(() => null) };
    }
    const live = (sid) => ({ stream_id: sid, live: '1', duration: 30 });
    const refused = async (what, call) => {
        const before = asked.length;
        const r = await call();
        assert.strictEqual(r.status, 404, `${what}: ${r.status} ${JSON.stringify(r.body)}`);
        assert.ok(!r.body.clip, `${what}: no clip in the answer`);
        assert.strictEqual(asked.length, before, `${what}: Media was asked to make a clip`);
    };

    quiet('live clips follow who may see the stream');

    await check('a stranger\u2019s live clip of a private agent stream: 404, no clip', async () => {
        await refused('private agent', () => clip(live(privateAgent)));
    });

    await check('a stranger\u2019s live clip of an unlisted agent stream: 404, no clip', async () => {
        await refused('unlisted agent', () => clip(live(unlistedAgent)));
    });

    await check('a stranger\u2019s live clip of a stream whose recording is private: 404, no clip', async () => {
        await refused('private recording', () => clip(live(plainPrivateRec)));
    });

    await check('the owner of a private agent stream still clips it live', async () => {
        const r = await clip(live(privateAgent), OWNER);
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.deepStrictEqual([asked.at(-1).vod_id, asked.at(-1).user_id, asked.at(-1).stream_id], [vodOf(privateAgent), OWNER, privateAgent]);
    });

    await check('any viewer of a public agent stream, or of a public stream, still clips it live', async () => {
        let r = await clip(live(publicAgent));
        assert.strictEqual(r.status, 201, `public agent: ${JSON.stringify(r.body)}`);
        assert.strictEqual(asked.at(-1).vod_id, vodOf(publicAgent));
        r = await clip(live(plain));
        assert.strictEqual(r.status, 201, `plain: ${JSON.stringify(r.body)}`);
        assert.strictEqual(asked.at(-1).vod_id, vodOf(plain));
    });

    await check('the twin ways refuse a stranger too: stream time, an uploaded blob, a recording\u2019s window', async () => {
        await refused('stream time', () => clip({ stream_id: privateAgent, stream_time: true, start_time: 10, end_time: 40 }));
        await refused('uploaded blob', () => upload(privateAgent));
        await refused('recording window', () => clip({ vod_id: vodOf(privateAgent), start_time: 10, end_time: 40 }));
        await refused('recording window by stream', () => clip({ vod_id: vodOf(unlistedAgent), stream_id: unlistedAgent, start_time: 10, end_time: 40 }));
    });

    await check('a stream turned private after a clip was allowed is refused on the next try', async () => {
        const ms = await db.get('SELECT managed_stream_id FROM streams WHERE id = ?', [publicAgent]);
        await db.run('UPDATE agent_streams SET visibility = ? WHERE managed_stream_id = ?', ['private', ms.managed_stream_id]);
        try {
            await refused('turned private', () => clip(live(publicAgent)));
        } finally {
            await db.run('UPDATE agent_streams SET visibility = ? WHERE managed_stream_id = ?', ['public', ms.managed_stream_id]);
        }
    });

    await check('a failed read of the agent stream refuses, never makes a clip', async () => {
        const realGet = db.get;
        db.get = async (sql, params) => { if (/agent_streams/.test(sql)) throw new Error('database down'); return realGet(sql, params); };
        try {
            const before = asked.length;
            const r = await clip(live(privateAgent));
            assert.ok(r.status >= 500 && !(r.body && r.body.clip), `${r.status} ${JSON.stringify(r.body)}`);
            assert.strictEqual(asked.length, before);
        } finally { db.get = realGet; }
    });

    server.close();
    quiet(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e.stack || e); process.exit(1); });
