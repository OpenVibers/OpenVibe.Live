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
 *   - A recording's window is judged by the stream that recorded it, never by the caller's stream_id (review of
 *     bb802257: a made-up or another stream's id clipped a private agent stream's recording).
 *   - A step clip (POST /api/streams/agent/:id/clips) of a private or unlisted agent stream is its owner's only: the
 *     link, a share or a view ticket lets a guest watch, not clip; a stream made private while the clip waits too.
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
    const OWNER = 4101, HOST = 4102, GUEST = 4103, OWNER2 = 4104;
    await addUser(OWNER, 'agentowner');
    await addUser(OWNER2, 'agentowner2');
    await addUser(HOST, 'plainhost');
    await addUser(GUEST, 'guest');
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', '4101', 'usr_01JAB2C3D4E5F6G7H8J9K0MC01') ON CONFLICT (service, service_user_id) DO UPDATE SET user_id = EXCLUDED.user_id, subject_id = EXCLUDED.subject_id").run(OWNER);
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', '4103', 'usr_01JAB2C3D4E5F6G7H8J9K0MC03') ON CONFLICT (service, service_user_id) DO UPDATE SET user_id = EXCLUDED.user_id, subject_id = EXCLUDED.subject_id").run(GUEST);
    for (let i = 4120; i < 4160; i++) await addUser(i, `stranger${i}`);   // one caller per clip: the clip cooldown is per person
    await db.ensureChannel(OWNER);
    await db.ensureChannel(HOST);
    await db.ensureChannel(OWNER2);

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
    const ownPrivateAgent = await liveStream(OWNER2, 'private');   // clipped by its owner once, past the clip cooldown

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
    app.use('/api/streams/agent', async (req, res, next) => { await signIn(req); next(); }, require('../server/agent-streams/routes'));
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

    quiet('a recording\u2019s window follows the stream that recorded it');

    await check('a recording of a private or unlisted agent stream, with a made-up or another stream\u2019s id: 404, no clip', async () => {
        await refused('made-up id', () => clip({ vod_id: vodOf(privateAgent), stream_id: 987654, start_time: 10, end_time: 40 }));
        await refused('plain stream id', () => clip({ vod_id: vodOf(privateAgent), stream_id: plain, start_time: 10, end_time: 40 }));
        await refused('public agent id', () => clip({ vod_id: vodOf(unlistedAgent), stream_id: publicAgent, start_time: 10, end_time: 40 }));
    });

    await check('the owner still clips their private agent stream\u2019s recording, and it stays that stream\u2019s clip', async () => {
        const r = await clip({ vod_id: vodOf(ownPrivateAgent), stream_id: plain, start_time: 10, end_time: 40 }, OWNER2);
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.deepStrictEqual([asked.at(-1).vod_id, asked.at(-1).stream_id], [vodOf(ownPrivateAgent), ownPrivateAgent]);
    });

    await check('a public recording clipped with another stream\u2019s id is filed under the stream that recorded it', async () => {
        const r = await clip({ vod_id: vodOf(plain), stream_id: publicAgent, start_time: 10, end_time: 40 });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.deepStrictEqual([asked.at(-1).vod_id, asked.at(-1).stream_id], [vodOf(plain), plain]);
    });

    quiet('step clips of an agent stream follow the same rule');
    const service = require('../server/agent-streams/service');
    const sharing = require('../server/agent-streams/sharing');
    sharing._setNetwork({ json: async () => ({}) });
    const tickets = require('../server/agent-streams/tickets');
    const steps = require('../server/agent-streams/steps');
    const ownerRow = await db.getUserById(OWNER);
    async function agentWithStep(visibility) {
        const row = await service.create({ user: ownerRow, title: 'Agent job', task: { source: 'codes', ref: 'tsk_9', title: 'Fix it', url: 'https://openvibe.codes/tasks/9' }, visibility });
        await db.run("UPDATE agent_streams SET vod_id = '7700', started_at = now() - interval '2 minutes' WHERE managed_stream_id = ?", [row.managed_stream_id]);
        const step = await db.run("INSERT INTO agent_stream_steps (managed_stream_id, at, title, status) VALUES (?, now() - interval '1 minute', 'Tests fail', 'failed') RETURNING id", [row.managed_stream_id]);
        return { row, stepId: Number(step.lastInsertRowid) };
    }
    async function stepClip(publicId, stepId, as, query = '') {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/agent/${publicId}/clips${query}`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(as) }, body: JSON.stringify({ step_id: stepId }),
        });
        return { status: r.status, body: await r.json().catch(() => null) };
    }
    const stepRefused = async (what, call) => {
        const before = asked.length;
        const r = await call();
        assert.strictEqual(r.status, 404, `${what}: ${r.status} ${JSON.stringify(r.body)}`);
        assert.ok(!(r.body && r.body.clip), `${what}: no clip in the answer`);
        assert.strictEqual(asked.length, before, `${what}: Media was asked to make a clip`);
    };
    const linked = await agentWithStep('unlisted');
    const shared = await agentWithStep('private');
    const open = await agentWithStep('public');

    await check('a guest with the unlisted link watches but does not clip a step', async () => {
        await stepRefused('unlisted link', () => stepClip(linked.row.public_id, linked.stepId, GUEST, `?k=${linked.row.unlisted_secret}`));
    });

    await check('a guest holding a view ticket of an unlisted stream does not clip a step', async () => {
        const row = await service.getByManagedStreamId(linked.row.managed_stream_id);
        const view = await tickets.issueView(row.managed_stream_id, { subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MC03', via: 'link', stream: row });
        assert.ok(view && view.ticket, 'the guest got a view ticket');
        await stepRefused('view ticket', () => stepClip(linked.row.public_id, linked.stepId, GUEST, `?vt=${view.ticket}`));
    });

    await check('a guest a private stream is shared with does not clip a step', async () => {
        const realCanView = sharing.canView;
        sharing.canView = async () => true;   // the sharing system says: shared with this guest
        try {
            await stepRefused('shared', () => stepClip(shared.row.public_id, shared.stepId, GUEST));
        } finally { sharing.canView = realCanView; }
    });

    await check('the owner clips a step of their private and unlisted streams; anyone signed in clips a public one', async () => {
        for (const [what, s, as] of [['private owner', shared, OWNER], ['unlisted owner', linked, OWNER], ['public guest', open, GUEST]]) {
            const before = asked.length;
            const r = await stepClip(s.row.public_id, s.stepId, as);
            assert.strictEqual(r.status, 201, `${what}: ${r.status} ${JSON.stringify(r.body)}`);
            assert.strictEqual(asked.length, before + 1, `${what}: one clip asked of Media`);
            assert.deepStrictEqual([asked.at(-1).vod_id, asked.at(-1).user_id], ['7700', as]);
        }
    });

    await check('a public stream made private while a guest\u2019s step clip waits: 404, no clip', async () => {
        const realWindow = steps.clipWindow;
        steps.clipWindow = async (row, stepId) => {
            const out = await realWindow(row, stepId);
            await db.run("UPDATE agent_streams SET visibility = 'private' WHERE managed_stream_id = ?", [open.row.managed_stream_id]);
            return out;
        };
        try {
            await stepRefused('made private meanwhile', () => stepClip(open.row.public_id, open.stepId, GUEST));
        } finally {
            steps.clipWindow = realWindow;
            await db.run("UPDATE agent_streams SET visibility = 'public' WHERE managed_stream_id = ?", [open.row.managed_stream_id]);
        }
    });

    server.close();
    quiet(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e.stack || e); process.exit(1); });
