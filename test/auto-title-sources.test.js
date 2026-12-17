'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createSources, deferAfterCommit } = require('../server/streaming/auto-title-sources');

const now = Date.parse('2026-12-17T11:00:00Z');
const subject = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
const otherSubject = 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2';
const turn = () => new Promise((resolve) => setImmediate(resolve));
let streamId, userId;

async function fixture() {
    if (streamId) return;
    userId = (await db.get("INSERT INTO users (username, display_name, email, password_hash, role) VALUES ('source-fixture', 'Fixture', 'source@invalid.example', 'fixture', 'streamer') RETURNING id")).id;
    streamId = (await db.get("INSERT INTO streams (user_id, title, is_live, started_at) VALUES (?, 'Fixture', 1, '2026-12-17 10:57:00') RETURNING id", [userId])).id;
}
const sources = (seen, isEnabled = () => true) => createSources({ isEnabled, now: () => now, noteSignal: async (signal) => { seen.push(signal); } });

test('fresh recognized frame commits once, without a description, private detail or invented label', async () => {
    const seen = [];
    let finished;
    const transaction = { afterCommit(fn) { finished = fn; } };
    const ingress = sources(seen);
    const input = { streamId: 4, rowId: 31, observedAtMs: now - 10_000,
        description: 'A view of the game board', tags: ['untrusted filler', 'Chess'] };
    assert.equal(ingress.frame(transaction, { ...input, tags: ['fictional scene'] }), false);
    assert.equal(ingress.frame(transaction, { ...input, description: 'A recording of sexual activity' }), false);
    assert.equal(ingress.frame(transaction, { ...input, description: 'A view with private@example.invalid' }), false);
    assert.equal(ingress.frame(transaction, { ...input, rowId: null }), false);
    assert.equal(ingress.frame(transaction, { ...input, observedAtMs: null }), false);
    assert.equal(sources(seen, () => false).frame(transaction, input), false);
    assert.equal(ingress.frame(transaction, input), true);
    assert.deepEqual(seen, []);
    finished();
    await turn();
    assert.deepEqual(seen, [{ kind: 'frame', streamId: 4, sourceId: 'memory:31', atMs: now - 10_000,
        fingerprint: 'chess', label: 'Chess', category: 'game', confidence: 'detected' }]);

    assert.equal(ingress.frame(transaction, { ...input, rowId: 99, observedAtMs: now - 8 * 60_000 - 1 }), true);
    finished();
    await turn();
    assert.equal(seen.length, 1, 'a delayed write is not a fresh observation');
    assert.equal(deferAfterCommit(transaction, () => { throw Error('fixture notification failure'); }), true);
    finished();
    await turn();
});

test('audio callbacks fire only after the enclosing PostgreSQL commit and expose only safe classifier metadata', async () => {
    await fixture();
    const seen = [];
    const snapshots = [];
    const notify = async (rows) => {
        snapshots.push(rows);
        await sources(seen).sounds({ streamId, observedAtMs: now - 2_500, rows });
    };
    const rows = [
        { stream_id: streamId, user_id: userId, kind: 'speech', start_sec: 21, end_sec: 25, text: 'synthetic raw speech, never sent', text_en: 'synthetic translation' },
        { stream_id: streamId, user_id: userId, kind: 'sound', start_sec: 25, end_sec: 26, label: 'Clapping', confidence: 0.91, text: 'never sent' },
        { stream_id: streamId, user_id: userId, kind: 'sound', start_sec: 26, end_sec: 27, label: 'Applause', confidence: 0.94 },
        { stream_id: streamId, user_id: userId, kind: 'sound', start_sec: 27, end_sec: 29, label: 'Laughter', confidence: 0.64 },
        { stream_id: streamId, user_id: userId, kind: 'sound', start_sec: 26, end_sec: 27, label: 'Unrecognized fixture class', confidence: 0.99 },
    ];
    await assert.rejects(db.tx(async () => {
        assert.equal(await db.addTimelineEvents(rows, { onCommitted: notify }), rows.length);
        assert.equal(snapshots.length, 0);
        throw Error('fixture: roll back the outer transaction');
    }), /roll back the outer transaction/);
    await turn();
    assert.equal(snapshots.length, 0, 'no signal for a rolled back insert');
    await db.tx(async () => {
        await db.addTimelineEvents(rows, { onCommitted: notify });
        assert.equal(snapshots.length, 0);
    });
    await turn();
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].length, 4);
    assert.ok(snapshots[0].every((row) => Object.keys(row).sort().join() === 'confidence,id,kind,label'));
    assert.equal(seen.length, 1, 'normalize synonyms, ignore weak and unknown classifier tags');
    assert.deepEqual(seen[0], { streamId: Number(streamId), sourceId: 'sound:' + snapshots[0][0].id,
        atMs: now - 2_500, kind: 'sound', label: 'Applause', fingerprint: 'applause', category: 'scene', confidence: 'detected' });
    const stored = await db.get('SELECT id FROM stream_timeline_events WHERE id = ? AND stream_id = ? AND kind = ?', [snapshots[0][0].id, streamId, 'sound']);
    assert.ok(stored, 'published source ID is a real committed row');
});

test('Rundown requires a real public owner-linked segment and actual supporting speech; no episode chapter is fabricated', async () => {
    await fixture();
    const seen = [];
    const ingress = sources(seen);
    const title = 'Gardening';
    const topicId = (await db.get("INSERT INTO rundown_topics (slug, title, first_seen_at, last_seen_at) VALUES ('source-fixture-gardening', ?, ov_now(), ov_now()) RETURNING id", [title])).id;
    const rowId = (await db.get(`INSERT INTO rundown_segments
      (stream_id,user_id,topic_id,start_sec,end_sec,title,what,score,said_at)
      VALUES (?,?,?,20,30,'Fixture title','Unpublished private fixture material',4,ov_now()) RETURNING id`, [streamId,userId,topicId])).id;

    // Capture the callback, but execute its exact production SQL through the real DB.
    const dispatch = async () => {
        let after, pending;
        const adapter = {
            afterCommit(cb) { after = cb; },
            prepare(sql) { return { get(...params) { pending = db.getDb().prepare(sql).get(...params); return pending; } }; },
        };
        assert.equal(ingress.rundown(adapter, { streamId, rowId }), true);
        after();
        await Promise.resolve();
        await pending;
        await turn();
    };
    const addShare = async (owner, audience) => db.run(
        `INSERT INTO shares (service,kind,resource_id,owner_subject,audience)
          VALUES ('live','rundown-episode',?,?::jsonb,?)`,
        [String(streamId), JSON.stringify({ type: 'user', id: owner }), audience]);
    const setShare = async (owner, audience) => db.run(
        "UPDATE shares SET owner_subject = ?::jsonb, audience = ? WHERE service='live' AND kind='rundown-episode' AND resource_id=?",
        [JSON.stringify({ type: 'user', id: owner }), audience, String(streamId)]);

    await dispatch();
    assert.equal(seen.length, 0, 'missing share is not public');
    await db.run("INSERT INTO linked_accounts (user_id,service,service_user_id,subject_id) VALUES (?,'network','3315',?)", [userId,subject]);
    await addShare(otherSubject, 'public');
    await dispatch();
    assert.equal(seen.length, 0, 'a different subject is not the stream owner');
    await setShare(subject, 'private');
    await dispatch();
    assert.equal(seen.length, 0, 'a private share is not title evidence');
    await setShare(subject, 'public');
    await db.run("UPDATE rundown_segments SET vod_id=987 WHERE id=?", [rowId]);
    await dispatch();
    assert.equal(seen.length, 0, 'linked recording with unknown visibility fails closed');
    await db.run("UPDATE rundown_segments SET vod_id=NULL WHERE id=?", [rowId]);
    await db.run("DELETE FROM stream_timeline_events WHERE stream_id=? AND kind='speech'", [streamId]);
    await dispatch();
    assert.equal(seen.length, 0, 'a segment alone has no actual speech time anchor');
    await db.addTimelineEvents([{ stream_id: streamId, user_id: userId, kind: 'speech', start_sec: 24, text: 'Synthetic supporting ASR.' }]);
    await dispatch();
    assert.deepEqual(seen, [{ streamId: Number(streamId), sourceId: 'rundown:' + rowId, kind: 'rundown',
        atMs: Date.parse('2026-12-17T10:57:24Z'), label: title, fingerprint: 'gardening', category: 'topic', confidence: 'detected' }]);
    await db.run('UPDATE streams SET is_live=0 WHERE id=?', [streamId]);
    await dispatch();
    assert.equal(seen.length, 1, 'post-End Rundown backfill is not live title evidence');
});

test.after(async () => { await globalThis.__ovLiveTestDbClose?.(); });
