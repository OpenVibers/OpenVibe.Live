'use strict';
// Live's global chat hears who went live (server/streaming/live-global.js; plan 2026-11-13 §H item 14). What this proves,
// on the real schema:
//   - a minute after going live, a stream that is still live puts the go-live row in global chat, the row chat.js draws
//     as the go-live card (its text, metadata live_link, the channel's /@name address), keyed once per stream;
//   - not a word for a stream gone within the minute, an 18+ stream (its own flag or the channel's forced one), a
//     banned account's, or an agent stream's;
//   - global chat hears a channel at most once in 30 minutes, and ten go-lives an hour in all;
//   - schedule waits the minute, on a timer that does not hold the process open.
//   node test/live-global.test.js
const assert = require('assert');
const db = require('../server/db/database');
const { createLiveGlobal, DELAY_MS, GLOBAL_GAP_MS, GLOBAL_PER_HOUR, ATTEMPT_TTL_MS } = require('../server/streaming/live-global');

// public/js/chat.js's go-live row (_CHAT_EV_LIVE_RE): the card is drawn from this text when metadata is missing.
const CARD_RE = /^\s*\u{1F534}\s*(.+?) is live\. Share the stream:\s*(https?:\/\/\S+)\s*$/u;

(async () => {
    let failures = 0;
    const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${err.stack}`); } };
    await db.initDb();
    const d = db.getDb();
    const people = [[30, 'maticus', 'Maticus', 0], [31, 'night', null, 0], [32, 'banned1', null, 1], [33, 'agentowner', null, 0], [34, 'gone', null, 0], [36, 'forced', null, 0]];
    for (let i = 40; i < 52; i++) people.push([i, `cap${i}`, null, 0]);
    for (const [id, username, display, banned] of people) {
        await d.prepare('INSERT INTO users (id, username, display_name, password_hash, is_banned) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, ?)').run(id, username, display, '$sso$', banned);
    }
    await d.prepare('INSERT INTO channels (user_id, force_nsfw) VALUES (36, 1)').run();
    await d.prepare("INSERT INTO managed_streams (id, user_id, stream_key, kind) OVERRIDING SYSTEM VALUE VALUES (900, 33, 'test-agent-key-900', 'agent')").run();
    const stream = (id, userId, extra = {}) => d.prepare('INSERT INTO streams (id, user_id, title, is_live, is_nsfw, ended_at, managed_stream_id) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, userId, `Stream ${id}`, extra.live === false ? 0 : 1, extra.nsfw ? 1 : 0, extra.ended || null, extra.slot || null);
    await stream(100, 30); await stream(101, 30); await stream(102, 31, { nsfw: true }); await stream(103, 32); await stream(104, 33, { slot: 900 });
    await stream(105, 34, { live: false, ended: new Date().toISOString() }); await stream(106, 36);
    for (let i = 40; i < 52; i++) await stream(100 + i, i);

    let t = 1_800_000_000_000;
    const sent = [];
    const keys = new Set();
    const deliver = async (b) => { if (keys.has(b.key)) return null; keys.add(b.key); sent.push(b); return sent.length; };
    const g = createLiveGlobal({ db, deliver, base: 'https://openvibe.live/', now: () => t, log: { warn() {} } });

    await check('a stream still live after the minute: the go-live row in global chat, the card chat.js draws', async () => {
        assert.deepStrictEqual(await g.post(100), { posted: true });
        const l = sent[0];
        assert.strictEqual(l.message, '\u{1F534} Maticus is live. Share the stream: https://openvibe.live/@maticus');
        assert.ok(CARD_RE.test(l.message), 'chat.js reads it as the go-live card');
        // 12-16: the card's picture is the stream's first frame (Live answers with the frame now until one is kept), and the
        // card names the streamer and the title (the poster is OpenVibe.Live: "it just says 'openvibe.live is live'").
        assert.deepStrictEqual(l.metadata, { kind: 'live_link', url: 'https://openvibe.live/@maticus', thumb: 'https://openvibe.live/api/thumbnails/first-100.jpg', name: 'Maticus', username: 'maticus', streamer_subject: null, title: 'Stream 100' });
        assert.deepStrictEqual([l.is_global, l.user_id, l.username, l.message_type, l.key], [true, null, 'OpenVibe.Live', 'system', 'live:link:100:global']);
        assert.strictEqual(l.stream_id, undefined, 'global, not the channel\'s chat');
    });

    await check('a stream with its picture by now: the card carries it for the preview (register #812); never another address', async () => {
        await d.prepare("UPDATE streams SET thumbnail_url = '/api/thumbnails/live_101_1.jpg' WHERE id = 101").run();
        await d.prepare("UPDATE streams SET thumbnail_url = 'https://evil.example/x.jpg' WHERE id = 140").run();
        const mine = [];
        const t2 = createLiveGlobal({ db, deliver: async (b) => { mine.push(b); return 1; }, base: 'https://openvibe.live/', now: () => t, log: { warn() {} } });
        assert.deepStrictEqual(await t2.post(101), { posted: true });
        assert.strictEqual(mine[0].metadata.thumb, 'https://openvibe.live/api/thumbnails/first-101.jpg', 'the first frame, not a live frame replaced in minutes');
        assert.deepStrictEqual(await t2.post(140), { posted: true });
        assert.strictEqual(mine[1].metadata.thumb, 'https://openvibe.live/api/thumbnails/first-140.jpg', 'every stream: its first frame');
    });

    await check('not a word for 18+, the channel\'s forced 18+, a banned account, an agent stream, or a stream already gone', async () => {
        assert.deepStrictEqual(await g.post(102), { posted: false, why: '18+' });
        assert.deepStrictEqual(await g.post(106), { posted: false, why: '18+' });
        assert.deepStrictEqual(await g.post(103), { posted: false, why: 'banned' });
        assert.deepStrictEqual(await g.post(104), { posted: false, why: 'an agent stream' });
        assert.deepStrictEqual(await g.post(105), { posted: false, why: 'not live any more' });
        assert.deepStrictEqual(await g.post(99999), { posted: false, why: 'no stream' });
        assert.strictEqual(sent.length, 1);
    });

    await check('global chat hears a channel at most once in 30 minutes', async () => {
        t += 10 * 60 * 1000;
        assert.deepStrictEqual(await g.post(101), { posted: false, why: 'heard lately' });
        t += GLOBAL_GAP_MS;
        assert.deepStrictEqual(await g.post(101), { posted: true });
        assert.strictEqual(sent.at(-1).key, 'live:link:101:global');
    });

    await check(`and ${GLOBAL_PER_HOUR} go-lives an hour in all`, async () => {
        t += 3600_000;
        const out = [];
        for (let i = 40; i < 52; i++) out.push((await g.post(100 + i)).posted);
        assert.strictEqual(out.filter(Boolean).length, GLOBAL_PER_HOUR);
        assert.deepStrictEqual(await g.post(151), { posted: false, why: 'the hour is full' });
        t += 3600_000;
        assert.deepStrictEqual(await g.post(151), { posted: true }, 'the next hour has room');
    });

    await check('a resumed part in the same broadcast finds the live part and keeps the broadcast global key', async () => {
        await d.prepare('INSERT INTO users (id, username, display_name, password_hash, is_banned) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 0)').run(35, 'resumer', 'Resumer', '$sso$');
        await stream(170, 35, { live: false, ended: new Date().toISOString() });
        await stream(171, 35);
        await d.prepare('UPDATE streams SET broadcast_id = 170 WHERE id IN (170, 171)').run();
        const got = [];
        const g3 = createLiveGlobal({ db, deliver: async (b) => { got.push(b); return 1; }, base: 'https://openvibe.live/', now: () => t + 7_200_000, log: { warn() {} } });
        assert.deepStrictEqual(await g3.post(170, 170), { posted: true });
        assert.strictEqual(got.length, 1);
        // Distinct part (171) and broadcast (170) ids: key, thumbnail and title all follow the right one.
        assert.strictEqual(got[0].key, 'live:link:170:global');
        assert.strictEqual(got[0].metadata.thumb, 'https://openvibe.live/api/thumbnails/first-171.jpg');
        assert.strictEqual(got[0].metadata.username, 'resumer');
        assert.strictEqual(got[0].metadata.title, 'Stream 171');
    });

    await check('an unacknowledged Chat send is not counted and retries under the same dedupe key', async () => {
        const calls = [];
        let ack = false;
        const gUn = createLiveGlobal({ db, deliver: async (b) => { calls.push(b); return ack ? 77 : null; }, base: 'https://openvibe.live/', now: () => t + 7_200_000, log: { warn() {} } });
        assert.deepStrictEqual(await gUn.post(100), { posted: false, why: 'delivery failed' });
        assert.strictEqual(calls.length, 1);
        ack = true;
        assert.deepStrictEqual(await gUn.post(100), { posted: true });
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0].key, 'live:link:100:global');
        assert.strictEqual(calls[1].key, 'live:link:100:global');
        assert.deepStrictEqual(await gUn.post(101), { posted: false, why: 'heard lately' });
    });

    await check('one global attempt per broadcast across early/late resumes and restarts, expiring stale broadcasts', async () => {
        await d.prepare('INSERT INTO users (id, username, display_name, password_hash, is_banned) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 0)').run(60, 'resumer2', 'Resumer Two', '$sso$');
        await d.prepare('INSERT INTO users (id, username, display_name, password_hash, is_banned) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 0)').run(61, 'resumer3', 'Resumer Three', '$sso$');
        await stream(180, 60, { live: false, ended: new Date().toISOString() });
        await stream(182, 60);
        await d.prepare('UPDATE streams SET broadcast_id = 180 WHERE id IN (180, 182)').run();
        const now = { value: t + 9_000_000 };
        const timers = [];
        const cards = [];
        const gR = createLiveGlobal({
            db, base: 'https://openvibe.live/', now: () => now.value, log: { warn() {} },
            deliver: async (b) => { cards.push(b); return cards.length; },
            setTimer: (fn, ms) => { const tm = { fn, ms, unrefd: false, unref() { this.unrefd = true; } }; timers.push(tm); return tm; },
        });
        const early = gR.schedule(180, 180);
        const earlyResume = gR.schedule(182, 180);
        assert.strictEqual(timers.length, 1, 'an early resumed part keeps the one pending attempt');
        assert.strictEqual(earlyResume, early);
        await timers[0].fn();
        assert.strictEqual(cards.length, 1);
        assert.strictEqual(cards[0].key, 'live:link:180:global');
        assert.strictEqual(cards[0].metadata.thumb, 'https://openvibe.live/api/thumbnails/first-182.jpg');
        assert.strictEqual(gR.schedule(182, 180), null, 'a restart after the post does not schedule another attempt');
        assert.strictEqual(timers.length, 1);

        await stream(190, 61, { live: false, ended: new Date().toISOString() });
        gR.schedule(190, 190);
        assert.strictEqual(timers.length, 2);
        await timers[1].fn();
        assert.strictEqual(cards.length, 1, 'nothing was live at the first minute check');
        await stream(191, 61);
        await d.prepare('UPDATE streams SET broadcast_id = 190 WHERE id IN (190, 191)').run();
        gR.schedule(191, 190);
        assert.strictEqual(timers.length, 3, 'a late resumed part re-arms the broadcast attempt');
        await timers[2].fn();
        assert.strictEqual(cards.length, 2);
        assert.strictEqual(cards[1].key, 'live:link:190:global');
        assert.strictEqual(cards[1].metadata.thumb, 'https://openvibe.live/api/thumbnails/first-191.jpg');
        assert.strictEqual(gR.schedule(191, 190), null);
        assert.strictEqual(timers.length, 3);

        await stream(200, 61, { live: false, ended: new Date().toISOString() });
        gR.schedule(200, 200);
        assert.strictEqual(timers.length, 4);
        await timers[3].fn();
        now.value += ATTEMPT_TTL_MS + 1000;
        await stream(201, 61);
        await d.prepare('UPDATE streams SET broadcast_id = 200 WHERE id IN (200, 201)').run();
        assert.strictEqual(gR.schedule(201, 200), null, 'an expired broadcast gets no new attempt');
        assert.strictEqual(timers.length, 4);
    });

    await check('schedule waits the minute on a timer that lets the process exit, then posts', async () => {
        const timers = [];
        const sent2 = [];
        const g2 = createLiveGlobal({ db, deliver: async (b) => { sent2.push(b); return 1; }, now: () => t, log: { warn() {} },
            setTimer: (fn, ms) => { const tm = { fn, ms, unrefd: false, unref() { this.unrefd = true; } }; timers.push(tm); return tm; } });
        g2.schedule(100);
        assert.strictEqual(timers.length, 1);
        assert.strictEqual(timers[0].ms, DELAY_MS);
        assert.strictEqual(DELAY_MS, 60 * 1000);
        assert.ok(timers[0].unrefd, 'never keeps the server from stopping');
        assert.strictEqual(sent2.length, 0, 'nothing before the minute');
        timers[0].fn();
        for (let i = 0; i < 20 && !sent2.length; i++) await new Promise((r) => setImmediate(r));
        assert.strictEqual(sent2.length, 1);
        assert.strictEqual(sent2[0].key, 'live:link:100:global');
    });

    process.stdout.write(failures ? `\n${failures} failed\n` : '\nall passed\n');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
