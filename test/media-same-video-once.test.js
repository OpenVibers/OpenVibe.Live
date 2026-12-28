/**
 * The same video sent twice at once is queued and charged once.
 *
 * addRequest checks for the video in the queue, then looks it up (slow), then writes. Two calls that arrive together
 * both pass the check before either row exists. Here:
 *  - a paid channel (channel points): two, then five, identical requests at once: one is queued, the rest answer
 *    "That media is already in the queue", and the points are taken once.
 *  - a free channel: the same, one row.
 *  - a request whose charge is still running holds the video too, and one refused frees it again.
 *  - a Vibes charge cut off by a restart (left 'charging') stops holding the video once the reconciler marks it.
 *  - migration 0097 over a database that already holds the same video twice: it applies, keeps those rows, and still
 *    keeps one of each new pair. It runs on a copy of only the migrations numbered below it.
 *
 *   ov test test/media-same-video-once.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const MIGRATION = '0097_media_requests_one_active_url.sql';

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database (ov test test/media-same-video-once.test.js)');
    await db.initDb();
    const raw = db.getDb();
    // A database across a network answers a few ms later; PGlite answers at once, which hides two calls overlapping.
    const prepare = raw.prepare.bind(raw);
    const later = () => new Promise((resolve) => setTimeout(resolve, 2 + Math.floor(Math.random() * 4)));
    raw.prepare = (sql) => {
        const st = prepare(sql);
        if (!/media_requests/.test(sql)) return st;
        const slow = Object.create(st);
        for (const m of ['run', 'get', 'all']) slow[m] = async (...args) => { await later(); return st[m](...args); };
        return slow;
    };
    await prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (2, 'viewer', 'viewer', 'viewer@x', 'x', 'user'), (3, 'streamer', 'streamer', 'streamer@x', 'x', 'streamer'),
        (4, 'free', 'free', 'free@x', 'x', 'streamer')`).run();
    await db.ensureChannel(3);
    await db.ensureChannel(4);

    const mq = require('../server/media/media-queue');
    mq.broadcastQueueUpdate = () => {};
    mq.extractStreamUrlForRequest = async () => null;
    let video = 'a';
    // The metadata lookup takes a while, so every call has passed the queue check before the first one writes.
    mq.normalizeInput = async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { canonical_url: `https://media.example/${video}.mp4`, embed_url: null, provider: 'video', title: `clip ${video}`, thumbnail_url: null, duration_seconds: 30, isLive: false };
    };
    await db.upsertMediaRequestSettings(3, { enabled: 1, request_cost: 25, currency: 'points', max_per_user: 10 });
    await db.upsertMediaRequestSettings(4, { enabled: 1, request_cost: 0, currency: 'free', max_per_user: 10 });
    await db.addChannelPoints(2, 3, 1000, 'test:seed', 'seed');

    const send = (streamerId) => mq.addRequest({ streamerId, streamId: null, userId: 2, username: 'viewer', input: `https://media.example/${video}.mp4` })
        .then((r) => ({ ok: r }), (e) => ({ error: e.message }));
    const open = (streamerId) => db.all(`SELECT * FROM media_requests WHERE streamer_id = ? AND canonical_url = ?
        AND (status IN ('pending', 'playing') OR charge_state = 'charging')`, [streamerId, `https://media.example/${video}.mp4`]);
    const points = () => db.getChannelPoints(2, 3);

    // ── A paid channel: two at once, then five at once ─────────────────────────────
    for (const [n, name] of [[2, 'a'], [5, 'b']]) {
        video = name;
        const before = await points();
        const out = await Promise.all(Array.from({ length: n }, () => send(3)));
        const queued = out.filter((o) => o.ok);
        assert.strictEqual(queued.length, 1, `${n} at once: one is queued (${JSON.stringify(out.map((o) => o.error || 'ok'))})`);
        assert.strictEqual(queued[0].ok.status, 'pending');
        for (const o of out.filter((x) => x.error)) assert.strictEqual(o.error, 'That media is already in the queue');
        assert.strictEqual((await open(3)).length, 1, `${n} at once: one row`);
        assert.strictEqual(before - await points(), 25, `${n} at once: the points are taken once`);
    }

    // ── A free channel ─────────────────────────────────────────────────────────────
    video = 'c';
    const free = await Promise.all([send(4), send(4)]);
    assert.strictEqual(free.filter((o) => o.ok).length, 1, 'a free channel queues it once');
    assert.strictEqual((await open(4)).length, 1);

    // ── A charge still running holds the video; a refused one frees it ─────────────
    video = 'd';
    const realCharge = mq.charge.bind(mq);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    mq.charge = async () => { await held; throw new Error('Not enough channel points'); };
    const first = send(3);
    await new Promise((resolve) => setTimeout(resolve, 80));
    mq.charge = realCharge;
    assert.deepStrictEqual(await send(3), { error: 'That media is already in the queue' }, 'a charge still running holds the video');
    release();
    assert.ok((await first).error, 'the first charge was refused');
    assert.ok((await send(3)).ok, 'once refused, the same video can be requested');

    // ── A Vibes charge cut off by a restart ────────────────────────────────────────
    video = 'e';
    await prepare(`INSERT INTO media_requests (streamer_id, user_id, username, input, canonical_url, provider, title, cost, currency, status, charge_state, requested_at)
        VALUES (3, 2, 'viewer', 'x', 'https://media.example/e.mp4', 'video', 'e', 10, 'vibes', 'failed', 'charging', to_char(now() - interval '11 minutes', 'YYYY-MM-DD HH24:MI:SS'))`).run();
    assert.deepStrictEqual(await send(3), { error: 'That media is already in the queue' }, 'until the reconciler looks at it');
    await mq.reconcileCharges();
    const parked = await db.get("SELECT charge_state FROM media_requests WHERE canonical_url = 'https://media.example/e.mp4' AND currency = 'vibes'");
    assert.strictEqual(parked.charge_state, 'unknown', 'the cut-off charge waits for the staff money page');
    assert.ok((await send(3)).ok, 'and no longer holds the video');
    // A Vibes charge younger than ten minutes is left alone.
    video = 'f';
    await prepare(`INSERT INTO media_requests (streamer_id, user_id, username, input, canonical_url, provider, title, cost, currency, status, charge_state)
        VALUES (3, 2, 'viewer', 'x', 'https://media.example/f.mp4', 'video', 'f', 10, 'vibes', 'failed', 'charging')`).run();
    await mq.reconcileCharges({ olderThanMs: -60_000 });
    assert.strictEqual((await db.get("SELECT charge_state FROM media_requests WHERE canonical_url = 'https://media.example/f.mp4'")).charge_state, 'charging');

    // ── Migration 0097 over rows that already hold the same video twice ───────────
    const dir = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    assert.ok(files.includes(MIGRATION));
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'live-0097-before-'));
    const upTo = fs.mkdtempSync(path.join(os.tmpdir(), 'live-0097-upto-'));
    for (const f of files.filter((f) => f < MIGRATION)) {
        fs.copyFileSync(path.join(dir, f), path.join(before, f));
        fs.copyFileSync(path.join(dir, f), path.join(upTo, f));
    }
    fs.copyFileSync(path.join(dir, MIGRATION), path.join(upTo, MIGRATION));
    const { createTestDb } = require('openvibe-sdk/testing');
    const old = await createTestDb({ migrations: before, store: 'pglite', service: 'live', max: 1 });
    try {
        await old.db.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
            (2, 'viewer', 'viewer', 'viewer@x', 'x', 'user'), (3, 'streamer', 'streamer', 'streamer@x', 'x', 'streamer')`).run();
        const row = (url, status, charge) => old.db.prepare(`INSERT INTO media_requests (streamer_id, user_id, username, input, canonical_url, provider, title, cost, currency, status, charge_state)
            VALUES (3, 2, 'viewer', 'x', ?, 'video', 't', 0, 'free', ?, ?) ON CONFLICT DO NOTHING RETURNING id`).run(url, status, charge);
        await row('https://old.example/1', 'pending', null);
        await row('https://old.example/1', 'playing', null);
        await row('https://old.example/2', 'failed', 'charging');
        await row('https://old.example/2', 'pending', null);
        const out = await old.db.migrate({ dir: upTo, log: {} });
        assert.deepStrictEqual(out.applied.map((m) => `${m.id}_${m.name}.sql`), [MIGRATION], '0097 applies on top of every migration below it');
        assert.strictEqual(Number((await old.db.prepare('SELECT count(*) AS c FROM media_requests').get()).c), 4, 'the rows already there stay');
        assert.strictEqual((await row('https://new.example/1', 'pending', null)).changes, 1);
        assert.strictEqual((await row('https://new.example/1', 'pending', null)).changes, 0, 'a new pair of the same video keeps one');
        assert.strictEqual((await row('https://new.example/1', 'failed', 'charging')).changes, 0, 'a charge for it too');
        assert.strictEqual((await row('https://new.example/1', 'played', null)).changes, 1, 'a played one does not count');
    } finally {
        await old.close();
        fs.rmSync(before, { recursive: true, force: true });
        fs.rmSync(upTo, { recursive: true, force: true });
    }
    console.error('media-same-video-once: ok');
})().catch((e) => { console.error(e); process.exitCode = 1; });
