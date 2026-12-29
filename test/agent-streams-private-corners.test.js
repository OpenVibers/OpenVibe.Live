'use strict';
// A private or unlisted agent stream (migration 0027) on the public reads agent-streams-private-lists.test.js does not
// cover, on the real schema and routes, as another member and signed out:
//   - the channel page (GET /api/streams/channel/:u): no last_session title and no recent_starts time of it, nor of a
//     session kept unlisted after its slot was deleted; the streamer's own ask (?mine=1) still has them;
//   - GET /api/streams/recently-online: neither its slot's title and times, nor (its slot deleted) its session as the
//     channel's loose stream;
//   - the picture-in-picture picker (GET /pip-sources) does not list another account's, a save (PUT /managed/:id/pips)
//     cannot pick it by number, and one picked while it was public leaves a slot's PIP list once it is private;
//   - GET /api/streams/channel/:u/resolve/:number does not tell its title;
//   - GET /api/analytics/stream/:id does not open its session by number (title, times, chart);
//   - made private on air, the sites that heard "started" while it was public hear "ended" (leaving), once.
//   node --import ./test/helpers/pg-preload.mjs test/agent-streams-private-corners.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    auth.requireAuth = async (req, res, next) => { if (!await signIn(req)) return res.status(401).json({ error: 'sign in' }); next(); };
    const tag = Date.now().toString(36).slice(-5);
    const mk = async (name) => {
        const username = `${name}${tag}`;
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return { id, username };
    };
    const ann = await mk('cann'), bob = await mk('cbob'), eve = await mk('ceve');
    const slot = async (uid, slug) => Number((await db.run("INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, 'webrtc', ?, ov_now(), ov_now()) RETURNING id",
        [uid, slug, `${slug} show`, `${slug}${tag}`.padEnd(40, 'k')])).lastInsertRowid);
    let n = 0;
    const agentSlot = async (uid, title, visibility) => {
        n += 1;
        const id = Number((await db.run("INSERT INTO managed_streams (user_id, title, kind, public_id) VALUES (?, ?, 'agent', ?) RETURNING id",
            [uid, title, `ags_01J${tag.toUpperCase().padEnd(20, '0')}${String(n).padStart(3, '0')}`])).lastInsertRowid);
        await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites, started_at) VALUES (?, '{}'::jsonb, ?, 'watch', 'live', '[]'::jsonb, now())", [id, visibility]);
        return id;
    };
    const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
    const live = async (uid, ms, title, startedMinutesAgo) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, media_seen_at, created_at)
        VALUES (?, ?, ?, 'webrtc', 1, 3, ?, ov_now(), ?) RETURNING id`, [uid, ms, title, minutesAgo(startedMinutesAgo), minutesAgo(startedMinutesAgo)])).lastInsertRowid);
    const end = async (id, endedMinutesAgo) => db.run('UPDATE streams SET is_live = 0, ended_at = ?, duration_seconds = 600 WHERE id = ?', [minutesAgo(endedMinutesAgo), id]);

    // Ann streamed a public show two hours ago, then ran a private agent stream half an hour ago.
    const annMain = await slot(ann.id, `main${tag}`);
    const show = await live(ann.id, annMain, 'Ann public show', 120); await end(show, 100);
    const desk = await agentSlot(ann.id, 'Ann secret desk', 'private');
    const secret = await live(ann.id, desk, 'Ann secret agent run', 30); await end(secret, 20);
    const secretStart = (await db.get('SELECT started_at FROM streams WHERE id = ?', [secret])).started_at;
    // Bob's own slot, to put PIPs on.
    const bobMain = await slot(bob.id, `bob${tag}`);

    require('../server/media-proxy/lookups').publicVodsForStreams = async () => new Map();
    require('../server/media-proxy/lookups').publicPartsForStreams = async () => new Map();
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 }); media.listClips = async () => ({ clips: [], total: 0 }); media.viewCounts = async () => ({});
    media.request = async () => ({});
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/analytics', require('../server/streaming/analytics-routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const call = async (method, p, as = null, body) => {
        const headers = { ...(as ? { 'x-test-user': String(as) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
        const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        let json = null; try { json = JSON.parse(text); } catch { /* */ }
        return { status: r.status, text, json };
    };
    const get = (p, as) => call('GET', p, as);
    const startsOf = (json) => (json.recent_starts || []).map((t) => new Date(t).getTime());
    const secretAt = new Date(String(secretStart).includes('T') ? secretStart : `${String(secretStart).replace(' ', 'T')}Z`).getTime();
    try {
        // The channel page.
        for (const [who, as] of [['signed out', null], ['another member', bob.id]]) {
            const page = await get(`/api/streams/channel/${ann.username}`, as);
            assert.strictEqual(page.status, 200, `${who}: the channel page answers`);
            assert.ok(!page.text.includes('Ann secret'), `${who}: the channel page names no private agent stream`);
            assert.strictEqual(page.json.last_session && page.json.last_session.title, 'Ann public show', `${who}: its last session is the public show`);
            assert.ok(!startsOf(page.json).includes(secretAt), `${who}: its recent starts have no time of the private agent stream`);
            assert.strictEqual(startsOf(page.json).length, 1, `${who}: only the public show's start`);
        }
        const own = await get(`/api/streams/channel/${ann.username}?mine=1`, ann.id);
        assert.ok(startsOf(own.json).includes(secretAt), 'the streamer\'s own ask still has it');

        // Recently online.
        for (const [who, as] of [['signed out', null], ['another member', bob.id]]) {
            const ro = await get('/api/streams/recently-online?limit=100', as);
            assert.strictEqual(ro.status, 200);
            const card = ro.json.streamers.find((s) => s.username === ann.username);
            assert.ok(card, `${who}: Ann is recently online (her public show)`);
            assert.ok(!ro.text.includes('Ann secret'), `${who}: recently online names no private agent stream`);
            assert.deepStrictEqual(card.managed_streams.map((m) => m.managed_stream_id), [annMain], `${who}: only her public slot`);
        }

        // The PIP picker and a PIP save.
        const picker = await get(`/api/streams/pip-sources?username=${ann.username}`, bob.id);
        assert.strictEqual(picker.status, 200);
        assert.deepStrictEqual(picker.json.slots.map((s) => s.id), [annMain], 'the picker lists Ann\'s public slot only');
        assert.ok((await get(`/api/streams/pip-sources?username=${ann.username}`, ann.id)).json.slots.some((s) => s.id === desk), 'Ann\'s own picker has it');
        const save = await call('PUT', `/api/streams/managed/${bobMain}/pips`, bob.id, { pips: [{ source_msid: desk }] });
        assert.strictEqual(save.status, 404, 'a PIP save cannot pick another account\'s private agent stream by number');
        assert.ok(!save.text.includes('Ann secret'));
        // One picked while it was public leaves once it is private.
        await db.setPipsForManagedStream(bobMain, [{ source_msid: desk }]);
        assert.deepStrictEqual(await db.getPipsForManagedStream(bobMain), [], 'a private agent stream is in no other account\'s PIP list');
        const pipRead = await get(`/api/streams/managed/${bobMain}/pips`, bob.id);
        assert.ok(!pipRead.text.includes('Ann secret'), 'Bob\'s PIP list does not name it');

        // Resolve by number.
        for (const [who, as] of [['signed out', null], ['another member', bob.id]]) {
            const r = await get(`/api/streams/channel/${ann.username}/resolve/${desk}`, as);
            assert.strictEqual(r.status, 404, `${who}: resolve does not open a private agent slot by number`);
            assert.ok(!r.text.includes('Ann secret'));
        }
        assert.strictEqual((await get(`/api/streams/channel/${ann.username}/resolve/${desk}`, ann.id)).status, 200, 'its streamer resolves it');
        assert.strictEqual((await get(`/api/streams/channel/${ann.username}/resolve/${annMain}`)).status, 200, 'a public slot resolves');

        // Analytics by number.
        for (const [who, as] of [['signed out', null], ['another member', bob.id]]) {
            const a = await get(`/api/analytics/stream/${secret}`, as);
            assert.strictEqual(a.status, 404, `${who}: GET /api/analytics/stream/:id does not open a private agent session`);
            assert.ok(!a.text.includes('Ann secret'));
        }
        assert.strictEqual((await get(`/api/analytics/stream/${secret}`, ann.id)).status, 200, 'its streamer reads its analytics');
        assert.strictEqual((await get(`/api/analytics/stream/${show}`)).status, 200, 'a public session\'s analytics answer');

        // Its slot deleted: its session is kept unlisted, and is the channel's loose stream nowhere.
        await db.deleteManagedStream(desk, ann.id);
        const ro = await get('/api/streams/recently-online?limit=100', bob.id);
        assert.ok(!ro.text.includes('Ann secret'), 'recently online: no loose stream of a deleted private agent slot');
        const page = await get(`/api/streams/channel/${ann.username}`, bob.id);
        assert.ok(!startsOf(page.json).includes(secretAt), 'channel page: no start time of it after its slot is deleted');
        assert.strictEqual(page.json.last_session.title, 'Ann public show');

        // Made private on air: "ended" to the sites that heard "started".
        const events = require('../server/events/stream-events');
        const agentService = require('../server/agent-streams/service');
        const left = [];
        events.leave = async (id) => { left.push(await events.envelopeFor('ended', id, { leaving: true })); return true; };
        require('../server/events/search-documents').publish = async () => 'sent';
        const pubDesk = await agentSlot(eve.id, 'Eve open desk', 'public');
        const pubRun = await live(eve.id, pubDesk, 'Eve open run', 5);
        assert.strictEqual((await events.envelopeFor('started', pubRun)).event_type, 'live.stream.started', 'its start is told while public');
        await agentService.setVisibility(await agentService.getByManagedStreamId(pubDesk), 'private');
        assert.strictEqual(left.length, 1, 'made private on air: one "ended" (leaving)');
        assert.strictEqual(left[0] && left[0].event_type, 'live.stream.ended');
        assert.strictEqual(Number(left[0].payload.stream_id), pubRun);
        await agentService.setVisibility(await agentService.getByManagedStreamId(pubDesk), 'unlisted');
        assert.strictEqual(left.length, 1, 'private to unlisted: no second "ended"');
        console.log('agent-streams-private-corners: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
