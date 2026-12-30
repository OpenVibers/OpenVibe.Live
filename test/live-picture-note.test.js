'use strict';
/**
 * The streamer's private 18+ note (server/ai/live-picture-note.js), with invented Vision answers:
 *   - Vision's first look reviewed as fine-with-nudity on a public stream without 18+ opens one note, once per stream (a later picture, or a
 *     second answer, never opens it again); nothing is changed on the stream until the owner presses;
 *   - GET /api/live-pictures/note answers only the caller's own live streams, and on: false while the switch is not on;
 *   - POST …/note/:id: 404 for anybody but the owner (staff too), 400 for an unknown answer, 409 once answered;
 *     'mark' sets is_nsfw on the stream and 18+ on its slot (Mature and the label are one setting) in one step: a slot
 *     write that fails leaves the note open and nothing marked, and pressing again works; 'fine' changes nothing
 *     on the stream and staff see it beside Vision's review in GET /api/admin/live-pictures/notes.
 *
 *   node test/live-picture-note.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-picture-note-'));
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
// Signed in as x-test-user, the way the other route tests do it.
auth.requireAuth = async (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    req.user = id ? await db.getUserById(id) : null;
    return req.user ? next() : res.status(401).json({ error: 'Sign in' });
};
let reviewN = 0;
// Vision's first look, invented: the dry run (send: false) is doubtful, else reviewed as fine with nudity.
require('../server/ai/review-client').reviewImage = async ({ send }) => (send === false
    ? { first_look: { outcome: 'doubtful', score: 0.6, cost_usd: 0 } }
    : { first_look: { outcome: 'reviewed', score: 0.6, cost_usd: 0.002 }, category: 'fine', review: { id: `vir_n${++reviewN}`, category: 'fine', cue: 'image:nudity', cost_usd: 0.002 } });
require('../server/utils/notify').upsertNotification = async () => true;
const llm = require('../server/ai/llm');
llm.isEnabled = async () => true;
llm.bulkWithinBudget = async () => true;

const check = require('../server/ai/live-picture-check');

(async () => {
    await db.initDb();
    const OWNER = 51, OTHER = 52, STAFF = 53;
    for (const [id, name, role] of [[OWNER, 'lpn_owner', 'streamer'], [OTHER, 'lpn_other', 'streamer'], [STAFF, 'lpn_staff', 'admin']]) {
        await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
            VALUES (?, ?, ?, ?, 'x', ?, '2025-01-01 00:00:00')`, [id, name, name, `${name}@example.test`, role]);
    }
    const ch = await db.ensureChannel(OWNER);
    const stream = async () => {
        const msId = Number((await db.run(`INSERT INTO managed_streams (user_id, channel_id, title, protocol, stream_key)
            VALUES (?, ?, 'Slot', 'webrtc', ?) RETURNING id`, [OWNER, ch.id, `k${Math.random().toString(36).slice(2)}`.padEnd(40, 'x')])).lastInsertRowid);
        const id = Number((await db.createStream({ user_id: OWNER, channel_id: ch.id, managed_stream_id: msId, title: 'Night walk', protocol: 'webrtc' })).lastInsertRowid);
        return { id, msId };
    };
    const file = path.join(process.env.DATA_DIR, 'frame.jpg');
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(3000, 7)]));
    const row = (id) => db.get('SELECT is_nsfw, picture_note, picture_note_review FROM streams WHERE id = ?', [id]);
    let t = 1e12;
    const next = () => (t += 11 * 60 * 1000);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/live-pictures', require('../server/ai/live-picture-note').router);
    app.use('/api/admin', require('../server/admin/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const call = async (method, p, user, body) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method,
            headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => null) };
    };

    // ── The switch is not on: the page is told to stop asking, and no note is opened by a dry run ──
    const a = await stream();
    let r = await call('GET', '/api/live-pictures/note', OWNER);
    assert.deepStrictEqual(r.body, { on: false, notes: [] }, 'off: no notes and on: false');
    await db.run("UPDATE site_settings SET value = 'count' WHERE key = 'live_picture_check'");
    assert.strictEqual(await check.noteThumbnail(a.id, file, next()), 'counted');
    assert.strictEqual((await row(a.id)).picture_note, null, 'a dry run opens no note');

    // ── on: fine with nudity opens one note; nothing on the stream changes by itself ──
    await db.run("UPDATE site_settings SET value = 'on' WHERE key = 'live_picture_check'");
    assert.strictEqual(await check.noteThumbnail(a.id, file, next()), 'nudity');
    assert.deepStrictEqual({ ...(await row(a.id)), is_nsfw: Number((await row(a.id)).is_nsfw) }, { is_nsfw: 0, picture_note: 'open', picture_note_review: 'vir_n1' });
    assert.strictEqual(await check.noteThumbnail(a.id, file, next()), 'nudity');
    assert.strictEqual((await row(a.id)).picture_note_review, 'vir_n1', 'once per stream: a second picture opens nothing new');

    r = await call('GET', '/api/live-pictures/note', OWNER);
    assert.deepStrictEqual(r.body, { on: true, notes: [{ stream_id: a.id, title: 'Night walk' }] });
    for (const who of [OTHER, STAFF]) {
        assert.deepStrictEqual((await call('GET', '/api/live-pictures/note', who)).body.notes, [], 'only the owner sees the note');
        assert.strictEqual((await call('POST', `/api/live-pictures/note/${a.id}`, who, { answer: 'fine' })).status, 404, 'nobody else answers it');
    }
    assert.strictEqual((await call('GET', '/api/live-pictures/note', 0)).status, 401);
    assert.strictEqual((await call('POST', `/api/live-pictures/note/${a.id}`, OWNER, { answer: 'hide' })).status, 400);
    assert.strictEqual((await row(a.id)).picture_note, 'open', 'refused answers change nothing');

    // ── It is fine: recorded, the stream is left as it is, staff see it beside the review ──
    r = await call('POST', `/api/live-pictures/note/${a.id}`, OWNER, { answer: 'fine' });
    assert.deepStrictEqual([r.status, r.body], [200, { answer: 'fine' }]);
    assert.deepStrictEqual([Number((await row(a.id)).is_nsfw), (await row(a.id)).picture_note], [0, 'fine']);
    assert.strictEqual((await call('POST', `/api/live-pictures/note/${a.id}`, OWNER, { answer: 'mark' })).status, 409, 'answered once');
    assert.deepStrictEqual((await call('GET', '/api/live-pictures/note', OWNER)).body.notes, []);
    assert.strictEqual(await check.noteThumbnail(a.id, file, next()), 'nudity');
    assert.strictEqual((await row(a.id)).picture_note, 'fine', 'an answered note never comes back on that stream');

    // ── Mark it 18+: the stream and its slot are 18+, in one step ──
    const b = await stream();
    assert.strictEqual(await check.noteThumbnail(b.id, file, next()), 'nudity');
    const slotWrite = db.updateManagedStream;
    db.updateManagedStream = async () => { throw new Error('the slot write failed'); };
    r = await call('POST', `/api/live-pictures/note/${b.id}`, OWNER, { answer: 'mark' });
    db.updateManagedStream = slotWrite;
    assert.strictEqual(r.status, 500);
    assert.deepStrictEqual([Number((await row(b.id)).is_nsfw), (await row(b.id)).picture_note], [0, 'open'], 'a failed slot write marks nothing and the note stays open');
    assert.strictEqual(Number((await db.getManagedStreamById(b.msId)).is_nsfw), 0);
    r = await call('POST', `/api/live-pictures/note/${b.id}`, OWNER, { answer: 'mark' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([Number((await row(b.id)).is_nsfw), (await row(b.id)).picture_note], [1, 'marked']);
    const slot = await db.getManagedStreamById(b.msId);
    assert.strictEqual(Number(slot.is_nsfw), 1, 'the slot is Mature');
    assert.ok(require('../server/labels').labelsOf(slot).labels.includes('18+'), 'and carries the 18+ label, the same setting');
    assert.ok(require('../server/labels').labelsOf(await db.get('SELECT content_labels FROM streams WHERE id = ?', [b.id])).labels.includes('18+'), 'the live session shows it at once');

    // ── Staff: each answer beside Vision's review; nobody else reads the list ──
    r = await call('GET', '/api/admin/live-pictures/notes', STAFF);
    assert.strictEqual(r.status, 200);
    const byStream = Object.fromEntries(r.body.notes.map((n) => [n.stream_id, n]));
    assert.deepStrictEqual([byStream[a.id].answer, byStream[a.id].username, byStream[a.id].review_url],
        ['fine', 'lpn_owner', 'https://openvibe.vision/review/vir_n1']);
    assert.strictEqual(byStream[b.id].answer, 'marked');
    assert.strictEqual((await call('GET', '/api/admin/live-pictures/notes', OWNER)).status, 403);

    server.close();
    console.error('live-picture-note: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
