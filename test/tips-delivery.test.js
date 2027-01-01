'use strict';

// OpenVibe.Tips → Live (roadmap Wave 9): POST /internal/tips/deliveries announces a settled tip in the
// creator's chat — service token with live.tips_delivery.write, idempotent per delivery id (kept in
// PostgreSQL, so a restart between deliveries does not repeat one), the creator found by Network
// subject, no Live balance touched. A settled Vibes tip advances the channel's donation goal once (a test or a
// hidden amount does not), with the goal widget update and the "Goal reached" line.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-tips-delivery-'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
fs.writeFileSync(path.join(tmp, 'network.pem'), keys.publicKey);
fs.mkdirSync(path.join(tmp, 'sounds'));
process.env.OV_NETWORK_PUBLIC_KEY = path.join(tmp, 'network.pem');
process.env.OV_NETWORK_URL = 'https://openvibe.network';
process.env.SOUNDS_PATH = path.join(tmp, 'sounds');
console.log = () => {};
console.warn = () => {};

const ISS = 'https://openvibe.network';
const SUBJECT = 'usr_01J0000000000000000000000Z';
const now = () => Math.floor(Date.now() / 1000);
let jti = 0;
const token = (cap, aud = 'openvibe.live') => serviceAuth.signServiceToken({ iss: ISS, sub: 'svc:tips', actor_type: 'service', aud: [aud], cap, iat: now(), exp: now() + 300, jti: `tok_tips_${++jti}` }, keys.privateKey);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (501, 'alex', 'Alex', 'x')").run();
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (501, 'network', '77', ?)").run(SUBJECT);

    // Chat persists and shows the line (Live keeps no chat table): stub the ingress call and record
    // what Live sends. Chat speaks tts lines, so Live never synthesises (the stub proves it).
    const delivery = require('../server/chat/chat-delivery');
    const sent = [];
    let nextId = 700;
    delivery.message = async (body) => { sent.push(body); return nextId++; };
    const tts = [];
    delivery.synthesizeAndBroadcastTTS = async (...a) => { tts.push(a); };
    const events = [];
    // Chat applies an event's key once (a repeat answers the first result and plays nothing): so does the stub.
    const eventKeys = new Set();
    delivery.event = async (target, ev, opts = {}) => {
        if (opts.key && eventKeys.has(opts.key)) return;
        if (opts.key) eventKeys.add(opts.key);
        events.push({ target, ev, key: opts.key || null });
    };
    const goalUpdates = () => events.filter((e) => e.ev.type === 'goal-update').map((e) => e.ev.goal.current_amount);
    const goal = await db.createDonationGoal(501, { title: 'New camera', target_amount: 10000 });
    const goalId = goal && goal.id ? goal.id : (await d.prepare('SELECT id FROM donation_goals WHERE user_id = 501').get()).id;
    const goalNow = async () => Number((await d.prepare('SELECT current_amount FROM donation_goals WHERE id = ?').get(goalId)).current_amount);

    const app = express();
    app.use('/internal/tips', require('../server/tips/delivery-routes'));
    const server = await new Promise((r) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (body, { cap = ['live.tips_delivery.write'], key = 'tint_1:chat_line', headers = {} } = {}) => fetch(`${base}/internal/tips/deliveries`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(cap)}`, 'Idempotency-Key': key, ...headers }, body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

    const job = {
        delivery_id: 'tint_1:chat_line', effect: 'chat_line', test: false, creator: { type: 'user', id: SUBJECT },
        supporter: { name: 'Viewer' }, interaction: { id: 'tint_1', kind: 'tip', amount: 250, currency: 'vibes-bits', message: 'gg' },
        text: 'Viewer tipped 250 Vibes: gg',
    };

    assert.strictEqual((await post(job, { cap: ['live.chat_effects.write'] })).status, 403, 'needs live.tips_delivery.write');
    assert.strictEqual((await post(job, { headers: { 'X-Forwarded-For': '1.2.3.4' } })).status, 403, 'loopback only');

    const a = await post(job);
    assert.strictEqual(a.status, 200);
    assert.ok(a.json.ref.chat_message_id > 0);
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual([sent[0].channel_user_id, sent[0].message_type, sent[0].mirror], [501, 'donation', true]);
    assert.strictEqual(sent[0].message, 'Viewer tipped 250 Vibes: gg');
    assert.strictEqual(sent[0].metadata.source, 'tips');
    assert.strictEqual(sent[0].metadata.amount, 250);
    assert.strictEqual(await goalNow(), 250, 'the tip counts toward the goal');
    assert.deepStrictEqual(goalUpdates(), [250], 'and the goal widget hears it');
    assert.deepStrictEqual(a.json.ref.goal, { id: goalId, reached: false });
    assert.deepStrictEqual(await d.prepare("SELECT to_user_id, from_user_id, username, amount, source FROM channel_tips WHERE ref = 'tips:tint_1:chat_line'").get(),
        { to_user_id: 501, from_user_id: null, username: 'Viewer', amount: 250, source: 'tips' }, "the channel's tip history has it");

    // A retry of the same delivery changes nothing.
    const b = await post(job);
    assert.deepStrictEqual(b.json, a.json);
    assert.strictEqual(sent.length, 1, 'the retry posts nothing to Chat');

    // A Live restart between deliveries: the answered key is in PostgreSQL, not in the old process.
    delete require.cache[require.resolve('../server/tips/delivery-routes')];
    const app2 = express();
    app2.use('/internal/tips', require('../server/tips/delivery-routes'));
    const server2 = await new Promise((r) => { const s = http.createServer(app2); s.listen(0, '127.0.0.1', () => r(s)); });
    const base2 = `http://127.0.0.1:${server2.address().port}`;
    const post2 = (body, key) => fetch(`${base2}/internal/tips/deliveries`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(['live.tips_delivery.write'])}`, 'Idempotency-Key': key }, body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    const afterRestart = await post2(job, 'tint_1:chat_line');
    assert.strictEqual(afterRestart.status, 200);
    assert.deepStrictEqual(afterRestart.json, a.json, 'after a restart the same key answers the first result');
    assert.strictEqual(sent.length, 1, 'and delivers nothing again');
    assert.strictEqual(await goalNow(), 250, 'nor counts toward the goal again');
    assert.strictEqual((await d.prepare("SELECT COUNT(*) AS n FROM channel_tips WHERE ref = 'tips:tint_1:chat_line'").get()).n, 1);

    // A retry while the first attempt is still running is told to come back; a claim left by a
    // crash (older than two minutes) is taken over.
    await d.prepare("INSERT INTO tips_deliveries (idempotency_key, effect, state, claimed_at) VALUES ('tint_9:chat_line', 'chat_line', 'pending', ?)").run(Date.now());
    assert.strictEqual((await post2({ ...job, interaction: { ...job.interaction, id: 'tint_9' } }, 'tint_9:chat_line')).status, 409);
    assert.strictEqual(sent.length, 1);
    await d.prepare("UPDATE tips_deliveries SET claimed_at = ? WHERE idempotency_key = 'tint_9:chat_line'").run(Date.now() - 5 * 60 * 1000);
    assert.strictEqual((await post2({ ...job, interaction: { ...job.interaction, id: 'tint_9' } }, 'tint_9:chat_line')).status, 200);
    assert.strictEqual(sent.length, 2);

    // A refused delivery gives its key back, so Tips' retry runs it.
    const gone = { ...job, creator: { type: 'user', id: 'usr_01J0000000000000000000000X' } };
    assert.strictEqual((await post2(gone, 'tint_8:chat_line')).status, 404);
    assert.strictEqual((await d.prepare("SELECT COUNT(*) AS n FROM tips_deliveries WHERE idempotency_key = 'tint_8:chat_line'").get()).n, 0);

    // Pruning: answers older than 7 days go, recent ones stay.
    await d.prepare("INSERT INTO tips_deliveries (idempotency_key, effect, state, response_json, claimed_at, created_at) VALUES ('tint_old:chat_line', 'chat_line', 'done', '{}', 0, datetime('now', '-8 days'))").run();
    const routes2 = require('../server/tips/delivery-routes');
    assert.strictEqual(await routes2.prune({ force: true }), 1);
    assert.strictEqual((await d.prepare("SELECT COUNT(*) AS n FROM tips_deliveries WHERE idempotency_key = 'tint_old:chat_line'").get()).n, 0);
    assert.strictEqual((await d.prepare("SELECT state FROM tips_deliveries WHERE idempotency_key = 'tint_1:chat_line'").get()).state, 'done');
    server2.close();

    // TTS: a `tts` line in the channel, which Chat reads aloud under the same keys.
    const t = await post({ ...job, effect: 'tts', tts: { text: 'read me', voice: 'gary' } }, { key: 'tint_1:tts' });
    assert.strictEqual(t.status, 200);
    const line = sent[sent.length - 1];
    assert.strictEqual(line.message, 'read me');
    assert.strictEqual(line.message_type, 'tts');
    assert.strictEqual(line.channel_user_id, 501);
    assert.deepStrictEqual(line.tts, { identity_key: 'tips:tint_1', key: 'tips-tint_1' });
    assert.strictEqual(t.json.ref.chat_message_id, nextId - 1);
    assert.deepStrictEqual(tts, [], 'Live never synthesises');

    // A hidden amount (Tips privacy.hide_amount sends null) stays hidden: no "0 Vibes" anywhere.
    const h = await post({ ...job, text: undefined, interaction: { ...job.interaction, id: 'tint_h', amount: null, message: 'hi' } }, { key: 'tint_h:chat_line' });
    assert.strictEqual(h.status, 200);
    assert.strictEqual(sent[sent.length - 1].message, 'Viewer sent a tip: hi');
    assert.strictEqual(sent[sent.length - 1].metadata.amount, null);

    assert.strictEqual(await goalNow(), 500, 'a hidden amount does not move the goal (tint_1 and tint_9 did)');

    // A simulation (test: true) shows the line but leaves the goal alone.
    assert.strictEqual((await post({ ...job, test: true, interaction: { ...job.interaction, id: 'tint_t' } }, { key: 'tint_t:chat_line' })).status, 200);
    assert.strictEqual(await goalNow(), 500);
    assert.strictEqual((await d.prepare("SELECT COUNT(*) AS n FROM channel_tips WHERE ref = 'tips:tint_t:chat_line'").get()).n, 0, 'nor the tip history');

    // Reaching the goal: the widget shows it full, a saved "Goal reached" line in Vibes, the goal sound.
    const before = sent.length;
    const r = await post({ ...job, interaction: { ...job.interaction, id: 'tint_r', amount: 9500 } }, { key: 'tint_r:chat_line' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json.ref.goal, { id: goalId, reached: true });
    assert.strictEqual(goalUpdates().pop(), 10000);
    const reached = sent.slice(before).find((m) => m.metadata && m.metadata.kind === 'goal-reached');
    assert.ok(reached, 'a goal-reached line');
    assert.strictEqual(reached.message, '🎉 Goal reached: New camera (10,000 Vibes)');
    assert.strictEqual(reached.metadata.by, 'Viewer');
    assert.strictEqual(reached.key, 'tips:tint_r:chat_line:goal');
    assert.ok(events.some((e) => e.ev.type === 'alert' && e.ev.kind === 'goal'), 'the goal sound');

    // The claim goes back once a refusal is sent (res 'finish'): wait for it by asking the database, not a clock.
    const releasedKey = async (k) => {
        for (let n = 0; n < 1000 && await d.prepare('SELECT 1 FROM tips_deliveries WHERE idempotency_key = ?').get(k); n++) await new Promise(setImmediate);
    };
    // A failure after the goal moved (here: saving the answer) answers 503, and Tips retries under the same key. The
    // retry counts the tip toward the goal once, and the donation sound it sends again is keyed, so Chat plays it once.
    await db.createDonationGoal(501, { title: 'New mic', target_amount: 10000 });
    const micId = (await d.prepare("SELECT id FROM donation_goals WHERE user_id = 501 AND is_active = 1").get()).id;
    const micNow = async () => Number((await d.prepare('SELECT current_amount FROM donation_goals WHERE id = ?').get(micId)).current_amount);
    const realGetDb = db.getDb;
    let failStore = 1;
    db.getDb = () => {
        const h = realGetDb();
        return new Proxy(h, {
            get(t, prop) {
                if (prop === 'prepare') {
                    return (sql) => {
                        if (failStore > 0 && /^UPDATE tips_deliveries SET state = 'done'/.test(sql)) { failStore--; return { run: async () => { throw new Error('connection reset'); } }; }
                        return t.prepare(sql);
                    };
                }
                const v = t[prop];
                return typeof v === 'function' ? v.bind(t) : v;
            },
        });
    };
    const soundsBefore = events.filter((e) => e.ev.type === 'alert' && e.ev.kind === 'donation').length;
    const mic = { ...job, interaction: { ...job.interaction, id: 'tint_g', amount: 300 } };
    const lost = await post(mic, { key: 'tint_g:chat_line' });
    db.getDb = realGetDb;
    assert.strictEqual(lost.status, 503, JSON.stringify(lost.json));
    assert.strictEqual(failStore, 0, 'the stored answer was the write that failed');
    assert.strictEqual(await micNow(), 0, 'the goal moved with the answer that was not stored, so it is taken back');
    await releasedKey('tint_g:chat_line');
    const retried = await post(mic, { key: 'tint_g:chat_line' });
    assert.strictEqual(retried.status, 200, JSON.stringify(retried.json));
    assert.deepStrictEqual(retried.json.ref.goal, { id: micId, reached: false });
    assert.strictEqual(await micNow(), 300, 'the retried tip counts toward the goal once');
    assert.strictEqual(goalUpdates().pop(), 300);
    assert.strictEqual(events.filter((e) => e.ev.type === 'alert' && e.ev.kind === 'donation').length - soundsBefore, 1, 'the donation sound plays once');
    assert.strictEqual((await post(mic, { key: 'tint_g:chat_line' })).json.ref.goal.id, micId, 'and a third call answers the stored result');
    assert.strictEqual(await micNow(), 300);

    // tips-delivery::late-owner. A claim is busy until it is CLAIM_STALE_MS (120000 ms) old, then a retry takes it over.
    // The first request, still running when it lost its claim, must not count the tip as well: it finds its claim gone
    // before it moves the goal (409), and the stored answer replays without counting again. A fixed clock makes the
    // ages exact.
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    const aged = { ...job, interaction: { ...job.interaction, id: 'tint_age', amount: 0 } };
    await d.prepare("INSERT INTO tips_deliveries (idempotency_key, effect, state, claimed_at) VALUES ('tint_age:chat_line', 'chat_line', 'pending', ?)").run(clock - 119999);
    assert.strictEqual((await post(aged, { key: 'tint_age:chat_line' })).status, 409, 'a claim 119999 ms old is still busy');
    await d.prepare("UPDATE tips_deliveries SET claimed_at = ? WHERE idempotency_key = 'tint_age:chat_line'").run(clock - 120000);
    assert.strictEqual((await post(aged, { key: 'tint_age:chat_line' })).status, 200, 'one 120000 ms old is taken over');
    const chatMessage = delivery.message;
    let entered;
    const inFirst = new Promise((r) => { entered = r; });
    let letGo;
    const held = new Promise((r) => { letGo = r; });
    let holdOnce = true;
    delivery.message = async (body) => {
        if (holdOnce && body.key === 'tips:tint_late:chat_line') { holdOnce = false; entered(); await held; }
        return chatMessage(body);
    };
    const late = { ...job, interaction: { ...job.interaction, id: 'tint_late', amount: 250 } };
    const firstTry = post(late, { key: 'tint_late:chat_line' });
    await inFirst;
    clock += 120000;
    const takeover = await post(late, { key: 'tint_late:chat_line' });
    assert.strictEqual(takeover.status, 200, JSON.stringify(takeover.json));
    assert.strictEqual(await micNow(), 550);
    letGo();
    const lateOwner = await firstTry;
    assert.strictEqual(lateOwner.status, 409, JSON.stringify(lateOwner.json));
    assert.strictEqual(await micNow(), 550, 'the late owner moves no goal');
    const lateReplay = await post(late, { key: 'tint_late:chat_line' });
    assert.deepStrictEqual([lateReplay.status, lateReplay.json], [200, takeover.json], 'the stored answer replays');
    assert.strictEqual(await micNow(), 550, 'and counts nothing again');
    assert.strictEqual((await d.prepare("SELECT state FROM tips_deliveries WHERE idempotency_key = 'tint_late:chat_line'").get()).state, 'done', "the late owner's refusal gave back nothing");
    delivery.message = chatMessage;
    Date.now = realNow;

    // A media request paid with a tip joins the queue at cost 0, requested by the supporter's own Live account.
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (502, 'fan', 'Fan', 'x')").run();
    const FAN = 'usr_01J0000000000000000000000F';
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (502, 'network', '78', ?)").run(FAN);
    const mq = require('../server/media/media-queue');
    mq.broadcastQueueUpdate = async () => {};
    mq.normalizeInput = async (url) => ({ canonical_url: url, embed_url: null, provider: 'video', title: 'clip', thumbnail_url: null, duration_seconds: 30, isLive: false });
    const media = { ...job, effect: 'media_request', supporter: { name: 'Fan', subject: FAN }, interaction: { ...job.interaction, id: 'tint_m' }, media: { url: 'https://media.example/tip.mp4' } };
    const m = await post(media, { key: 'tint_m:media_request' });
    assert.strictEqual(m.status, 200, JSON.stringify(m.json));
    const queued = await db.getMediaRequestById(m.json.ref.media_request_id);
    assert.deepStrictEqual([queued.streamer_id, queued.user_id, queued.status, Number(queued.cost), queued.currency], [501, 502, 'pending', 0, 'free']);
    assert.strictEqual((await post(media, { key: 'tint_m:media_request' })).json.ref.media_request_id, queued.id, 'a retry answers the same request');
    // The same video again while it is queued: not queued twice, and the key is given back. The tip is paid, so it is
    // not final: 409, and Tips retries (below, once the first has played).
    const again = await post({ ...media, interaction: { ...media.interaction, id: 'tint_m2' } }, { key: 'tint_m2:media_request' });
    assert.strictEqual(again.status, 409);
    assert.strictEqual(again.json.retry, true);
    assert.strictEqual(again.json.error, 'That media is already in the queue');
    assert.strictEqual((await d.prepare("SELECT COUNT(*) AS n FROM media_requests WHERE canonical_url = 'https://media.example/tip.mp4'").get()).n, 1);
    // A supporter with no Live account: nothing is queued, the answer says why.
    const guest = await post({ ...media, supporter: { name: 'Guest' }, interaction: { ...media.interaction, id: 'tint_m3' }, media: { url: 'https://media.example/guest.mp4' } }, { key: 'tint_m3:media_request' });
    assert.strictEqual(guest.status, 422);
    assert.strictEqual((await d.prepare("SELECT COUNT(*) AS n FROM media_requests WHERE canonical_url = 'https://media.example/guest.mp4'").get()).n, 0);
    // Tips names the supporter as a SubjectRef ({ type: 'user', id }, OpenVibe.Tips server/domain/effects.js): the same
    // Live account requests it, and a tip's chat line is recorded as theirs in the tip history.
    const ref = { type: 'user', id: FAN };
    const byRef = await post({ ...media, supporter: { name: 'Fan', subject: ref }, interaction: { ...media.interaction, id: 'tint_m4' }, media: { url: 'https://media.example/ref.mp4' } }, { key: 'tint_m4:media_request' });
    assert.strictEqual(byRef.status, 200, JSON.stringify(byRef.json));
    assert.strictEqual((await db.getMediaRequestById(byRef.json.ref.media_request_id)).user_id, 502);
    assert.strictEqual((await post({ ...job, supporter: { name: 'Fan', subject: ref }, interaction: { ...job.interaction, id: 'tint_fan' } }, { key: 'tint_fan:chat_line' })).status, 200);
    assert.strictEqual((await d.prepare("SELECT from_user_id FROM channel_tips WHERE ref = 'tips:tint_fan:chat_line'").get()).from_user_id, 502);
    // The channel's own media settings hold for a tip too: nothing is queued while requests are off, a live stream
    // while live requests are off, or past the per-viewer limit.
    const tipMedia = (id, url) => post({ ...media, supporter: { name: 'Fan', subject: ref }, interaction: { ...media.interaction, id }, media: { url } }, { key: `${id}:media_request` });
    const queuedFor = async (url) => Number((await d.prepare('SELECT COUNT(*) AS n FROM media_requests WHERE canonical_url = ?').get(url)).n);
    await mq.updateSettings(501, { enabled: 0 });
    let off = await tipMedia('tint_off', 'https://media.example/off.mp4');
    assert.deepStrictEqual([off.status, off.json.error], [422, 'Media requests are disabled for this channel']);
    assert.strictEqual(await queuedFor('https://media.example/off.mp4'), 0);
    await mq.updateSettings(501, { enabled: 1, allow_live: 0 });
    const plain = mq.normalizeInput;
    mq.normalizeInput = async (url) => ({ ...(await plain(url)), isLive: true, duration_seconds: null });
    off = await tipMedia('tint_live', 'https://media.example/live.m3u8');
    assert.deepStrictEqual([off.status, off.json.error], [422, 'Live stream requests are disabled for this channel']);
    assert.strictEqual(await queuedFor('https://media.example/live.m3u8'), 0);
    mq.normalizeInput = plain;
    await mq.updateSettings(501, { max_per_user: 2 });   // the fan has two queued now
    off = await tipMedia('tint_max', 'https://media.example/third.mp4');
    assert.deepStrictEqual([off.status, off.json.error, off.json.retry], [409, 'You already have 2 active request(s) in queue', true]);
    assert.strictEqual(await queuedFor('https://media.example/third.mp4'), 0);

    // What clears by itself is retried under the same key, and then it queues: a paid tip is not lost to a full queue.
    // The claim goes back when the refusal is sent; wait for that, as Tips' backoff does.
    const released = async (k) => {
        for (let n = 0; n < 100 && await d.prepare('SELECT 1 FROM tips_deliveries WHERE idempotency_key = ?').get(k); n++) await new Promise((r) => setTimeout(r, 10));
    };
    await released('tint_max:media_request');
    await d.prepare("UPDATE media_requests SET status = 'played' WHERE canonical_url = 'https://media.example/ref.mp4'").run();
    const later = await tipMedia('tint_max', 'https://media.example/third.mp4');
    assert.strictEqual(later.status, 200, JSON.stringify(later.json));
    assert.strictEqual(await queuedFor('https://media.example/third.mp4'), 1);
    await mq.updateSettings(501, { max_per_user: 10 });
    await released('tint_m2:media_request');
    await d.prepare("UPDATE media_requests SET status = 'played' WHERE canonical_url = 'https://media.example/tip.mp4'").run();
    const replay = await post({ ...media, interaction: { ...media.interaction, id: 'tint_m2' } }, { key: 'tint_m2:media_request' });
    assert.strictEqual(replay.status, 200, JSON.stringify(replay.json));
    assert.strictEqual((await db.getMediaRequestById(replay.json.ref.media_request_id)).status, 'pending');

    // tips-delivery::last-slot. Two tips for different videos at once, with one slot left under the per-viewer limit:
    // the limit is counted again as the row is written, under a lock per channel and viewer, so one fits and the other
    // waits (409, retried). With two slots free, both fit. Both requests read the early count before either writes
    // (a rendezvous on it), the order that let both through.
    const realCount = db.countPendingMediaRequestsForUser;
    let atCount = [];
    db.countPendingMediaRequestsForUser = async (...args) => {
        const n = await realCount(...args);
        await new Promise((r) => { atCount.push(r); if (atCount.length === 2) { atCount.forEach((go) => go()); atCount = []; } });
        return n;
    };
    const fanOpen = async () => Number((await d.prepare("SELECT COUNT(*) AS n FROM media_requests WHERE streamer_id = 501 AND user_id = 502 AND status IN ('pending', 'playing')").get()).n);
    const open0 = await fanOpen();
    await mq.updateSettings(501, { max_per_user: open0 + 1 });
    const race = await Promise.all([tipMedia('tint_race1', 'https://media.example/race1.mp4'), tipMedia('tint_race2', 'https://media.example/race2.mp4')]);
    assert.deepStrictEqual(race.map((x) => x.status).sort(), [200, 409], JSON.stringify(race.map((x) => x.json)));
    assert.strictEqual(race.find((x) => x.status === 409).json.retry, true);
    assert.strictEqual(await fanOpen(), open0 + 1, 'the last slot is taken once');
    await mq.updateSettings(501, { max_per_user: open0 + 3 });
    const both = await Promise.all([tipMedia('tint_race3', 'https://media.example/race3.mp4'), tipMedia('tint_race4', 'https://media.example/race4.mp4')]);
    assert.deepStrictEqual(both.map((x) => x.status), [200, 200], JSON.stringify(both.map((x) => x.json)));
    assert.strictEqual(await fanOpen(), open0 + 3);
    // The same for a viewer's own !sr (MediaQueue.addRequest): two at once for the last slot, one is queued.
    const extract = mq.extractStreamUrlForRequest;
    mq.extractStreamUrlForRequest = async () => {};
    await mq.updateSettings(501, { max_per_user: open0 + 4, currency: 'free' });
    const sr = (n) => mq.addRequest({ streamerId: 501, streamId: null, userId: 502, username: 'fan', input: `https://media.example/sr${n}.mp4` });
    const srRace = await Promise.allSettled([sr(1), sr(2)]);
    assert.deepStrictEqual(srRace.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    assert.match(srRace.find((x) => x.status === 'rejected').reason.message, /^You already have \d+ active request\(s\) in queue$/);
    assert.strictEqual(await fanOpen(), open0 + 4);
    mq.extractStreamUrlForRequest = extract;
    db.countPendingMediaRequestsForUser = realCount;
    await mq.updateSettings(501, { max_per_user: 100 });

    // A link the queue refuses stays final (422).
    mq.normalizeInput = async () => { throw new Error('Only http and https links are supported'); };
    off = await tipMedia('tint_bad', 'https://media.example/bad.mp4');
    assert.deepStrictEqual([off.status, off.json.error], [422, 'Only http and https links are supported']);
    mq.normalizeInput = plain;
    // Live's own failure (the database) is not the tip's: 503, retried, and the retry queues it.
    const count = db.countPendingMediaRequestsForUser;
    db.countPendingMediaRequestsForUser = async () => { throw new Error('connection reset'); };
    off = await tipMedia('tint_db', 'https://media.example/db.mp4');
    assert.strictEqual(off.status, 503);
    assert.strictEqual(await queuedFor('https://media.example/db.mp4'), 0);
    db.countPendingMediaRequestsForUser = count;
    await released('tint_db:media_request');
    assert.strictEqual((await tipMedia('tint_db', 'https://media.example/db.mp4')).status, 200);
    assert.strictEqual(await queuedFor('https://media.example/db.mp4'), 1);
    // A failure after the row and the answer are written takes both back: the retry queues it once, not "already queued"
    // now and a second copy after it played.
    const admit = db.admitMediaRequest;
    db.admitMediaRequest = (row, max, within) => admit(row, max, async (id) => { await within(id); throw new Error('lost'); });
    off = await tipMedia('tint_lost', 'https://media.example/lost.mp4');
    assert.strictEqual(off.status, 503);
    assert.strictEqual(await queuedFor('https://media.example/lost.mp4'), 0);
    db.admitMediaRequest = admit;
    await released('tint_lost:media_request');
    assert.strictEqual((await tipMedia('tint_lost', 'https://media.example/lost.mp4')).status, 200);
    assert.strictEqual(await queuedFor('https://media.example/lost.mp4'), 1);

    // The real normalizeInput: a link only yt-dlp can look up. A probe that failed for a reason that may clear (timed
    // out, the site answered 5xx) or a resolver that failed is Live's trouble, not the tip's: 503, retried, and the
    // retry queues it. A link nothing can play, or a name that does not exist, stays final (422).
    const downloader = require('../server/media/media-downloader');
    const egress = require('../server/net/egress');
    const dl = { isAvailable: downloader.isAvailable, ready: downloader.ready, getInfo: downloader.getInfo };
    const realAssert = egress.assertPublicUrl;
    delete mq.normalizeInput;   // the prototype's, not the stub above
    downloader.isAvailable = () => true;
    downloader.ready = async () => {};
    egress.assertPublicUrl = async (u) => u;
    let probe = async () => { throw new Error('Failed to get video info: Command failed: yt-dlp (killed, timed out)'); };
    downloader.getInfo = async (u) => probe(u);
    const clipUrl = 'https://clips.example/c/42';
    off = await tipMedia('tint_slow', clipUrl);
    assert.strictEqual(off.status, 503, JSON.stringify(off.json));
    assert.strictEqual(await queuedFor(clipUrl), 0);
    probe = async () => { throw new Error('Failed to get video info: ERROR: [generic] Unable to download webpage: HTTP Error 503: Service Unavailable'); };
    await releasedKey('tint_slow:media_request');
    assert.strictEqual((await tipMedia('tint_slow', clipUrl)).status, 503, 'the site answering 5xx is retried too');
    probe = async (u) => ({ title: 'clip', duration: 20, thumbnail: '', url: u, isLive: false });
    await releasedKey('tint_slow:media_request');
    const slowOk = await tipMedia('tint_slow', clipUrl);
    assert.strictEqual(slowOk.status, 200, JSON.stringify(slowOk.json));
    assert.strictEqual(await queuedFor(clipUrl), 1, 'the retry queues it once');
    probe = async () => { throw new Error('Failed to get video info: ERROR: Unsupported URL: https://clips.example/page'); };
    off = await tipMedia('tint_page', 'https://clips.example/page');
    assert.deepStrictEqual([off.status, off.json.error], [422, 'Unsupported media URL. Supported: YouTube, Vimeo, direct audio/video files']);
    egress.assertPublicUrl = async () => { throw Object.assign(new Error('queryA EAI_AGAIN clips.example'), { code: 'EAI_AGAIN' }); };
    assert.strictEqual((await tipMedia('tint_dns', 'https://clips.example/c/43')).status, 503, 'a resolver that failed is retried');
    egress.assertPublicUrl = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND nowhere.example'), { code: 'ENOTFOUND' }); };
    off = await tipMedia('tint_nx', 'https://nowhere.example/c/44');
    assert.deepStrictEqual([off.status, off.json.error], [422, 'Could not resolve that host']);
    // tips-delivery::canonical-dns. yt-dlp names the page's own canonical URL (/c/99 for /c/98) and Live looks that
    // up too: a resolver that fails on that second lookup may clear as well (503, retried, and the retry queues it);
    // a canonical name that does not exist stays final (422).
    probe = async () => ({ title: 'clip', duration: 20, thumbnail: '', url: 'https://clips.example/c/99', isLive: false });
    let lookups = 0;
    let secondLookup = null;
    egress.assertPublicUrl = async (u) => { if (++lookups % 2 === 0 && secondLookup) throw secondLookup(); return u; };
    secondLookup = () => Object.assign(new Error('queryA EAI_AGAIN clips.example'), { code: 'EAI_AGAIN' });
    off = await tipMedia('tint_canon', 'https://clips.example/c/98');
    assert.strictEqual(off.status, 503, JSON.stringify(off.json));
    assert.strictEqual(lookups, 2, 'the canonical URL was the lookup that failed');
    assert.strictEqual(await queuedFor('https://clips.example/c/99'), 0);
    secondLookup = null;
    await releasedKey('tint_canon:media_request');
    const canonOk = await tipMedia('tint_canon', 'https://clips.example/c/98');
    assert.strictEqual(canonOk.status, 200, JSON.stringify(canonOk.json));
    assert.strictEqual(await queuedFor('https://clips.example/c/99'), 1);
    lookups = 0;
    secondLookup = () => Object.assign(new Error('getaddrinfo ENOTFOUND gone.example'), { code: 'ENOTFOUND' });
    probe = async () => ({ title: 'clip', duration: 20, thumbnail: '', url: 'https://gone.example/c/97', isLive: false });
    off = await tipMedia('tint_canon_nx', 'https://clips.example/c/96');
    assert.deepStrictEqual([off.status, off.json.error], [422, 'Unsupported media URL. Supported: YouTube, Vimeo, direct audio/video files']);
    assert.strictEqual(lookups, 2);
    // The viewer's !sr path reads the same words as before.
    egress.assertPublicUrl = async () => { throw Object.assign(new Error('queryA EAI_AGAIN clips.example'), { code: 'EAI_AGAIN' }); };
    await assert.rejects(mq.normalizeInput('https://clips.example/c/45', await mq.getSettings(501)), { message: 'Could not resolve that host' });
    Object.assign(downloader, dl);
    egress.assertPublicUrl = realAssert;

    // Unknown creator: permanent refusal.
    const u = await post({ ...job, creator: { type: 'user', id: 'usr_01J0000000000000000000000Y' } }, { key: 'tint_2:chat_line' });
    assert.strictEqual(u.status, 404);

    // Live keeps no balance or ledger of its own to move (migration 0016): the tip is OpenVibe.Billing's.
    assert.strictEqual((await d.prepare("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'transactions'").get()).n, 0);

    server.close();
    process.stdout.write('tips-delivery: all passed\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
