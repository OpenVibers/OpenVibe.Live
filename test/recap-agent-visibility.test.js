'use strict';
// An after-show report of an agent stream's session (migration 0027) answers only whom the agent stream's page answers:
// rundown/visibility.effective asks the agent stream's visibility. On the real schema and over HTTP:
//   - private or unlisted, its report is 404 to a stranger and to another account, even when the streamer's Rundown
//     default is "Anyone with the link" and no recording says otherwise; its owner still reads it;
//   - an agent slot with no agent_streams row reads as private; a public agent stream and a normal stream answer as before;
//   - made private while the report is being built: the report is not sent;
//   - a failed read of the agent stream is Only me, never Everyone;
//   - the Rundown episode page's fresh read follows the same rule.
//   node --import ./test/helpers/pg-preload.mjs test/recap-agent-visibility.test.js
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
    auth.optionalAuth = async (req, res, next) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; next(); };
    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        return Number((await db.getUserByUsername(username)).id);
    };
    const ann = await mk('recapagentann'), bob = await mk('recapagentbob');
    // Ann's Rundown default is "Anyone with the link": the report's own audience lets a stream number in.
    await db.run("INSERT INTO rundown_prefs (user_id, default_audience) VALUES (?, 'link')", [ann]);
    let n = 0;
    const agentSlot = async (visibility) => {
        n += 1;
        const id = Number((await db.run("INSERT INTO managed_streams (user_id, title, kind, public_id) VALUES (?, 'Agent desk', 'agent', ?) RETURNING id", [ann, `ags_01J0000000000000000000RC${n}`])).lastInsertRowid);
        if (visibility) await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites, started_at) VALUES (?, '{}'::jsonb, ?, 'watch', 'ended', '[]'::jsonb, now())", [id, visibility]);
        return id;
    };
    const session = async (slot, title) => {
        const id = Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at, ended_at, duration_seconds, created_at)
            VALUES (?, ?, ?, 'webrtc', 0, ov_now(), ov_now(), 7200, ov_now()) RETURNING id`, [ann, slot, title])).lastInsertRowid);
        await db.run('INSERT INTO rundown_episodes (stream_id, user_id, title, vod_id, aired_at) VALUES (?, ?, ?, ?, ov_now())', [id, ann, title, id + 9000]);
        return id;
    };
    const privateSlot = await agentSlot('private');
    const privateRun = await session(privateSlot, 'Private agent run');
    const unlistedRun = await session(await agentSlot('unlisted'), 'Unlisted agent run');
    const rowlessRun = await session(await agentSlot(null), 'Rowless agent run');
    const publicRun = await session(await agentSlot('public'), 'Public agent run');
    const normalRun = await session(null, 'A real show');

    // Media knows no recording of any of them, so nothing there makes the report stricter.
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 });
    media.getVod = async (id) => ({ id, visibility: 'public' });
    const recap = require('../server/recap/recap');
    let duringBuild = null;
    recap.getRecap = async (id) => {
        if (duringBuild) await duringBuild(id);
        const s = await db.get('SELECT title FROM streams WHERE id = ?', [id]);
        return { stream_id: id, stream: { id, title: s.title }, streamer: { id: ann }, headline: s.title };
    };
    recap.listRecaps = async () => [];
    // The readers take the report with what it was read from (recap.storedRecap) and serve it only while it is still stored
    // so after their waits (recap.unchangedSince): this stand-in is never rewritten.
    recap.storedRecap = async (id) => { const report = await recap.getRecap(id); return report ? { id: Number(id), json: 'stand-in', report } : null; };
    recap.unchangedSince = async () => true;
    // The report page checks the report and its "more" rows in one read right before it answers (recap.settledNow).
    recap.settledNow = async (_stored, rows) => ({ unchanged: true, rows });

    const app = express();
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const ask = async (id, as = null) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/recap/${id}`, { headers: as ? { 'x-test-user': String(as) } : {} });
        return { status: r.status, body: await r.text(), cache: r.headers.get('cache-control') || '' };
    };
    const visibility = require('../server/rundown/visibility');
    try {
        for (const [id, what] of [[privateRun, 'private'], [unlistedRun, 'unlisted'], [rowlessRun, 'row-less']]) {
            for (const as of [null, bob]) {
                const r = await ask(id, as);
                assert.strictEqual(r.status, 404, `a ${what} agent session's report is 404 to ${as ? 'another account' : 'a signed-out reader'}`);
                assert.ok(!/agent run/.test(r.body), `and names nothing of the ${what} one`);
            }
            assert.strictEqual((await visibility.effective(id)).audience, 'private', `effective() is Only me for the ${what} one`);
            const mine = await ask(id, ann);
            assert.strictEqual(mine.status, 200, `its owner still reads the ${what} one`);
            assert.match(mine.cache, /no-store/, 'privately');
        }
        assert.strictEqual((await ask(publicRun)).status, 200, 'a public agent stream answers as before');
        assert.strictEqual((await ask(normalRun)).status, 200, 'a normal stream answers as before');
        assert.strictEqual((await visibility.effective(normalRun)).audience, 'link', 'and keeps its own audience');

        // Made private while its report was being built: the stranger is sent nothing.
        duringBuild = async () => { await db.run("UPDATE agent_streams SET visibility = 'private' WHERE managed_stream_id = (SELECT managed_stream_id FROM streams WHERE id = ?)", [publicRun]); };
        const late = await ask(publicRun);
        duringBuild = null;
        assert.strictEqual(late.status, 404, 'made private during the read: 404');
        assert.ok(!/Public agent run/.test(late.body), 'with no title');
        await db.run("UPDATE agent_streams SET visibility = 'public' WHERE managed_stream_id = (SELECT managed_stream_id FROM streams WHERE id = ?)", [publicRun]);

        // A failed read of the agent stream is not Everyone.
        const realGet = db.get;
        db.get = async (sql, params) => { if (/agent_streams av/.test(sql)) throw new Error('connection lost'); return realGet(sql, params); };
        try {
            assert.strictEqual(await visibility.agentAudience(normalRun), null, 'a failed read answers null');
            assert.strictEqual((await visibility.effective(normalRun)).audience, 'private', 'and effective() fails closed');
            assert.strictEqual((await ask(normalRun)).status, 404, 'so the report is not sent');
        } finally { db.get = realGet; }

        // The Rundown episode page's fresh read (it composes the audience itself) follows the agent stream too.
        const read = require('../server/rundown/read');
        assert.strictEqual(await read.episode(privateRun, { viewer: null, fresh: true }), null, 'a private agent session has no episode for a stranger');
        assert.strictEqual(await read.episode(privateRun, { viewer: null }), null, 'nor on the ordinary read');
        assert.ok(await read.episode(publicRun, { viewer: null, fresh: true }), 'a public agent session still has one');
        assert.ok(await read.episode(privateRun, { viewer: { userId: ann }, fresh: true }), 'and its owner sees the private one');
        console.log('recap agent visibility: a non-public agent session\'s report and episode answer only its owner');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
