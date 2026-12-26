'use strict';
// The Rundown's Today card (server/rundown/today.js): the job is due-based — the first three takes make a card,
// then at most one write per 30 minutes and only when a take newer than the stored card exists; today's takes are
// sampled across the day; the stored words pass the public-text filter and the explicit guard; a highlight can only
// point at a take it was given; the server-rendered card links every highlight to its take's anchor.
const assert = require('assert');
const db = require('../server/db/database');
const today = require('../server/rundown/today');
const day = require('../server/rundown/day');

(async () => {
    const now = Date.parse('2026-11-11T12:00:00Z');
    assert.strictEqual(today.utcDay(now), '2026-11-11');
    assert.strictEqual(today.utcDay(Date.parse('2026-11-11T23:59:59Z')), '2026-11-11');

    // ── Cadence: never before three takes, then 30 minutes apart with a new take ──
    assert.strictEqual(today.isDue(null, { now, total: 0, latest_take_id: null }), false, 'a day with no takes has no card');
    assert.strictEqual(today.isDue(null, { now, total: 1, latest_take_id: 9 }), true, 'the first take makes a card');
    assert.strictEqual(today.isDue({ version: today.CARD_VERSION, generated_at: now - 29 * 60000, latest_take_id: 9 }, { now, total: 10, latest_take_id: 10 }), false, 'not before 30 minutes');
    assert.strictEqual(today.isDue({ version: today.CARD_VERSION, generated_at: now - 31 * 60000, latest_take_id: 9 }, { now, total: 10, latest_take_id: 9 }), false, 'no new takes, no write');
    assert.strictEqual(today.isDue({ version: today.CARD_VERSION, generated_at: now - 31 * 60000, latest_take_id: 9 }, { now, total: 10, latest_take_id: 10 }), true, 'a new take after 30 minutes');
    assert.strictEqual(today.isDue({ version: today.CARD_VERSION, generated_at: now - 31 * 60000, latest_take_id: 9 }, { now, total: 10, latest_take_id: 8 }), false, 'an older cursor never rewrites');
    assert.strictEqual(today.isDue({ generated_at: now - 1000, latest_take_id: 9 }, { now, total: 10, latest_take_id: 9 }), true, 'a card from before this version is not a card');
    assert.strictEqual(today.isDue({ version: today.CARD_VERSION, generated_at: now - 31 * 60000, latest_take_id: 9 }, { now, total: 10, latest_take_id: 9, withheld: true }), true, 'a withheld card is rewritten after 30 minutes, new take or not');
    assert.strictEqual(today.isDue({ version: today.CARD_VERSION, generated_at: now - 29 * 60000, latest_take_id: 9 }, { now, total: 10, latest_take_id: 9, withheld: true }), false, 'but not before');
    assert.strictEqual(today.isDue({ version: today.CARD_VERSION, generated_at: now - 31 * 60000, latest_take_id: 9 }, { now, total: 0, latest_take_id: null, withheld: true }), false, 'nor with no public take left');

    // ── Sampling: first and last of the day, no duplicates, up to 30 ──
    const items = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, title: `take ${i + 1}` }));
    const sample = today.sampleTakes(items, 30);
    assert.strictEqual(sample.length, 30);
    assert.strictEqual(sample[0].id, 1);
    assert.strictEqual(sample[29].id, 100);
    assert.strictEqual(new Set(sample.map((x) => x.id)).size, 30);
    assert.deepStrictEqual(today.sampleTakes(items.slice(0, 4), 30).map((x) => x.id), [1, 2, 3, 4], 'a small day is kept whole');

    // ── The words are public text: clean, and a card that says something sexual is never stored ──
    const out = today.cardText({
        headline: '<b>Fridges  and builds</b>',
        summary: '## The day\n- goosely read about fridges.\nann fixed a build.',
        highlights: [{ take_id: 1, line: 'The fridge line' }, { take_id: 1, line: 'The same take again' }, { take_id: 2, line: ' **It compiles!** ' }],
    });
    assert.deepStrictEqual(out, { headline: 'Fridges and builds', summary: 'goosely read about fridges. ann fixed a build.', highlights: [{ take_id: 1, line: 'The fridge line' }, { take_id: 2, line: 'It compiles!' }] });
    assert.strictEqual(today.cardText({ headline: 'A night', summary: 'They watched porn.', highlights: [] }), null, 'the explicit guard');
    assert.strictEqual(today.cardText({ headline: 'No summary', highlights: [] }), null);

    // ── The fallback: when the AI answers nothing usable, the takes themselves still make an honest card ──
    const fb = today.fallbackCard('2026-11-11', [
        { id: 41, stream_id: 12, take: 'Internet fridges are a bad idea.', what: 'They read about hacked fridges.', channel: { username: 'goosely' }, topic: { title: 'Fridges hacked' } },
        { id: 42, stream_id: 13, take: null, what: 'ann fixed a build live.', channel: { username: 'ann' }, topic: { title: 'Rust builds' } },
    ], 2, now, 42);
    assert.strictEqual(fb.written_by, 'live');
    assert.strictEqual(fb.headline, 'Fridges hacked and Rust builds');
    assert.strictEqual(fb.summary, 'goosely talked about Fridges hacked: Internet fridges are a bad idea. ann talked about Rust builds: ann fixed a build live.');
    assert.deepStrictEqual(fb.highlights.map((h) => h.url), ['/rundown/e/12#rd-take-41', '/rundown/e/13#rd-take-42']);
    assert.match(today.ssrHtml(fb), /From today’s takes\./, 'the fallback says where its words came from');
    assert.strictEqual(today.fallbackCard('2026-11-11', [{ id: 1, stream_id: 1, take: 'porn', what: '', channel: { username: 'a' }, topic: null }], 1, now, 1), null, 'the explicit guard covers the fallback');

    // ── The server-rendered card: kit markup, every highlight a link to its take ──
    const html = today.ssrHtml({ status: 'ready', headline: 'Fridges & builds', summary: 'A day about fridges and one stubborn compiler.', highlights: [
        { take_id: 41, line: 'The fridge line', url: '/rundown/e/12#rd-take-41', username: 'goosely', topic: 'Fridges' },
        { take_id: 42, line: 'It compiles at last', stream_id: 13, username: 'ann', topic: 'Rust builds' },
    ] });
    assert.match(html, /class="ovk-section"/);
    assert.match(html, /Fridges &amp; builds/);
    assert.match(html, /A day about fridges and one stubborn compiler\./);
    assert.match(html, /href="\/rundown\/e\/12#rd-take-41"/);
    assert.match(html, /href="\/rundown\/e\/13#rd-take-42"/);
    assert.match(html, /The fridge line/);
    assert.match(html, /goosely/);
    assert.strictEqual(today.ssrHtml(null), '', 'no card, no markup');

    // ── Stored per day, and read back through the day's API shape ──
    await db.initDb();
    const mk = async (username, display) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: display || username, stream_key: username.padEnd(32, '0') });
        const u = await db.get('SELECT id FROM users WHERE username = ?', [username]);
        await db.ensureChannel(u.id);
        return u.id;
    };
    const goose = await mk('goosely', 'goosely');
    const streamId = Number((await db.createStream({ user_id: goose, title: 'Tech news', category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    const date = '2026-11-11';
    for (let i = 0; i < 3; i++) {
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 4, '[]', NULL, ?, 'live')`, [streamId, goose, 60 * i, 60 * i + 40, `Take ${i}`, `goosely talked about fridges (${i}).`, i === 1 ? 'Internet fridges are a bad idea.' : null, `${date} 1${i}:00:00`]);
    }
    const ids = (await db.all('SELECT id FROM rundown_segments ORDER BY id')).map((r) => Number(r.id));
    const card = await today.refresh(date, { now, ai: async () => ({
        headline: 'Fridges and the build',
        summary: 'goosely spent the morning on hacked fridges. The take was that the internet does not belong in a fridge.',
        highlights: [{ take_id: ids[1], line: 'The fridge take that started it all.' }, { take_id: 999999, line: 'Not a take of today.' }],
    }) });
    assert.ok(card, 'the first card is written');
    assert.strictEqual(card.status, 'ready');
    assert.strictEqual(card.version, today.CARD_VERSION);
    assert.strictEqual(card.take_count, 3);
    assert.deepStrictEqual(card.take_ids, ids, 'the card lists every take it was written from, not only its highlights');
    assert.strictEqual(card.highlights.length, 1, 'only a real take becomes a highlight');
    assert.deepStrictEqual(card.highlights[0], {
        take_id: ids[1], line: 'The fridge take that started it all.', stream_id: streamId, username: 'goosely', display_name: 'goosely', topic: null, url: `/rundown/e/${streamId}#rd-take-${ids[1]}`,
    });
    assert.deepStrictEqual(await today.get(date), card, 'the card is stored and read back');
    assert.strictEqual(await today.get('2026-11-10'), null, 'another day has no card');

    await db.run("UPDATE users SET display_name = 'Renamed creator' WHERE id = ?", [goose]);
    const publicCard = await today.get(date);
    assert.equal(publicCard.highlights[0].display_name, 'Renamed creator');
    for (const [withdraw, restore] of [
        ["UPDATE rundown_segments SET status='out' WHERE stream_id=?", "UPDATE rundown_segments SET status='live' WHERE stream_id=?"],
        ["UPDATE rundown_segments SET status='hidden' WHERE stream_id=?", "UPDATE rundown_segments SET status='live' WHERE stream_id=?"],
        ["INSERT INTO rundown_visibility(stream_id, vod_audience) VALUES (?, 'people')", 'DELETE FROM rundown_visibility WHERE stream_id=?'],
        ["INSERT INTO shares(service, kind, resource_id, owner_subject, audience) VALUES ('live','rundown-episode',CAST(? AS text),'{}','link')",
            "DELETE FROM shares WHERE resource_id=CAST(? AS text)"],
    ]) {
        await db.run(withdraw, [streamId]);
        const withdrawn = await today.get(date);
        assert.equal(withdrawn, null, 'the public day JSON omits a card with a withdrawn highlight');
        assert.equal(today.ssrHtml(withdrawn), '', 'the same withdrawal applies to the server-rendered card');
        await db.run(restore, [streamId]);
    }
    // 12-21 second review: the headline and summary may draw on any take the card was written from. A take that is no
    // highlight, withdrawn or deleted, withholds the card from the JSON and the server render alike; the stored words stay.
    const storedRaw = await db.getSetting(today.KEY(date));
    for (const [withdraw, restore] of [
        ["UPDATE rundown_segments SET status='out' WHERE id=?", "UPDATE rundown_segments SET status='live' WHERE id=?"],
        ["UPDATE rundown_segments SET status='hidden' WHERE id=?", "UPDATE rundown_segments SET status='live' WHERE id=?"],
    ]) {
        await db.run(withdraw, [ids[0]]);
        assert.equal(await today.get(date), null, 'a withdrawn contributing take withholds the card');
        await db.run(restore, [ids[0]]);
    }
    const legacy = JSON.parse(storedRaw);
    delete legacy.take_ids;
    await db.setSetting(today.KEY(date), JSON.stringify(legacy));
    assert.equal(await today.get(date), null, 'a card that does not say which takes it came from is not served');
    await db.setSetting(today.KEY(date), storedRaw);
    assert.ok(await today.get(date), 'every contributing take public again: the card is back');
    await db.run("UPDATE rundown_segments SET status='hidden' WHERE id=?", [ids[1]]);
    let rewrites = 0;
    assert.equal(await today.refresh(date, { now: now + 1, ai: async () => { rewrites++; } }), null);
    assert.equal(rewrites, 0, 'withdrawing one highlight leaves the existing writing cadence in place');
    await db.run("UPDATE rundown_segments SET status='live' WHERE id=?", [ids[1]]);
    await db.run("UPDATE users SET display_name = 'goosely' WHERE id = ?", [goose]);

    // Not due: the next looks return the same card and never call AI.
    let calls = 0;
    const noAi = async () => { calls++; return { headline: 'x', summary: 'y', highlights: [] }; };
    assert.deepStrictEqual(await today.refresh(date, { now: now + 5 * 60000, ai: noAi }), card);
    await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        VALUES (?, ?, NULL, 200, 240, 'Take 3', 'goosely kept talking about fridges.', NULL, 4, '[]', NULL, ?, 'live')`, [streamId, goose, `${date} 16:00:00`]);
    assert.deepStrictEqual(await today.refresh(date, { now: now + 10 * 60000, ai: noAi }), card);
    assert.strictEqual(calls, 0, 'a new take inside the half hour waits');
    const rewritten = await today.refresh(date, { now: now + 31 * 60000, ai: async () => ({ headline: 'Fridges, again', summary: 'goosely kept going on the fridges.', highlights: [] }) });
    assert.strictEqual(calls, 0);
    assert.strictEqual(rewritten.headline, 'Fridges, again');
    assert.strictEqual(rewritten.take_count, 4);
    const again = await today.refresh(date, { now: now + 40 * 60000, ai: noAi });
    assert.strictEqual(again.headline, 'Fridges, again');
    assert.strictEqual(calls, 0, 'no new take after the rewrite: no call');
    assert.strictEqual(again.take_ids.length, 4);
    const before = await db.getSetting(today.KEY(date));
    await db.run('DELETE FROM rundown_segments WHERE id = ?', [ids[0]]);
    const gone = await today.get(date);
    assert.strictEqual(gone, null, 'a deleted contributing take withholds the card');
    assert.strictEqual(today.ssrHtml(gone), '');
    assert.strictEqual(await today.refresh(date, { now: now + 41 * 60000, ai: noAi }), null, 'refresh does not serve it either');
    assert.strictEqual(calls, 0, 'and asks no AI to rewrite it');
    assert.strictEqual(await db.getSetting(today.KEY(date)), before, 'the approved words are kept as stored, not rewritten');
    // 12-22 recheck: a quiet day brings no newer take, so the withheld card used to stay gone for the rest of the day.
    // Half an hour after the last write it is written again from the takes that are public now, and served.
    const back = await today.refresh(date, { now: now + 62 * 60000, ai: async () => ({ headline: 'Fridges, still', summary: 'goosely stayed on the fridges.', highlights: [{ take_id: ids[0], line: 'A deleted take.' }, { take_id: ids[2], line: 'The last fridge take.' }] }) });
    assert.ok(back, 'a withheld card is rewritten after the half hour, with no newer take');
    assert.strictEqual(back.headline, 'Fridges, still');
    assert.ok(!back.take_ids.includes(ids[0]), 'the rewrite reads only the takes that are public now');
    assert.deepStrictEqual(back.highlights.map((h) => h.take_id), [ids[2]], 'a highlight of the deleted take is dropped');
    assert.strictEqual((await today.get(date)).headline, 'Fridges, still', 'and the page has its Today card again');
    assert.deepStrictEqual(await today.refresh(date, { now: now + 70 * 60000, ai: noAi }), await today.get(date), 'a served card waits for a newer take as before');
    assert.strictEqual(calls, 0);

    // 12-23: staff hide a whole episode (rundown_episodes.status 'hidden'); its takes stay 'live'. The card is withheld
    // (highlightCredits), so the rewrite must read the takes the card may be served from, not the day list that still
    // carries that episode: else every half hour the AI is fed the hidden episode, writes a card that is withheld again,
    // and the Rundown has no Today card for the rest of the day.
    const ann = await mk('annhidden', 'Ann');
    const annStream = Number((await db.createStream({ user_id: ann, title: 'Builds', category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Builds', ?, 'live')`, [annStream, ann, `${date} 17:00:00`]);
    const annTake = Number((await db.get(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        VALUES (?, ?, NULL, 0, 40, 'Build', 'ann fixed a build live.', 'Ann take', 4, '[]', NULL, ?, 'live') RETURNING id`, [annStream, ann, `${date} 17:00:00`])).id);
    const seen = [];
    const writer = (headline) => async (_task, input) => { seen.push(input.takes.map((t) => t.take_id)); return { headline, summary: 'A day of fridges and builds.', highlights: [] }; };
    const withAnn = await today.refresh(date, { now: now + 101 * 60000, ai: writer('Fridges and builds') });
    assert.ok(withAnn.take_ids.includes(annTake), 'the new take is read');
    assert.ok(await today.get(date), 'and the card is served');
    await require('../server/rundown/read').hide('episode', annStream);
    assert.strictEqual(await today.get(date), null, 'a hidden episode withholds the card');
    const rewrittenWithout = await today.refresh(date, { now: now + 132 * 60000, ai: writer('Fridges only') });
    assert.ok(!seen[seen.length - 1].includes(annTake), 'the AI is not given a take of the hidden episode');
    assert.ok(rewrittenWithout && !rewrittenWithout.take_ids.includes(annTake), 'the rewrite leaves the hidden episode out');
    assert.strictEqual((await today.get(date)).headline, 'Fridges only', 'and the card is served again');
    const writes = seen.length;
    await today.refresh(date, { now: now + 163 * 60000, ai: writer('Again') });
    assert.strictEqual(seen.length, writes, 'no rewrite every half hour while the episode stays hidden');
    // A failed check of the stored card's takes is not "withheld": the job writes nothing and the served card stays.
    const dayMod = require('../server/rundown/day');
    const realCredits = dayMod.highlightCredits;
    const kept = await db.getSetting(today.KEY(date));
    dayMod.highlightCredits = async (d, list) => (list.includes(annTake) ? realCredits(d, list) : Promise.reject(new Error('pool timeout')));
    try {
        await today.refresh(date, { now: now + 200 * 60000, ai: writer('From a failed lookup') }).catch(() => null);
    } finally { dayMod.highlightCredits = realCredits; }
    assert.strictEqual(seen.length, writes, 'a failed lookup asks the AI nothing');
    assert.strictEqual(await db.getSetting(today.KEY(date)), kept, 'and the served card is not rewritten');
    assert.strictEqual((await today.get(date)).headline, 'Fridges only');


    // 12-23 review: 400 takes of an episode staff hid, then the day's one public take. The fetch stops at 400, so the
    // hidden takes filled it: takesFor said takes [] and total 1, and half an hour later the job sent the AI an empty
    // list and stored a card with no take_ids that no reader got, paying again every half hour. The day's own query
    // leaves a hidden episode's takes out, before its LIMIT and in its COUNT, for the guest timeline as well (point 4).
    const busy = '2026-11-12';
    const bo = await mk('busyhidden', 'Bo');
    const boStream = Number((await db.createStream({ user_id: bo, title: 'Marathon', category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Marathon', ?, 'live')`, [boStream, bo, `${busy} 01:00:00`]);
    await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        SELECT ?, ?, NULL, g * 10, g * 10 + 5, 'Lap ' || g, 'bo ran lap ' || g || '.', NULL, 3, '[]', NULL,
            '${busy} 0' || (1 + g / 3600) || ':' || LPAD(CAST((g / 60) % 60 AS text), 2, '0') || ':' || LPAD(CAST(g % 60 AS text), 2, '0'), 'live'
        FROM generate_series(0, 399) AS g`, [boStream, bo]);
    const cy = await mk('cypublic', 'Cy');
    const cyStream = Number((await db.createStream({ user_id: cy, title: 'Evening', category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    const cyTake = Number((await db.get(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        VALUES (?, ?, NULL, 0, 40, 'Evening', 'cy talked about the evening.', 'Cy take', 4, '[]', NULL, ?, 'live') RETURNING id`, [cyStream, cy, `${busy} 20:00:00`])).id);
    const busyInputs = [];
    const busyWriter = (headline) => async (_task, input) => { busyInputs.push(input.takes.map((t) => t.take_id)); return { headline, summary: 'A long day of laps.', highlights: [] }; };
    const first = await today.refresh(busy, { now, ai: busyWriter('Laps') });
    assert.strictEqual(first.take_count, 401, 'every take counts while the episode is public');
    assert.ok(await today.get(busy), 'and the card is served');
    const guestBefore = await day.getDay(busy, { offset: 0, limit: 100 });
    assert.strictEqual(guestBefore.timeline.total, 401);
    await require('../server/rundown/read').hide('episode', boStream);
    assert.strictEqual(await today.get(busy), null, 'the hidden episode withholds the card');
    const guest = await day.getDay(busy, { offset: 0, limit: 100 });
    assert.strictEqual(guest.timeline.total, 1, "a guest's day timeline counts only the public take");
    assert.deepStrictEqual(guest.timeline.items.map((t) => t.id), [cyTake], "and lists none of the hidden episode's takes");
    const own = await day.dayData(busy, { viewer: { userId: bo }, offset: 0, limit: 100 });
    assert.deepStrictEqual(own.all.map((t) => t.id), [cyTake], 'staff hid it: its streamer does not get it back on the day page either');
    assert.deepStrictEqual(await today.takesFor(busy).then((r) => [r.takes.map((t) => t.id), r.total]), [[cyTake], 1],
        'the 400-take fetch is filled with servable takes, not with the hidden episode');
    const busyBack = await today.refresh(busy, { now: now + 31 * 60000, ai: busyWriter('Evening') });
    assert.deepStrictEqual(busyInputs[busyInputs.length - 1], [cyTake], 'the AI is given the public take, not an empty list');
    assert.deepStrictEqual(busyBack.take_ids, [cyTake]);
    assert.strictEqual((await today.get(busy)).headline, 'Evening', 'and readers have the card again');

    // A take hidden between the day read and the check (two calls at once): no take is left to write from. Nothing is
    // sent and nothing stored, even though the count still says a public take exists past the 400 fetched.
    const race = '2026-11-13';
    const dy = await mk('dyrace', 'Dy');
    const dyStream = Number((await db.createStream({ user_id: dy, title: 'Race', category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Race', ?, 'live')`, [dyStream, dy, `${race} 01:00:00`]);
    await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        SELECT ?, ?, NULL, g * 10, g * 10 + 5, 'Lap ' || g, 'dy ran lap ' || g || '.', NULL, 3, '[]', NULL,
            '${race} 0' || (1 + g / 3600) || ':' || LPAD(CAST((g / 60) % 60 AS text), 2, '0') || ':' || LPAD(CAST(g % 60 AS text), 2, '0'), 'live'
        FROM generate_series(0, 400) AS g`, [dyStream, dy]);
    const credits = day.highlightCredits;
    let raceAi = 0;
    day.highlightCredits = async (d, list) => { await db.run("UPDATE rundown_episodes SET status = 'hidden' WHERE stream_id = ?", [dyStream]); return credits(d, list); };
    try {
        assert.strictEqual(await today.refresh(race, { now, ai: async () => { raceAi++; return { headline: 'Race', summary: 'Laps.', highlights: [] }; } }), null, 'no card');
    } finally { day.highlightCredits = credits; }
    assert.strictEqual(raceAi, 0, 'an empty list of takes is never sent to the AI');
    assert.strictEqual(await db.getSetting(today.KEY(race)), null, 'and no card without takes is stored');

    console.log('rundown today card: cadence, storage, filter and render OK');
})().catch((e) => { console.error(e); process.exit(1); });
