'use strict';
/**
 * Deleted takes leave the day's summaries too (docs/rundown.md, Deleting; plan 172). The Today card and the older
 * cited day summary are stored per day and were never touched by a delete, so a streamer who deleted a take kept
 * seeing its words in "Today's rundown". Now a card written from a deleted take is dropped, and so is that day's
 * cited summary; a card that never read it stays; a card from before cards listed their takes is dropped. This holds
 * for one take, one episode, all of a streamer's Rundown and a deleted VOD, and the receipt says what was cleared.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/rundown-delete-summaries.test.js
 */
const assert = require('assert');
const db = require('../server/db/database');

(async () => {
    await db.initDb();
    const today = require('../server/rundown/today');
    const day = require('../server/rundown/day');
    const del = require('../server/rundown/delete');
    const desk = require('../server/rundown/desk');

    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const u = await db.get('SELECT id FROM users WHERE username = ?', [username]);
        await db.ensureChannel(u.id);
        return Number(u.id);
    };
    const goose = await mk('delsumgoose');
    const ann = await mk('delsumann');
    const stream = async (uid, title) => Number((await db.createStream({ user_id: uid, title, category: 'Just Chatting', protocol: 'rtmp' })).lastInsertRowid);
    const take = async (sid, uid, saidAt, text, vod = null) => Number((await db.get(`INSERT INTO rundown_segments
        (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        VALUES (?, ?, NULL, 10, 60, ?, ?, ?, 4, '[]', ?, ?, 'live') RETURNING id`, [sid, uid, text, `${text}.`, text, vod, saidAt])).id);
    const cardFor = async (date, now) => today.refresh(date, { now, force: true, ai: async (_w, input) => ({
        headline: `The day ${date}`,
        summary: input.takes.map((t) => `${t.streamer} said ${t.take}.`).join(' '),
        highlights: input.takes.map((t) => ({ take_id: t.take_id, line: t.take })),
    }) });
    const cachedSummary = (date) => db.setSetting(day.summaryKey(date), JSON.stringify({ status: 'ready', generated_at: Date.now(), sentences: [{ text: 'A cited line.', take_ids: [1] }] }));

    // ── One take: the card that quoted it and the day's cited summary go; another day's card stays ──
    const D1 = '2026-11-11', D2 = '2026-11-12';
    const gStream = await stream(goose, 'Fridges');
    const aStream = await stream(ann, 'Builds');
    const secret = await take(gStream, goose, `${D1} 10:00:00`, 'My fridge password is a secret');
    await take(aStream, ann, `${D1} 11:00:00`, 'Rust builds are slow');
    const annOnly = await take(aStream, ann, `${D2} 09:00:00`, 'Compilers deserve a rest');
    const c1 = await cardFor(D1, Date.parse(`${D1}T12:00:00Z`));
    assert.ok(c1.take_ids.includes(secret), 'a card lists the takes it was written from');
    assert.match(c1.summary, /fridge password/);
    await cachedSummary(D1);
    const c2 = await cardFor(D2, Date.parse(`${D2}T12:00:00Z`));
    assert.deepStrictEqual(c2.take_ids, [annOnly]);

    const r1 = await del.deleteTake(secret, { id: goose });
    assert.deepStrictEqual([r1.takes, r1.day_summaries], [1, 1]);
    assert.strictEqual(r1.message, 'Deleted 1 take, and cleared the summary of 1 day', 'the receipt says the summary went too');
    assert.strictEqual(await today.get(D1), null, 'the card that quoted the deleted take is gone');
    assert.strictEqual(await db.getSetting(day.summaryKey(D1)), null, 'the day\'s cited summary is gone');
    assert.deepStrictEqual(await today.get(D2), c2, 'a card that never read the take stays');

    // Written again, the day's card only knows what is left.
    const again = await cardFor(D1, Date.parse(`${D1}T13:00:00Z`));
    assert.ok(!again.take_ids.includes(secret), 'the rewrite never reads the deleted take');
    assert.doesNotMatch(JSON.stringify(again), /fridge password/);

    // ── One episode: every day its takes were on ──
    const D3 = '2026-11-13', D4 = '2026-11-14';
    const eStream = await stream(goose, 'Late night');
    await take(eStream, goose, `${D3} 23:30:00`, 'The late night take');
    await take(eStream, goose, `${D4} 00:30:00`, 'The after midnight take');
    await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, chapters_json, vod_id, minutes, aired_at)
        VALUES (?, ?, 'Late night', 'late', 'recap', '[]', NULL, 60, ov_now())`, [eStream, goose]);
    await cardFor(D3, Date.parse(`${D3}T23:59:00Z`));
    await cardFor(D4, Date.parse(`${D4}T01:00:00Z`));
    const r2 = await del.deleteEpisode(eStream, { id: goose });
    assert.deepStrictEqual([r2.episodes, r2.takes, r2.day_summaries], [1, 2, 2]);
    assert.strictEqual(r2.message, 'Deleted 1 episode and 2 takes, and cleared the summaries of 2 days');
    assert.strictEqual(await today.get(D3), null);
    assert.strictEqual(await today.get(D4), null);

    // ── All my Rundown: a card from before cards listed their takes cannot say what it read, so it goes ──
    const D5 = '2026-11-15';
    await take(gStream, goose, `${D5} 10:00:00`, 'One more fridge thought');
    const old = { status: 'ready', version: today.CARD_VERSION, written_by: 'ai', date: D5, headline: 'Old card', summary: 'delsumgoose talked fridges.', highlights: [], generated_at: 1, latest_take_id: 1, take_count: 1, take_sample: 1 };
    await db.setSetting(today.KEY(D5), JSON.stringify(old));
    assert.ok(await today.get(D5), 'the old card is served before the delete');
    const r3 = await del.deleteAll({ id: goose });
    assert.strictEqual(r3.day_summaries, 1);
    assert.strictEqual(await today.get(D5), null, 'an old card on a day with a deleted take is dropped');
    assert.ok(await today.get(D1), 'ann\'s rewritten day, which no longer read goose, stays');
    assert.deepStrictEqual(await today.get(D2), c2);
    assert.strictEqual(del.receipt(0, 0, 0).message, 'Nothing to delete');

    // ── A deleted VOD takes the summaries written from its takes ──
    const D6 = '2026-11-16';
    const vStream = await stream(ann, 'Recorded');
    await take(vStream, ann, `${D6} 15:00:00`, 'A recorded take', 4711);
    await cardFor(D6, Date.parse(`${D6}T16:00:00Z`));
    await cachedSummary(D6);
    await desk.forgetVod(4711);
    assert.strictEqual(await today.get(D6), null, 'the deleted VOD\'s takes leave the day\'s card');
    assert.strictEqual(await db.getSetting(day.summaryKey(D6)), null, 'and its cited summary');

    // Nothing to forget changes nothing.
    assert.strictEqual(await today.forgetTakes([]), 0);
    assert.strictEqual(await today.forgetTakes([{ id: 1, said_at: 'not a day' }]), 0);

    console.log('rundown delete summaries: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
