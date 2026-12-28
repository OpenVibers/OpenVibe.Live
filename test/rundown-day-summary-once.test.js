'use strict';
// The Rundown day summary (server/rundown/day.js) asks the AI at most once an hour per day: an answer with no cited
// sentence, or a call that failed, is stored with its time and served for the hour like a ready one, and asked again
// after it. Only the first page of the day carries the summary; later pages answer null and ask nothing. Two first
// pages at once share one AI run.
//   node --import ./test/helpers/pg-preload.mjs test/rundown-day-summary-once.test.js
const assert = require('assert');
console.log = ((log) => (...a) => { if (!/^\[/.test(String(a[0]))) log(...a); })(console.log);
const db = require('../server/db/database');
const llm = require('../server/ai/llm');
const aiService = require('../server/ai/ai-service');
const day = require('../server/rundown/day');

(async () => {
    await db.initDb();
    const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    const username = `dayonce${run}`;
    await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: 'Day', stream_key: username.padEnd(32, '0') });
    const uid = Number((await db.get('SELECT id FROM users WHERE username = ?', [username])).id);
    await db.ensureChannel(uid);
    const sid = Number((await db.createStream({ user_id: uid, title: 'Talk', category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    const date = '2026-11-14';
    await db.run('DELETE FROM rundown_segments WHERE DATE(said_at)=?', [date]);
    for (let i = 0; i < 4; i++) {
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, start_sec, end_sec, title, what, score, quotes_json, said_at, status)
            VALUES (?, ?, ?, ?, ?, 'they talked about kites', 4, '[]', ?, 'live')`, [sid, uid, 60 * i, 60 * i + 30, `Take ${i}`, `${date} 1${i}:00:00`]);
    }
    const key = day.summaryKey(date);
    await db.setSetting(key, '');
    await db.setSetting('ai_rundown_day_summary_enabled', 'true');
    llm.isEnabled = async () => true;
    llm.bulkWithinBudget = async () => true;
    let calls = 0, answer = async () => ({ summary: 'A quiet day of kites. Nothing else.' });
    aiService.structured = async () => { calls++; return answer(); };
    const realNow = Date.now;
    let shift = 0;
    Date.now = () => realNow() + shift;
    try {
        // The writer cites nothing: the empty answer is stored and the next views do not ask again.
        const first = await day.getDay(date, { viewer: null, offset: 0, limit: 100 });
        assert.strictEqual(first.summary.status, 'unavailable');
        assert.strictEqual(calls, 1);
        const raw = await db.getSetting(key);
        assert.ok(raw, 'the empty answer is stored');
        const kept = JSON.parse(raw);
        assert.ok(Number(kept.generated_at) > 0 && Array.isArray(kept.source_ids) && kept.sentences.length === 0, 'the empty answer is stored with its time and takes');
        await day.getDay(date, { viewer: null, offset: 0, limit: 100 });
        await day.getDay(date, { viewer: { userId: uid }, offset: 0, limit: 50 });
        assert.strictEqual(calls, 1, 'the empty answer is served for the hour');

        // Later pages carry no summary and ask nothing.
        await db.setSetting(key, '');
        const later = await day.getDay(date, { viewer: null, offset: 100, limit: 100 });
        assert.strictEqual(later.summary, null, 'a later page has no summary');
        assert.strictEqual(calls, 1, 'and does not ask the AI');

        // A call that fails is kept for the hour too.
        answer = async () => { throw new Error('upstream down'); };
        assert.strictEqual((await day.getDay(date, { viewer: null, offset: 0, limit: 100 })).summary.status, 'unavailable');
        assert.strictEqual(calls, 2);
        await day.getDay(date, { viewer: null, offset: 0, limit: 100 });
        assert.strictEqual(calls, 2, 'a failed call is not repeated on the next view');

        // An hour on (the day is long over), it is asked again; this time the writer cites a take.
        shift = 61 * 60 * 1000;
        const firstTake = (await day.dayData(date, { viewer: null })).all[0].id;
        answer = async () => ({ summary: `Kites flew high. [take: ${firstTake}]` });
        const again = await day.getDay(date, { viewer: null, offset: 0, limit: 100 });
        assert.strictEqual(calls, 3, 'an empty answer older than an hour is asked again');
        assert.strictEqual(again.summary.status, 'ready');

        // Two first pages at once share one AI run.
        await db.setSetting(key, '');
        let release;
        const gate = new Promise((r) => { release = r; });
        const ready = answer;
        answer = async () => { await gate; return ready(); };
        const both = Promise.all([day.getDay(date, { viewer: null, offset: 0, limit: 100 }), day.getDay(date, { viewer: null, offset: 0, limit: 100 })]);
        await new Promise((r) => setTimeout(r, 200));
        release();
        const [a, b] = await both;
        assert.strictEqual(calls, 4, 'two requests at once ask the AI once');
        assert.deepStrictEqual(a.summary, b.summary);
    } finally { Date.now = realNow; }
    console.log('rundown day summary asks the AI at most once an hour: OK');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
