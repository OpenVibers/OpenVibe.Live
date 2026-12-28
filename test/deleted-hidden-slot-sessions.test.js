'use strict';
/**
 * Migration 0081: the sessions of hidden slots deleted before #1931 stay hidden. A private or unlisted agent stream's
 * slot (and an unlisted slot before migration 0079) was deleted by unlinking its sessions, and the agent row went with
 * it: the sessions read as listed and their pictures answered anyone. The migration marks kept_unlisted every session
 * with no slot whose start Live never told (no stream_dataset_eligibility row), among the sessions started while Live
 * wrote those rows. Public sessions of deleted slots stay listed; sessions outside those rows are left as they are.
 *
 *   node test/deleted-hidden-slot-sessions.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-deleted-hidden-'));
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.optionalAuth = async (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) req.user = u;
    next();
};
const lookups = require('../server/media-proxy/lookups');
lookups.publicVodsForStreams = async () => new Map();
const liveThumbs = require('../server/media-proxy/live-thumbs');
const streamEvents = require('../server/events/stream-events');

const OWNER = 41;
const jpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(4000, 7)]);
const MIGRATION = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0081_deleted_hidden_slot_sessions_kept.sql'), 'utf8');
const migrate = () => db.run(MIGRATION.split('\n').filter((l) => !l.startsWith('--')).join('\n'));

(async () => {
    await db.initDb();
    assert.match(MIGRATION, /^-- phase: migrate\n/, 'a migrate-phase migration');
    await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (?, 'kept_owner', 'kept_owner', 'kept_owner@example.test', 'x', 'streamer', '2025-01-01 00:00:00')`, [OWNER]);
    const ch = await db.ensureChannel(OWNER);
    let n = 0;
    const session = async ({ kind = 'normal', unlisted = false, agent = null } = {}) => {
        n++;
        const msId = Number((await db.run(`INSERT INTO managed_streams (user_id, channel_id, title, protocol, kind, unlisted, stream_key, public_id, slug)
            VALUES (?, ?, 'S', 'webrtc', ?, ?, ?, ?, ?) RETURNING id`,
        [OWNER, ch.id, kind, unlisted, kind === 'agent' ? null : `key${n}`.padEnd(40, 'x'),
            kind === 'agent' ? `ags_01J${String(n).padStart(23, '0')}` : null, unlisted ? `hidden-${n}` : null])).lastInsertRowid);
        if (agent) await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility) VALUES (?, '{}'::jsonb, ?)", [msId, agent]);
        const sid = Number((await db.createStream({ user_id: OWNER, channel_id: ch.id, managed_stream_id: msId, title: `T${n}`, protocol: 'webrtc' })).lastInsertRowid);
        await liveThumbs.saveLiveThumbnail(sid, jpeg);   // and the first frame kept from it
        await db.endStream(sid, 'streamer');
        return { msId, sid };
    };
    // How a release before #1931 deleted an agent slot (and one before 0079 an unlisted slot): the sessions are
    // unlinked by the foreign key, the agent row goes with the slot, nothing is kept.
    const deleteTheOldWay = (s) => db.run('DELETE FROM managed_streams WHERE id = ?', [s.msId]);
    const told = async (s) => Boolean(await db.get('SELECT 1 FROM stream_dataset_eligibility WHERE stream_id = ?', [s.sid]));
    const kept = async (s) => (await db.get('SELECT kept_unlisted FROM streams WHERE id = ?', [s.sid])).kept_unlisted === true;

    // Before Live wrote the rows (events off): nothing to go on. With no rows at all, the migration marks nothing.
    const early = await session({ kind: 'agent', agent: 'private' });
    await deleteTheOldWay(early);
    await migrate();
    assert.strictEqual(await kept(early), false, 'no rows at all: nothing is marked');

    // Events on, as in production: the real hook writes a row for every start it tells.
    streamEvents.init({ eventsUrl: 'http://127.0.0.1:9/events', clientSecret: 'test-secret', fetchImpl: async () => { throw new Error('offline'); }, intervalMs: 3600000 });
    const pub = await session();
    const agentPrivate = await session({ kind: 'agent', agent: 'private' });
    const agentUnlisted = await session({ kind: 'agent', agent: 'unlisted' });
    const agentNoRow = await session({ kind: 'agent' });
    const unlistedSlot = await session({ unlisted: true });
    const agentPublic = await session({ kind: 'agent', agent: 'public' });
    const linked = await session({ kind: 'agent', agent: 'private' });   // its slot stays
    const pubLast = await session();
    streamEvents._reset();
    const late = await session({ kind: 'agent', agent: 'private' });   // after the last row: events off again
    assert.deepStrictEqual(await Promise.all([pub, agentPrivate, agentUnlisted, agentNoRow, unlistedSlot, agentPublic, pubLast].map(told)),
        [true, false, false, false, false, true, true], 'the hook tells public starts only');
    for (const s of [pub, agentPrivate, agentUnlisted, agentNoRow, unlistedSlot, agentPublic, pubLast, late]) await deleteTheOldWay(s);

    const express = require('express');
    const app = express();
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const picture = async (s, user) => (await fetch(`http://127.0.0.1:${server.address().port}/api/thumbnails/first-${s.sid}.jpg`,
        { redirect: 'manual', headers: user ? { 'x-test-user': String(user) } : {} })).status;
    const hiddenOnes = [agentPrivate, agentUnlisted, agentNoRow, unlistedSlot];
    try {
        for (const s of hiddenOnes) assert.strictEqual(await picture(s), 200, `before: ${s.sid} reads public once its slot is gone`);

        await migrate();

        // The hidden ones are hidden again: off the lists, and their pictures answer only their streamer.
        for (const s of hiddenOnes) {
            assert.strictEqual(await kept(s), true, `${s.sid} is kept unlisted`);
            assert.strictEqual(await db.isStreamUnlisted(s.sid), true, `${s.sid} reads unlisted`);
            assert.strictEqual(await picture(s), 404, `${s.sid}: no picture signed out`);
            assert.strictEqual(await picture(s, OWNER), 200, `${s.sid}: its streamer still sees it`);
        }
        const listed = await db.all(`SELECT s.id FROM streams s WHERE s.user_id = ? AND ${db.listedSql('s')} ORDER BY s.id`, [OWNER]);
        assert.deepStrictEqual(listed.map((r) => Number(r.id)), [early, pub, agentPublic, pubLast, late].map((s) => s.sid),
            'what stays listed: the public ones and the ones outside the rows');
        assert.strictEqual(await db.isStreamUnlisted(linked.sid), true, 'a session whose slot exists is hidden by its slot');

        // A public session of a deleted slot keeps its picture; sessions outside the rows are left as they were.
        for (const s of [pub, agentPublic, pubLast]) {
            assert.strictEqual(await kept(s), false, `${s.sid}: told public, stays listed`);
            assert.strictEqual(await picture(s), 200, `${s.sid}: its picture still answers`);
        }
        for (const s of [early, late, linked]) assert.strictEqual(await kept(s), false, `${s.sid}: nothing to go on, left as it is`);

        // Running it again changes nothing.
        await migrate();
        assert.deepStrictEqual(await Promise.all([...hiddenOnes, pub, agentPublic, early, late].map(kept)), [true, true, true, true, false, false, false, false]);
    } finally {
        server.close();
    }
    process.stdout.write('deleted-hidden-slot-sessions: sessions of hidden slots deleted before #1931 stay hidden\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e && e.stack || e}\n`); process.exit(1); });
