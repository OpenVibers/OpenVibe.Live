'use strict';
/**
 * A Kick/Twitch/YouTube viewer's !word reaches the channel's robot stage (12-10, Maticus's write-up: chat commands as
 * inputs "in Kick/Twitch chat through the relay"). A relayed line that starts with !word, on a stream whose channel is
 * bound to a robot, goes to OpenVibe.Bot's POST /robots/:id/stage/chat as { word, relay: { platform, name } } with no
 * X-OV-Subject (Bot plays it as a guest player). The robot is the one the stream's slot shows (its own, none, or the
 * channel's). At most one a second per name; other lines and robot-less streams send nothing; a relay line still reaches
 * Chat as before.
 *
 *   node test/relay-stage-words.test.js
 */
const assert = require('assert');
const http = require('http');

const seen = [];
const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'live-bot-token', token_type: 'Bearer', expires_in: 300 }));
        seen.push({ url: req.url, auth: req.headers.authorization, subject: req.headers['x-ov-subject'] || null, body: JSON.parse(body || '{}') });
        res.end(JSON.stringify({ handled: true, ok: true }));
    });
});

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed += 1; console.log(`  ✗ ${name}\n      ${String(err && err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${stub.address().port}`;
    Object.assign(process.env, { OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_NETWORK_INTERNAL_URL: url, LIVE_BOT_INTERNAL_URL: url });
    const db = require('../server/db/database');
    const lookups = [];
    // Stream 7 follows the channel's robot; 9 and 10 are the same channel's other slots: 9 shows no robot, 10 another one.
    const STREAMS = { 7: { id: 7, user_id: 70 }, 8: { id: 8, user_id: 80 }, 9: { id: 9, user_id: 70, managed_stream_id: 90 }, 10: { id: 10, user_id: 70, managed_stream_id: 100 } };
    const SLOTS = { 90: { bot_attach: JSON.stringify({ robot_id: null }) }, 100: { bot_attach: JSON.stringify({ robot_id: 'rob_crab2' }) } };
    db.getStreamById = async (id) => { lookups.push(id); return STREAMS[id] || null; };
    db.getChannelByUserId = async (uid) => (uid === 70 ? { user_id: 70, bot_robot_id: 'rob_tank1' } : uid === 80 ? { user_id: 80, bot_robot_id: null } : null);
    db.get = async (sql, params) => (/FROM managed_streams/.test(sql) ? SLOTS[params[0]] || null : null);
    const relay = require('../server/integrations/chat-relay-service');
    const bridge = { platform: 'kick', streamId: 7 };
    try {
        await check('a relayed !word goes to the robot\'s stage as a guest: no subject', async () => {
            const out = await relay._relayStageWord(bridge, 'Shrimp_Fan', '!Left go go');
            assert.deepStrictEqual(out, { handled: true, ok: true });
            assert.deepStrictEqual(seen.at(-1), { url: '/api/v1/robots/rob_tank1/stage/chat', auth: 'Bearer live-bot-token', subject: null,
                body: { word: 'left', relay: { platform: 'kick', name: 'Shrimp_Fan' } } });
        });

        await check('one a second per name; another name is not held back; the robot is looked up once', async () => {
            const n = seen.length;
            assert.strictEqual(await relay._relayStageWord(bridge, 'shrimp_fan', '!right'), null, 'the same name within a second');
            assert.ok(await relay._relayStageWord(bridge, 'Other', '!shield'));
            assert.strictEqual(seen.length, n + 1);
            assert.strictEqual(seen.at(-1).body.word, 'shield');
            assert.deepStrictEqual(lookups, [7], 'the stream\'s robot was read once');
        });

        await check('other lines and robot-less channels send nothing', async () => {
            const n = seen.length;
            for (const line of ['hello !left', '!', '! left', '!' + 'x'.repeat(41), '!left!now']) assert.strictEqual(await relay._relayStageWord(bridge, 'Third', line), null, line);
            assert.strictEqual(await relay._relayStageWord({ platform: 'twitch', streamId: 8 }, 'Fourth', '!left'), null, 'no robot on that channel');
            assert.strictEqual(seen.length, n);
        });

        await check('the robot the stream\'s slot shows: none sends nothing, another robot gets the word (robots per stream)', async () => {
            const n = seen.length;
            assert.strictEqual(await relay._relayStageWord({ platform: 'kick', streamId: 9 }, 'SlotFan', '!left'), null, 'a slot with no robot');
            assert.strictEqual(seen.length, n, 'the channel\'s robot heard nothing');
            assert.ok(await relay._relayStageWord({ platform: 'kick', streamId: 10 }, 'SlotFan', '!left'));
            assert.strictEqual(seen.at(-1).url, '/api/v1/robots/rob_crab2/stage/chat');
        });

        await check('a saved robot choice forgets only the streams it changes: the slot\'s own, or the channel\'s followers', async () => {
            let n = 0;
            const word = (streamId) => relay._relayStageWord({ platform: 'kick', streamId }, `Forget${++n}`, '!left');
            for (const id of [7, 9, 10]) await word(id); // warm
            const looked = () => lookups.splice(0).sort();
            looked();
            relay.forgetStageRobots({ managedStreamId: 100 });
            for (const id of [7, 9, 10]) await word(id);
            assert.deepStrictEqual(looked(), [10], 'only slot 100\'s stream looks again');
            relay.forgetStageRobots({ userId: 70 });
            for (const id of [7, 9, 10]) await word(id);
            assert.deepStrictEqual(looked(), [7], 'only the stream that follows the channel\'s robot looks again');
            SLOTS[100] = { bot_attach: JSON.stringify({ robot_id: null }) };
            relay.forgetStageRobots({ managedStreamId: 100 });
            const before = seen.length;
            assert.strictEqual(await word(10), null, 'its new choice, none, at once');
            assert.strictEqual(seen.length, before);
            SLOTS[100] = { bot_attach: JSON.stringify({ robot_id: 'rob_crab2' }) };
            relay.forgetStageRobots({ managedStreamId: 100 });
        });

        await check('a relayed line still reaches Chat, and its !word reaches the stage', async () => {
            const n = seen.length;
            const sent = [];
            const delivery = {
                moderate: async (kind, b) => { sent.push(['moderate', kind, b.username]); },
                message: (b) => { sent.push(['message', b.username, b.message]); return Promise.resolve(1); },
                after: () => {},
                event: async () => {},
            };
            await relay._deliverToChat(delivery, { platform: 'twitch', streamId: 7 }, 'TwitchFan', '[Twitch] TwitchFan', '#fff', {}, '!shoot');
            assert.deepStrictEqual(sent.filter((s) => s[0] === 'message'), [['message', '[Twitch] TwitchFan', '!shoot']]);
            const end = Date.now() + 3000;
            while (seen.length === n && Date.now() < end) await wait(20);
            assert.deepStrictEqual(seen.at(-1).body, { word: 'shoot', relay: { platform: 'twitch', name: 'TwitchFan' } });
        });
    } finally {
        stub.close();
        if (failed) { console.log(`${failed} failed`); process.exitCode = 1; } else console.log('relay-stage-words: passed');
        setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
    }
})();
