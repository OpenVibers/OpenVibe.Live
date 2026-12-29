'use strict';
/**
 * Agent streams: the general clip route follows the agent stream's clip rule too (12-25).
 *
 * POST /api/streams/agent/<ags>/clips refuses a guest of a private or unlisted agent stream (test/agent-step-clip-owner).
 * The same recording and the same live session can also be clipped through POST /api/vods/clips: by its vod_id (the
 * agent page's read names it), by the live session's id (the page's live_stream_id: the live edge, stream time, or
 * the browser's own recording uploaded). The recording is Media's, and its visibility follows the channel's default
 * (public unless the owner changed it), so Media's own visibility let anyone signed in clip it. Now, on every one of those ways:
 *
 *   - a guest of a private agent stream, and a holder of an unlisted one's link, gets the missing-VOD answer (404) and
 *     Media is never asked;
 *   - the owner still clips (staff who may watch do not: only the owner clips, the rule of main's #1927), and anyone
 *     signed in clips a public agent stream;
 *   - an ordinary (not agent) stream is not touched by the rule;
 *   - a stream made private while the clip's own settings are read is refused (the rule is asked last);
 *   - a failed read of the agent stream refuses (5xx), never a clip.
 *
 * The real router on the test database; Media, the recorder and sign-in are stubbed in-process.
 *
 *   node test/agent-stream-clip-twin.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = {
    ann: 'usr_01JAB2C3D4E5F6G7H8J9K0TWA1',
    cat: 'usr_01JAB2C3D4E5F6G7H8J9K0TWC3',
    dan: 'usr_01JAB2C3D4E5F6G7H8J9K0TWD4',
    sue: 'usr_01JAB2C3D4E5F6G7H8J9K0TWS5',
};
// Ids of this file's own, so it runs beside the other agent-stream tests on one database.
const ANN = 9261;
const CAT = 9263;
const DAN = 9264;
const SUE = 9265;

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = async (id, username, role, subject) => {
        await raw.prepare(
            `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
             VALUES (?, ?, ?, ?, 'x', ?, '2025-01-01 00:00:00') ON CONFLICT (id) DO NOTHING`).run(id, username, username, `${username}@x`, role);
        await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?) ON CONFLICT DO NOTHING")
            .run(id, String(id), subject);
    };
    await addUser(ANN, 'twann', 'streamer', SID.ann);
    await addUser(CAT, 'twcat', 'user', SID.cat);
    await addUser(DAN, 'twdan', 'user', SID.dan);
    await addUser(SUE, 'twsue', 'global_mod', SID.sue);

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const sharing = require('../server/agent-streams/sharing');
    sharing._setNetwork({ json: async () => ({}) });
    sharing.canView = async (ref, viewer) => [SID.cat, SID.sue].includes(viewer && viewer.subject && viewer.subject.id);
    const service = require('../server/agent-streams/service');

    const users = {};
    for (const id of [ANN, CAT, DAN, SUE]) users[id] = await db.getUserById(id);

    // Media: every recording here is public on Media's side (the channel's default), as an agent stream's is.
    const vods = new Map();
    const media = require('../server/media-client');
    media.getVod = async (id) => vods.get(Number(id)) || null;
    const asked = [];
    media.createClip = async (args) => { asked.push(args); return { id: 5000 + asked.length, status: 'ready' }; };
    media.updateVod = async () => ({});   // a switch to private narrows the recording on Media
    // A browser's own recording of the live stream goes to Media as a multipart POST /clips.
    media.request = async (method, path, opts = {}) => {
        if (method !== 'POST' || path !== '/clips' || !(opts.body instanceof FormData)) throw new Error(`unexpected Media call ${method} ${path}`);
        asked.push({ user_id: opts.body.get('user_id'), stream_id: opts.body.get('stream_id') });
        return { id: 5000 + asked.length, status: 'ready' };
    };
    const recorder = require('../server/streaming/recorder');
    const recordings = new Map();
    recorder.getActiveRecording = (id) => recordings.get(Number(id)) || null;
    const history = require('../server/streaming/stream-history');
    history.partAt = async (sid) => { for (const [vid, v] of vods) if (Number(v.stream_id) === Number(sid)) return { vod_id: vid, part: 1, at: 0, end: 600 }; return null; };
    const notify = require('../server/utils/notify');
    notify.pushNotification = () => Promise.resolve(true);

    let vodSeq = 880000 + (Date.now() % 10000) * 10;
    const chan = await db.ensureChannel(ANN);
    const agentStream = async (visibility) => {
        const row = await service.create({
            user: users[ANN], title: `A ${visibility} run`,
            task: { source: 'codes', ref: `tsk_tw_${vodSeq}`, title: 'Fix the build' }, visibility,
        });
        const session = await db.run(
            `INSERT INTO streams (user_id, channel_id, title, protocol, is_live, managed_stream_id, started_at)
             VALUES (?, ?, ?, 'webrtc', 1, ?, now()) RETURNING id`, [ANN, chan.id, row.title, row.managed_stream_id]);
        const streamId = Number(session.lastInsertRowid);
        const vodId = ++vodSeq;
        vods.set(vodId, { id: vodId, user_id: ANN, stream_id: streamId, title: row.title, visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 900 });
        recordings.set(streamId, { vodId, part: 1, startedAt: Date.now() - 120000, mediaStartedAt: Date.now() - 120000 });
        await db.run('UPDATE agent_streams SET vod_id = ?, state = ? WHERE managed_stream_id = ?', [String(vodId), 'live', row.managed_stream_id]);
        return { row, streamId, vodId };
    };
    const ordinary = async () => {
        const session = await db.run(
            `INSERT INTO streams (user_id, channel_id, title, protocol, is_live, started_at) VALUES (?, ?, 'Show', 'webrtc', 1, now()) RETURNING id`, [ANN, chan.id]);
        const streamId = Number(session.lastInsertRowid);
        const vodId = ++vodSeq;
        vods.set(vodId, { id: vodId, user_id: ANN, stream_id: streamId, title: 'Show', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 900 });
        recordings.set(streamId, { vodId, part: 1, startedAt: Date.now() - 120000, mediaStartedAt: Date.now() - 120000 });
        return { streamId, vodId };
    };

    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    let ip = 0;
    // The clip route keeps a per-person and per-address cooldown (ten seconds at most): the clock moves on eleven
    // seconds before each ask, so the cooldown is never what answers.
    const realNow = Date.now;
    let skew = 0;
    Date.now = () => realNow() + skew;
    const clip = async (as, body) => {
        skew += 11000;
        const headers = { 'x-test-user': String(as || 0), 'cf-connecting-ip': `10.77.${Math.floor(++ip / 250)}.${ip % 250}` };
        let payload;
        if (body.upload) {
            payload = new FormData();
            payload.append('stream_id', String(body.stream_id));
            payload.append('title', 'My recording');
            payload.append('video', new Blob([Buffer.from('webm bytes')], { type: 'video/webm' }), 'clip.webm');
        } else {
            headers['content-type'] = 'application/json';
            payload = JSON.stringify(body);
        }
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/vods/clips`, { method: 'POST', headers, body: payload });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const ways = (s) => [
        ['a window of its recording', { vod_id: s.vodId, start_time: 10, end_time: 40 }],
        ['the live edge', { stream_id: s.streamId, live: true, duration: 20 }],
        ['stream time', { stream_id: s.streamId, stream_time: true, start_time: 10, end_time: 40 }],
        ['an uploaded recording of the live stream', { upload: true, stream_id: s.streamId }],
    ];
    const refused = async (s, as, label) => {
        for (const [way, body] of ways(s)) {
            const before = asked.length;
            const r = await clip(as, body);
            assert.strictEqual(r.status, 404, `${label}, ${way}: answered ${r.status} ${JSON.stringify(r.body)}`);
            assert.strictEqual(asked.length, before, `${label}, ${way}: Media was asked`);
        }
    };
    const made = async (s, as, label) => {
        for (const [way, body] of ways(s)) {
            const before = asked.length;
            const r = await clip(as, body);
            assert.strictEqual(r.status, 201, `${label}, ${way}: answered ${r.status} ${JSON.stringify(r.body)}`);
            assert.strictEqual(asked.length, before + 1, `${label}, ${way}: Media was not asked`);
            assert.strictEqual(Number(asked.at(-1).user_id), as);
        }
    };

    try {
        const closed = await agentStream('private');
        const link = await agentStream('unlisted');
        const open = await agentStream('public');
        const plain = await ordinary();

        await check('a guest of a private agent stream cannot clip it through /api/vods/clips, any way', async () => {
            assert.strictEqual(await service.mayView(closed.row, { viewer: users[CAT] }), true, 'the guest may watch');
            await refused(closed, CAT, 'guest');
        });
        await check('a visitor with an unlisted agent stream\'s link cannot clip it, nor can a stranger of a private one', async () => {
            await refused(link, DAN, 'link holder');
            await refused(closed, DAN, 'stranger');
        });
        await check('the owner still clips a private agent stream; staff who may watch it do not', async () => {
            await made(closed, ANN, 'owner');
            await refused(link, SUE, 'staff');
        });
        await check('anyone signed in still clips a public agent stream and an ordinary stream', async () => {
            await made(open, DAN, 'public agent stream');
            await made(plain, CAT, 'ordinary stream');
        });
        await check('a stream made private after it was public: the next clip is refused', async () => {
            const s = await agentStream('public');
            await service.setVisibility(await service.getByManagedStreamId(s.row.managed_stream_id), 'private');
            await refused(s, DAN, 'after the switch');
        });
        await check('a stream made private while the clip\'s own settings were read is refused before Media is asked', async () => {
            const read = db.resolveStreamClipVisibility;
            let s = null;
            db.resolveStreamClipVisibility = async (stream) => {
                const out = await read(stream);
                const row = await service.getByManagedStreamId(s.row.managed_stream_id);
                if (row.visibility === 'public') await service.setVisibility(row, 'private');
                return out;
            };
            try {
                for (const [way, body] of ways({ streamId: 0, vodId: 0 })) {
                    s = await agentStream('public');
                    const ask = { ...body, ...(body.vod_id !== undefined ? { vod_id: s.vodId } : { stream_id: s.streamId }) };
                    const before = asked.length;
                    const r = await clip(DAN, ask);
                    assert.strictEqual(r.status, 404, `${way}: answered ${r.status} ${JSON.stringify(r.body)}`);
                    assert.strictEqual(asked.length, before, `${way}: Media was asked`);
                }
            } finally { db.resolveStreamClipVisibility = read; }
        });
        await check('a failed read of the agent stream refuses, and no clip is made', async () => {
            const read = db.get;
            db.get = async (sql, params) => {
                if (/agent_streams/.test(String(sql))) throw new Error('connection reset');
                return read(sql, params);
            };
            try {
                for (const [way, body] of ways(open)) {
                    const before = asked.length;
                    const r = await clip(DAN, body);
                    assert.ok(r.status >= 500, `${way}: answered ${r.status} ${JSON.stringify(r.body)}`);
                    assert.strictEqual(asked.length, before, `${way}: Media was asked`);
                }
            } finally { db.get = read; }
        });
    } finally {
        server.close();
    }

    if (failures) { quiet(`${failures} agent stream clip twin check(s) failed`); process.exit(1); }
    quiet('agent streams (the general clip route follows the agent rule): ok');
    process.exit(0);
})().catch((e) => { quiet(e && e.stack || String(e)); process.exit(1); });
