/**
 * A chat word goes to the robot over the stream the chatter watches (plan card 84 GAMES-01), only behind
 * LIVE_CHAT_STREAM_ROBOT=1 and only to a robot the channel's owner owns or runs on OpenVibe.Bot (owner, mod or operator:
 * the rule binding uses, server/bot/may-bind.js).
 *
 * One channel, two live streams: slot A follows the channel's robot (LOOI), slot B shows its own game robot (SHRIMP),
 * and slot C shows none. OpenVibe.Chat names the stream the chatter is on (`stream_id`) at
 * POST /internal/chat-effects/hardware.
 *   - Switch off (the default): the stream is ignored, the channel's guess (chatRobotFor) as before, and Bot is not asked.
 *   - Switch on: the word, a stage vote and a line word reach only that stream's robot, and only when Bot says the
 *     owner owns or runs it (owner, mod or operator: bot-client runsRobot, the rule binding uses), asked on every word
 *     (a role taken back stops at once). Anything unverified fails closed: a robot the owner only views or has no role
 *     on, an owner with no Network subject, a slot that shows none, an ended, another channel's or a malformed stream
 *     all send nothing (no_robot, "This channel has no robot"), and so does a stream that ends or a slot or channel
 *     robot that changes while Bot answers. Bot unreachable or the stream lookup failing send nothing too, but as
 *     robot_unavailable ("did not answer"): an outage is not a channel without a robot. Without a stream, the
 *     channel's guess as before.
 * The real route runs behind its service-token guard on the test database; Bot's client is stubbed, so nothing reaches
 * a robot or a device.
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
    const OWNER_SUBJECT = 'usr_01J9ROVER0000000000000001';
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (1, 'network', '901', ?)").run(OWNER_SUBJECT);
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
    // Bot's answer to "does this person own or run this robot" (runsRobot: owner, mod or operator), from the roles the
    // owner holds now, or Bot down. robotsOf is not the rule: it would only list robots they own.
    let roles = { [LOOI]: 'owner', [SHRIMP]: 'owner' };
    let botDown = false;
    const asked = [];
    // Something that happens while Bot is still answering (the stream ends, its slot or the channel's robot changes).
    let whileBotAnswers = null;
    const realRunsRobot = bot.runsRobot;
    const stubRuns = async (robotId, subj) => {
        asked.push(subj);
        if (whileBotAnswers) await whileBotAnswers();
        if (botDown) throw new bot.BotUnavailable('down');
        return subj === OWNER_SUBJECT && ['owner', 'mod', 'operator'].includes(roles[robotId]);
    };
    bot.runsRobot = stubRuns;
    bot.robotsOf = async () => { throw new Error('robotsOf must not decide who may drive'); };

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

    const ON = () => { process.env.LIVE_CHAT_STREAM_ROBOT = '1'; };
    const OFF = () => { delete process.env.LIVE_CHAT_STREAM_ROBOT; };
    // head_up and button:lookleft are camera words (server/bot/chat-look.js): they follow the same robot and fail closed alike.
    const WORDS = ['forward', 'button:2', 'button:drive', 'head_up', 'button:lookleft'];
    const nothingSent = async (body, why, reason = 'no_robot') => {
        for (const command of WORDS) {
            const { r, sent: s } = await only({ ...body, command });
            assert.strictEqual(r.body.ok, false, `${why}, ${command}: ${JSON.stringify(r.body)}`);
            assert.strictEqual(r.body.reason, reason, `${why}, ${command}: ${JSON.stringify(r.body)}`);
            if (reason === 'robot_unavailable') assert.strictEqual(r.body.message, 'The robot service did not answer. Try again in a moment.', `${why}, ${command}`);
            assert.deepStrictEqual(s, [], `${why}, ${command}: nothing reaches a robot`);
        }
    };

    try {
        await check('switch off (the default): the named stream is ignored, the channel\'s robot as before, Bot not asked', async () => {
            OFF();
            asked.length = 0;
            assert.deepStrictEqual((await only({ stream_id: live.B })).sent, [[LOOI, 'drive', { throttle: 0.6 }]]);
            assert.deepStrictEqual((await only({ stream_id: live.C })).sent.map((x) => x[0]), [LOOI]);
            assert.deepStrictEqual((await only({})).sent.map((x) => x[0]), [LOOI]);
            assert.deepStrictEqual(asked, [], 'no ownership read while off');
        });

        ON();
        await check('switch on, owner\'s robots: each chatter drives the robot over the stream they watch', async () => {
            asked.length = 0;
            let { r, sent: s } = await only({ stream_id: live.B });
            assert.strictEqual(r.body.ok, true, JSON.stringify(r.body));
            assert.deepStrictEqual(s, [[SHRIMP, 'drive', { throttle: 0.6 }]], 'the game stream\'s robot, not the channel\'s');
            ({ r, sent: s } = await only({ stream_id: String(live.A) }));
            assert.deepStrictEqual(s, [[LOOI, 'drive', { throttle: 0.6 }]], 'the stream that follows the channel: the channel\'s robot');
            assert.deepStrictEqual(asked, [OWNER_SUBJECT, OWNER_SUBJECT], 'Bot asked for the channel owner, every word');
        });

        await check('switch on: a stage word plays the stage of that stream\'s robot only', async () => {
            const { r, sent: s } = await only({ stream_id: live.B, command: 'button:2' });
            assert.deepStrictEqual(r.body, { ok: true, result: 'stage', message: 'You voted Algae wafer.' });
            assert.deepStrictEqual(s, [[SHRIMP, 'stage', '2']]);
            const other = await only({ stream_id: live.A, command: 'button:2' });
            assert.deepStrictEqual(other.sent, [[LOOI, 'stage', '2']], 'the other stream votes on its own robot\'s stage');
        });

        await check('switch on: a line word gets in line for that stream\'s robot', async () => {
            const { r, sent: s } = await only({ stream_id: live.B, command: 'button:drive' });
            assert.strictEqual(r.body.result, 'join', JSON.stringify(r.body));
            assert.deepStrictEqual(s, [[SHRIMP, 'queue', 'join']]);
        });

        await check('switch on: a camera word points the head of that stream\'s robot only', async () => {
            let { r, sent: s } = await only({ stream_id: live.B, command: 'head_up' });
            assert.deepStrictEqual(r.body, { ok: true, result: 'ack' });
            assert.deepStrictEqual(s, [[SHRIMP, 'actuator', { name: 'head', value: 1 }]], 'the game stream\'s robot, not the channel\'s');
            ({ r, sent: s } = await only({ stream_id: live.B, command: 'button:lookleft' }));
            assert.deepStrictEqual(r.body, { ok: true, result: 'ack' });
            assert.deepStrictEqual(s, [[SHRIMP, 'stage', 'lookleft'], [SHRIMP, 'actuator', { name: 'pan', value: -1 }]], 'its stage first, then its head');
            ({ sent: s } = await only({ stream_id: live.A, command: 'button:lookleft' }));
            assert.deepStrictEqual(s, [[LOOI, 'stage', 'lookleft'], [LOOI, 'actuator', { name: 'pan', value: -1 }]], 'the other stream: the channel\'s robot');
        });

        await check('switch on: a slot robot the owner does not own sends nothing (fails closed)', async () => {
            roles = { [LOOI]: 'owner' };
            await nothingSent({ stream_id: live.B }, 'no role on SHRIMP');
            roles = { [LOOI]: 'owner', [SHRIMP]: 'viewer' };
            await nothingSent({ stream_id: live.B }, 'only a viewer of SHRIMP');
            roles = { [SHRIMP]: 'owner' };
            await nothingSent({ stream_id: live.A }, 'even the channel\'s bound robot must be one the owner runs');
            roles = { [LOOI]: 'owner', [SHRIMP]: 'owner' };
        });

        await check('switch on: a slot robot the owner runs as mod or operator gets the word (the binding rule)', async () => {
            for (const role of ['mod', 'operator']) {
                roles = { [LOOI]: 'owner', [SHRIMP]: role };
                const { r, sent: s } = await only({ stream_id: live.B });
                assert.strictEqual(r.body.ok, true, `${role}: ${JSON.stringify(r.body)}`);
                assert.deepStrictEqual(s, [[SHRIMP, 'drive', { throttle: 0.6 }]], `${role}: the game stream's robot`);
                assert.deepStrictEqual((await only({ stream_id: live.B, command: 'button:2' })).sent, [[SHRIMP, 'stage', '2']], `${role}: stage`);
            }
            roles = { [LOOI]: 'owner', [SHRIMP]: 'owner' };
        });

        await check('switch on: a role taken back stops on the next word (no cache)', async () => {
            assert.deepStrictEqual((await only({ stream_id: live.B })).sent.map((x) => x[0]), [SHRIMP]);
            roles = { [LOOI]: 'owner' };
            await nothingSent({ stream_id: live.B }, 'revoked');
            roles = { [LOOI]: 'owner', [SHRIMP]: 'owner' };
            assert.deepStrictEqual((await only({ stream_id: live.B })).sent.map((x) => x[0]), [SHRIMP], 'given back');
        });

        await check('switch on: Bot\'s real role read over HTTP; a robot the owner runs as mod or operator takes the word, a viewer\'s does not', async () => {
            // A stand-in for Network's token endpoint and Bot's GET /api/v1/robots/:id/role?subject=. Bot's list of the
            // owner's own robots is empty: SHRIMP is someone else's that the owner runs.
            let role = 'operator';
            const askedRole = [];
            const stub = http.createServer((req, res) => {
                res.setHeader('content-type', 'application/json');
                if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'live-bot-token', token_type: 'Bearer', expires_in: 300 }));
                const url = new URL(req.url, 'http://x');
                if (url.pathname === '/api/v1/robots') return res.end(JSON.stringify({ robots: [] }));
                const m = /^\/api\/v1\/robots\/([^/]+)\/role$/.exec(url.pathname);
                if (!m) { res.statusCode = 404; return res.end('{}'); }
                askedRole.push([decodeURIComponent(m[1]), url.searchParams.get('subject')]);
                return res.end(JSON.stringify({ role }));
            }).listen(0, '127.0.0.1');
            if (!stub.listening) await new Promise((r) => stub.once('listening', r));
            const stubUrl = `http://127.0.0.1:${stub.address().port}`;
            const ENV = ['OV_OAUTH_CLIENT_SECRET', 'OV_NETWORK_INTERNAL_URL', 'LIVE_BOT_INTERNAL_URL'];
            const saved = ENV.map((k) => process.env[k]);
            Object.assign(process.env, { OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_NETWORK_INTERNAL_URL: stubUrl, LIVE_BOT_INTERNAL_URL: stubUrl });
            bot.runsRobot = realRunsRobot;
            try {
                for (const r of ['operator', 'mod']) {
                    role = r;
                    for (const command of WORDS) {
                        const { r: res, sent: s } = await only({ stream_id: live.B, command });
                        assert.notStrictEqual(res.body.reason, 'no_robot', `the owner is its ${r}, ${command}: ${JSON.stringify(res.body)}`);
                        // A camera word that came as button:<word> asks SHRIMP's stage first, then points its head: two sends, both SHRIMP's.
                        assert.ok(s.length > 0, `the owner is its ${r}, ${command}: something is sent`);
                        assert.deepStrictEqual([...new Set(s.map((x) => x[0]))], [SHRIMP], `the owner is its ${r}, ${command}: SHRIMP takes it`);
                    }
                }
                assert.deepStrictEqual(askedRole[0], [SHRIMP, OWNER_SUBJECT], 'Bot asked the owner\'s role on the slot\'s robot');
                role = 'viewer';
                await nothingSent({ stream_id: live.B }, 'the owner only views SHRIMP');
            } finally {
                bot.runsRobot = stubRuns;
                ENV.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
                stub.close();
            }
        });

        await check('switch on: Bot unreachable or a stream lookup failing sends nothing, as robot_unavailable', async () => {
            botDown = true;
            try { await nothingSent({ stream_id: live.B }, 'Bot down', 'robot_unavailable'); } finally { botDown = false; }
            const get = db.get;
            db.get = async (sql, params) => { if (/bot_attach/.test(sql)) throw new Error('connection terminated'); return get.call(db, sql, params); };
            try { await nothingSent({ stream_id: live.B }, 'stream lookup failed', 'robot_unavailable'); } finally { db.get = get; }
            // The read again after Bot answers fails: an outage too, not "none".
            for (const command of WORDS) {
                whileBotAnswers = async () => {
                    whileBotAnswers = null;
                    db.get = async (sql, params) => { if (/bot_attach/.test(sql)) throw new Error('connection terminated'); return get.call(db, sql, params); };
                };
                let out;
                try { out = await only({ stream_id: live.B, command }); } finally { whileBotAnswers = null; db.get = get; }
                assert.strictEqual(out.r.body.reason, 'robot_unavailable', `re-read failed, ${command}: ${JSON.stringify(out.r.body)}`);
                assert.deepStrictEqual(out.sent, [], `re-read failed, ${command}: nothing reaches a robot`);
            }
            assert.deepStrictEqual((await only({ stream_id: live.B })).sent.map((x) => x[0]), [SHRIMP], 'back once both answer');
        });

        await check('switch on: the owner without a Network subject sends nothing (no_robot)', async () => {
            await raw.prepare("UPDATE linked_accounts SET service = 'unlinked' WHERE user_id = 1").run();
            try { await nothingSent({ stream_id: live.B }, 'no owner subject'); }
            finally { await raw.prepare("UPDATE linked_accounts SET service = 'network' WHERE user_id = 1").run(); }
        });

        await check('switch on: a stream that shows no robot sends nothing, not another stream\'s robot', async () => {
            await nothingSent({ stream_id: live.C }, 'slot shows none');
        });

        await check('switch on: a stream ended, a slot or channel robot changed while Bot answers sends nothing', async () => {
            const D = await slot(1, chan.id, 'second-game', { robot_id: SHRIMP });
            const changes = {
                'the stream ended': async (sid) => { await db.endStream(sid); },
                'its slot now shows none': async () => { await db.run('UPDATE managed_streams SET bot_attach = ? WHERE id = ?', [JSON.stringify({ robot_id: null }), D]); },
                'its slot now shows another robot': async () => { await db.run('UPDATE managed_streams SET bot_attach = ? WHERE id = ?', [JSON.stringify({ robot_id: ELSE }), D]); },
            };
            for (const [why, change] of Object.entries(changes)) {
                for (const command of WORDS) {
                    await db.run('UPDATE managed_streams SET bot_attach = ? WHERE id = ?', [JSON.stringify({ robot_id: SHRIMP }), D]);
                    const sid = await goLive(1, chan.id, D);
                    whileBotAnswers = async () => { whileBotAnswers = null; await change(sid); };
                    const { r, sent: s } = await only({ stream_id: sid, command });
                    whileBotAnswers = null;
                    assert.strictEqual(r.body.reason, 'no_robot', `${why}, ${command}: ${JSON.stringify(r.body)}`);
                    assert.deepStrictEqual(s, [], `${why}, ${command}: nothing reaches a robot`);
                    await db.endStream(sid);
                }
            }
            for (const command of WORDS) {
                whileBotAnswers = async () => { whileBotAnswers = null; await db.updateChannel(1, { bot_robot_id: null }); };
                const { r, sent: s } = await only({ stream_id: live.A, command });
                whileBotAnswers = null;
                await db.updateChannel(1, { bot_robot_id: LOOI });
                assert.strictEqual(r.body.reason, 'no_robot', `channel's robot unbound, ${command}: ${JSON.stringify(r.body)}`);
                assert.deepStrictEqual(s, [], `channel's robot unbound, ${command}: nothing reaches a robot`);
            }
            assert.deepStrictEqual((await only({ stream_id: live.B })).sent.map((x) => x[0]), [SHRIMP], 'nothing changed: the word goes');
        });

        await check('switch on: another channel\'s, a malformed or an ended stream sends nothing; no stream, as before', async () => {
            await nothingSent({ stream_id: live.O }, 'another channel\'s stream');
            await nothingSent({ stream_id: 'B' }, 'not a stream id');
            await nothingSent({ stream_id: -1 }, 'not a stream id');
            assert.deepStrictEqual((await only({})).sent.map((x) => x[0]), [LOOI], 'Chat names no stream: the channel\'s guess');
            await db.endStream(live.B);
            await nothingSent({ stream_id: live.B }, 'the game stream ended');
        });
    } finally {
        OFF();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
    console.log('\nchat-robot-per-stream: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
