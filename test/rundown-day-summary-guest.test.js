'use strict';
// The day summary (server/rundown/day.js) is stored once per day under rundown_day_summary:<date> and every visitor
// reads it, so it is written from what a guest sees. A streamer whose own take is private loads the day first: the AI
// is given none of that take, the stored summary cites none of it, and a guest is served the same summary. A summary
// stored before (one citing a take a guest cannot see) is written again, and a take made private while the AI wrote
// is left out of what is kept.
const assert = require('assert');
const db = require('../server/db/database');
const llm = require('../server/ai/llm');
const aiService = require('../server/ai/ai-service');
const day = require('../server/rundown/day');

(async () => {
    await db.initDb();
    // The test database outlives one run: names of their own, and the day starts empty.
    const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    const mk = async (name) => {
        const username = `${name}${run}`;
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: name, stream_key: username.padEnd(32, '0') });
        const u = await db.get('SELECT id FROM users WHERE username = ?', [username]);
        await db.ensureChannel(u.id);
        return Number(u.id);
    };
    const goose = await mk('sumgoose');
    const ann = await mk('sumann');
    const stream = async (uid) => Number((await db.createStream({ user_id: uid, title: 'Talk', category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    const gooseStream = await stream(goose);
    const annStream = await stream(ann);
    const date = '2026-11-12';
    await db.run('DELETE FROM rundown_segments WHERE DATE(said_at)=?', [date]);
    const take = async (sid, uid, i, what) => Number((await db.get(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, 4, '[]', NULL, ?, 'live') RETURNING id`, [sid, uid, 60 * i, 60 * i + 40, `Take ${i}`, what, `${date} 1${i}:00:00`])).id);
    const pub = [];
    for (let i = 0; i < 3; i++) pub.push(await take(gooseStream, goose, i, `sumgoose talked about fridges (${i}).`));
    const secret = await take(annStream, ann, 4, 'sumann told a secret plan.');
    // Ann's episode is Only me.
    await db.run("INSERT INTO rundown_visibility(stream_id, vod_audience) VALUES (?, 'private')", [annStream]);

    await db.setSetting('ai_rundown_day_summary_enabled', 'true');
    llm.isEnabled = async () => true;
    llm.bulkWithinBudget = async () => true;
    const inputs = [];
    let during = null;
    // The AI writes one sentence per take it is given, each citing that take.
    aiService.structured = async (task, input) => {
        inputs.push(input);
        if (during) await during();
        return { summary: input.takes.map((t) => { const id = t.what.match(/\[take:(\d+)\]/)[1]; return `Someone said ${id} things. [take: ${id}]`; }).join(' ') };
    };
    const key = `rundown_day_summary:${date}`;
    const seen = (sum) => JSON.stringify(sum);
    // Whether a summary (or an AI input) names the private take: by its id or by its words.
    const names = (x) => seen(x).includes(`[take:${secret}]`) || seen(x).includes('secret')
        || ((x && x.sentences) || []).some((s) => s.take_ids.includes(secret) || new RegExp(`\\b${secret}\\b`).test(s.text));

    // Ann, signed in, opens the front page first (limit 100, offset 0: the path that reused her own rows).
    const own = await day.getDay(date, { viewer: { userId: ann }, offset: 0, limit: 100 });
    assert.ok(own.timeline.items.some((t) => t.id === secret), 'her own timeline still shows her private take');
    assert.strictEqual(inputs.length, 1, 'the summary was written');
    assert.ok(!names(inputs[0]), 'the AI is not given her private take');
    const stored = JSON.parse(await db.getSetting(key));
    assert.strictEqual(stored.status, 'ready');
    assert.deepStrictEqual(stored.sentences.flatMap((s) => s.take_ids).sort(), [...pub].sort(), 'the stored summary cites the public takes only');
    assert.ok(!names(stored), 'and says nothing of the private one');
    assert.deepStrictEqual(own.summary, stored);

    // A guest gets the same stored summary, without a second AI call.
    const guest = await day.getDay(date, { viewer: null, offset: 0, limit: 100 });
    assert.strictEqual(inputs.length, 1, 'the guest reads the stored summary');
    assert.deepStrictEqual(guest.summary, stored);
    assert.ok(!guest.timeline.items.some((t) => t.id === secret));

    // The paged path (limit 50) builds it from the guest view too.
    await db.setSetting(key, '');
    await day.getDay(date, { viewer: { userId: ann }, offset: 0, limit: 50 });
    assert.strictEqual(inputs.length, 2);
    assert.ok(!names(inputs[1]), 'a paged request gives the AI no private take either');

    // A summary stored before this change, citing the private take, is not served to anyone: it is written again.
    const old = { status: 'ready', generated_at: Date.now(), sentences: [{ text: 'Someone told a secret plan.', take_ids: [secret], channel_ids: [] }, ...stored.sentences] };
    await db.setSetting(key, JSON.stringify(old));
    const again = await day.getDay(date, { viewer: null, offset: 0, limit: 100 });
    assert.strictEqual(inputs.length, 3, 'the old summary is written again');
    assert.ok(!names(again.summary) && again.summary.status === 'ready');
    assert.ok(!(await db.getSetting(key)).includes('secret'), 'and the stored copy is replaced');

    // A public take made Only me while the AI writes: its sentence is not kept.
    await db.setSetting(key, '');
    during = async () => { await db.run("INSERT INTO rundown_visibility(stream_id, vod_audience) VALUES (?, 'private') ON CONFLICT (stream_id) DO UPDATE SET vod_audience='private'", [gooseStream]); };
    const late = await day.getDay(date, { viewer: null, offset: 0, limit: 100 });
    assert.strictEqual(late.summary.status, 'unavailable', 'every take went private while it was written: nothing is kept');
    assert.ok(!(await db.getSetting(key) || '').includes('Someone said'), 'and nothing is stored');
    console.log('rundown day summary from the guest view: OK');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
