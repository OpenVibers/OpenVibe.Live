'use strict';
/**
 * The channel's public titles (GET /api/streams/channel/:username/titles, auto-title.historyOf) after a slot is
 * deleted (db.deleteManagedStream):
 *   1. a title whose stream is on no list (kept unlisted when its unlisted slot went) stays off the public list, also
 *      when the row was kept by a deletion made before this change;
 *   2. deleting an unlisted slot, or a private agent stream's, removes its titles, the ones with no stream too (a slot
 *      title changed off air), and a deletion before this change has them left out all the same;
 *   3. a listed slot's titles stay public after it is deleted; a delete that is not the owner's removes nothing; a
 *      title edit at the same moment as the delete leaves nothing public.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/deleted-hidden-slot-titles.test.js
 */
const assert = require('assert');
const db = require('../server/db/database');
const auto = require('../server/streaming/auto-title');
const { createManualTitleWrites } = require('../server/streaming/manual-title-write');

const writes = createManualTitleWrites({ db, engine: { markManualEdit: async () => {} } });
const told = async (uid) => (await auto.historyOf({ userId: uid, limit: 200 })).map((t) => t.title);
const kept = async (msId) => (await db.all('SELECT title FROM stream_title_history WHERE managed_stream_id = ? ORDER BY id', [msId])).map((r) => r.title);

let n = 0;
const run = Date.now().toString(36).slice(-6);
async function streamer(base) {
    const name = `${base}${run}`;
    await db.createUser({ username: name, email: `${name}@x`, password_hash: 'x', display_name: name, stream_key: name.padEnd(32, '0') });
    return (await db.get('SELECT id FROM users WHERE username = ?', [name])).id;
}
async function slot(uid, { unlisted = false, agent = false } = {}) {
    n += 1;
    const id = (await db.createManagedStream({ user_id: uid, channel_id: null, slug: `slot${n}-${run}`, title: `Slot ${n}`, description: '', category: 'IRL', protocol: 'webrtc', streaming_method: 'browser', stream_key: `${run}-${n}`.padEnd(32, 'k'), is_nsfw: 0 })).lastInsertRowid;
    if (unlisted) await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [id]);
    if (agent) await db.run("UPDATE managed_streams SET kind = 'agent' WHERE id = ?", [id]);
    return id;
}
const pastStream = async (uid, msId, title) => (await db.run("INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at, ended_at) VALUES (?, ?, ?, 0, '2026-12-20 10:00:00', '2026-12-20 11:00:00') RETURNING id", [uid, msId, title])).lastInsertRowid;
/** Titles of a slot: one with its stream, one changed off air (no stream), as the title writers keep them. */
async function titled(uid, msId, label) {
    const sid = await pastStream(uid, msId, `${label} on air`);
    await auto.record({ userId: uid, msId, streamId: sid, title: `${label} on air`, source: 'streamer' });
    const ms = await db.getManagedStreamById(msId);
    assert.strictEqual(await writes.slot({ slot: ms, fields: { ...ms, title: `${label} off air` } }), true);
    return sid;
}

(async () => {
    await db.initDb();

    // 2. Deleting an unlisted slot removes its titles, the off-air one too.
    const ann = await streamer('hidetitles');
    const keepMs = await slot(ann);
    await titled(ann, keepMs, 'Public');
    const unl = await slot(ann, { unlisted: true });
    const unlSid = await titled(ann, unl, 'Hidden');
    assert.deepStrictEqual(await kept(unl), ['Hidden on air', 'Hidden off air'], 'both titles were kept');
    assert.deepStrictEqual((await told(ann)).sort(), ['Public off air', 'Public on air'], 'an unlisted slot\'s titles are not public');
    const wrong = await streamer('nottheowner');
    await db.deleteManagedStream(unl, wrong);
    assert.deepStrictEqual(await kept(unl), ['Hidden on air', 'Hidden off air'], 'a delete that is not the owner\'s removes nothing');
    await db.deleteManagedStream(unl, ann);
    assert.ok(!await db.getManagedStreamById(unl), 'the slot is gone');
    assert.deepStrictEqual(await kept(unl), [], 'its titles went with it');
    assert.strictEqual((await db.get('SELECT kept_unlisted FROM streams WHERE id = ?', [unlSid])).kept_unlisted, true, 'its stream stays unlisted');
    assert.deepStrictEqual((await told(ann)).sort(), ['Public off air', 'Public on air'], 'the public titles after the delete');

    // A private agent stream's slot: hidden while it is there, and its titles go with it.
    const agent = await slot(ann, { agent: true });
    await titled(ann, agent, 'Agent');
    assert.ok(!(await told(ann)).some((t) => t.startsWith('Agent')), 'a private agent stream\'s titles are not public');
    await db.deleteManagedStream(agent, ann);
    assert.deepStrictEqual(await kept(agent), [], 'a private agent stream\'s titles went with it');

    // 3. A listed slot's titles stay public after it is deleted.
    await db.deleteManagedStream(keepMs, ann);
    assert.deepStrictEqual(await kept(keepMs), ['Public on air', 'Public off air'], 'a listed slot keeps its titles');
    assert.deepStrictEqual((await told(ann)).sort(), ['Public off air', 'Public on air'], 'and they stay public');

    // 1. Rows a deletion made before this change kept: the slot's id with no slot, its stream kept unlisted.
    const bob = await streamer('oldtitles');
    const oldMs = await slot(bob, { unlisted: true });
    const oldSid = await titled(bob, oldMs, 'Old');
    const listedMs = await slot(bob);
    await titled(bob, listedMs, 'Shown');
    // What the delete did before this change: unlink, keep the stream unlisted, delete the slot; the history stays.
    await db.run('UPDATE streams SET kept_unlisted = true, managed_stream_id = NULL WHERE managed_stream_id = ?', [oldMs]);
    await db.run('DELETE FROM managed_streams WHERE id = ?', [oldMs]);
    assert.deepStrictEqual(await kept(oldMs), ['Old on air', 'Old off air'], 'the old rows are there');
    const shown = await told(bob);
    assert.ok(!shown.includes('Old on air'), `a title of a stream on no list is not public: ${shown}`);
    assert.ok(!shown.includes('Old off air'), `nor that slot's title changed off air: ${shown}`);
    assert.deepStrictEqual(shown.sort(), ['Shown off air', 'Shown on air'], 'the listed slot\'s titles are');
    // A stream kept unlisted on its own (its slot's row says nothing) keeps its title off the list too.
    const lone = await pastStream(bob, null, 'Lone');
    await db.run('UPDATE streams SET kept_unlisted = true WHERE id = ?', [lone]);
    await auto.record({ userId: bob, streamId: lone, title: 'Lone title', source: 'streamer' });
    assert.ok(!(await told(bob)).includes('Lone title'), 'a stream on no list has no public title');
    void oldSid;

    // A title edit at the same moment as the delete: nothing of the slot is public afterwards.
    const cy = await streamer('racetitles');
    const race = await slot(cy, { unlisted: true });
    await titled(cy, race, 'Race');
    const ms = await db.getManagedStreamById(race);
    await Promise.all([
        writes.slot({ slot: ms, fields: { ...ms, title: 'Race at once' } }).catch(() => false),
        db.deleteManagedStream(race, cy),
        db.deleteManagedStream(race, cy),
    ]);
    assert.deepStrictEqual(await kept(race), [], 'no title of the slot is left');
    assert.deepStrictEqual(await told(cy), [], 'nothing public');

    console.log('deleted-hidden-slot-titles: a deleted unlisted slot\'s titles stay off the public list');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
