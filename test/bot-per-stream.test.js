/**
 * Robots per stream (12-12, Maticus: "the robot or game per stream is important. as is i can't run two robots").
 *
 * A slot shows the channel's robot (the default), its own robot, or none (managed_streams.bot_attach). Each live stream
 * on the channel page carries its own bot_embed; the Drive ticket accepts any robot the channel's slots show; chat's
 * commands and the deck drive the robot the live streams show (the channel's own when it is among several); the slot's
 * row stays the owner's. The real routers run on the test database; only sign-in is stubbed (`x-test-user` header).
 *
 *   node test/bot-per-stream.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.LIVE_BOT_EMBED = '1';
process.env.LIVE_BOT_URL = 'https://bot.example';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const addUser = (id, username, role) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', ?)`)
        .run(id, username, username, `${username}@x`, role);
    await addUser(1, 'rover', 'streamer');
    await addUser(3, 'stranger', 'streamer');
    await db.ensureChannel(1);
    let chan = await db.getChannelByUserId(1);
    const LOOI = 'rob_looi0001', SHRIMP = 'rob_shrimp0001';
    await db.updateChannel(1, { bot_robot_id: LOOI });
    chan = await db.getChannelByUserId(1);

    const moderation = require('../server/chat/moderation-client');
    moderation.getChannelModeration = async () => ({ settings: {}, moderator_ids: [] });

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/bot/routes'));
    app.use('/api/streams', require('../server/streaming/routes'));

    let failures = 0;
    async function check(name, fn) {
        try { await fn(); console.log('  ✓', name); }
        catch (e) { failures++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
    }

    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const call = (method, p, { user, body } = {}) => new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const headers = {};
        if (user) headers['x-test-user'] = String(user);
        if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data); }
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, body: json, text }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });

    const slot = async (slug) => Number((await db.createManagedStream({ user_id: 1, channel_id: chan.id, slug, title: slug, protocol: 'webrtc', stream_key: `${slug}`.padEnd(40, 'k') })).lastInsertRowid);
    const A = await slot('robot'), B = await slot('game'), C = await slot('quiet');
    const setBot = (id, bot, user = 1) => call('PUT', `/api/streams/managed/${id}`, { user, body: { bot } });
    // The owner runs every robot here: whether they may bind one is bot-embed-binding.test.js's.
    require('../server/bot/may-bind').refusal = async () => null;

    try {
        await check('a slot follows the channel, shows its own robot, or none; only its owner chooses', async () => {
            let r = await setBot(B, SHRIMP);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.body.managed_stream.bot_attach, { robot_id: SHRIMP });
            r = await setBot(C, 'none');
            assert.deepStrictEqual(r.body.managed_stream.bot_attach, { robot_id: null });
            assert.strictEqual((await setBot(A, 'not-a-robot')).status, 400);
            assert.strictEqual((await setBot(A, SHRIMP, 3)).status, 403);
            assert.strictEqual((await db.getManagedStreamById(A)).bot_attach, null, 'untouched: the channel\'s');
        });

        const live = {};
        live.A = Number((await db.createStream({ user_id: 1, channel_id: chan.id, managed_stream_id: A, title: 'A', protocol: 'webrtc' })).lastInsertRowid);
        live.B = Number((await db.createStream({ user_id: 1, channel_id: chan.id, managed_stream_id: B, title: 'B', protocol: 'webrtc' })).lastInsertRowid);
        live.C = Number((await db.createStream({ user_id: 1, channel_id: chan.id, managed_stream_id: C, title: 'C', protocol: 'webrtc' })).lastInsertRowid);

        await check('two robots at once: each live stream on the channel page carries its own', async () => {
            const r = await call('GET', '/api/streams/channel/rover?pollOnly=1');
            assert.strictEqual(r.status, 200, r.text);
            const of = (id) => r.body.streams.find((s) => Number(s.id) === id);
            assert.strictEqual(of(live.A).bot_embed.robot_id, LOOI);
            assert.ok(!of(live.A).bot_embed.per_stream, 'the channel\'s');
            assert.strictEqual(of(live.B).bot_embed.robot_id, SHRIMP);
            assert.strictEqual(of(live.B).bot_embed.url, `https://bot.example/panel/${SHRIMP}/embed`);
            assert.strictEqual(of(live.C).bot_embed.robot_id, null, 'none on the quiet one');
            for (const s of r.body.streams) assert.ok(!('managed_stream_bot_attach' in s), 'the slot\'s row stays the owner\'s');
            for (const m of r.body.managed_streams) assert.ok(!('bot_attach' in m));
            assert.strictEqual(r.body.bot_embed.robot_id, LOOI, 'the channel\'s own is unchanged');
        });

        await check('the Drive ticket: any robot a slot shows, never another', async () => {
            const ok = await call('POST', '/api/streams/channel/rover/bot/ticket', { user: 3, body: { robot_id: SHRIMP } });
            assert.notStrictEqual(ok.status, 404, 'the game robot is the channel\'s to ticket');
            const no = await call('POST', '/api/streams/channel/rover/bot/ticket', { user: 3, body: { robot_id: 'rob_other0001' } });
            assert.strictEqual(no.status, 404);
        });

        await check('a relayed !word plays the robot its stream shows right after a save, warm cache or not (all six changes)', async () => {
            // OpenVibe.Bot's stage, stubbed: which robot each relayed word reached.
            const heard = [];
            const bot = http.createServer((req, res) => {
                let b = '';
                req.on('data', (c) => { b += c; });
                req.on('end', () => {
                    res.setHeader('Content-Type', 'application/json');
                    if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 't', token_type: 'Bearer', expires_in: 300 }));
                    heard.push(req.url);
                    res.end(JSON.stringify({ handled: true }));
                });
            }).listen(0, '127.0.0.1');
            if (!bot.listening) await new Promise((r) => bot.once('listening', r));
            const botUrl = `http://127.0.0.1:${bot.address().port}`;
            Object.assign(process.env, { OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_NETWORK_INTERNAL_URL: botUrl, LIVE_BOT_INTERNAL_URL: botUrl });
            const relay = require('../server/integrations/chat-relay-service');
            let n = 0;
            // The robot the stream's next relayed word reaches, or null (none heard it). A new name each time: one a second per name.
            const word = async (streamId) => {
                const before = heard.length;
                await relay._relayStageWord({ platform: 'kick', streamId }, `fan${++n}`, '!red');
                return heard.length === before ? null : decodeURIComponent(heard.at(-1).split('/')[4]);
            };
            const BOARD = 'rob_board0002', BOARD2 = 'rob_board0003';
            try {
                // Warm: every stream's robot is cached by its first word.
                assert.strictEqual(await word(live.A), LOOI);
                assert.strictEqual(await word(live.B), SHRIMP);
                assert.strictEqual(await word(live.C), null);
                // The slot's six changes among the channel's, none and its own, each right after a warm word.
                for (const [to, want] of [['none', null], [BOARD, BOARD], ['channel', LOOI], [BOARD2, BOARD2], ['none', null], ['channel', LOOI], [BOARD, BOARD], [BOARD2, BOARD2], ['channel', LOOI]]) {
                    assert.strictEqual((await setBot(A, to)).status, 200);
                    assert.strictEqual(await word(live.A), want, `slot A → ${to}`);
                    assert.strictEqual(await word(live.B), SHRIMP, `sibling B after A → ${to}`);
                    assert.strictEqual(await word(live.C), null, `sibling C after A → ${to}`);
                }
                // The channel's robot changes: the stream that follows it plays the new one (or none); the others keep theirs.
                for (const [to, want] of [[BOARD, BOARD], [null, null], [LOOI, LOOI]]) {
                    assert.strictEqual((await call('PUT', '/api/streams/channel/rover/bot', { user: 1, body: { robot_id: to } })).status, 200);
                    assert.strictEqual(await word(live.A), want, `channel → ${to}`);
                    assert.strictEqual(await word(live.B), SHRIMP, `own robot after channel → ${to}`);
                    assert.strictEqual(await word(live.C), null, `none after channel → ${to}`);
                }
            } finally {
                bot.close();
            }
        });

        const { chatRobotFor, shownRobots } = require('../server/bot/slot-robots');
        await check('chat and the deck drive the robot the live streams show', async () => {
            assert.deepStrictEqual((await shownRobots(chan)).sort(), [LOOI, SHRIMP].sort());
            assert.strictEqual(await chatRobotFor(chan), LOOI, 'several: the channel\'s own, which is among them');
            await db.endStream(live.A);
            assert.strictEqual(await chatRobotFor(chan), SHRIMP, 'only the game robot shows now');
            await db.endStream(live.B);
            assert.strictEqual(await chatRobotFor(chan), null, 'the live stream shows none');
            await db.endStream(live.C);
            assert.strictEqual(await chatRobotFor(chan), LOOI, 'offline: the channel\'s');
        });

        await check('the cards\' live stage follows the stream\'s slot', async () => {
            const embed = require('../server/bot/embed');
            assert.strictEqual(embed.stageLiveUrl(chan, { managed_stream_bot_attach: { robot_id: SHRIMP } }), `https://bot.example/stage/tape/${SHRIMP}?live=1`);
            assert.strictEqual(embed.stageLiveUrl(chan, { managed_stream_bot_attach: { robot_id: null } }), null);
            assert.strictEqual(embed.stageLiveUrl(chan, { managed_stream_bot_attach: null }), `https://bot.example/stage/tape/${LOOI}?live=1`);
        });

        await check('back to the channel\'s; Go live lists the robots to pick from', async () => {
            const r = await setBot(B, 'channel');
            assert.strictEqual(r.body.managed_stream.bot_attach, null);
            const mine = await call('GET', '/api/streams/my-robots', { user: 1 });
            assert.strictEqual(mine.status, 200, mine.text);
            assert.strictEqual(mine.body.channel_robot_id, LOOI);
            assert.ok(mine.body.robots.some((x) => x.id === LOOI), 'the channel\'s robot is always pickable');
            assert.strictEqual((await call('GET', '/api/streams/my-robots')).status, 401);
        });

        await check('the pages: the channel page plays the stream\'s robot, Go live saves the pick on its own', async () => {
            const ch = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
            assert.match(ch, /_applyBotEmbed\(_botEmbedForLoad\(data, liveStreams, managedStreamRef, preferredStreamId, username\), username\);/);
            assert.match(ch, /if \(next !== _applyBotEmbed\.robotNow\) _applyBotEmbed\(stream\.bot_embed, stream\.username\);/);
            const gl = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
            assert.match(gl, /await api\(`\/streams\/managed\/\$\{ms\.id\}`, \{ method: 'PUT', body: \{ bot: value \} \}\)/);
            assert.match(gl, /<details class="gl-fold" id="gl-bot-fold" hidden>/);
            assert.match(fs.readFileSync(path.join(__dirname, '..', 'docs', 'streams-api.md'), 'utf8'), /\| `PUT \/managed\/:id \{ bot \}` \|/);
        });
    } finally {
        server.close();
    }
    if (failures) { console.log(`${failures} failed`); process.exit(1); }
    console.log('robots per stream: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
