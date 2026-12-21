/**
 * RobotStreamer sign-in attempts are rate limited per person (plan-restream A2):
 * login and validate share one bucket of 10 attempts per minute; the 11th gets
 * 429 without reaching RobotStreamer. Slot-less requests fail slot resolution
 * first and do not consume the bucket; other people are unaffected. Only
 * ACTUAL upstream checks count: unchanged resends (local saves such as
 * Disable) and incomplete setups never consume quota, changed credentials
 * do, and a live save's chat-endpoint refresh shares the same bucket.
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
robotStreamerService.validateConfiguration = async ({ token, robotInput, rateLimitUserId } = {}) => {
    // Mirror the real method: a metered call consumes the shared bucket first.
    if (rateLimitUserId != null) robotStreamerService.consumeRsUpstreamCheck(rateLimitUserId);
    validateCalls++;
    return { availableRobots: [], fields: { token: token || '', robot_id: robotInput || '' } };
};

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
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'alex', 'alex', 'a@x', 'x', 'streamer'), (2, 'bea', 'bea', 'b@x', 'x', 'streamer'), (3, 'cam', 'cam', 'c@x', 'x', 'streamer'), (4, 'dee', 'dee', 'd@x', 'x', 'streamer'), (5, 'eli', 'eli', 'e@x', 'x', 'streamer'), (6, 'fay', 'fay', 'f@x', 'x', 'streamer'), (7, 'gil', 'gil', 'g@x', 'x', 'streamer'), (8, 'hal', 'hal', 'h@x', 'x', 'streamer'), (9, 'ivy', 'ivy', 'i@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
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
    const slotG = await slot('fay-main', 6);
    const slotH = await slot('gil-main', 7);
    const slotI = await slot('hal-main', 8);
    const slotJ = await slot('ivy-main', 9);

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
        const r = await call(2, '/api/robotstreamer/integration/validate', { managed_stream_id: slotB, token: 'tok-fake', robot_input: 'r1' });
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
    // 10 saves with CHANGED credentials on slot D pass, the 11th is 429 without
    // validating, and a login on the person's OTHER slot is also 429 (one
    // bucket per person).
    const validateBefore = validateCalls;
    for (let i = 1; i <= 10; i++) {
        const r = await call(4, '/api/robotstreamer/integration', { managed_stream_id: slotD, token: `tok-fake-${i}`, robot_input: 'r1' }, 'PUT');
        check(`validating save ${i} of 10 allowed`, r.status === 200);
    }
    const eleventhSave = await call(4, '/api/robotstreamer/integration', { managed_stream_id: slotD, token: 'tok-fake-11', robot_input: 'r1' }, 'PUT');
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

    // Unchanged resends never validate or count — even past quota, a local
    // Disable save (editors resend the saved robot) succeeds. Changed
    // credentials do count and validate.
    const setup6 = await call(6, '/api/robotstreamer/integration', { managed_stream_id: slotG, token: 'tok-u6', robot_input: 'r1', enabled: true }, 'PUT');
    check('first complete save validates', setup6.status === 200);
    const validateAfterSetup6 = validateCalls;
    let unchangedOk = true;
    for (let i = 0; i < 12; i++) {
        const r = await call(6, '/api/robotstreamer/integration', { managed_stream_id: slotG, token: 'tok-u6', robot_input: 'r1', enabled: true }, 'PUT');
        if (r.status !== 200) unchangedOk = false;
    }
    check('unchanged resends skip validation and quota', unchangedOk && validateCalls === validateAfterSetup6);
    for (let i = 1; i <= 9; i++) {
        await call(6, '/api/robotstreamer/integration', { managed_stream_id: slotG, token: `tok-u6-${i}`, robot_input: 'r1', enabled: true }, 'PUT');
    }
    const changedWhenFull = await call(6, '/api/robotstreamer/integration', { managed_stream_id: slotG, token: 'tok-u6-new', robot_input: 'r1' }, 'PUT');
    check('changed credentials at full quota get 429', changedWhenFull.status === 429);
    const disableWhenFull = await call(6, '/api/robotstreamer/integration', { managed_stream_id: slotG, token: 'tok-u6-9', robot_input: 'r1', enabled: false }, 'PUT');
    check('Disable with quota full still saves (unchanged robot)', disableWhenFull.status === 200);
    const row6 = await db.getRobotStreamerIntegrationBySlot(6, slotG);
    check('Disable persisted at full quota', !!row6 && !row6.enabled);

    // Incomplete setups fail locally and never consume quota.
    let incompleteAll400 = true;
    for (let i = 0; i < 12; i++) {
        const r = await call(7, '/api/robotstreamer/integration', { managed_stream_id: slotH, enabled: true }, 'PUT');
        if (r.status !== 400) incompleteAll400 = false;
    }
    check('incomplete enables fail locally (400)', incompleteAll400);
    const loginAfterIncomplete = await call(7, '/api/robotstreamer/integration/login', { managed_stream_id: slotH, user_name: 'owner', password: 'pw' });
    check('incomplete enables did not burn quota', loginAfterIncomplete.status === 200);

    // Incomplete logins (missing password) fail locally, uncounted.
    for (let i = 0; i < 12; i++) await call(9, '/api/robotstreamer/integration/login', { managed_stream_id: slotJ, user_name: 'owner' });
    const loginAfterIncompleteLogin = await call(9, '/api/robotstreamer/integration/login', { managed_stream_id: slotJ, user_name: 'owner', password: 'pw' });
    check('incomplete logins did not burn quota', loginAfterIncompleteLogin.status === 200);

    // A live-save refresh (missing chat endpoint) meters on the same bucket:
    // one metered refresh plus nine validates fills it; the next refresh is
    // refused before any upstream validation.
    await db.upsertRobotStreamerIntegration(8, { token: 'tok-u8', robot_id: 'r1', chat_url: '' }, slotI);
    const validateBeforeRefresh = validateCalls;
    await robotStreamerService.refreshIntegration(8, slotI, { rateLimitUserId: 8 });
    check('metered refresh validates upstream once', validateCalls === validateBeforeRefresh + 1);
    for (let i = 0; i < 9; i++) await call(8, '/api/robotstreamer/integration/validate', { managed_stream_id: slotI, token: 'tok-u8', robot_input: 'r1' });
    const validateBeforeRefused = validateCalls;
    let refreshErr = null;
    try { await robotStreamerService.refreshIntegration(8, slotI, { rateLimitUserId: 8 }); } catch (err) { refreshErr = err; }
    check('refresh at full quota is refused before validating',
        refreshErr?.code === 'RS_RATE_LIMITED' && validateCalls === validateBeforeRefused);

    server.close();
    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
