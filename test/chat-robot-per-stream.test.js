/**
 * A chat word goes to the robot over the stream the chatter watches (plan card 84 GAMES-01).
 *
 * One channel, two live streams: slot A follows the channel's robot (LOOI), slot B shows its own game robot (SHRIMP),
 * and slot C shows none. OpenVibe.Chat names the stream the chatter is on (`stream_id`) at
 * POST /internal/chat-effects/hardware, and the word, a stage vote and a line word reach only that stream's robot; a
 * stream that shows none sends nothing; without a stream, an ended one or another channel's, the channel's guess as
 * before (chatRobotFor). The real route runs behind its service-token guard on the test database; Bot's client is
 * stubbed, so nothing reaches a robot.
 *
 *   node test/chat-robot-per-stream.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chatrobot-'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
fs.writeFileSync(path.join(tmp, 'network.pem'), keys.publicKey);
process.env.NODE_ENV = 'test';
process.env.OV_NETWORK_PUBLIC_KEY = path.join(tmp, 'network.pem');
process.env.OV_NETWORK_URL = 'https://openvibe.network';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const ISS = 'https://openvibe.network';
const now = () => Math.floor(Date.now() / 1000);
const WRITE = serviceAuth.signServiceToken({ iss: ISS, sub: 'svc:chat', actor_type: 'service', aud: ['openvibe.live'], cap: ['live.chat_effects.write'], iat: now(), exp: now() + 300, jti: 'tok_test_robot_1' }, keys.privateKey);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = (id, username) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`)
        .run(id, username, username, `${username}@x`);
    await addUser(1, 'rover');
    await addUser(2, 'other');
    await db.ensureChannel(1);
    await db.ensureChannel(2);
    const LOOI = 'rob_looi0001', SHRIMP = 'rob_shrimp0001', ELSE = 'rob_else0001';
    await db.updateChannel(1, { bot_robot_id: LOOI });
    await db.updateChannel(2, { bot_robot_id: ELSE });
    const chan = await db.getChannelByUserId(1);
    const otherChan = await db.getChannelByUserId(2);

    // Bot stands in: every call is recorded as [robot, what], and nothing is sent anywhere.
    const bot = require('../server/bot/bot-client');
    const sent = [];
    bot.command = async (robotId, subject, body) => { sent.push([robotId, body.kind, body.value]); return { result: 'ack' }; };
    bot.stageChat = async (robotId, subject, word) => {
        sent.push([robotId, 'stage', word]);
        return word === '2' ? { handled: true, ok: true, message: 'You voted Algae wafer.' } : { handled: false };
    };
    bot.queue = async (robotId, subject, action) => { sent.push([robotId, 'queue', action]); return { queue: { active: false, position: 1 } }; };

    const slot = async (userId, channelId, slug, bot_attach) => {
        const id = Number((await db.createManagedStream({ user_id: userId, channel_id: channelId, slug, title: slug, protocol: 'webrtc', stream_key: slug.padEnd(40, 'k') })).lastInsertRowid);
        if (bot_attach !== undefined) await db.run('UPDATE managed_streams SET bot_attach = ? WHERE id = ?', [JSON.stringify(bot_attach), id]);
        return id;
    };
    const A = await slot(1, chan.id, 'robot');
    const B = await slot(1, chan.id, 'game', { robot_id: SHRIMP });
    const C = await slot(1, chan.id, 'quiet', { robot_id: null });
    const O = await slot(2, otherChan.id, 'elsewhere');
    const goLive = async (userId, channelId, ms) => Number((await db.createStream({ user_id: userId, channel_id: channelId, managed_stream_id: ms, title: 't', protocol: 'webrtc' })).lastInsertRowid);
    const live = { A: await goLive(1, chan.id, A), B: await goLive(1, chan.id, B), C: await goLive(1, chan.id, C), O: await goLive(2, otherChan.id, O) };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/internal/chat-effects', require('../server/chat/live-context-routes').effectsRouter);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));

    // A fresh viewer per call, so the 250 ms per-viewer cooldown never gets in the way.
    let n = 0;
    const subject = () => `usr_01J9${String(++n).padStart(22, '0')}`;
    const hw = (body) => new Promise((resolve, reject) => {
        const data = JSON.stringify({ streamer_user_id: 1, command: 'forward', from_subject: subject(), from_user: 'Maticus', ...body });
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/internal/chat-effects/hardware',
            headers: { authorization: `Bearer ${WRITE}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || 'null') }));
        });
        req.on('error', reject);
        req.end(data);
    });
    const only = async (body) => { sent.length = 0; const r = await hw(body); return { r, sent: sent.slice() }; };

    let failures = 0;
    async function check(name, fn) {
        try { await fn(); console.log('  ✓', name); }
        catch (e) { failures++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
    }

    try {
        await check('two live streams: each chatter drives the robot over the stream they watch', async () => {
            let { r, sent: s } = await only({ stream_id: live.B });
            assert.strictEqual(r.body.ok, true, JSON.stringify(r.body));
            assert.deepStrictEqual(s, [[SHRIMP, 'drive', { throttle: 0.6 }]], 'the game stream\'s robot, not the channel\'s');
            ({ r, sent: s } = await only({ stream_id: live.A }));
            assert.deepStrictEqual(s, [[LOOI, 'drive', { throttle: 0.6 }]], 'the stream that follows the channel: the channel\'s robot');
        });

        await check('a stage word plays the stage of that stream\'s robot only', async () => {
            const { r, sent: s } = await only({ stream_id: live.B, command: 'button:2' });
            assert.deepStrictEqual(r.body, { ok: true, result: 'stage', message: 'You voted Algae wafer.' });
            assert.deepStrictEqual(s, [[SHRIMP, 'stage', '2']]);
            const other = await only({ stream_id: live.A, command: 'button:2' });
            assert.deepStrictEqual(other.sent, [[LOOI, 'stage', '2']], 'the other stream votes on its own robot\'s stage');
        });

        await check('a line word gets in line for that stream\'s robot', async () => {
            const { r, sent: s } = await only({ stream_id: live.B, command: 'button:drive' });
            assert.strictEqual(r.body.result, 'join', JSON.stringify(r.body));
            assert.deepStrictEqual(s, [[SHRIMP, 'queue', 'join']]);
        });

        await check('a stream that shows no robot sends nothing, not another stream\'s robot', async () => {
            for (const command of ['forward', 'button:2', 'button:drive']) {
                const { r, sent: s } = await only({ stream_id: live.C, command });
                assert.strictEqual(r.body.reason, 'no_robot', `${command}: ${JSON.stringify(r.body)}`);
                assert.deepStrictEqual(s, [], command);
            }
        });

        await check('no stream, another channel\'s or an ended one: the channel\'s guess as before', async () => {
            assert.deepStrictEqual((await only({})).sent.map((x) => x[0]), [LOOI], 'Chat names no stream');
            assert.deepStrictEqual((await only({ stream_id: live.O })).sent.map((x) => x[0]), [LOOI], 'never the other channel\'s robot');
            assert.deepStrictEqual((await only({ stream_id: 'B' })).sent.map((x) => x[0]), [LOOI], 'not a stream id');
            await db.endStream(live.B);
            assert.deepStrictEqual((await only({ stream_id: live.B })).sent.map((x) => x[0]), [LOOI], 'the game stream ended');
        });
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
    console.log('\nchat-robot-per-stream: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
