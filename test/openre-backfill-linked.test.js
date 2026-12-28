'use strict';
// After a restart (server/openre/recording-link.js backfill, a minute after boot) Live asks OpenRestream and Media only
// about the mirrored sessions whose recording is not yet a closed part of their stream's history. On the real schema,
// with OpenRestream and Media as stand-ins that count their calls:
//   - a session whose stream already has a closed part costs no OpenRestream read, no Media PUT and no Media read;
//   - one without it is linked as before (filed, read, its part noted), and after the next restart it is skipped too;
//   - linking an ended session whose VOD is already a closed part of its stream (the end event, the 15-minute relink)
//     files nothing and reads nothing, and counts as linked; an open part or another VOD's part does not count;
//   - a history read that fails is not taken for "linked": the link goes on as before.
//   node test/openre-backfill-linked.test.js
const assert = require('assert');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = () => {};
console.error = () => {};

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    await db.createUser({ username: 'orebot', email: 'orebot@x', password_hash: 'x', display_name: 'orebot', stream_key: 'orebot'.padEnd(32, '0') });
    const owner = (await db.getUserByUsername('orebot')).id;
    const LIVE_AT = '2026-12-20T10:00:00Z', ENDED_AT = '2026-12-20T10:30:00Z';
    let n = 0;
    const ended = async (vodId, part = null) => {
        const sid = Number((await db.run(`INSERT INTO streams (user_id, title, protocol, is_live, started_at, ended_at)
            VALUES (?, 'robot', 'webrtc', 0, '2026-12-20 10:00:00', '2026-12-20 10:30:00') RETURNING id`, [owner])).lastInsertRowid);
        const session = `ses_TEST${String(++n).padStart(22, '0')}`;
        await db.run(`INSERT INTO openre_sessions (session_id, stream_id, state, revision, started_at, ended_at, updated_at)
            VALUES (?, ?, 'ended', 2, ?, ?, ov_now())`, [session, sid, LIVE_AT, ENDED_AT]);
        if (part) await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail) VALUES (?, 'part', 0, ?, ?, '{"part":1}')`,
            [sid, part.end, part.vod]);
        answers[session] = { id: session, state: 'ended', live_at: LIVE_AT, ended_at: ENDED_AT,
            recording: { state: 'finalized', mode: 'vod', media: { app: 'live', vod_id: String(vodId) } } };
        return { session_id: session, stream_id: sid };
    };

    const answers = {};
    const calls = { read: [], put: [], get: [] };
    const client = require('../server/openre/openre-client');
    client.enabled = () => true;
    client.getSession = async (id) => { calls.read.push(id); return answers[id] || null; };
    const media = require('../server/media-client');
    const filed = {};
    media.updateVod = async (id, fields) => { calls.put.push(id); filed[id] = fields.stream_id; return { vod: { id } }; };
    media.getVod = async (id) => { calls.get.push(id); return { id, stream_id: filed[id], status: 'ready', readiness: { playable: true } }; };
    require('../server/streaming/recordings').soon = () => {};
    require('../server/streaming/first-media').note = async () => {};
    const link = require('../server/openre/recording-link');
    const reset = () => { calls.read.length = 0; calls.put.length = 0; calls.get.length = 0; };

    const done = await ended(6845, { vod: 6845, end: 1800 });          // linked before the restart
    const fresh = await ended(6850);                                    // not linked yet
    const open = await ended(6860, { vod: 6860, end: null });           // a part still open

    let failures = 0;
    const check = async (label, fn) => { try { await fn(); quiet('  ✓', label); } catch (e) { failures++; quiet('  ✗', label, '\n     ', e.message); } };

    await check('after a restart only the sessions without a closed part are asked about', async () => {
        reset();
        await link.backfill();
        assert.ok(!calls.read.includes(done.session_id), 'no OpenRestream read for the linked session');
        assert.ok(!calls.put.includes('6845') && !calls.get.includes('6845'), 'no Media PUT or read for it');
        assert.ok(calls.read.includes(fresh.session_id) && calls.read.includes(open.session_id));
        assert.deepStrictEqual(calls.put.sort(), ['6850', '6860']);
    });
    await check('the newly linked session has its closed part, so the next restart skips it too', async () => {
        const part = await db.get("SELECT end_sec FROM stream_history WHERE stream_id = ? AND kind = 'part' AND vod_id = 6850", [fresh.stream_id]);
        assert.ok(part && part.end_sec != null);
        link._reset();
        reset();
        await link.backfill();
        assert.deepStrictEqual(calls.read, [], 'every stream has its closed part now');
        assert.deepStrictEqual(calls.put, []);
    });
    await check('an ended session whose VOD is a closed part is linked without filing or reading', async () => {
        link._reset();
        reset();
        assert.strictEqual(await link.linkSession(done), '6845');
        assert.deepStrictEqual(calls.put, [], 'no Media PUT');
        assert.deepStrictEqual(calls.get, [], 'no Media read');
        assert.strictEqual(link.linked(done.session_id), true);
        await link.linkSession(done);
        assert.strictEqual(calls.read.length, 2, 'asked again, it is still only OpenRestream\'s read (the end event passes the session in)');
        assert.deepStrictEqual(calls.put, []);
    });
    await check('a closed part of another VOD does not count', async () => {
        const other = await ended(6870, { vod: 6871, end: 1800 });
        link._reset();
        reset();
        assert.strictEqual(await link.linkSession(other), '6870');
        assert.deepStrictEqual(calls.put, ['6870']);
    });
    await check('a history read that fails is not taken for linked', async () => {
        link._reset();
        reset();
        const get = db.get;
        db.get = async (sql, params) => { if (/FROM stream_history WHERE stream_id = \? AND kind = 'part' AND vod_id/.test(sql)) throw new Error('database away'); return get(sql, params); };
        try { await link.linkSession(done); } finally { db.get = get; }
        assert.deepStrictEqual(calls.put, ['6845'], 'filed as before');
    });

    quiet(failures ? `\n${failures} failed` : '\nopenre backfill: a linked recording is not filed again after a restart');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
