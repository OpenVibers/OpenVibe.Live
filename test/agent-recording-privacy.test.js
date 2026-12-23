'use strict';
/**
 * Plan 319: an agent stream's recording is never more visible than the stream.
 *
 *   - a private or unlisted agent stream's recording and clips are private; a public one takes the slot or channel
 *     default; a normal slot is unchanged; a lookup that fails is private, not public;
 *   - turning a public stream private makes what it already recorded private (every part, the part recording now and
 *     the card's recording), and turning it public again widens nothing;
 *   - Media down at the switch: the sweep narrows it once Media is back; a stream made public before the retry is left;
 *   - the stream made private while Media was making its VOD: the recorder asks again and the VOD goes private;
 *   - a step clip of a private stream is sent as private (Media makes a clip public when it is sent nothing).
 *
 * Media is stubbed (media-client's functions); the database, the service, the routes and the recorder are production.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
        VALUES (1, 'ann', 'ann', 'ann@x', 'x', 'streamer')`).run();
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (1, 'network', '101', 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1')").run();

    const config = require('../server/config');
    config.baseUrl = 'https://openvibe.live';
    require('../server/agent-streams/sharing')._setNetwork({ json: async () => ({}) });
    const service = require('../server/agent-streams/service');
    const privacy = require('../server/agent-streams/recording-privacy');
    const recorder = require('../server/streaming/recorder');
    const media = require('../server/media-client');
    const ann = await db.getUserById(1);

    // Media, stubbed: every visibility change is written down; `down` makes it refuse.
    const changes = [];
    let down = false;
    media.updateVod = async (id, fields) => {
        if (down) throw new Error('Media is down');
        changes.push([String(id), fields.visibility]);
        return {};
    };
    const vodVisibility = new Map();
    media.getVod = async (id) => ({ id, user_id: 1, visibility: vodVisibility.get(String(id)) || 'public', duration_seconds: 300 });

    const agentOf = (visibility) => service.create({
        user: ann, title: 'Fixing the checkout tests', visibility,
        task: { source: 'codes', ref: 'tsk_1', title: 'Run the checkout tests' },
    });
    const sessionOf = async (agent) => {
        const made = await db.createStream({ user_id: 1, channel_id: agent.channel_id, managed_stream_id: agent.managed_stream_id,
            title: 'Agent stream', description: '', category: null, protocol: 'webrtc', is_nsfw: 0 });
        return Number(made.lastInsertRowid);
    };

    quiet('agent recording privacy: what a new recording is made with');
    await check('a private or unlisted agent stream records private; a public one takes the defaults', async () => {
        for (const [visibility, want] of [['private', 'private'], ['unlisted', 'private'], ['public', 'public']]) {
            const agent = await agentOf(visibility);
            const stream = { user_id: 1, managed_stream_id: agent.managed_stream_id };
            assert.strictEqual(await db.resolveStreamVodVisibility(stream), want, `${visibility} recording`);
            assert.strictEqual(await db.resolveStreamClipVisibility(stream), want, `${visibility} clips`);
        }
        const pub = await agentOf('public');
        await db.run("UPDATE channels SET default_vod_visibility = 'unlisted' WHERE user_id = 1");
        try {
            assert.strictEqual(await db.resolveStreamVodVisibility({ user_id: 1, managed_stream_id: pub.managed_stream_id }), 'unlisted', 'the owner\'s stricter default still applies');
        } finally { await db.run('UPDATE channels SET default_vod_visibility = NULL WHERE user_id = 1'); }
    });
    await check('a normal slot is unchanged, and a lookup that fails is private, not public', async () => {
        const slot = await db.run(`INSERT INTO managed_streams (user_id, title, description, protocol, stream_key, kind)
            VALUES (1, 'Main', '', 'webrtc', 'a1b2c3d4e5f6a7b8c9d0', 'normal') RETURNING id`);
        assert.strictEqual(await db.resolveStreamVodVisibility({ user_id: 1, managed_stream_id: slot.lastInsertRowid }), 'public');
        // A lookup that fails (this process's own database: the table is put back at once).
        await db.run('ALTER TABLE agent_streams RENAME TO agent_streams_away');
        try {
            assert.strictEqual(await db.resolveStreamVodVisibility({ user_id: 1, managed_stream_id: slot.lastInsertRowid }), 'private');
            assert.strictEqual(await db.resolveStreamClipVisibility({ user_id: 1, managed_stream_id: slot.lastInsertRowid }), 'private');
        } finally { await db.run('ALTER TABLE agent_streams_away RENAME TO agent_streams'); }
    });

    quiet('agent recording privacy: the owner turns a public stream private');
    await check('every part, the part recording now and the card\'s recording go private; public again widens nothing', async () => {
        privacy._reset(); changes.length = 0;
        const agent = await agentOf('public');
        const sid = await sessionOf(agent);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, vod_id) VALUES (?, 'part', 0, 900)", [sid]);
        await db.run("UPDATE agent_streams SET vod_id = '899' WHERE managed_stream_id = ?", [agent.managed_stream_id]);
        recorder.activeRecordings.set(sid, { vodId: 901, mode: 'vod' });
        try {
            await service.setVisibility(await service.getByManagedStreamId(agent.managed_stream_id), 'private');
            assert.deepStrictEqual(changes.map((c) => c[1]), ['private', 'private', 'private']);
            assert.deepStrictEqual(changes.map((c) => c[0]).sort(), ['899', '900', '901']);
            changes.length = 0;
            await service.setVisibility(await service.getByManagedStreamId(agent.managed_stream_id), 'public');
            assert.deepStrictEqual(changes, [], 'turning it public changes no recording');
            await service.setVisibility(await service.getByManagedStreamId(agent.managed_stream_id), 'unlisted');
            assert.strictEqual(changes.length, 3, 'unlisted narrows as private does, sent again by the owner\'s switch');
            assert.ok(changes.every((c) => c[1] === 'private'));
        } finally { recorder.activeRecordings.delete(sid); }
    });
    await check('Media down at the switch: the switch holds, and the sweep narrows it once Media is back', async () => {
        privacy._reset(); changes.length = 0;
        const agent = await agentOf('public');
        const sid = await sessionOf(agent);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, vod_id) VALUES (?, 'part', 0, 910)", [sid]);
        down = true;
        try {
            const next = await service.setVisibility(await service.getByManagedStreamId(agent.managed_stream_id), 'private');
            assert.strictEqual(next.visibility, 'private');
        } finally { down = false; }
        assert.deepStrictEqual(changes, []);
        assert.ok(privacy._pending.has(Number(agent.managed_stream_id)), 'kept for the sweep');
        await require('../server/agent-streams/sweep').sweep();
        assert.deepStrictEqual(changes.filter((c) => c[0] === '910'), [['910', 'private']]);
        assert.ok(!privacy._pending.has(Number(agent.managed_stream_id)));
        changes.length = 0;
        await privacy.sweep();
        assert.deepStrictEqual(changes.filter((c) => c[0] === '910'), [], 'a confirmed recording is not sent twice');
    });
    await check('a stream made public before the retry is left as it is', async () => {
        privacy._reset(); changes.length = 0;
        const agent = await agentOf('public');
        const sid = await sessionOf(agent);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, vod_id) VALUES (?, 'part', 0, 920)", [sid]);
        down = true;
        try { await service.setVisibility(await service.getByManagedStreamId(agent.managed_stream_id), 'private'); } finally { down = false; }
        await db.run("UPDATE agent_streams SET visibility = 'public' WHERE managed_stream_id = ?", [agent.managed_stream_id]);
        await privacy.sweep();
        assert.deepStrictEqual(changes.filter((c) => c[0] === '920'), []);
        assert.ok(!privacy._pending.has(Number(agent.managed_stream_id)));
    });
    await check('a live private stream recorded before this rule is narrowed by the sweep', async () => {
        privacy._reset(); changes.length = 0;
        const agent = await agentOf('private');
        const sid = await sessionOf(agent);
        await service.markPublishing(await service.getByManagedStreamId(agent.managed_stream_id));
        recorder.activeRecordings.set(sid, { vodId: 930, mode: 'vod' });
        try {
            await privacy.sweep();
            assert.deepStrictEqual(changes.filter((c) => c[0] === '930'), [['930', 'private']]);
        } finally { recorder.activeRecordings.delete(sid); }
    });

    quiet('agent recording privacy: made private while Media made the VOD');
    await check('the recorder asks again after Media answers, and the VOD goes private', async () => {
        changes.length = 0;
        const agent = await agentOf('public');
        const sid = await sessionOf(agent);
        const created = [];
        const createVod = media.createVod;
        media.createVod = async (body) => {
            created.push(body.visibility);
            await db.run("UPDATE agent_streams SET visibility = 'private' WHERE managed_stream_id = ?", [agent.managed_stream_id]);
            return { id: 940 };
        };
        try {
            const rec = { mode: 'vod', type: 'webrtc', protocol: 'webrtc', part: 1 };
            await recorder._createVod(sid, await db.getStreamById(sid), rec, rec);
        } finally { media.createVod = createVod; }
        assert.deepStrictEqual(created, ['public']);
        assert.deepStrictEqual(changes, [['940', 'private']]);
    });

    quiet('agent recording privacy: a step clip');
    await check('a private stream\'s step clip is sent private; a public one\'s follows its recording', async () => {
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.user = req.get('x-test-user') === '1' ? ann : null; next(); });
        app.use('/api/streams/agent', require('../server/agent-streams/routes'));
        const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
        const asked = [];
        const createClip = media.createClip;
        media.createClip = async (args) => { asked.push(args); return { id: 77, status: 'queued' }; };
        try {
            const clipOf = async (visibility, vodId) => {
                const agent = await agentOf(visibility);
                await db.run('UPDATE agent_streams SET vod_id = ? WHERE managed_stream_id = ?', [vodId, agent.managed_stream_id]);
                await db.run("INSERT INTO agent_stream_steps (managed_stream_id, title, status, at) VALUES (?, 'Checkout tests', 'failed', now())", [agent.managed_stream_id]);
                const step = await db.get('SELECT id FROM agent_stream_steps WHERE managed_stream_id = ?', [agent.managed_stream_id]);
                const res = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/agent/${agent.public_id}/clips`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': '1' },
                    body: JSON.stringify({ step_id: step.id }),
                });
                assert.strictEqual(res.status, 201, await res.text());
                return asked[asked.length - 1].visibility;
            };
            assert.strictEqual(await clipOf('private', '950'), 'private');
            assert.strictEqual(await clipOf('public', '951'), 'public');
            vodVisibility.set('952', 'private');
            assert.strictEqual(await clipOf('public', '952'), 'private', 'never more visible than its recording');
        } finally { media.createClip = createClip; server.close(); }
    });

    if (failures) { quiet(`\n${failures} failed`); process.exit(1); }
    quiet('\nall passed');
    process.exit(0);
})().catch((err) => { console.error = quiet; quiet(err); process.exit(1); });
