/**
 * RobotStreamer sign-in attempts are rate limited per person (plan-restream A2):
 * login and validate share one bucket of 10 attempts per minute; the 11th gets
 * 429 without reaching RobotStreamer. Slot-less requests fail slot resolution
 * first and do not consume the bucket; other people are unaffected.
 *
 *   node test/restream-rs-rate-limit.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const signIn = async (req) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) { req.user = u; req.authSource = 'network'; }
    return u;
};
auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));

const robotStreamerService = require('../server/integrations/robotstreamer-service');
let loginCalls = 0;
let validateCalls = 0;
robotStreamerService.loginWithCredentials = async () => { loginCalls++; return { token: 'tok-fake', user_id: 7, user_name: 'owner', robots: [] }; };
robotStreamerService.validateConfiguration = async () => { validateCalls++; return { availableRobots: [], fields: {} }; };

const app = express();
app.use(express.json());
app.use('/api/robotstreamer', require('../server/integrations/routes'));

let server;
const call = (userId, path, body, method = 'POST') => new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path, method, agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'x-test-user': String(userId) },
    }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(data);
});

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); quiet(`${cond ? '✓' : '✗'} ${name}`); };

(async () => {
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'alex', 'alex', 'a@x', 'x', 'streamer'), (2, 'bea', 'bea', 'b@x', 'x', 'streamer'), (3, 'cam', 'cam', 'c@x', 'x', 'streamer'), (4, 'dee', 'dee', 'd@x', 'x', 'streamer'), (5, 'eli', 'eli', 'e@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
    await db.ensureChannel(1);
    const chan = await db.getChannelByUserId(1);
    const runId = Date.now();
    const slot = async (slug, userId) => Number((await db.createManagedStream({ user_id: userId, channel_id: chan.id, slug: `${slug}-${runId}`, title: slug, stream_key: `key-${slug}-${runId}` })).lastInsertRowid);
    const slotA = await slot('main', 1);
    const slotB = await slot('bea-main', 2);
    const slotC = await slot('cam-main', 3);
    const slotD = await slot('dee-main', 4);
    const slotE = await slot('dee-second', 4);
    const slotF = await slot('eli-main', 5);

    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));

    // 10 logins pass, the 11th is 429 and never reaches RobotStreamer.
    for (let i = 1; i <= 10; i++) {
        const r = await call(1, '/api/robotstreamer/integration/login', { managed_stream_id: slotA, user_name: 'owner', password: 'pw' });
        check(`login ${i} of 10 allowed`, r.status === 200);
    }
    const eleventh = await call(1, '/api/robotstreamer/integration/login', { managed_stream_id: slotA, user_name: 'owner', password: 'pw' });
    check('11th login in a minute gets 429', eleventh.status === 429);
    check('rate-limited login never reaches RobotStreamer', loginCalls === 10);

    // Validate shares the per-person bucket.
    for (let i = 1; i <= 10; i++) {
        const r = await call(2, '/api/robotstreamer/integration/validate', { managed_stream_id: slotB, token: 'tok-fake' });
        check(`validate ${i} of 10 allowed`, r.status === 200);
    }
    const loginAfterValidate = await call(2, '/api/robotstreamer/integration/login', { managed_stream_id: slotB, user_name: 'owner', password: 'pw' });
    check('login after 10 validates gets 429 (shared bucket)', loginAfterValidate.status === 429 && loginCalls === 10);

    // Another person is unaffected.
    const other = await call(3, '/api/robotstreamer/integration/login', { managed_stream_id: slotC, user_name: 'owner', password: 'pw' });
    check('another person can still log in', other.status === 200);

    // Slot-less requests fail slot resolution (400) and do not consume the bucket.
    for (let i = 0; i < 15; i++) await call(3, '/api/robotstreamer/integration/login', { user_name: 'owner', password: 'pw' });
    const afterSlotless = await call(3, '/api/robotstreamer/integration/login', { managed_stream_id: slotC, user_name: 'owner', password: 'pw' });
    check('slot-less 400s do not burn the bucket', afterSlotless.status === 200);

    // Saves that run upstream validation count too (mixed paths, across slots):
    // 10 token saves on slot D pass, the 11th is 429 without validating, and a
    // login on the person's OTHER slot is also 429 (one bucket per person).
    const validateBefore = validateCalls;
    for (let i = 1; i <= 10; i++) {
        const r = await call(4, '/api/robotstreamer/integration', { managed_stream_id: slotD, token: 'tok-fake', robot_input: 'r1' }, 'PUT');
        check(`validating save ${i} of 10 allowed`, r.status === 200);
    }
    const eleventhSave = await call(4, '/api/robotstreamer/integration', { managed_stream_id: slotD, token: 'tok-fake', robot_input: 'r1' }, 'PUT');
    check('11th validating save gets 429', eleventhSave.status === 429);
    check('rate-limited save never validates upstream', validateCalls === validateBefore + 10);
    const loginOtherSlot = await call(4, '/api/robotstreamer/integration/login', { managed_stream_id: slotE, user_name: 'owner', password: 'pw' });
    check('login on another slot shares the spent bucket', loginOtherSlot.status === 429);

    // Tokenless saves skip validation and do not count.
    const validateBeforeTokenless = validateCalls;
    for (let i = 0; i < 15; i++) {
        const r = await call(5, '/api/robotstreamer/integration', { managed_stream_id: slotF, mirror_chat: false }, 'PUT');
        check(`tokenless save ${i + 1} allowed`, r.status === 200);
    }
    check('tokenless saves never validated upstream', validateCalls === validateBeforeTokenless);
    const loginAfterTokenless = await call(5, '/api/robotstreamer/integration/login', { managed_stream_id: slotF, user_name: 'owner', password: 'pw' });
    check('login still allowed after tokenless saves', loginAfterTokenless.status === 200);

    server.close();
    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
