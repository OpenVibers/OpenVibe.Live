/**
 * Chat TTS plays on the robot over the stream the line was said on (plan card 84 GAMES-01), the same choice as the chat
 * words at /hardware: only behind LIVE_CHAT_STREAM_ROBOT=1 and only to a robot OpenVibe.Bot lists as the channel owner's.
 *
 * One channel, three live streams: slot A follows the channel's robot (LOOI), slot B shows its own game robot (SHRIMP),
 * slot C shows none; a second channel has its own live stream. OpenVibe.Chat names the stream (`stream_id`) at
 * POST /internal/chat-effects/robot-speech with a clip, or with `skip: true` when a Mod skips or clears it.
 *   - Switch off (the default): the stream is ignored, the channel's robot as before, and Bot's list is not read.
 *   - Switch on: a clip and a skip reach only that stream's robot; two streams' clips at once each reach their own. A
 *     slot that shows none, another channel's, a malformed or an ended stream and a robot the owner does not own send
 *     nothing (no_robot). Bot unreachable, answering 503 or something other than its list, the stream lookup or the
 *     owner's Network subject lookup failing also send nothing, but as robot_unavailable: Chat stays quiet 20 s on that,
 *     two minutes on no_robot, so an outage must not read as "no robot". With no stream named, the channel's robot.
 * The real route runs behind its service-token guard on the test database; Bot's client is stubbed, so nothing reaches
 * a robot or a speaker.
 *
 *   node test/chat-robot-speech-per-stream.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-robotspeech-'));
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
const WRITE = serviceAuth.signServiceToken({ iss: ISS, sub: 'svc:chat', actor_type: 'service', aud: ['openvibe.live'], cap: ['live.chat_effects.write'], iat: now(), exp: now() + 300, jti: 'tok_test_speech_1' }, keys.privateKey);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = (id, username) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`)
        .run(id, username, username, `${username}@x`);
    await addUser(1, 'rover');
    await addUser(2, 'other');
    const OWNER_SUBJECT = 'usr_01J9ROVER0000000000000001';
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (1, 'network', '901', ?)").run(OWNER_SUBJECT);
    await db.ensureChannel(1);
    await db.ensureChannel(2);
    const LOOI = 'rob_looi0001', SHRIMP = 'rob_shrimp0001', ELSE = 'rob_else0001';
    await db.updateChannel(1, { bot_robot_id: LOOI });
    await db.updateChannel(2, { bot_robot_id: ELSE });
    const chan = await db.getChannelByUserId(1);
    const otherChan = await db.getChannelByUserId(2);

    // Bot stands in: every clip is recorded as [robot, subject, body], and nothing is sent anywhere.
    const bot = require('../server/bot/bot-client');
    const sent = [];
    bot.speech = async (robotId, subject, body) => {
        await new Promise((r) => setTimeout(r, 5));
        sent.push([robotId, subject, body.skip ? 'skip' : body.id]);
        return { robot_id: robotId, result: 'sent' };
    };
    const realRobotsOf = bot.robotsOf;
    let owned = [LOOI, SHRIMP];
    let botDown = false;
    const asked = [];
    bot.robotsOf = async (subj) => {
        asked.push(subj);
        if (botDown) throw new bot.BotUnavailable('down');
        return subj === OWNER_SUBJECT ? owned.map((id) => ({ id, name: id, online: true })) : [];
    };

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
    app.use(express.json({ limit: '2mb' }));
    app.use('/internal/chat-effects', require('../server/chat/live-context-routes').effectsRouter);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));

    let n = 0;
    const speak = (body) => new Promise((resolve, reject) => {
        const data = JSON.stringify({ streamer_user_id: 1, audio: 'SUQzBA==', mime: 'audio/mpeg', text: 'hello robot', username: 'maticus', tts_key: `k${++n}`, ...body });
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/internal/chat-effects/robot-speech',
            headers: { authorization: `Bearer ${WRITE}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || 'null') }));
        });
        req.on('error', reject);
        req.end(data);
    });
    const only = async (body) => { sent.length = 0; const r = await speak(body); return { r, robots: sent.map((x) => x[0]), sent: sent.slice() }; };
    const nothingSent = async (body, why, reason = 'no_robot') => {
        for (const extra of [{}, { skip: true, audio: undefined }]) {
            const { r, sent: s } = await only({ ...body, ...extra });
            assert.deepStrictEqual(r.body, { ok: false, reason }, `${why}${extra.skip ? ', skip' : ''}`);
            assert.deepStrictEqual(s, [], `${why}${extra.skip ? ', skip' : ''}: nothing reaches a robot`);
        }
    };

    let failures = 0;
    async function check(name, fn) {
        try { await fn(); console.log('  ✓', name); }
        catch (e) { failures++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
    }
    const ON = () => { process.env.LIVE_CHAT_STREAM_ROBOT = '1'; };
    const OFF = () => { delete process.env.LIVE_CHAT_STREAM_ROBOT; };

    try {
        await check('switch off (the default): the named stream is ignored, the channel\'s robot as before, Bot\'s list not read', async () => {
            OFF();
            asked.length = 0;
            assert.deepStrictEqual((await only({ stream_id: live.B })).robots, [LOOI]);
            assert.deepStrictEqual((await only({ stream_id: live.C })).robots, [LOOI]);
            assert.deepStrictEqual((await only({ stream_id: live.B, skip: true, audio: undefined })).sent, [[LOOI, OWNER_SUBJECT, 'skip']]);
            assert.deepStrictEqual(asked, [], 'no ownership read while off');
        });

        ON();
        await check('switch on: a clip plays on the robot over the stream it was said on, for the channel owner', async () => {
            asked.length = 0;
            let { r, sent: s } = await only({ stream_id: live.B, tts_key: 'game1' });
            assert.deepStrictEqual(r.body, { ok: true, result: 'sent' });
            assert.deepStrictEqual(s, [[SHRIMP, OWNER_SUBJECT, 'tts-game1']], 'the game stream\'s robot, not the channel\'s');
            ({ r, sent: s } = await only({ stream_id: String(live.A), tts_key: 'main1' }));
            assert.deepStrictEqual(s, [[LOOI, OWNER_SUBJECT, 'tts-main1']], 'the stream that follows the channel: the channel\'s robot');
            assert.deepStrictEqual(asked, [OWNER_SUBJECT, OWNER_SUBJECT], 'Bot\'s list read for the owner on every clip');
        });

        await check('switch on: a Mod\'s skip stops the clip on that stream\'s robot only', async () => {
            assert.deepStrictEqual((await only({ stream_id: live.B, skip: true, audio: undefined })).sent, [[SHRIMP, OWNER_SUBJECT, 'skip']]);
            assert.deepStrictEqual((await only({ stream_id: live.A, skip: true, audio: undefined })).sent, [[LOOI, OWNER_SUBJECT, 'skip']]);
        });

        await check('switch on: two streams\' clips at once each play on their own robot', async () => {
            sent.length = 0;
            const [b, a] = await Promise.all([speak({ stream_id: live.B, tts_key: 'both-b' }), speak({ stream_id: live.A, tts_key: 'both-a' })]);
            assert.strictEqual(b.body.ok && a.body.ok, true);
            assert.deepStrictEqual(sent.map((x) => `${x[0]} ${x[2]}`).sort(), [`${LOOI} tts-both-a`, `${SHRIMP} tts-both-b`]);
        });

        await check('switch on: a robot the owner does not own plays nothing (no_robot)', async () => {
            owned = [LOOI];
            await nothingSent({ stream_id: live.B }, 'SHRIMP not the owner\'s');
            owned = [LOOI, SHRIMP];
            assert.deepStrictEqual((await only({ stream_id: live.B })).robots, [SHRIMP], 'back as soon as it is the owner\'s again');
        });

        await check('switch on: Bot unreachable plays nothing, as robot_unavailable (not no_robot, which Chat keeps 2 min)', async () => {
            botDown = true;
            try { await nothingSent({ stream_id: live.B }, 'Bot down', 'robot_unavailable'); } finally { botDown = false; }
            assert.deepStrictEqual((await only({ stream_id: live.B })).robots, [SHRIMP], 'back as soon as Bot answers');
        });

        await check('switch on: Bot\'s real list read over HTTP; a 503 or an answer that is not its list is robot_unavailable', async () => {
            // A stand-in for Network's token endpoint and Bot's GET /api/v1/robots?owner=, answering as `mode` says.
            let mode = 'list';
            const owners = [];
            const stub = http.createServer((req, res) => {
                res.setHeader('content-type', 'application/json');
                if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'live-bot-token', token_type: 'Bearer', expires_in: 300 }));
                owners.push(new URL(req.url, 'http://x').searchParams.get('owner'));
                if (mode === '503') { res.statusCode = 503; return res.end('{}'); }
                if (mode === 'html') { res.setHeader('content-type', 'text/html'); return res.end('<html>maintenance</html>'); }
                if (mode === 'other') return res.end(JSON.stringify({ error: 'later' }));
                return res.end(JSON.stringify({ robots: mode === 'none' ? [] : [{ id: LOOI }, { id: SHRIMP }] }));
            }).listen(0, '127.0.0.1');
            if (!stub.listening) await new Promise((r) => stub.once('listening', r));
            const stubUrl = `http://127.0.0.1:${stub.address().port}`;
            const ENV = ['OV_OAUTH_CLIENT_SECRET', 'OV_NETWORK_INTERNAL_URL', 'LIVE_BOT_INTERNAL_URL'];
            const saved = ENV.map((k) => process.env[k]);
            Object.assign(process.env, { OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_NETWORK_INTERNAL_URL: stubUrl, LIVE_BOT_INTERNAL_URL: stubUrl });
            bot.robotsOf = realRobotsOf;
            try {
                assert.deepStrictEqual((await only({ stream_id: live.B })).robots, [SHRIMP], 'Bot lists SHRIMP as the owner\'s');
                assert.deepStrictEqual(owners, [OWNER_SUBJECT]);
                for (const m of ['503', 'html', 'other']) {
                    mode = m;
                    await nothingSent({ stream_id: live.B }, `Bot answered ${m}`, 'robot_unavailable');
                }
                mode = 'none';
                await nothingSent({ stream_id: live.B }, 'Bot lists no robot of the owner\'s');
            } finally {
                bot.robotsOf = async (subj) => {
                    asked.push(subj);
                    if (botDown) throw new bot.BotUnavailable('down');
                    return subj === OWNER_SUBJECT ? owned.map((id) => ({ id, name: id, online: true })) : [];
                };
                ENV.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
                stub.close();
            }
        });

        await check('switch on: the stream lookup or the owner\'s subject lookup failing is robot_unavailable, not no_robot', async () => {
            const get = db.get;
            db.get = async (sql, params) => { if (/bot_attach/.test(sql)) throw new Error('connection terminated'); return get.call(db, sql, params); };
            try { await nothingSent({ stream_id: live.B }, 'stream lookup failed', 'robot_unavailable'); } finally { db.get = get; }
            const identity = require('../server/auth/identity-sync');
            const subjectOf = identity.subjectOf;
            identity.subjectOf = async () => { throw new Error('Network did not answer'); };
            try { await nothingSent({ stream_id: live.B }, 'subject lookup failed', 'robot_unavailable'); } finally { identity.subjectOf = subjectOf; }
            assert.deepStrictEqual((await only({ stream_id: live.B })).robots, [SHRIMP], 'back once both answer');
        });

        await check('switch on: a stream that shows no robot plays nothing, not another stream\'s robot', async () => {
            await nothingSent({ stream_id: live.C }, 'slot shows none');
        });

        await check('switch on: another channel\'s, a malformed or an ended stream plays nothing; no stream, as before', async () => {
            await nothingSent({ stream_id: live.O }, 'another channel\'s stream');
            await nothingSent({ stream_id: 'B' }, 'not a stream id');
            assert.deepStrictEqual((await only({})).robots, [LOOI], 'Chat names no stream: the channel\'s robot');
            assert.deepStrictEqual((await only({ skip: true, audio: undefined })).robots, [LOOI], 'a skip with no stream: the channel\'s robot');
            await db.endStream(live.B);
            await nothingSent({ stream_id: live.B }, 'the game stream ended');
        });
    } finally {
        OFF();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
    console.log('\nchat-robot-speech-per-stream: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
