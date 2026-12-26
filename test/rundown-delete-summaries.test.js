'use strict';
/**
 * Deleted takes leave the day's summaries too (docs/rundown.md, Deleting; plan 172). The Today card and the older
 * cited day summary are stored per day and were never touched by a delete, so a streamer who deleted a take kept
 * seeing its words in "Today's rundown". Now a card written from a deleted take is dropped, and so is that day's
 * cited summary; a card that never read it stays; a card from before cards listed their takes is dropped. This holds
 * for one take, one episode, all of a streamer's Rundown and a deleted VOD, and the receipt says what was cleared.
 *
 * A stored summary is bound to the takes it was written from: it is stored and served only while they are all still
 * public, whatever order a writer and a delete run in (writer-withdrawal-both-orders); a clean rewrite and a card that
 * never read the take stay; a clean-up that fails is kept and finished at the next check (cleanup-failure-retry).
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
    assert.strictEqual(await today.get(D5), null, 'an old card cannot say what it read, so it is never served');
    const r3 = await del.deleteAll({ id: goose });
    assert.strictEqual(r3.day_summaries, 1);
    assert.strictEqual(await db.getSetting(today.KEY(D5)), null, 'an old card on a day with a deleted take is dropped');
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

    // ── writer-withdrawal-both-orders: a card or a cited summary is bound to the takes it was written from ──
    const D7 = '2026-11-17';
    const wStream = await stream(ann, 'Writer race');
    const wKeep = await take(wStream, ann, `${D7} 09:00:00`, 'A take that stays');
    const wGone1 = await take(wStream, ann, `${D7} 10:00:00`, 'RACESECRET one');
    // Order 1: the delete, its clean-up included, ends while the AI writes (after the writer read the takes).
    const late = await today.refresh(D7, { now: Date.parse(`${D7}T12:00:00Z`), force: true, ai: async (_w, input) => {
        await del.deleteTake(wGone1, { id: ann });
        return { headline: 'Late', summary: input.takes.map((t) => `${t.streamer} said ${t.take}.`).join(' '), highlights: input.takes.map((t) => ({ take_id: t.take_id, line: t.take })) };
    } });
    assert.strictEqual(late, null, 'a card written from a take deleted meanwhile is not returned');
    assert.strictEqual(await db.getSetting(today.KEY(D7)), null, 'nor stored: the deleted take\'s words are nowhere');
    assert.strictEqual(await today.get(D7), null);
    // Order 2: the delete lands right after the card is stored, before anything else.
    const wGone2 = await take(wStream, ann, `${D7} 11:00:00`, 'RACESECRET two');
    const realSet = db.setSetting;
    db.setSetting = async (k, v) => {
        const r = await realSet(k, v);
        if (k === today.KEY(D7)) { db.setSetting = realSet; await del.deleteTake(wGone2, { id: ann }); }
        return r;
    };
    const early = await cardFor(D7, Date.parse(`${D7}T13:00:00Z`));
    db.setSetting = realSet;
    assert.strictEqual(early, null);
    assert.doesNotMatch(String(await db.getSetting(today.KEY(D7))), /RACESECRET/, 'stored, then withdrawn: nothing of it stays');
    assert.strictEqual(await today.get(D7), null);
    // Benign: the same writer run after the delete writes a clean card, and a late clean-up of that day keeps it.
    const clean = await cardFor(D7, Date.parse(`${D7}T14:00:00Z`));
    assert.deepStrictEqual(clean.take_ids, [wKeep], 'the rebuild reads only what is left');
    await today.markWithdrawn([{ said_at: `${D7} 10:00:00` }]);
    assert.strictEqual(await today.retryPending(), 0);
    assert.deepStrictEqual(await today.get(D7), clean, 'a clean rebuild survives a late clean-up of its day');
    assert.strictEqual(await db.getState(today.PENDING + D7), null, 'and the day owes nothing');
    // A clean card a writer stores while the clean-up looks at the stale one is not lost with it.
    const stale = { ...clean, headline: 'Stale', summary: 'RACESECRET again', take_ids: [wKeep, wGone1], generated_at: 1 };
    await realSet(today.KEY(D7), JSON.stringify(stale));
    const realGet = db.get, realGetSetting = db.getSetting;
    let swapped = false;
    const swap = async (out) => { if (!swapped) { swapped = true; await realSet(today.KEY(D7), JSON.stringify(clean)); } return out; };
    db.get = async (sql, params) => { const out = await realGet(sql, params); return /site_settings/.test(sql) && Array.isArray(params) && params[0] === today.KEY(D7) ? swap(out) : out; };
    db.getSetting = async (k) => { const out = await realGetSetting(k); return k === today.KEY(D7) ? swap(out) : out; };
    try { await today.forgetTakes([{ id: wGone1, said_at: `${D7} 10:00:00` }]); } finally { db.get = realGet; db.getSetting = realGetSetting; }
    assert.ok(swapped);
    assert.deepStrictEqual(await today.get(D7), clean, 'the clean card written meanwhile stays');
    // The cited summary: the same binding, through the day's own writer.
    const sStream = await stream(ann, 'Summary race');
    const sTakes = [];
    for (const [i, text] of ['Sum one', 'Sum two', 'SUMSECRET three'].entries()) sTakes.push(await take(sStream, ann, `2026-11-19 0${i + 1}:00:00`, text));
    const llm = require('../server/ai/llm');
    const ais = require('../server/ai/ai-service');
    const realLlm = { isEnabled: llm.isEnabled, bulkWithinBudget: llm.bulkWithinBudget }, realStructured = ais.structured;
    llm.isEnabled = async () => true;
    llm.bulkWithinBudget = async () => true;
    await db.setSetting('ai_rundown_day_summary_enabled', 'true');
    const said = (ids) => ({ summary: `Ann talked. [takes: ${ids[0]}] Then SUMSECRET came up. [takes: ${ids[2]}]` });
    try {
        ais.structured = async () => { await del.deleteTake(sTakes[2], { id: ann }); return said(sTakes); };
        const racing = await day.summary('2026-11-19', (await day.dayData('2026-11-19', { limit: 100 })).all);
        assert.deepStrictEqual(racing.sentences, [], 'a summary of a take deleted while it was written is not shown');
        assert.strictEqual(await db.getSetting(day.summaryKey('2026-11-19')), null, 'nor stored');
        sTakes[2] = await take(sStream, ann, '2026-11-19 04:00:00', 'Sum four');
        ais.structured = async () => said(sTakes);
        const fine = await day.summary('2026-11-19', (await day.dayData('2026-11-19', { limit: 100 })).all);
        assert.strictEqual(fine.status, 'ready');
        assert.deepStrictEqual(fine.source_ids, [sTakes[0], sTakes[1], sTakes[2]], 'a summary lists every take it read');
        await today.forgetTakes([{ id: wGone1, said_at: '2026-11-19 00:00:00' }]);
        assert.ok(await db.getSetting(day.summaryKey('2026-11-19')), 'a summary that never read a deleted take stays');
        ais.structured = async () => { throw new Error('a cached summary is served without asking again'); };
        assert.deepStrictEqual(await day.summary('2026-11-19', (await day.dayData('2026-11-19', { limit: 100 })).all), fine);
        await db.run('DELETE FROM rundown_segments WHERE id = ?', [sTakes[1]]);
        assert.deepStrictEqual((await day.summary('2026-11-19', (await day.dayData('2026-11-19', { limit: 100 })).all)).sentences, [], 'a cached summary whose take is gone is not served');
    } finally { Object.assign(llm, realLlm); ais.structured = realStructured; await db.setSetting('ai_rundown_day_summary_enabled', 'false'); }

    // ── cleanup-failure-retry: a clean-up that fails does not fail the delete, is kept, and is finished later ──
    const D8 = '2026-11-18';
    const fStream = await stream(ann, 'Flaky');
    const fKeep = await take(fStream, ann, `${D8} 09:00:00`, 'Flaky stays');
    const fGone = await take(fStream, ann, `${D8} 10:00:00`, 'FLAKYSECRET');
    await cardFor(D8, Date.parse(`${D8}T12:00:00Z`));
    await realSet(day.summaryKey(D8), JSON.stringify({ status: 'ready', generated_at: Date.now(), sentences: [{ text: 'FLAKYSECRET cited.', take_ids: [fGone] }], source_ids: [fKeep, fGone] }));
    const realRun = db.run, realDeleteSetting = db.deleteSetting;
    const broken = () => { throw new Error('the database went away'); };
    db.run = async (sql, params) => (/DELETE FROM site_settings/.test(sql) ? broken() : realRun(sql, params));
    db.deleteSetting = async (k) => (/^rundown_(today|day_summary):/.test(k) ? broken() : realDeleteSetting(k));
    let r4;
    try { r4 = await del.deleteTake(fGone, { id: ann }); } finally { db.run = realRun; db.deleteSetting = realDeleteSetting; }
    assert.strictEqual(r4.takes, 1, 'the take is deleted even though its day\'s clean-up failed');
    assert.strictEqual(await today.get(D8), null, 'the card that read it is not served meanwhile');
    assert.ok(await db.getState(today.PENDING + D8), 'the day keeps owing its clean-up');
    assert.strictEqual(await today.retryPending(), 1, 'the next check finishes it');
    assert.strictEqual(await db.getSetting(today.KEY(D8)), null);
    assert.strictEqual(await db.getSetting(day.summaryKey(D8)), null);
    assert.strictEqual(await db.getState(today.PENDING + D8), null, 'and the day owes nothing more');
    // A deleted VOD whose write-up could not be dropped at all is tried again too (media-proxy/purge.js).
    const D9 = '2026-11-20';
    const vStream2 = await stream(ann, 'Recorded again');
    await take(vStream2, ann, `${D9} 15:00:00`, 'VODSECRET take', 4712);
    await cardFor(D9, Date.parse(`${D9}T16:00:00Z`));
    const purge = require('../server/media-proxy/purge');
    const realForget = desk.forgetVod;
    desk.forgetVod = async () => { throw new Error('the database went away'); };
    try { await purge.afterDelete('vod', 4712); } finally { desk.forgetVod = realForget; }
    assert.ok(await db.get('SELECT 1 FROM rundown_segments WHERE vod_id = 4712'), 'the failed purge left the take');
    await today.retryPending();
    assert.ok(!await db.get('SELECT 1 FROM rundown_segments WHERE vod_id = 4712'), 'the next check drops it');
    assert.strictEqual(await db.getSetting(today.KEY(D9)), null, 'and the card written from it');
    assert.strictEqual(await db.getState(`${today.PENDING_VOD}4712`), null);
    // A check that runs while a delete is between its mark and its rows going finds every take still there, so it
    // settles the day and takes the mark. The delete marks the day again once its rows are gone, so a clean-up of its
    // own that then fails is still finished by the next check (12-23: the card kept the deleted take's words for good).
    const D10 = '2026-11-21';
    const mStream = await stream(ann, 'Mark race');
    await take(mStream, ann, `${D10} 09:00:00`, 'Mark race stays');
    const mGone = await take(mStream, ann, `${D10} 10:00:00`, 'MARKSECRET take');
    await cardFor(D10, Date.parse(`${D10}T12:00:00Z`));
    await realSet(day.summaryKey(D10), JSON.stringify({ status: 'ready', generated_at: Date.now(), sentences: [{ text: 'MARKSECRET cited.', take_ids: [mGone] }], source_ids: [mGone] }));
    let checked = false;
    db.run = async (sql, params) => {
        if (!checked && /DELETE FROM rundown_reactions/.test(sql)) { checked = true; await today.retryPending(); }
        return /DELETE FROM site_settings/.test(sql) ? broken() : realRun(sql, params);
    };
    let r5;
    try { r5 = await del.deleteTake(mGone, { id: ann }); } finally { db.run = realRun; }
    assert.ok(checked, 'the check ran between the mark and the delete');
    assert.strictEqual(r5.takes, 1);
    assert.ok(await db.getState(today.PENDING + D10), 'the day still owes its clean-up after the check that ran meanwhile');
    await today.retryPending();
    assert.doesNotMatch(String(await db.getSetting(today.KEY(D10))), /MARKSECRET/, 'the next check drops the card');
    assert.strictEqual(await db.getSetting(day.summaryKey(D10)), null, 'and the cited summary');
    assert.strictEqual(await db.getState(today.PENDING + D10), null);
    // The same for a deleted VOD (desk.forgetVod), whose clean-up failure is not retried as a VOD.
    const D11 = '2026-11-22';
    await take(mStream, ann, `${D11} 09:00:00`, 'Mark race VOD stays');
    await take(mStream, ann, `${D11} 10:00:00`, 'MARKVODSECRET take', 4713);
    await cardFor(D11, Date.parse(`${D11}T12:00:00Z`));
    checked = false;
    db.run = async (sql, params) => {
        if (!checked && /DELETE FROM rundown_reactions/.test(sql)) { checked = true; await today.retryPending(); }
        return /DELETE FROM site_settings/.test(sql) ? broken() : realRun(sql, params);
    };
    try { await desk.forgetVod(4713); } finally { db.run = realRun; }
    assert.ok(checked);
    await today.retryPending();
    assert.doesNotMatch(String(await db.getSetting(today.KEY(D11))), /MARKVODSECRET/, 'the deleted VOD\'s take leaves the card too');
    assert.strictEqual(await db.getState(today.PENDING + D11), null);
    // Unaffected siblings: cards of days no delete touched stay.
    assert.deepStrictEqual(await today.get(D2), c2);
    assert.deepStrictEqual(await today.get(D7), clean);

    // ── staff-hidden take (review of 2ea7ca79, point 2): a moderator takedown withholds the Today card at once ──
    const H1 = '2026-11-23';
    const hStream = await stream(ann, 'Takedown');
    await take(hStream, ann, `${H1} 09:00:00`, 'Takedown stays');
    const hGone = await take(hStream, ann, `${H1} 10:00:00`, 'HIDESECRET take');
    await cardFor(H1, Date.parse(`${H1}T12:00:00Z`));
    assert.match(JSON.stringify(await today.get(H1)), /HIDESECRET/);
    await require('../server/rundown/read').hide('segment', hGone);
    assert.strictEqual(await today.get(H1), null, 'a card written from a staff-hidden take is not served');
    assert.strictEqual((await day.highlightCredits(H1, [hGone]))[0].username, null, 'the hidden take credits nobody');

    // ── hidden episode (point 4): its takes leave the day, and a summary written from them is not served ──
    const H2 = '2026-11-24';
    const epStream = await stream(ann, 'Hidden episode');
    const epTakes = [];
    for (const [i, text] of ['EPSECRET one', 'EPSECRET two', 'EPSECRET three'].entries()) epTakes.push(await take(epStream, ann, `${H2} 0${i + 1}:00:00`, text));
    await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, chapters_json, vod_id, minutes, aired_at)
        VALUES (?, ?, 'Hidden episode', 'l', 'r', '[]', NULL, 60, ov_now())`, [epStream, ann]);
    await cardFor(H2, Date.parse(`${H2}T12:00:00Z`));
    await realSet(day.summaryKey(H2), JSON.stringify({ status: 'ready', generated_at: Date.now(), sentences: [{ text: 'EPSECRET cited.', take_ids: [epTakes[0]] }], source_ids: epTakes }));
    assert.strictEqual((await day.dayData(H2, { limit: 100 })).total, 3);
    assert.strictEqual((await day.sources(epTakes)).public, true);
    await require('../server/rundown/read').hide('episode', epStream);
    const hiddenDay = await day.dayData(H2, { limit: 100 });
    assert.deepStrictEqual([hiddenDay.all.length, hiddenDay.total], [0, 0], 'a hidden episode\'s takes are not on the day page');
    assert.deepStrictEqual(await day.sources(epTakes), { exist: true, public: false }, 'nor public for a stored summary');
    const ownerDay = await day.dayData(H2, { limit: 100, viewer: { userId: ann } });
    assert.strictEqual(ownerDay.total, 0, 'a takedown holds for its streamer too, as a hidden take does');
    assert.strictEqual(await today.get(H2), null, 'the card is withheld');
    assert.doesNotMatch(JSON.stringify(await day.getDay(H2, {})), /EPSECRET/, 'and the day, its summary included, says nothing of it');

    // ── citations past the 30 fed (point 3): a sentence may cite only a take the summary lists as read ──
    const C1 = '2026-11-25';
    const cStream = await stream(ann, 'Busy day');
    const cTakes = [];
    for (let i = 0; i < 32; i++) cTakes.push(await take(cStream, ann, `${C1} ${String(Math.floor(i / 4) + 10).padStart(2, '0')}:${String((i % 4) * 10).padStart(2, '0')}:00`, `Busy take ${i}`));
    llm.isEnabled = async () => true;
    llm.bulkWithinBudget = async () => true;
    await db.setSetting('ai_rundown_day_summary_enabled', 'true');
    try {
        ais.structured = async (_w, input) => {
            assert.strictEqual(input.takes.length, 30, 'the model reads 30 takes');
            return { summary: `Ann was busy. [takes: ${cTakes[0]}] Ann also said UNFEDSECRET. [takes: ${cTakes[31]}]` };
        };
        const busy = await day.summary(C1, (await day.dayData(C1, { limit: 100 })).all);
        assert.strictEqual(busy.status, 'ready');
        assert.ok(!busy.source_ids.includes(cTakes[31]), 'the 32nd take was not fed');
        assert.deepStrictEqual(busy.sentences.map((x) => x.take_ids), [[cTakes[0]]], 'a sentence citing a take the model never read is dropped');
        for (const x of busy.sentences) for (const id of x.take_ids) assert.ok(busy.source_ids.includes(id), 'every cited take is listed as read');
        // A summary stored before that rule, citing a take it does not list, goes when that take is deleted.
        const legacy = { status: 'ready', generated_at: Date.now(), sentences: [{ text: 'UNFEDSECRET cited.', take_ids: [cTakes[31]] }], source_ids: cTakes.slice(0, 30) };
        await realSet(day.summaryKey(C1), JSON.stringify(legacy));
        ais.structured = async () => ({ summary: '' });
        assert.deepStrictEqual(await day.summary(C1, (await day.dayData(C1, { limit: 100 })).all), legacy, 'served while every take it rests on is public');
        await del.deleteTake(cTakes[31], { id: ann });
        assert.doesNotMatch(String(await db.getSetting(day.summaryKey(C1))), /UNFEDSECRET/, 'deleting a cited take drops the summary that cited it');
        await realSet(day.summaryKey(C1), JSON.stringify(legacy));
        assert.doesNotMatch(JSON.stringify(await day.summary(C1, (await day.dayData(C1, { limit: 100 })).all)), /UNFEDSECRET/, 'and a copy of it is never served');
    } finally { Object.assign(llm, realLlm); ais.structured = realStructured; await db.setSetting('ai_rundown_day_summary_enabled', 'false'); }

    // ── default audience (review of 9f1b3867, point 2): a take with no share row has its streamer's default ──
    // The streamer sets their default to Only me (no apply to all): their takes leave the timeline and the Today card,
    // and the day's cited summary written from them goes with them, for a past day too (an ended day's summary has no age).
    const P1 = '2026-11-26';
    const pat = await mk('delsumpat');
    const pStream = await stream(pat, 'Default private');
    const pTakes = [];
    for (const [i, text] of ['PRIVSECRET one', 'PRIVSECRET two', 'PRIVSECRET three'].entries()) pTakes.push(await take(pStream, pat, `${P1} 0${i + 1}:00:00`, text));
    // Three public takes of someone else keep the day at its minimum, so the stored summary is what a reader is given.
    const qStream = await stream(ann, 'Default private neighbours');
    for (const [i, text] of ['Neighbour one', 'Neighbour two', 'Neighbour three'].entries()) await take(qStream, ann, `${P1} 1${i}:00:00`, text);
    assert.ok(!await db.get("SELECT 1 FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(pStream)]), 'the episode has no share row');
    const settings = require('../server/rundown/settings');
    llm.isEnabled = async () => true;
    llm.bulkWithinBudget = async () => true;
    await db.setSetting('ai_rundown_day_summary_enabled', 'true');
    try {
        ais.structured = async () => ({ summary: `Pat said PRIVSECRET. [takes: ${pTakes[0]}] And more. [takes: ${pTakes[1]}]` });
        await cardFor(P1, Date.parse(`${P1}T12:00:00Z`));
        const open = await day.getDay(P1, {});
        assert.strictEqual(open.summary.status, 'ready');
        assert.match(JSON.stringify(open.summary.sentences), /PRIVSECRET/, 'written while the default is Everyone');
        assert.match(JSON.stringify(await today.get(P1)), /PRIVSECRET/);
        await settings.setDefaultAudience(pat, 'private');
        ais.structured = async () => { throw new Error('nothing is written from private takes'); };
        const closed = await day.getDay(P1, {});
        assert.deepStrictEqual([closed.timeline.total, closed.summary.sentences], [3, []], 'the cached summary is not served once the default is Only me');
        assert.doesNotMatch(JSON.stringify(closed), /PRIVSECRET/, 'nor any word of it');
        assert.strictEqual(await today.get(P1), null, 'and the Today card is withheld, as before');
        assert.deepStrictEqual(await day.sources(pTakes), { exist: true, public: false }, 'private by default is not public');
        assert.strictEqual(await day.storeBound(day.summaryKey('2026-11-27'), { sentences: [] }, pTakes), false, 'and nothing is stored from it');
        // The default changes while the AI writes: the summary is not stored, so it is not served afterwards either.
        await settings.setDefaultAudience(pat, 'public');
        await db.deleteSetting(day.summaryKey(P1));
        ais.structured = async () => { await settings.setDefaultAudience(pat, 'private'); return { summary: `Pat said PRIVSECRET. [takes: ${pTakes[0]}]` }; };
        assert.deepStrictEqual((await day.getDay(P1, {})).summary.sentences, [], 'a summary whose takes went private while it was written is not shown');
        assert.strictEqual(await db.getSetting(day.summaryKey(P1)), null, 'nor stored');
        // Its own share row still decides over the default: Everyone on the episode is served under an Only me default.
        assert.strictEqual(await settings.defaultAudience(pat), 'private');
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, ?, 'public')", [String(pStream), JSON.stringify({ kind: 'user', id: 'pat' })]);
        assert.deepStrictEqual(await day.sources(pTakes), { exist: true, public: true }, 'a share row of Everyone outranks the default');
    } finally { Object.assign(llm, realLlm); ais.structured = realStructured; await db.setSetting('ai_rundown_day_summary_enabled', 'false'); }

    // Nothing to forget changes nothing.
    assert.strictEqual(await today.forgetTakes([]), 0);
    assert.strictEqual(await today.forgetTakes([{ id: 1, said_at: 'not a day' }]), 0);

    console.log('rundown delete summaries: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
