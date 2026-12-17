'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBroadcastEndIntents } = require('../server/streaming/broadcast-end-intents');

const objectId = 'med_01JAB2C3D4E5F6G7H8J9K0MNP6';
const other = 'med_01JAB2C3D4E5F6G7H8J9K0MNP7';
const ownerSubject = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
const requestKey = 'explicit-end-button-fixture';
const endedAt = '2026-12-17T09:05:00Z';
const terminalEndedAt = '2026-12-17T09:05:00.000Z';
const actor = Object.freeze({ testIdentity: 'verified creator' });

test('default-off repository does not touch the store or verifier', async () => {
    const untouched = () => { throw Error('disabled repository reached an active dependency'); };
    for (const enabled of [undefined, false, '1']) {
        const repo = createBroadcastEndIntents({ enabled, db: { prepare: untouched },
            verifyOwner: untouched, verifyMediaReceipt: untouched });
        assert.deepEqual(await repo.queue({ objectId, actor, requestKey, expectedRevision: 1 }), { status: 'disabled' });
        assert.deepEqual(await repo.acknowledge({ objectId, ownerSubject, requestKey }), { status: 'disabled' });
    }
});

test('End command repository preserves owner, revision and durable retry across recreation', async () => {
    const db = globalThis.__ovLiveTestDb;
    const ddl = fs.readFileSync(path.join(__dirname, '../docs/proposals/d17-owner-end-intents.sql'), 'utf8');
    // The disposable native runtime role may not own the table. Grant only to its exact quoted role.
    const { role } = await db.prepare('SELECT quote_ident(current_user) AS role').get();
    await globalThis.__ovLiveDdl(ddl + `\nGRANT SELECT, INSERT, UPDATE ON live_broadcast_end_intents TO ${role};`);
    const verifiedEvidence = new WeakSet();
    const deps = {
        db,
        verifyOwner: async (r) => r.actor === actor ? { objectId, ownerSubject } : null,
        verifyMediaReceipt: async ({ evidence }) => evidence && verifiedEvidence.has(evidence) ? evidence : null,
    };
    let repo = createBroadcastEndIntents({ ...deps, enabled: true });
    const command = { objectId, actor, requestKey, expectedRevision: 9 };
    assert.deepEqual(await repo.queue({ ...command, objectId: 42 }), { status: 'invalid' });
    assert.deepEqual(await repo.queue({ ...command, objectId: other }), { status: 'denied' });
    assert.deepEqual(await repo.queue({ ...command, actor: { ownerSubject, transportEnded: true } }), { status: 'denied' });
    assert.deepEqual(await repo.queue({ ...command, expectedRevision: 0 }), { status: 'invalid' });
    assert.equal(Number((await db.prepare('SELECT count(*) AS n FROM live_broadcast_end_intents').get()).n), 0);
    const [queued, duplicate] = await Promise.all([repo.queue(command), repo.queue(command)]);
    assert.deepEqual(queued, duplicate);
    assert.equal(queued.status, 'pending');
    assert.equal(Number((await db.prepare('SELECT count(*) AS n FROM live_broadcast_end_intents').get()).n), 1);
    repo = createBroadcastEndIntents({ ...deps, enabled: true });
    assert.deepEqual(await repo.queue(command), queued);
    assert.deepEqual(await repo.queue({ ...command, expectedRevision: 10 }), { status: 'conflict' });
    const scope = { objectId, ownerSubject, requestKey };
    const receipt = { mediaKey: queued.mediaKey, ownerSubject, expectedRevision: 9,
        broadcast: { object_id: objectId, revision: 10, lifecycle: { state: 'ended', reason: 'creator_end', ended_at: endedAt } } };
    assert.deepEqual(await repo.acknowledge({ ...scope, evidence: receipt }), { status: 'unverified' }, 'forged good-looking receipt');
    for (const evidence of [{ ...receipt, mediaKey: 'different' }, { ...receipt, ownerSubject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2' },
        { ...receipt, expectedRevision: 8 }, { ...receipt, broadcast: { ...receipt.broadcast, object_id: other } },
        { ...receipt, broadcast: { ...receipt.broadcast, revision: 9 } },
        { ...receipt, broadcast: { ...receipt.broadcast, lifecycle: { state: 'interrupted' } } },
        { ...receipt, broadcast: { ...receipt.broadcast, lifecycle: { state: 'ended', reason: 'grace_expired' } } }]) {
        verifiedEvidence.add(evidence);
        assert.deepEqual(await repo.acknowledge({ ...scope, evidence }), { status: 'unverified' });
    }
    assert.deepEqual(await repo.queue(command), queued, 'a missing/mismatched reply leaves the durable row pending');
    verifiedEvidence.add(receipt);
    const done = { ...queued, status: 'delivered', terminalRevision: 10, terminalEndedAt };
    const replies = await Promise.all([repo.acknowledge({ ...scope, evidence: receipt }), repo.acknowledge({ ...scope, evidence: receipt })]);
    assert.deepEqual(replies, [done, done]);
    assert.deepEqual(await createBroadcastEndIntents({ ...deps, enabled: true }).queue(command), done);
    assert.deepEqual(await repo.acknowledge({ ...scope, evidence: { ...receipt } }), { status: 'unverified' }, 'no verification bypass after delivery');
    const stale = { ...receipt, broadcast: { ...receipt.broadcast, revision: 9 } };
    verifiedEvidence.add(stale);
    assert.deepEqual(await repo.acknowledge({ ...scope, evidence: stale }), { status: 'unverified' });
    const terminal = (revision, at) => ({ ...receipt, broadcast: { ...receipt.broadcast, revision,
        lifecycle: { ...receipt.broadcast.lifecycle, ended_at: at } } });
    for (const evidence of [terminal(11, endedAt), terminal(10, '2026-12-17T09:05:01Z')]) {
        verifiedEvidence.add(evidence);
        assert.deepEqual(await repo.acknowledge({ ...scope, evidence }), { status: 'terminal_conflict' });
    }
    const impossibleTime = terminal(10, '2026-02-30T09:05:00Z');
    verifiedEvidence.add(impossibleTime);
    assert.deepEqual(await repo.acknowledge({ ...scope, evidence: impossibleTime }), { status: 'unverified' });
    const canonical = terminal(10, terminalEndedAt);
    verifiedEvidence.add(canonical);
    assert.deepEqual(await repo.acknowledge({ ...scope, evidence: canonical }), done);
    assert.deepEqual(await repo.queue(command), done, 'divergence never mutates the stored winner');
    assert.deepEqual(await repo.acknowledge({ ...scope, requestKey: 'nonexistent-key-fixture', evidence: receipt }), { status: 'missing' });
});

test('concurrent PostgreSQL acknowledgements reject a disagreeing verified CAS loser', {
    skip: process.env.LIVE_TEST_STORE !== 'pg',
    timeout: 20000,
}, async () => {
    const { createTestDb } = require('openvibe-sdk/testing');
    const ddl = fs.readFileSync(path.join(__dirname, '../docs/proposals/d17-owner-end-intents.sql'), 'utf8');
    const fixture = await createTestDb({ store: 'pg', service: 'end-intent', max: 1, seed: async (db) => db.exec(ddl) });
    const second = fixture.open({ max: 1 });
    try {
        // PgBouncer can reuse the same backend between transactions. The barrier makes both
        // callers read the pending row before either writes, even with a single pooled backend.
        let reachBarrier;
        const barrier = new Promise((resolve) => { reachBarrier = resolve; });
        let verifications = 0;
        const accepted = new WeakSet();
        const verifyMediaReceipt = async ({ evidence }) => {
            if (!evidence || !accepted.has(evidence)) return null;
            if (++verifications === 2) reachBarrier();
            await barrier; // both callers saw a pending row before either may attempt the CAS
            return evidence;
        };
        const create = (db) => createBroadcastEndIntents({ enabled: true, db, verifyOwner: async () => ({ objectId, ownerSubject }), verifyMediaReceipt });
        const a = create(fixture.db), b = create(second);
        const command = { objectId, actor, requestKey, expectedRevision: 9 };
        const pending = await a.queue(command);
        const receipt = (revision) => ({ mediaKey: pending.mediaKey, ownerSubject, expectedRevision: 9,
            broadcast: { object_id: objectId, revision, lifecycle: { state: 'ended', reason: 'creator_end', ended_at: endedAt } } });
        const x = receipt(10), y = receipt(11);
        accepted.add(x); accepted.add(y);
        const acknowledge = (repo, evidence) => repo.acknowledge({ objectId, ownerSubject, requestKey, evidence });
        const results = await Promise.all([acknowledge(a, x), acknowledge(b, y)]);
        assert.deepEqual(results.map((r) => r.status).sort(), ['delivered', 'terminal_conflict']);
        const winner = results.find((r) => r.status === 'delivered');
        assert.equal(winner.terminalRevision, results[0].status === 'delivered' ? 10 : 11);
        assert.deepEqual(await a.queue(command), winner);
        assert.deepEqual(await acknowledge(b, { ...x }), { status: 'unverified' });
        assert.deepEqual(await acknowledge(a, winner.terminalRevision === 10 ? x : y), winner);
    } finally {
        await second.close();
        await fixture.close();
    }
});

test.after(async () => { await globalThis.__ovLiveTestDbClose?.(); });
