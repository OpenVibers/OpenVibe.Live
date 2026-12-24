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
const { createLiveGlobal, deliveryOutcome, DELAY_MS, GLOBAL_GAP_MS, GLOBAL_PER_HOUR, ATTEMPT_TTL_MS, RETRY_MS } = require('../server/streaming/live-global');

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

    await check('a resumed part of an unlisted slot (migration 0078): no global card; listed again on air, its card', async () => {
        await d.prepare('INSERT INTO users (id, username, display_name, password_hash, is_banned) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 0)').run(37, 'quietone', 'Quiet One', '$sso$');
        await d.prepare("INSERT INTO managed_streams (id, user_id, stream_key, unlisted) OVERRIDING SYSTEM VALUE VALUES (901, 37, 'test-unlisted-key-901', true)").run();
        await stream(175, 37, { live: false, ended: new Date().toISOString(), slot: 901 });
        await stream(176, 37, { slot: 901 });
        await d.prepare('UPDATE streams SET broadcast_id = 175 WHERE id IN (175, 176)').run();
        const got = [];
        const gU = createLiveGlobal({ db, deliver: async (b) => { got.push(b); return 1; }, base: 'https://openvibe.live/', now: () => t + 7_200_000, log: { warn() {} } });
        assert.deepStrictEqual(await gU.post(175, 175), { posted: false, why: 'unlisted' }, 'the live part found through the chain is unlisted');
        assert.strictEqual(got.length, 0, 'nobody is told');
        // Listed again on air: its next announcement is its first (main's rule), so the broadcast still gets its card.
        await d.prepare('UPDATE managed_streams SET unlisted = false WHERE id = 901').run();
        assert.deepStrictEqual(await gU.post(175, 175), { posted: true });
        assert.strictEqual(got[0].key, 'live:link:175:global');
    });

    await check('a resumed part whose unlisted slot was deleted (migration 0079, kept_unlisted): no global card through the chain', async () => {
        await d.prepare('INSERT INTO users (id, username, display_name, password_hash, is_banned) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 0)').run(38, 'keptquiet', null, '$sso$');
        await stream(177, 38, { live: false, ended: new Date().toISOString() });
        await stream(178, 38);
        // The slot is gone (db.deleteManagedStream unlinked the parts) and its switch was copied onto them.
        await d.prepare('UPDATE streams SET broadcast_id = 177, kept_unlisted = true WHERE id IN (177, 178)').run();
        const got = [];
        const gK = createLiveGlobal({ db, deliver: async (b) => { got.push(b); return 1; }, base: 'https://openvibe.live/', now: () => t + 7_200_000, log: { warn() {} } });
        assert.deepStrictEqual(await gK.post(177, 177), { posted: false, why: 'unlisted' }, 'the live part found through the chain keeps its slot\'s unlisted switch');
        assert.strictEqual(got.length, 0, 'nobody is told');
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
        assert.strictEqual(gR.schedule(201, 200), null, 'and stays expired when asked again');
        assert.strictEqual(gR.schedule(200, 200), null);
        assert.strictEqual(timers.length, 4);
    });

    await check('restart-timeout-ack-refusal-and-expiry: one recoverable attempt per broadcast, retried until acknowledged or refused, expired stays expired', async () => {
        const stampOf = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
        const clock = { value: t + 20_000_000 };
        const live = async (id, userId, name) => {
            await d.prepare('INSERT INTO users (id, username, display_name, password_hash, is_banned) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 0)').run(userId, name, null, '$sso$');
            await stream(id, userId);
            await d.prepare('UPDATE streams SET broadcast_id = ?, broadcast_announced_at = ? WHERE id = ?').run(id, stampOf(clock.value - 60_000), id);
        };
        const outcomeOf = async (id) => (await db.get('SELECT broadcast_global_settled_at AS at, broadcast_global_outcome AS why FROM streams WHERE id = ?', [id]));
        const instance = (deliver) => {
            const timers = [];
            const calls = [];
            const g = createLiveGlobal({ db, base: 'https://openvibe.live/', now: () => clock.value, log: { warn() {} },
                deliver: async (b) => { calls.push(b); return deliver(b, calls.length); },
                setTimer: (fn, ms) => { const tm = { fn, ms, unref() {} }; timers.push(tm); return tm; } });
            return { g, timers, calls };
        };

        // A restart before the pending minute: the timer is gone, recovery gives the broadcast its attempt back, once.
        await live(210, 62, 'restarter');
        const before = instance(() => 1);
        before.g.schedule(210, 210);
        assert.strictEqual(before.timers.length, 1);
        const after = instance(() => 501);
        assert.strictEqual(await after.g.recover(), 1, 'the unsettled live broadcast is recovered');
        assert.strictEqual(await after.g.recover(), 0, 'recovering again keeps the one pending attempt');
        assert.strictEqual(after.timers.length, 1);
        await after.timers[0].fn();
        assert.strictEqual(after.calls.length, 1);
        assert.strictEqual(after.calls[0].key, 'live:link:210:global');
        assert.strictEqual((await outcomeOf(210)).why, 'posted', 'the root row records the acknowledged post');
        const again = instance(() => 502);
        assert.strictEqual(await again.g.recover(), 0, 'a later restart never repeats a settled broadcast');
        again.g.schedule(210, 210);
        await again.timers[0].fn();
        assert.strictEqual(again.calls.length, 0, 'a fresh process that is asked again reads the settled row and stays quiet');

        // Null, no-id and 5xx answers are not acknowledgements: the same attempt and key retry on bounded delays until the id.
        await live(220, 63, 'unacked');
        const answers = [null, { ok: true, status: 200 }, { ok: false, status: 503, terminal: false }, 0, { ok: true, status: 200, id: 9 }];
        const un = instance((b, n) => answers[n - 1]);
        un.g.schedule(220, 220);
        for (let i = 0; i < answers.length; i++) {
            assert.strictEqual(un.timers.length, i + 1, `try ${i + 1} is armed`);
            if (i === 1) assert.strictEqual(un.g.schedule(220, 220), un.timers[1], 'a resume during a retry keeps the same attempt');
            await un.timers[i].fn();
        }
        assert.deepStrictEqual(un.timers.map((x) => x.ms), [DELAY_MS, ...RETRY_MS], 'bounded backoff between the tries');
        assert.strictEqual(un.timers.length, answers.length, 'nothing after the acknowledgement');
        assert.ok(un.calls.every((b) => b.key === 'live:link:220:global'), 'every try under the broadcast key');
        assert.strictEqual((await outcomeOf(220)).why, 'posted');
        assert.strictEqual(un.g.schedule(220, 220), null);

        // A final refusal (4xx) or a key Chat already holds (409) settles the attempt: no retry, no new attempt.
        await live(230, 64, 'refused');
        await live(231, 65, 'dupe');
        const no = instance((b) => (b.key === 'live:link:230:global' ? { ok: false, status: 400, terminal: true } : { ok: false, status: 409, terminal: true }));
        no.g.schedule(230, 230); no.g.schedule(231, 231);
        await no.timers[0].fn(); await no.timers[1].fn();
        assert.strictEqual(no.timers.length, 2, 'a refusal is not retried');
        assert.deepStrictEqual([(await outcomeOf(230)).why, (await outcomeOf(231)).why], ['refused', 'already said']);
        assert.strictEqual(no.g.schedule(230, 230), null);
        assert.strictEqual(await instance(() => 1).g.recover(), 0, 'nor recovered after a restart');

        // Never acknowledged within the broadcast's window (from its go-live): expired, and it stays expired.
        await live(240, 66, 'expiring');
        const ex = instance(() => null);
        ex.g.schedule(240, 240);
        await ex.timers[0].fn();
        assert.strictEqual(ex.timers.length, 2, 'retrying');
        clock.value += ATTEMPT_TTL_MS;
        await ex.timers[1].fn();
        assert.strictEqual(ex.calls.length, 1, 'no send after the window closed');
        assert.strictEqual(ex.timers.length, 2, 'no retry after the window closed');
        assert.strictEqual((await outcomeOf(240)).why, 'expired');
        assert.strictEqual(ex.g.schedule(240, 240), null, 'an expired broadcast gets no new attempt');
        assert.strictEqual(ex.g.schedule(240, 240), null, 'and stays expired when asked again');
        assert.strictEqual(ex.timers.length, 2);
        const later = instance(() => 1);
        assert.strictEqual(await later.g.recover(), 0, 'nor after a restart');
        later.g.schedule(240, 240);
        await later.timers[0].fn();
        assert.strictEqual(later.calls.length, 0, 'a fresh process asked again sends nothing');

        // The window is fixed from the go-live: a schedule late in it never extends it.
        await live(250, 67, 'window');
        await d.prepare('UPDATE streams SET broadcast_announced_at = ? WHERE id = 250').run(stampOf(clock.value - ATTEMPT_TTL_MS - 1000));
        const late = instance(() => 1);
        late.g.schedule(250, 250);
        await late.timers[0].fn();
        assert.strictEqual(late.calls.length, 0, 'a broadcast that went live over the window ago is expired');
        assert.strictEqual((await outcomeOf(250)).why, 'expired');
    });

    await check('only Chat\'s persisted id acknowledges the line (the service\'s deliver reads Chat\'s whole answer)', async () => {
        assert.deepStrictEqual([7, 0, null, undefined, false, { ok: true }, { ok: true, id: 3 }, { ok: true, data: { ok: true, id: 4 } }, { ok: false, status: 409 },
            { ok: false, status: 400, terminal: true }, { ok: false, status: 404, terminal: false }, { ok: false, status: 503 }].map(deliveryOutcome),
        ['ack', 'failed', 'failed', 'failed', 'failed', 'failed', 'ack', 'ack', 'duplicate', 'refused', 'failed', 'failed']);
        const delivery = require('../server/chat/chat-delivery');
        const saved = delivery.client.messageOutcome;
        try {
            const seen = [];
            delivery.client.messageOutcome = async (b) => { seen.push(b); return { ok: true, status: 200, data: { ok: true, id: 12 } }; };
            assert.deepStrictEqual(await delivery.messageOutcome({ message: 'x', is_global: 1, key: 'live:link:1:global' }), { ok: true, status: 200, id: 12, terminal: false });
            assert.strictEqual(seen[0].key, 'live:messages:live:link:1:global');
            delivery.client.messageOutcome = async () => ({ ok: false, status: 400, data: { error: 'bad' }, terminal: true });
            assert.deepStrictEqual(await delivery.messageOutcome({ message: 'x' }), { ok: false, status: 400, id: null, terminal: true });
            delivery.client.messageOutcome = async () => ({ ok: true, status: 200, data: { ok: true } });
            assert.strictEqual(deliveryOutcome(await delivery.messageOutcome({ message: 'x' })), 'failed', 'a 200 without an id is not an acknowledgement');
        } finally { delivery.client.messageOutcome = saved; }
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
