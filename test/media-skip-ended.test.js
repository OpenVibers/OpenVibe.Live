/**
 * The server's skip, remove and advance change only a request that is still pending or playing.
 *
 * mediaQueue.skip() (POST /media/queue/:id/skip, DELETE /media/queue/:id) and mediaQueue.finishCurrent()
 * (POST /media/advance, chat's !skip) used to read the request, then write its new status by id. Two calls
 * at once both read "playing", and the later write relabelled the request the first one had just ended:
 * a played one became "skipped" (and so refundable), a skipped one "played", and the end time moved.
 * Each write now carries its own status condition. A trigger on the real table records every change to a
 * request that had already ended; there must be none.
 *
 *   ov test test/media-skip-ended.test.js
 */
'use strict';
const assert = require('assert');

process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database (ov test test/media-skip-ended.test.js)');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (2, 'viewer', 'viewer', 'viewer@x', 'x', 'user'), (3, 'streamer', 'streamer', 'streamer@x', 'x', 'streamer')`).run();
    await db.ensureChannel(3);
    // Every later change to the status or end time of a request that had already ended.
    await raw.exec(`CREATE TABLE test_ended_rewrites (request_id INTEGER, old_status TEXT, new_status TEXT);
        CREATE FUNCTION test_log_ended_rewrite() RETURNS trigger AS $$ BEGIN
            INSERT INTO test_ended_rewrites VALUES (OLD.id, OLD.status, NEW.status); RETURN NEW; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER test_ended_rewrite AFTER UPDATE ON media_requests FOR EACH ROW
            WHEN (OLD.status NOT IN ('pending', 'playing') AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.ended_at IS DISTINCT FROM NEW.ended_at))
            EXECUTE FUNCTION test_log_ended_rewrite();`);

    const mq = require('../server/media/media-queue');
    mq.broadcastQueueUpdate = () => {};
    mq.broadcastNowPlaying = () => {};
    mq.extractStreamUrlForRequest = async () => {};

    let n = 0;
    const make = async (status) => {
        n++;
        return Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: `clip ${n}`, canonical_url: `https://media.example/${n}.mp4`,
            provider: 'video', title: `clip ${n}`, cost: 10, queue_position: n, currency: 'opencoins', status })).lastInsertRowid);
    };
    const row = (id) => db.getMediaRequestById(id);
    const rewrites = async (id) => (await raw.prepare('SELECT old_status, new_status FROM test_ended_rewrites WHERE request_id = ?').all(id))
        .map((r) => `${r.old_status} -> ${r.new_status}`);

    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n      ') : e); }
        await raw.prepare("UPDATE media_requests SET status = 'played', ended_at = COALESCE(ended_at, '2026-01-01T00:00:00Z') WHERE streamer_id = 3 AND status IN ('pending', 'playing')").run();
    };

    await check('Advance and skip at once: the request ends once and keeps that label', async () => {
        const a = await make('playing');
        const [ended, skipped] = await Promise.all([mq.finishCurrent(3, 'played'), mq.skip(3, a)]);
        const r = await row(a);
        assert.deepStrictEqual(await rewrites(a), [], 'an ended request was rewritten');
        assert.ok(['played', 'skipped'].includes(r.status), r.status);
        // Whichever call ended it is the one whose label it keeps; the other one ended nothing.
        if (ended) assert.strictEqual(r.status, 'played', 'advance ended it, then skip relabelled it');
        assert.strictEqual(skipped.status, r.status);
        assert.strictEqual(skipped.ended_at, r.ended_at);
    });

    await check('Skip and advance at once (the other order): no ended request is rewritten', async () => {
        const a = await make('playing');
        await Promise.all([mq.skip(3, a), mq.finishCurrent(3, 'played')]);
        assert.deepStrictEqual(await rewrites(a), []);
    });

    await check('Two skips at once: one ends it, the end time does not move', async () => {
        const a = await make('playing');
        const [one, two] = await Promise.all([mq.skip(3, a), mq.skip(3, a)]);
        const r = await row(a);
        assert.strictEqual(r.status, 'skipped');
        assert.deepStrictEqual(await rewrites(a), []);
        assert.strictEqual(one.ended_at, r.ended_at);
        assert.strictEqual(two.ended_at, r.ended_at);
    });

    await check('Two removes at once of a queued request: "removed" once', async () => {
        const a = await make('pending');
        await Promise.all([mq.skip(3, a), mq.skip(3, a)]);
        assert.strictEqual((await row(a)).status, 'removed');
        assert.deepStrictEqual(await rewrites(a), []);
    });

    await check('Two advances at once end the one playing once, and the next one starts', async () => {
        const a = await make('playing');
        const b = await make('pending');
        await Promise.all([mq.finishCurrent(3, 'skipped'), mq.finishCurrent(3, 'played')]);
        assert.deepStrictEqual(await rewrites(a), []);
        assert.strictEqual((await row(b)).status, 'pending', 'the next one is not ended');
        await mq.startNext(3);
        assert.strictEqual((await row(b)).status, 'playing');
    });

    await check('A request that already ended comes back unchanged; one that is not there is "Request not found"', async () => {
        const a = await make('playing');
        await mq.finishCurrent(3, 'played');
        const before = await row(a);
        const again = await mq.skip(3, a);
        assert.strictEqual(again.status, 'played');
        assert.strictEqual(again.ended_at, before.ended_at);
        assert.strictEqual(await mq.finishCurrent(3, 'skipped'), null, 'nothing is playing');
        await assert.rejects(() => mq.skip(3, 999999), /Request not found/);
        await assert.rejects(() => mq.skip(2, a), /Request not found/, 'another channel cannot end it');
        assert.deepStrictEqual(await rewrites(a), []);
    });

    await check('Skip of a playing one says "skipped", of a queued one "removed", and the queue closes up', async () => {
        const a = await make('playing');
        const b = await make('pending');
        const c = await make('pending');
        assert.strictEqual((await mq.skip(3, a)).status, 'skipped');
        assert.strictEqual((await mq.skip(3, b)).status, 'removed');
        assert.strictEqual(Number((await row(c)).queue_position), 1);
    });

    if (failures) { quiet(`media-skip-ended: ${failures} failed`); process.exit(1); }
    quiet('media-skip-ended: ok');
    process.exit(0);
})().catch((err) => {
    quiet(err);
    process.exit(1);
});
