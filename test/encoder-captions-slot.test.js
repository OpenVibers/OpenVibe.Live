'use strict';
// The Captions switch of a slot streamed from OBS or an encoder (migration 0121, server/ai/encoder-captions.js), on the
// migrated database and the real /api/streams routes: off to begin with; the owner turns it on and off with the slot's
// own PUT; staff cannot (the streamer's words); only the owner's reading carries it (the channel page's slots leave it
// out); GET /managed offers it only with LIVE_CAPTIONS and the live transcript on; the live stream's row is read per
// line, so a running stream follows the switch and one that ended sends nothing.
//   node test/encoder-captions-slot.test.js
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const who = async (req) => (req.headers['x-test-user'] ? db.getUserById(Number(req.headers['x-test-user'])) : null);
auth.requireAuth = async (req, res, next) => { req.user = await who(req); if (!req.user) return res.status(401).json({ error: 'Authentication required' }); next(); };
auth.optionalAuth = async (req, _res, next) => { req.user = await who(req); next(); };
const config = require('../server/config');
const captions = require('../server/ai/encoder-captions');
const { publicManagedStream } = require('../server/web/serializers');
require('../server/ai/transcribe').available = () => true;   // the local decoder, as on a server that has it

let server;
(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (931, 'obsfolk', 'Obs', 'x', 'streamer'), (932, 'staffer', 'Staff', 'x', 'admin')").run();
    await db.ensureChannel(931);
    const chan = await db.getChannelByUserId(931);
    const slotId = Number((await db.createManagedStream({ user_id: 931, channel_id: chan.id, title: 'OBS', slug: 'obs', protocol: 'rtmp', streaming_method: 'rtmp', stream_key: 'k931' })).lastInsertRowid);
    const sid = Number((await db.run("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live) VALUES (931, ?, 'on air', 'rtmp', 1) RETURNING id", [slotId])).lastInsertRowid);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const call = async (method, path, { user, body } = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method,
            headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}) },
            body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const stored = async () => (await db.get('SELECT encoder_captions FROM managed_streams WHERE id = ?', [slotId])).encoder_captions;

    try {
        assert.strictEqual(await stored(), false, 'off to begin with');

        // Offered only with LIVE_CAPTIONS and the live transcript (the admin's ai_timeline_enabled).
        config.captions.enabled = false;
        assert.strictEqual((await call('GET', '/streams/managed', { user: 931 })).body.encoder_captions_offered, false, 'not without LIVE_CAPTIONS');
        config.captions.enabled = true;
        await db.setSetting('ai_timeline_enabled', 'false');
        assert.strictEqual((await call('GET', '/streams/managed', { user: 931 })).body.encoder_captions_offered, false, 'not without the live transcript');
        await db.setSetting('ai_timeline_enabled', 'true');
        await db.setSetting('ai_transcription_enabled', 'true');
        const mine = await call('GET', '/streams/managed', { user: 931 });
        assert.strictEqual(mine.body.encoder_captions_offered, true, 'offered with both');
        assert.strictEqual(mine.body.managed_streams.find((m) => m.id === slotId).encoder_captions, false, 'the owner reads it');

        // Staff may edit a slot, but not this: it is the streamer's words.
        const staff = await call('PUT', `/streams/managed/${slotId}`, { user: 932, body: { encoder_captions: true } });
        assert.strictEqual(staff.status, 403, 'staff cannot turn captions on');
        assert.strictEqual(await stored(), false);

        // The owner turns it on through the slot's own PUT.
        const on = await call('PUT', `/streams/managed/${slotId}`, { user: 931, body: { encoder_captions: true } });
        assert.strictEqual(on.status, 200);
        assert.strictEqual(on.body.managed_stream.encoder_captions, true);
        assert.strictEqual(await stored(), true, 'kept for the slot');

        // Only the owner's reading carries it: the channel page's slot shape leaves it out.
        const row = await db.getManagedStreamById(slotId);
        assert.ok(!('encoder_captions' in publicManagedStream(row)), 'not in the public slot');

        // The running stream follows it at the next line: the real row is read, no restart.
        const relayed = [];
        const stopped = [];
        captions._hooks({ relay: (id, cue, opts) => relayed.push({ id, cue, opts }), studio: () => false, stop: (id) => stopped.push(id) });
        const seg = () => ({ offsetSec: 0, endedAtMs: Date.now() - 1000 });
        const tx = { ok: true, language: 'en', segments: [{ start: 8, end: 9.5, text: 'hello there' }] };
        const stream = { id: sid, user_id: 931 };
        assert.deepStrictEqual(await captions.fromSegment(stream, seg(), tx, { language: 'en', segmentSec: 10 }), { sent: 1, late: 0 });
        assert.deepStrictEqual([relayed[0].id, relayed[0].cue.text, relayed[0].cue.lang, relayed[0].opts.owner], [sid, 'hello there', 'en', 931]);

        // Off: stops now (what waits for the restreams is dropped), and the next line does not go.
        const off = await call('PUT', `/streams/managed/${slotId}`, { user: 931, body: { encoder_captions: false } });
        assert.strictEqual(off.status, 200);
        assert.deepStrictEqual(stopped, [sid], 'the live stream\'s waiting lines are dropped at once');
        assert.deepStrictEqual(await captions.fromSegment(stream, seg(), tx, { segmentSec: 10 }), { sent: 0, late: 0 }, 'off: nothing');

        // On again, then the stream ends: nothing more.
        await call('PUT', `/streams/managed/${slotId}`, { user: 931, body: { encoder_captions: 'true' } });
        assert.strictEqual((await captions.fromSegment(stream, seg(), tx, { segmentSec: 10 })).sent, 1, 'on again');
        await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [sid]);
        assert.deepStrictEqual(await captions.fromSegment(stream, seg(), tx, { segmentSec: 10 }), { sent: 0, late: 0 }, 'an ended stream sends nothing');
        assert.strictEqual(relayed.length, 2);
        captions._hooks(null);
    } finally {
        server.close();
    }
    console.info('encoder-captions-slot: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
