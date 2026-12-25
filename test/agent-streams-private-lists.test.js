'use strict';
// A private or unlisted agent stream (migration 0027) is on no public list, while it runs and after it ends: not in
// GET /api/streams/recent, not in the home digest (its live list, who streamed, last_title), not in the live counts,
// not in the channel's OpenVibe.Search document, and no live.stream.* event tells of it. On the real schema:
//   - listedSql is false and isStreamUnlisted true for its sessions; a public one is listed like any stream;
//   - an agent slot with no agent_streams row (made before it, or half made) reads as private;
//   - deleting the slot keeps its sessions off the lists;
//   - made public, it is back; made private again, it leaves: the public pages' kept answer (hidden-streams) and the
//     Search document change at once, not a minute or a day later;
//   - a start never told gets no "ended" when its slot is made unlisted on air (leaving); a told one does;
//   - GET /api/streams/:id, /pips, /health and /history do not open its session by number to anyone but its streamer
//     (or staff), nor a session whose hidden slot was deleted.
//   node --import ./test/helpers/pg-preload.mjs test/agent-streams-private-lists.test.js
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
    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const ann = await mk('agentann'), bob = await mk('showbob'), cat = await mk('oldcat');
    const normalSlot = Number((await db.run("INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, 'main', 'main', 'webrtc', ?, ov_now(), ov_now()) RETURNING id",
        [bob, 'b'.repeat(40)])).lastInsertRowid);
    const agentSlot = async (uid, suffix, visibility) => {
        const id = Number((await db.run("INSERT INTO managed_streams (user_id, title, kind, public_id) VALUES (?, 'Agent desk', 'agent', ?) RETURNING id", [uid, `ags_01J00000000000000000000${suffix}`])).lastInsertRowid);
        if (visibility) await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites, started_at) VALUES (?, '{}'::jsonb, ?, 'watch', 'live', '[]'::jsonb, now())", [id, visibility]);
        return id;
    };
    const live = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, media_seen_at, created_at)
        VALUES (?, ?, ?, 'webrtc', 1, 3, ov_now(), ov_now(), ov_now()) RETURNING id`, [uid, ms, title])).lastInsertRowid);
    const end = async (id) => db.run("UPDATE streams SET is_live = 0, ended_at = ov_now(), duration_seconds = 600 WHERE id = ?", [id]);

    const desk = await agentSlot(ann, '1A', 'private');
    const secret = await live(ann, desk, 'Secret agent run');
    const show = await live(bob, normalSlot, 'A real show');
    const oldDesk = await agentSlot(cat, '2B', null);   // no agent_streams row
    const oldRun = await live(cat, oldDesk, 'Old agent run');

    require('../server/media-proxy/lookups').publicVodsForStreams = async () => new Map();
    require('../server/media-proxy/lookups').publicPartsForStreams = async () => new Map();
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 }); media.listClips = async () => ({ clips: [], total: 0 }); media.viewCounts = async () => ({});
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/home', require('../server/home/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); assert.strictEqual(r.status, 200, p); return await r.text(); };
    const statusOf = async (p, as = null) => (await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: as ? { 'x-test-user': String(as) } : {} })).status;
    const byNumber = ['', '/pips', '/health', '/history'];
    const listed = async (id) => (await db.get(`SELECT ${db.listedSql('s')} AS listed FROM streams s WHERE s.id = ?`, [id])).listed;
    const searchDoc = async (uid) => JSON.stringify(await require('../server/events/search-documents').documentFor(uid));
    const liveNow = async () => Number((await db.get(`SELECT COUNT(*) AS n FROM streams s WHERE is_live = 1 AND ${db.listedSql('s')}`)).n);
    const events = require('../server/events/stream-events');
    const agentService = require('../server/agent-streams/service');
    const hiddenStreams = require('../server/media-proxy/hidden-streams');
    // What Search is sent when a switch is pressed: publish() is off here (no outbox), so it writes down the document.
    const searchDocs = require('../server/events/search-documents');
    const published = [];
    searchDocs.publish = async (uid) => { published.push({ uid: Number(uid), doc: JSON.stringify(await searchDocs.documentFor(uid)) }); return 'sent'; };
    try {
        // While it runs.
        assert.strictEqual(await listed(secret), false, 'listedSql is false for a private agent session');
        assert.strictEqual(await listed(show), true, 'and true for a normal one');
        assert.strictEqual(await listed(oldRun), false, 'an agent slot with no agent_streams row reads as private');
        assert.strictEqual(await db.isStreamUnlisted(secret), true);
        assert.strictEqual(await db.isStreamUnlisted(oldRun), true);
        assert.strictEqual(await db.isStreamUnlisted(show), false);
        assert.strictEqual(await liveNow(), 1, 'live counts leave it out');
        const digestLive = await get('/api/home/digest');
        assert.ok(digestLive.includes('A real show'), 'the digest works');
        assert.ok(!digestLive.includes('Secret agent run') && !digestLive.includes('Old agent run'), 'the digest does not name it while it runs');
        const docLive = await searchDoc(ann);
        assert.ok(!docLive.includes('Secret agent run'), 'the Search document has no title of it');
        assert.strictEqual(JSON.parse(docLive).facets.live, false, 'and does not mark the channel live');
        assert.strictEqual(await events.envelopeFor('started', secret), null, 'no live.stream.started for it');
        // Its slot made unlisted on air (streaming/unlisted.js changed → stream-events leave): the start was never told.
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [desk]);
        assert.strictEqual(await events.envelopeFor('ended', secret, { leaving: true }), null, 'no live.stream.ended (leaving) for a start never told');
        await db.run('UPDATE managed_streams SET unlisted = false WHERE id = ?', [desk]);
        // Its number opens nothing for a stranger or another member; its streamer still reads it.
        assert.strictEqual(await statusOf(`/api/streams/${show}`), 200, 'a listed stream answers by number');
        for (const tail of byNumber) {
            assert.strictEqual(await statusOf(`/api/streams/${secret}${tail}`), 404, `GET /api/streams/:id${tail}: not for a stranger`);
            assert.strictEqual(await statusOf(`/api/streams/${secret}${tail}`, bob), 404, `GET /api/streams/:id${tail}: not for another member`);
            assert.strictEqual(await statusOf(`/api/streams/${oldRun}${tail}`), 404, `GET /api/streams/:id${tail}: nor an agent slot without its row`);
        }
        assert.strictEqual(await statusOf(`/api/streams/${secret}/history`, ann), 200, 'its streamer reads it');
        assert.strictEqual(await statusOf(`/api/streams/${secret}/pips`, ann), 200);
        assert.strictEqual(await require('../server/media-proxy/hidden-streams').isHidden(secret), true, 'its pieces stay off the public pages');

        // After it ends.
        await end(secret); await end(show); await end(oldRun);
        assert.strictEqual(await events.envelopeFor('ended', secret), null, 'no live.stream.ended for a start never told');
        const recent = await get('/api/streams/recent');
        assert.ok(recent.includes('A real show'), 'recent works');
        assert.ok(!recent.includes('Secret agent run') && !recent.includes('Old agent run'), 'recent does not name it');
        const digest = await get('/api/home/digest');
        assert.ok(digest.includes('A real show'), 'the digest lists who streamed');
        assert.ok(!digest.includes('Secret agent run'), 'the digest has no title of it');
        const d = JSON.parse(digest);
        assert.deepStrictEqual(d.streamed.map((r) => r.username), ['showbob'], 'who streamed: not the private agent stream (its times neither)');
        assert.deepStrictEqual(d.liveNow.length || 0, 0);
        assert.ok(!(await searchDoc(ann)).includes('Secret agent run'), 'the Search document, after');

        // Unlisted is not public either.
        const row = await agentService.getByManagedStreamId(desk);
        await agentService.setVisibility(row, 'unlisted');
        assert.strictEqual(await listed(secret), false, 'unlisted agent stream: not listed');

        // Made public, it is a listed stream like any other; private again, it leaves.
        assert.strictEqual(await hiddenStreams.isHidden(secret), true, 'kept: hidden while unlisted');
        published.length = 0;
        await agentService.setVisibility(await agentService.getByManagedStreamId(desk), 'public');
        assert.strictEqual(await listed(secret), true, 'a public agent stream is listed');
        assert.ok((await get('/api/streams/recent')).includes('Secret agent run'), 'and in recent');
        assert.strictEqual(await statusOf(`/api/streams/${secret}/history`), 200, 'and answers by number');
        assert.strictEqual(await hiddenStreams.isHidden(secret), false, 'the public pages hear it at once, not after the kept minute');
        assert.ok(published.some((p) => p.uid === ann && p.doc.includes('Secret agent run')), 'Search is sent the document with it at once');
        published.length = 0;
        await agentService.setVisibility(await agentService.getByManagedStreamId(desk), 'private');
        assert.strictEqual(await listed(secret), false, 'private again: off the lists');
        assert.ok(!(await get('/api/streams/recent')).includes('Secret agent run'));
        assert.strictEqual(await hiddenStreams.isHidden(secret), true, 'private again: off the public pages at once');
        assert.ok(published.some((p) => p.uid === ann && !p.doc.includes('Secret agent run')), 'and Search is sent the document without it at once');

        // Deleting the slot does not put its sessions back on the lists.
        await db.deleteManagedStream(desk, ann);
        assert.strictEqual((await db.get('SELECT managed_stream_id FROM streams WHERE id = ?', [secret])).managed_stream_id, null, 'the session is unlinked');
        assert.strictEqual(await listed(secret), false, 'and stays off the lists');
        assert.strictEqual(await db.isStreamUnlisted(secret), true);
        assert.ok(!(await get('/api/streams/recent')).includes('Secret agent run'));
        assert.ok(!(await searchDoc(ann)).includes('Secret agent run'));
        for (const tail of byNumber) assert.strictEqual(await statusOf(`/api/streams/${secret}${tail}`), 404, `deleted slot: GET /api/streams/:id${tail} still not for a stranger`);
        assert.strictEqual(await statusOf(`/api/streams/${secret}/history`, ann), 200, 'its streamer still reads it');

        // A start that was told (a public agent stream; a listed one) is closed by "ended" when its slot is made
        // unlisted on air; one never told (unlisted from its start) is not.
        const dan = await mk('pubdan');
        const pubDesk = await agentSlot(dan, '3C', 'public');
        const pubRun = await live(dan, pubDesk, 'Public agent run');
        assert.strictEqual((await events.envelopeFor('started', pubRun)).event_type, 'live.stream.started', 'a public agent stream is told');
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [pubDesk]);
        assert.strictEqual((await events.envelopeFor('ended', pubRun, { leaving: true })).event_type, 'live.stream.ended', 'its start told: leaving tells "ended"');
        const quietSlot = Number((await db.run("INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, unlisted, created_at, updated_at) VALUES (?, 'quiet', 'quiet', 'webrtc', ?, true, ov_now(), ov_now()) RETURNING id",
            [bob, 'q'.repeat(40)])).lastInsertRowid);
        const quietRun = await live(bob, quietSlot, 'Quiet run');
        assert.strictEqual(await events.envelopeFor('started', quietRun), null, 'unlisted from its start: not told');
        assert.strictEqual(await events.envelopeFor('ended', quietRun, { leaving: true }), null, 'so no "ended" when it is made unlisted again on air');
        console.log('agent-streams-private-lists: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
