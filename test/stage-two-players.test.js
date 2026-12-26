'use strict';
/**
 * Two players on one live channel (plan card 84 GAMES-01): each gets their own allowed chat words and their own
 * direct controls, and neither one's turn, cooldown or points belong to the other. No real robot: OpenVibe.Bot is a
 * stub that records each command with the person it was sent as.
 *
 *   ov test test/stage-two-players.test.js
 *
 * The fixture is an inert Shrimp Quest deck on Ann's channel: Bob follows her, Cid does not. What is real is Live:
 * Chat's robot words route (/internal/chat-effects/hardware, the service guard stubbed), the Viewer Deck's press and
 * chat-command paths (server/elements/press.js), the roles, cooldowns, daily caps and channel points.
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const addUser = async (id, username) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'user')`).run(id, username, username, `${username}@example.test`);
    await addUser(2, 'ann');
    await addUser(3, 'bob');
    await addUser(4, 'cid');
    const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
    const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2';
    const CID = 'usr_01JAB2C3D4E5F6G7H8J9K0MNC3';
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (2, 'network', '102', ?), (3, 'network', '103', ?), (4, 'network', '104', ?)")
        .run(ANN, BOB, CID);
    const channel = await db.ensureChannel(2);
    const ROBOT = 'rob_01JSHRIMPQUEST00000000001';
    await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run(ROBOT, channel.id);
    await raw.prepare("INSERT INTO streams (user_id, channel_id, title, protocol, is_live, started_at) VALUES (2, ?, 'Shrimp Quest', 'webrtc', 1, ?)")
        .run(channel.id, new Date(Date.now() - 60_000).toISOString());
    await raw.prepare('INSERT INTO follows (follower_id, streamer_id) VALUES (3, 2)').run();
    await db.applyChannelPoints({ userId: 3, streamerId: 2, delta: 100, key: 'seed:bob' });
    await db.applyChannelPoints({ userId: 4, streamerId: 2, delta: 100, key: 'seed:cid' });

    // The products are stubs. Bot answers each command after a short wait, like a robot over the network.
    const bot = require('../server/bot/bot-client');
    const sent = [];
    bot.command = async (robotId, subject, body) => { sent.push({ robotId, subject, body }); await new Promise((r) => setTimeout(r, 5)); return { result: 'ack' }; };
    bot.stageChat = async () => ({ handled: false });
    bot.role = async () => null;
    require('../server/chat/chat-delivery').message = async () => 1;
    require('../server/chat/chat-delivery').event = async () => ({});
    require('../server/overlay/overlay-alerts').emit = async () => ({ id: 'a1' });
    require('../server/auth/permissions').isChannelModerator = async () => false;
    require('../server/monetization/billing-actions').entitlementOf = async () => ({ active: false, via: 'billing' });
    const streamEvents = require('../server/events/stream-events');
    streamEvents.enqueue = async (env) => env;
    streamEvents.init = () => null;
    streamEvents.kick = () => {};
    require('../server/net/service-guard').guard = () => (req, res, next) => next();

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/internal/chat-effects', require('../server/chat/live-context-routes').effectsRouter);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const hardware = (body) => new Promise((resolve, reject) => {
        const data = JSON.stringify({ streamer_user_id: 2, ...body });
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/internal/chat-effects/hardware',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve(JSON.parse(text)));
        });
        req.on('error', reject);
        req.end(data);
    });

    const store = require('../server/elements/store');
    const press = require('../server/elements/press');
    const ann = { id: 2, username: 'ann', display_name: 'ann' };
    const bob = { id: 3, username: 'bob', display_name: 'bob' };
    const cid = { id: 4, username: 'cid', display_name: 'cid' };
    await store.setEnabled(2, true);
    let position = 0;
    const make = async (name, conditions, triggers = [{ kind: 'press' }]) => await store.create(ann, {
        name, look: { component: 'button', label: name }, sharing: 'private', active: true, position: position++,
        capabilities: ['robot.drive_pulse'], initial_state: {},
        recipe: { triggers, conditions, actions: [{ kind: 'robot.drive_pulse', product: 'bot', direction: 'forward', ms: 400 }] },
    });
    const deck = async (who, el) => await press.fromPress({ channel: await store.channelByUsername('ann'), presser: who, id: el.id });
    const subjects = () => sent.map((s) => s.subject);
    const reset = () => { sent.length = 0; };

    let failures = 0;
    const check = async (name, fn) => {
        reset();
        try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 4).join('\n      ')); }
    };

    await check('chat words: each player drives as themselves, and one player\'s cooldown is not the other\'s', async () => {
        const [b, c] = await Promise.all([hardware({ from_user_id: 3, command: 'forward' }), hardware({ from_subject: CID, command: 'forward' })]);
        assert.deepStrictEqual([b.ok, c.ok], [true, true], JSON.stringify([b, c]));
        assert.deepStrictEqual(subjects().sort(), [BOB, CID].sort());
        assert.ok(sent.every((s) => s.robotId === ROBOT && s.body.kind === 'drive'));
        assert.strictEqual((await hardware({ from_user_id: 3, command: 'forward' })).reason, 'cooldown', 'Bob again at once');
        await new Promise((r) => setTimeout(r, 270));
        assert.strictEqual((await hardware({ from_user_id: 4, command: 'turn_left' })).ok, true, 'Cid is not held by Bob');
        assert.strictEqual(sent.at(-1).subject, CID);
        assert.strictEqual((await hardware({ from_anon: 'guest1', command: 'forward' })).reason, 'login_required', 'a guest in chat drives nothing');
        assert.strictEqual(sent.length, 3);
    });

    await check('direct controls: a followers-only control is Bob\'s, not Cid\'s', async () => {
        const steer = await make('Steer', { role: 'follower' });
        assert.strictEqual((await deck(bob, steer)).ok, true);
        const refused = await deck(cid, steer);
        assert.deepStrictEqual([refused.ok, refused.code], [false, 'role']);
        assert.deepStrictEqual(subjects(), [BOB], 'only Bob reached the robot');
    });

    await check('a press and a chat command: each player cools only their own turn', async () => {
        const feed = await make('Feed the shrimp', { cooldown: { per_person_seconds: 30 } }, [{ kind: 'press' }, { kind: 'chat_command', command: '!feed' }]);
        assert.strictEqual((await deck(bob, feed)).ok, true, 'Bob presses');
        const [chat] = await press.fromChat({ channelUserId: 2, user: { id: 4 }, text: '!feed' });
        assert.strictEqual(chat.ok, true, `Cid types !feed: ${JSON.stringify(chat)}`);
        assert.strictEqual((await deck(bob, feed)).code, 'cooldown', 'Bob waits for his own cooldown');
        const [again] = await press.fromChat({ channelUserId: 2, user: { id: 4 }, text: '!feed' });
        assert.strictEqual(again.code, 'cooldown', 'and Cid for hers');
        assert.deepStrictEqual(subjects(), [BOB, CID]);
    });

    await check('one shared cooldown: two players pressing at the same moment drive the robot once', async () => {
        const dash = await make('Dash', { cooldown: { overall_seconds: 60 } });
        const both = await Promise.all([deck(bob, dash), deck(cid, dash)]);
        assert.deepStrictEqual(both.map((r) => r.ok).sort(), [false, true], JSON.stringify(both));
        const lost = both.find((r) => !r.ok);
        assert.deepStrictEqual([lost.code, lost.status], ['cooldown', 429]);
        assert.ok(lost.retry_after_ms > 50_000, `retry after ${lost.retry_after_ms}`);
        assert.strictEqual(sent.length, 1, 'the robot got one command');
    });

    await check('a double click on a paid control: one command, the points taken once', async () => {
        const treat = await make('Treat', { cost: { points: 10 }, cooldown: { per_person_seconds: 30 } });
        const before = Number(await db.getChannelPoints(3, 2));
        const both = await Promise.all([deck(bob, treat), deck(bob, treat)]);
        assert.deepStrictEqual(both.map((r) => r.ok).sort(), [false, true], JSON.stringify(both));
        const lost = both.find((r) => !r.ok);
        assert.deepStrictEqual([lost.code, lost.points_spent], ['cooldown', 0]);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(Number(await db.getChannelPoints(3, 2)), before - 10, 'charged once');
        assert.strictEqual((await deck(cid, treat)).ok, true, 'Cid still has her own turn');
    });

    await check('a shared daily cap of one: two players at once, one press', async () => {
        const once = await make('Golden shrimp', { daily_cap: { overall: 1 } });
        const both = await Promise.all([deck(bob, once), deck(cid, once)]);
        assert.deepStrictEqual(both.map((r) => r.code).sort(), ['daily_cap', null], JSON.stringify(both));
        assert.strictEqual(sent.length, 1);
    });

    server.close();
    if (failures) { quiet(`stage-two-players: ${failures} failed`); process.exit(1); }
    quiet('stage-two-players: all checks passed');
    process.exit(0);
})().catch((e) => { quiet(e); process.exit(1); });
