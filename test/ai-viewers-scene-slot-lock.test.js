'use strict';
// Migrated local database and real native/mirror writers; no events or media sent.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const db = require('../server/db/database');
const mirror = require('../server/openre/mirror');
require('../server/openre/openre-client').enabled = () => true; // only the local integration switch
const native = process.env.LIVE_TEST_STORE === 'pg';

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}
function holdCommit(fn) {
    const entered = deferred(), release = deferred();
    const adapter = db.getDb(), tx = adapter.tx;
    adapter.tx = function (work, options) {
        adapter.tx = tx;
        return tx.call(this, async (...args) => {
            const result = await work(...args);
            entered.resolve();
            await release.promise;
            return result;
        }, options);
    };
    const result = fn();
    return { waiting: Promise.race([entered.promise, result.then(() => { throw new Error('transaction was not held'); })]), release: release.resolve, result };
}
async function contenderWaited(sql, work) {
    let finished = false;
    work.then(() => { finished = true; }, () => { finished = true; });
    for (let i = 0; i < 125; i++) {
        if (finished) return false;
        const row = await db.get("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE ?", [sql]);
        if (Number(row.n) > 0) return true;
        await delay(16);
    }
    return false;
}

(async () => {
    await db.initDb();
    const user = 7910;
    await db.run("INSERT INTO users (id,username,password_hash) OVERRIDING SYSTEM VALUE VALUES (?,'scene-slot-fixture','x')", [user]);
    const channel = await db.ensureChannel(user);
    let sequence = 0;
    async function slot(kind) {
        const suffix = String(++sequence);
        const ownerSlot = await db.get("INSERT INTO managed_streams (user_id, slug, stream_key, ingest_authority) VALUES (?, ?, ?, ?) RETURNING id",
            [user, 'slot-' + suffix, 'inert-fixture-' + suffix, kind === 'mirror' ? 'openre' : 'live']);
        const create = opts => db.createStream({ user_id: user, channel_id: channel.id, managed_stream_id: ownerSlot.id, protocol: 'rtmp', ...opts });
        const old = (await create({ title: 'Original broadcast' })).lastInsertRowid;
        assert.equal(await db.noteStreamMedia(old), true);
        const initial = await db.getCurrentSceneStream(old);
        assert.ok(initial);
        let replacement, publish;
        if (kind === 'new') {
            publish = async () => { replacement = (await create({ title: 'Next native session' })).lastInsertRowid; };
        } else {
            replacement = (await create({ title: 'Waiting for publication', awaitOpenrePublication: true })).lastInsertRowid;
            assert.ok(!await db.getCurrentSceneStream(replacement), 'reservation alone does not replace the original');
            if (kind === 'media') {
                publish = async () => { assert.equal(await db.noteStreamMedia(replacement), true); };
            } else {
                const session = 'ses_' + suffix.padStart(26, '0');
                publish = () => db.tx(async () => {
                    const out = await mirror.apply({
                        event_type: 'openre.session.started', source: 'openre', subject: { id: session, revision: 1 },
                        payload: { session_id: session, mirror_to_live: true, protocol: 'rtmp', external_refs: [
                            { service: 'live', type: 'managed_stream', id: String(ownerSlot.id) },
                        ] },
                    });
                    assert.equal(out.outcome, 'attached');
                    // No external post-commit effect in this local test.
                });
            }
        }
        const capture = (source = 'live') => db.addStreamMemory({
            stream_id: old, user_id: user, description: 'Ordinary synthetic scene', source,
            captured_at: source === 'live' ? new Date().toISOString() : null, sceneTags: [],
            broadcastId: initial.broadcast_id, startedAt: initial.started_at,
            consentGeneration: initial.ai_derivation_generation, managedStreamId: initial.managed_stream_id,
        });
        return { old, publish, capture, replacement: () => replacement };
    }

    for (const kind of ['new', 'media', 'mirror']) {
        let next = await slot(kind);
        await next.publish();
        assert.equal(Number((await next.capture()).changes), 0, kind + ': a published successor fences the old scene');
        assert.ok(await db.getCurrentSceneStream(next.replacement()));
        assert.ok(!await db.getLatestStreamMemory(next.old));
        next = await slot(kind);
        assert.equal(Number((await next.capture()).changes), 1);
        await next.publish();
        assert.ok(await db.getLatestStreamMemory(next.old), 'a genuinely earlier valid commit is not erased');
        // The embedded store serializes transactions; native PostgreSQL tests both concurrent orders.
        if (!native) continue;

        next = await slot(kind);
        const scene = holdCommit(next.capture);
        await scene.waiting;
        const pendingSuccessor = next.publish();
        let waited;
        try {
            waited = await contenderWaited('%managed_streams%FOR NO KEY UPDATE%', pendingSuccessor);
        } finally { scene.release(); }
        assert.equal(Number((await scene.result).changes), 1);
        await pendingSuccessor;
        assert.ok(waited, kind + ': publication cannot overtake the scene commit');
        assert.ok(await db.getCurrentSceneStream(next.replacement()));

        next = await slot(kind);
        const successor = holdCommit(next.publish);
        await successor.waiting;
        const pendingScene = next.capture(kind === 'media' ? 'cached' : 'live');
        try {
            waited = await contenderWaited('%managed_streams%FOR SHARE%', pendingScene);
        } finally { successor.release(); }
        await successor.result;
        assert.equal(Number((await pendingScene).changes), 0, kind + ': replacement wins before the scene write');
        assert.ok(waited, kind + ': the scene waits for same-slot publication before its fresh read');
        assert.ok(!await db.getLatestStreamMemory(next.old));
    }
    if (native) {
        const one = await slot('media'), another = await slot('media');
        const held = holdCommit(one.capture);
        await held.waiting;
        try {
            await Promise.race([another.publish(), delay(1500).then(() => { throw new Error('an unrelated slot was blocked'); })]);
            assert.ok(await db.getCurrentSceneStream(another.replacement()));
        } finally { held.release(); }
        assert.equal(Number((await held.result).changes), 1);
    }
    // The mirror reads its slot through the publication lock: that row still says how old the slot is, so an old
    // slot's untouched 'irl' default is no pick (streaming/category.js) and a real pick is copied.
    for (const [category, born, expected] of [['irl', '2026-06-01 00:00:00', null], ['music', '2026-06-01 00:00:00', 'music']]) {
        const suffix = String(++sequence);
        const mirrored = await db.get("INSERT INTO managed_streams (user_id, slug, stream_key, ingest_authority, category) VALUES (?, ?, ?, 'openre', ?) RETURNING id",
            [user, 'slot-' + suffix, 'inert-fixture-' + suffix, category]);
        await db.run('UPDATE managed_streams SET created_at = ? WHERE id = ?', [born, mirrored.id]);
        assert.equal((await db.lockManagedStreamPublication(mirrored.id)).created_at, born, 'the locked slot row carries its age');
        const session = 'ses_' + suffix.padStart(26, '0');
        await db.tx(async () => {
            const out = await mirror.apply({
                event_type: 'openre.session.started', source: 'openre', subject: { id: session, revision: 1 },
                payload: { session_id: session, mirror_to_live: true, protocol: 'rtmp', external_refs: [
                    { service: 'live', type: 'managed_stream', id: String(mirrored.id) },
                ] },
            });
            assert.notEqual(out.outcome, 'not_mirrored');
        });
        const started = await db.get('SELECT category FROM streams WHERE managed_stream_id = ? ORDER BY id DESC LIMIT 1', [mirrored.id]);
        assert.ok(started, 'the mirrored session has a stream');
        assert.equal(started.category, expected, category + ' on an old slot: the mirrored stream copies only a pick');
    }
    console.log('scene slot fence: native creation, first media, mirror publication and both lifecycle orders');
})().catch(e => { console.error(e); process.exit(1); });
