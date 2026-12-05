'use strict';
// The account's recording visibility for every slot (2026-12-05, the owner: "make it so you can change this globally for
// your account … in your OpenVibe live dashboard rather than just being per stream slot"):
//   - a new slot has no visibility of its own (migration 0047 drops the 'public' default) and follows the account;
//   - PUT /channel with apply_to_slots sets the account's and clears every slot's own, so all follow it;
//   - a slot can still pick its own, and "account" (or empty) sets it back to following;
//   - the recorder resolves a following slot to the account's value.
//   node test/account-recording-visibility.test.js
const assert = require('assert');
const http = require('http');
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const UID = 4711;
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${UID}, 'visacct', 'Vis', 'v@x', 'x', 'streamer')`).run();
    const channel = await db.ensureChannel(UID);
    const makeSlot = (title) => db.createManagedStream({ user_id: UID, channel_id: channel.id, title, protocol: 'webrtc', stream_key: `${title}k`.repeat(32).slice(0, 32) })
        .then((r) => Number(r.lastInsertRowid || r.id));
    const a = await makeSlot('alpha');
    const b = await makeSlot('beta');
    const slot = (id) => db.get('SELECT default_vod_visibility, default_clip_visibility FROM managed_streams WHERE id = ?', [id]);
    assert.deepStrictEqual(await slot(a), { default_vod_visibility: null, default_clip_visibility: null }, 'a new slot has none of its own');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/streams`;
    const call = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-test-user': String(UID) }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    try {
        // A slot picks its own, then the account is saved for every slot.
        assert.strictEqual((await call('PUT', `/managed/${b}`, { default_vod_visibility: 'private' })).status, 200);
        assert.strictEqual((await slot(b)).default_vod_visibility, 'private');
        const saved = await call('PUT', '/channel', { default_vod_visibility: 'unlisted', default_clip_visibility: 'unlisted', apply_to_slots: 1 });
        assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
        assert.strictEqual(saved.body.slots_following, 2, 'both slots follow now');
        assert.strictEqual(saved.body.channel.default_vod_visibility, 'unlisted');
        assert.deepStrictEqual(await slot(b), { default_vod_visibility: null, default_clip_visibility: null }, 'its own choice is cleared');
        assert.strictEqual(await db.resolveStreamVodVisibility({ managed_stream_id: a, user_id: UID }), 'unlisted', 'the recorder uses the account');
        assert.strictEqual(await db.resolveStreamClipVisibility({ managed_stream_id: b, user_id: UID }), 'unlisted');
        // Saving the account without apply_to_slots leaves slots' own choices alone.
        await call('PUT', `/managed/${a}`, { default_clip_visibility: 'public' });
        await call('PUT', '/channel', { default_clip_visibility: 'private' });
        assert.strictEqual((await slot(a)).default_clip_visibility, 'public', 'without apply_to_slots a slot keeps its own');
        assert.strictEqual(await db.resolveStreamClipVisibility({ managed_stream_id: a, user_id: UID }), 'public');
        // "account" puts a slot back to following.
        await call('PUT', `/managed/${a}`, { default_clip_visibility: 'account' });
        assert.strictEqual((await slot(a)).default_clip_visibility, null);
        assert.strictEqual(await db.resolveStreamClipVisibility({ managed_stream_id: a, user_id: UID }), 'private', 'following the account again');
    } finally {
        server.close();
    }
    process.stdout.write('account recording visibility: new slots follow, saving for every slot clears their own, a slot can choose again\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
