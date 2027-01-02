/**
 * A bot's API token cannot pay a chat `!sr` in Vibes or OpenCoins.
 *
 * OpenVibe.Chat asks Live to queue a chat `!sr` at POST /internal/chat-effects/media-queue (op 'add'). A viewer signed
 * in to chat with an hbt_ API token is marked `authSource: 'api_token'`; Live then refuses a Vibes or OpenCoins charge
 * for it (403 api_token_refused), as POST /api/media/request does for the same token, before anything is written or
 * charged. Here, behind the real service-token guard on the test database:
 *   - marked, on a Vibes and on an OpenCoins channel: 403, no charge, no request row;
 *   - the same viewer not marked (a session), or marked anything else: charged once and queued;
 *   - marked, on a channel-points channel: queued (points are Live's own count, not money);
 *   - two marked requests at once: both refused, nothing charged.
 * The charge itself (mediaQueue.charge) and the video lookup are stubbed, so no money moves and nothing is fetched.
 *
 *   ov test test/chat-media-request-token.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chatmediatoken-'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
fs.writeFileSync(path.join(tmp, 'network.pem'), keys.publicKey);
process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';
process.env.OV_NETWORK_PUBLIC_KEY = path.join(tmp, 'network.pem');
process.env.OV_NETWORK_URL = 'https://openvibe.network';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const ISS = 'https://openvibe.network';
const now = () => Math.floor(Date.now() / 1000);
const WRITE = serviceAuth.signServiceToken({ iss: ISS, sub: 'svc:chat', actor_type: 'service', aud: ['openvibe.live'], cap: ['live.chat_effects.write'], iat: now(), exp: now() + 300, jti: 'tok_test_chat_media_token_1' }, keys.privateKey);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (31, 'tokstreamer', 'tokstreamer', 'tokstreamer@x', 'x', 'streamer'), (32, 'tokviewer', 'tokviewer', 'tokviewer@x', 'x', 'user')`).run();
    await db.ensureChannel(31);

    const mq = require('../server/media/media-queue');
    mq.broadcastQueueUpdate = () => {};
    mq.extractStreamUrlForRequest = async () => null;
    let n = 0;
    mq.normalizeInput = async () => {
        n += 1;
        await new Promise((r) => setTimeout(r, 5));
        return { canonical_url: `https://media.example/tok${n}.mp4`, embed_url: null, provider: 'video', title: `clip ${n}`, thumbnail_url: null, duration_seconds: 30, isLive: false };
    };
    // The one place a request's money moves: recorded here, never sent.
    const charges = [];
    mq.charge = async ({ currency, cost, userId }) => { charges.push([currency, cost, userId]); return null; };
    const setCurrency = (currency) => db.upsertMediaRequestSettings(31, { enabled: 1, request_cost: 10, currency, max_per_user: 99 });
    const rows = async () => Number((await db.get('SELECT COUNT(*) AS n FROM media_requests WHERE streamer_id = 31')).n);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/internal/chat-effects', require('../server/chat/live-context-routes').effectsRouter);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const add = (extra) => new Promise((resolve, reject) => {
        const data = JSON.stringify({ op: 'add', streamerId: 31, userId: 32, username: 'tokviewer', input: 'https://media.example/x.mp4', ...extra });
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/internal/chat-effects/media-queue',
            headers: { authorization: `Bearer ${WRITE}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || 'null') }));
        });
        req.on('error', reject);
        req.end(data);
    });

    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); quiet(`ok - ${name}`); } catch (e) { failures += 1; quiet(`not ok - ${name}\n  ${e && e.stack}`); }
    };

    try {
        await check('a token-marked !sr is refused on a Vibes and an OpenCoins channel: nothing charged, nothing queued', async () => {
            for (const currency of ['vibes', 'opencoins']) {
                await setCurrency(currency);
                charges.length = 0;
                const before = await rows();
                const r = await add({ authSource: 'api_token' });
                assert.strictEqual(r.status, 403, `${currency}: ${JSON.stringify(r.body)}`);
                assert.strictEqual(r.body.code, 'api_token_refused', currency);
                assert.match(r.body.error, /Nothing was charged/);
                assert.deepStrictEqual(charges, [], `${currency}: nothing charged`);
                assert.strictEqual(await rows(), before, `${currency}: nothing queued`);
            }
        });

        await check('two token-marked !sr at once: both refused, nothing charged', async () => {
            await setCurrency('vibes');
            charges.length = 0;
            const before = await rows();
            const both = await Promise.all([add({ authSource: 'api_token' }), add({ authSource: 'api_token' })]);
            assert.deepStrictEqual(both.map((r) => r.status), [403, 403]);
            assert.deepStrictEqual(charges, []);
            assert.strictEqual(await rows(), before);
        });

        await check('the same viewer on a session (no mark, or another one) is charged once and queued', async () => {
            await setCurrency('vibes');
            for (const extra of [{}, { authSource: 'network' }]) {
                charges.length = 0;
                const before = await rows();
                const r = await add(extra);
                assert.strictEqual(r.status, 200, JSON.stringify(r.body));
                assert.ok(r.body.request && r.body.request.id, 'queued');
                assert.deepStrictEqual(charges, [['vibes', 10, 32]], 'charged once, to the viewer');
                assert.strictEqual(await rows(), before + 1);
            }
        });

        await check('a token-marked !sr on a channel-points channel is still queued', async () => {
            await setCurrency('points');
            charges.length = 0;
            const r = await add({ authSource: 'api_token' });
            assert.strictEqual(r.status, 200, JSON.stringify(r.body));
            assert.deepStrictEqual(charges, [['points', 10, 32]]);
        });
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    if (failures) { quiet(`\n${failures} failed`); process.exit(1); }
    quiet('\nchat-media-request-token: all passed');
    process.exit(0);
})().catch((e) => { quiet(e); process.exit(1); });
