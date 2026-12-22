/**
 * RobotStreamer sign-in attempts are rate limited per person (plan-restream A2):
 * every ACTUAL upstream RobotStreamer check (a login, a robot page load for
 * validate / a validating save / a live start's chat-endpoint refresh) shares
 * one bucket of 10 per minute; the 11th gets 429 without reaching RobotStreamer.
 *
 * The network layer (_rsApiPost, robotPageLoad) is the only thing stubbed, so
 * what is counted is real dispatch through the real service methods:
 *  - the meter sits at the dispatch point, on the exact inputs sent (a number
 *    password is a login, and counts) and the exact row compared (an
 *    overlapping save cannot make the check and the action disagree);
 *  - incomplete inputs and unchanged, validated resends never dispatch or count;
 *    changed inputs do; local saves (Disable, Mirror chat off) work at full quota;
 *  - a re-login that rotates the token validates the auto-selected robot (new
 *    endpoints and timestamp); refused at full quota, the row is left unvalidated
 *    and the next save checks it; an unchanged token is not re-checked;
 *  - a live save meters its chat-endpoint refresh only when the endpoint is missing;
 *  - the bucket is per person (8 and '8' alike), across slots, not per robot;
 *  - robots_refreshed tells a fresh robot list from a save that refreshed nothing;
 *    robots_binding names the binding (slot, token, robot) the list belongs to,
 *    opaque, equal for the same binding and different for a replaced one.
 *
 *   node test/restream-rs-rate-limit.test.js
 */
'use strict';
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

const svc = require('../server/integrations/robotstreamer-service');

// ── The network, stubbed: count every actual dispatch ─────────────────────────
let loginCalls = 0;
let pageLoads = 0;
let loginToken = 'tok-fake';
let loginRobots = [];
svc._rsApiPost = async (apiPath, payload) => {
    if (apiPath === '/v1/login') {
        loginCalls++;
        if (payload.password === 'bad') return { status: 'error' };
        return { status: 'ok', token: loginToken, user_name: payload.user_name, user_id: 7 };
    }
    if (apiPath === '/v1/get_user_settings') return { robots: loginRobots };
    throw new Error(`unexpected ${apiPath}`);
};
svc.robotPageLoad = async (token, robotId) => {
    pageLoads++;
    return {
        title_data: { robot_name: `Robot ${robotId}`, owner_name: 'owner', owner_id: 7 },
        // A local port nothing listens on: a live bridge fails fast, never leaves the machine.
        chat_service: { host: '127.0.0.1', port: 9 },
        control_service: { host: `ctl-${pageLoads}.invalid`, port: 1 },
        robots: [{ robots: [{ robot_id: String(robotId), robot_name: `Robot ${robotId}`, status: 'online', viewers: 1 }] }],
    };
};
svc._passthroughEnabledFor = () => false;
const starts = [];
const realStart = svc.startForStream.bind(svc);
svc.startForStream = (stream, opts) => { const p = realStart(stream, opts); starts.push(p); return p; };

const used = (userId) => ((svc._rsUpstreamBuckets && svc._rsUpstreamBuckets.get(String(userId))) || []).length;
const fill = (userId, n) => { for (let i = 0; i < n; i++) svc.consumeRsUpstreamCheck(userId); };
const freshMinute = (userId) => { if (svc._rsUpstreamBuckets) svc._rsUpstreamBuckets.delete(String(userId)); };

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
        res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, text, json, retryAfter: res.headers['retry-after'] }); });
    });
    req.on('error', reject);
    req.end(data);
});
const LOGIN = '/api/robotstreamer/integration/login';
const VALIDATE = '/api/robotstreamer/integration/validate';
const SAVE = '/api/robotstreamer/integration';

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); quiet(`${cond ? '✓' : '✗'} ${name}`); };

(async () => {
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'alex', 'alex', 'a@x', 'x', 'streamer'), (2, 'bea', 'bea', 'b@x', 'x', 'streamer'), (3, 'cam', 'cam', 'c@x', 'x', 'streamer'), (4, 'dee', 'dee', 'd@x', 'x', 'streamer'), (5, 'eli', 'eli', 'e@x', 'x', 'streamer'), (6, 'fay', 'fay', 'f@x', 'x', 'streamer'), (7, 'gil', 'gil', 'g@x', 'x', 'streamer'), (8, 'hal', 'hal', 'h@x', 'x', 'streamer'), (9, 'ivy', 'ivy', 'i@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
    for (let id = 31; id <= 42; id++) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run(id, `rsrl${id}`, `rsrl${id}`, `rsrl${id}@x`);
    }
    await db.ensureChannel(1);
    const chan = await db.getChannelByUserId(1);
    const runId = Date.now();
    const slot = async (slug, userId) => Number((await db.createManagedStream({ user_id: userId, channel_id: chan.id, slug: `${slug}-${runId}`, title: slug, stream_key: `key-${slug}-${runId}` })).lastInsertRowid);
    const row = (userId, slotId) => db.getRobotStreamerIntegrationBySlot(userId, slotId);

    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));

    // ── The bucket: 10 logins, the 11th is 429 and never dispatched ──────────
    {
        const s = await slot('main', 1);
        let ok = true;
        for (let i = 1; i <= 10; i++) {
            const r = await call(1, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
            if (r.status !== 200) ok = false;
        }
        check('10 logins in a minute allowed', ok);
        const eleventh = await call(1, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        check('11th login gets 429 with Retry-After', eleventh.status === 429 && eleventh.retryAfter === '60');
        check('the refused login never reached RobotStreamer', loginCalls === 10);
    }

    // ── Validate shares the bucket; another person and slot-less 400s do not ──
    {
        const s = await slot('bea-main', 2);
        let ok = true;
        for (let i = 1; i <= 10; i++) {
            const r = await call(2, VALIDATE, { managed_stream_id: s, token: 'tok-fake', robot_input: 'r1' });
            if (r.status !== 200) ok = false;
        }
        check('10 validates allowed, each one page load', ok && pageLoads === 10);
        const after = await call(2, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        check('a login after 10 validates gets 429 (one bucket)', after.status === 429 && loginCalls === 10);

        const c = await slot('cam-main', 3);
        const other = await call(3, LOGIN, { managed_stream_id: c, user_name: 'owner', password: 'pw' });
        check('another person can still log in', other.status === 200);
        for (let i = 0; i < 15; i++) await call(3, LOGIN, { user_name: 'owner', password: 'pw' });
        check('slot-less 400s do not burn the bucket', used(3) === 1);
    }

    // ── (1) Login: the meter reads the inputs the service sends ──────────────
    {
        const s = await slot('num-pass', 31);
        const before = loginCalls;
        const statuses = [];
        for (let i = 0; i < 12; i++) statuses.push((await call(31, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 12345 })).status);
        check('a number password is a dispatched login and is metered (10, then 429)',
            loginCalls === before + 10 && statuses.slice(0, 10).every((x) => x === 200) && statuses.slice(10).every((x) => x === 429));
        const s2 = await slot('bad-pass', 32);
        const before2 = loginCalls;
        for (let i = 0; i < 11; i++) await call(32, LOGIN, { managed_stream_id: s2, user_name: 'owner', password: 'bad' });
        check('failed logins were dispatched, so they count too', loginCalls === before2 + 10 && used(32) === 10);
        const s3 = await slot('no-pass', 33);
        const before3 = loginCalls;
        for (let i = 0; i < 12; i++) await call(33, LOGIN, { managed_stream_id: s3, user_name: 'owner' });
        for (let i = 0; i < 3; i++) await call(33, LOGIN, { managed_stream_id: s3, user_name: '  ', password: 'pw' });
        check('incomplete logins fail locally, never dispatched or counted', loginCalls === before3 && used(33) === 0);
    }

    // ── (1) Saves: changed, unchanged, incomplete ────────────────────────────
    {
        const d = await slot('dee-main', 4);
        const e = await slot('dee-second', 4);
        const before = pageLoads;
        let ok = true;
        for (let i = 1; i <= 10; i++) {
            const r = await call(4, SAVE, { managed_stream_id: d, token: `tok-${i}`, robot_input: 'r1' }, 'PUT');
            if (r.status !== 200) ok = false;
        }
        check('10 saves with changed credentials validate', ok && pageLoads === before + 10);
        const eleventh = await call(4, SAVE, { managed_stream_id: d, token: 'tok-11', robot_input: 'r1' }, 'PUT');
        check('the 11th changed save gets 429, nothing dispatched, nothing saved',
            eleventh.status === 429 && pageLoads === before + 10 && (await row(4, d)).token === 'tok-10');
        const otherSlot = await call(4, LOGIN, { managed_stream_id: e, user_name: 'owner', password: 'pw' });
        check('a login on the same person\'s other slot shares the spent bucket', otherSlot.status === 429);

        const f = await slot('eli-main', 5);
        const beforeF = pageLoads;
        let tokenlessOk = true;
        for (let i = 0; i < 15; i++) if ((await call(5, SAVE, { managed_stream_id: f, mirror_chat: false }, 'PUT')).status !== 200) tokenlessOk = false;
        check('tokenless saves neither dispatch nor count', tokenlessOk && pageLoads === beforeF && used(5) === 0);

        const g = await slot('fay-main', 6);
        await call(6, SAVE, { managed_stream_id: g, token: 'tok-u6', robot_input: 'r1', enabled: true }, 'PUT');
        const beforeG = pageLoads;
        let unchangedOk = true;
        for (let i = 0; i < 12; i++) if ((await call(6, SAVE, { managed_stream_id: g, token: 'tok-u6', robot_input: 'https://robotstreamer.com/robot/1', enabled: true }, 'PUT')).status !== 200) unchangedOk = false;
        check('unchanged resends (any spelling of the robot) neither dispatch nor count', unchangedOk && pageLoads === beforeG && used(6) === 1);
        fill(6, 10 - used(6));
        const changedFull = await call(6, SAVE, { managed_stream_id: g, token: 'tok-u6-new', robot_input: 'r1' }, 'PUT');
        check('changed credentials at full quota get 429', changedFull.status === 429 && pageLoads === beforeG);
        const disableFull = await call(6, SAVE, { managed_stream_id: g, token: 'tok-u6', robot_input: 'r1', enabled: false, mirror_chat: false }, 'PUT');
        const r6 = await row(6, g);
        check('Disable + Mirror chat off at full quota saves locally', disableFull.status === 200 && !r6.enabled && r6.mirror_chat === 0 && pageLoads === beforeG);

        const h = await slot('gil-main', 7);
        let incompleteAll400 = true;
        for (let i = 0; i < 12; i++) if ((await call(7, SAVE, { managed_stream_id: h, enabled: true }, 'PUT')).status !== 400) incompleteAll400 = false;
        for (let i = 0; i < 3; i++) if ((await call(7, SAVE, { managed_stream_id: h, robot_input: 'r1' }, 'PUT')).status !== 400) incompleteAll400 = false;
        check('incomplete saves fail locally (400), never dispatched or counted', incompleteAll400 && used(7) === 0);
    }

    // ── (1) Overlapping saves: the check and the action read one row ─────────
    {
        const o = await slot('overlap', 34);
        await call(34, SAVE, { managed_stream_id: o, token: 'tok-A', robot_input: 'r1' }, 'PUT');
        // Another save lands right after this request first reads the row.
        const realGet = db.getRobotStreamerIntegrationBySlot;
        let armed = true;
        db.getRobotStreamerIntegrationBySlot = async (userId, slotId) => {
            const r = await realGet(userId, slotId);
            if (armed && userId === 34) {
                armed = false;
                await db.upsertRobotStreamerIntegration(34, { token: 'tok-B' }, slotId);
            }
            return r;
        };
        const beforeLoads = pageLoads;
        const beforeUsed = used(34);
        const r = await call(34, SAVE, { managed_stream_id: o, token: 'tok-A', robot_input: 'r1', mirror_chat: false }, 'PUT');
        db.getRobotStreamerIntegrationBySlot = realGet;
        check('an overlapping save: every dispatch is metered (no unmetered check)',
            r.status === 200 && pageLoads - beforeLoads === used(34) - beforeUsed);

        const o2 = await slot('overlap-2', 35);
        fill(35, 9);
        const beforeO2 = pageLoads;
        const both = await Promise.all([
            call(35, SAVE, { managed_stream_id: o2, token: 'tok-X', robot_input: 'r1' }, 'PUT'),
            call(35, SAVE, { managed_stream_id: o2, token: 'tok-Y', robot_input: 'r1' }, 'PUT'),
        ]);
        check('two overlapping changed saves with one check left: one validates, one 429',
            both.map((x) => x.status).sort().join(',') === '200,429' && pageLoads === beforeO2 + 1);
    }

    // ── (1) Separate owners, shared robot; one bucket per person ─────────────
    {
        const p = await slot('owner-p', 36);
        const q = await slot('owner-q', 37);
        fill(36, 10);
        const pSave = await call(36, SAVE, { managed_stream_id: p, token: 'tok-shared', robot_input: 'r77' }, 'PUT');
        const beforeQ = pageLoads;
        const qSave = await call(37, SAVE, { managed_stream_id: q, token: 'tok-shared', robot_input: 'r77' }, 'PUT');
        check('the same robot on another owner\'s slot has its own bucket', pSave.status === 429 && qSave.status === 200 && pageLoads === beforeQ + 1);
        const qOnP = await call(37, SAVE, { managed_stream_id: p, token: 'tok-q', robot_input: 'r77' }, 'PUT');
        check('a slot is only its owner\'s (403, nothing counted)', qOnP.status === 403 && used(37) === 1);
        fill('37', 9);
        let refused = false;
        try { svc.consumeRsUpstreamCheck(37); } catch (err) { refused = err.code === 'RS_RATE_LIMITED'; }
        check('37 and \'37\' are one person\'s bucket', refused);
    }

    // ── (2) Re-login with one robot: unchanged vs rotated token ──────────────
    {
        const s = await slot('relogin', 38);
        loginRobots = [{ robot_id: '55', robot_name: 'Fiftyfive' }];
        loginToken = 'tok-T1';
        const first = await call(38, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        const r1 = await row(38, s);
        check('first login auto-selects and validates the one robot (2 checks)',
            first.status === 200 && r1.robot_id === '55' && !!r1.last_validated_at && used(38) === 2);

        // Unchanged token, room left: nothing to re-check.
        let beforeLoads = pageLoads;
        const same = await call(38, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        const r2 = await row(38, s);
        check('unchanged token: no second check, row kept', same.status === 200 && pageLoads === beforeLoads && used(38) === 3
            && String(r2.last_validated_at) === String(r1.last_validated_at) && r2.control_url === r1.control_url);

        // Unchanged token, one check left: the login takes it, nothing else needed.
        fill(38, 10 - used(38) - 1);
        const sameLast = await call(38, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        check('unchanged token with one check left: login works, robot still validated',
            sameLast.status === 200 && !!sameLast.json?.integration?.last_validated_at && used(38) === 10);
        // No check left: refused before any dispatch, the row untouched.
        const beforeLogin = loginCalls;
        const none = await call(38, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        check('no check left: login 429, never dispatched', none.status === 429 && loginCalls === beforeLogin);

        // Rotated token, room left: the auto-select validates the new token.
        freshMinute(38);
        loginToken = 'tok-T2';
        beforeLoads = pageLoads;
        const rotated = await call(38, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        const r3 = await row(38, s);
        check('rotated token: the robot is re-validated with it (new endpoints and timestamp)',
            rotated.status === 200 && pageLoads === beforeLoads + 1 && used(38) === 2 && r3.token === 'tok-T2'
            && r3.control_url !== r1.control_url && String(r3.last_validated_at) !== String(r1.last_validated_at) && !!r3.last_validated_at);

        // Rotated token, one check left: the login takes it; the robot is saved unvalidated.
        fill(38, 10 - used(38) - 1);
        loginToken = 'tok-T3';
        beforeLoads = pageLoads;
        const rotatedLast = await call(38, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        const r4 = await row(38, s);
        check('rotated token with one check left: login 200, no extra check, row marked unvalidated',
            rotatedLast.status === 200 && pageLoads === beforeLoads && r4.token === 'tok-T3' && !r4.last_validated_at
            && rotatedLast.json?.integration?.last_validated_at === null && rotatedLast.json?.available_robots?.length === 1);
        const localFull = await call(38, SAVE, { managed_stream_id: s, robot_input: '55', mirror_chat: false }, 'PUT');
        check('a local save at full quota still saves; the row stays unvalidated',
            localFull.status === 200 && !(await row(38, s)).last_validated_at && pageLoads === beforeLoads);
        freshMinute(38);
        const next = await call(38, SAVE, { managed_stream_id: s, robot_input: '55' }, 'PUT');
        check('the next save with room checks the unvalidated token',
            next.status === 200 && pageLoads === beforeLoads + 1 && !!(await row(38, s)).last_validated_at);

        // Multi-robot re-login with a rotated token: no auto-select, row unvalidated, next save checks it.
        loginRobots = [{ robot_id: '55' }, { robot_id: '56' }];
        loginToken = 'tok-T4';
        freshMinute(38);
        await call(38, LOGIN, { managed_stream_id: s, user_name: 'owner', password: 'pw' });
        beforeLoads = pageLoads;
        await call(38, SAVE, { managed_stream_id: s, robot_input: '55' }, 'PUT');
        check('multi-robot re-login: picking the same robot validates the new token', pageLoads === beforeLoads + 1 && (await row(38, s)).token === 'tok-T4');
        loginRobots = [];
        loginToken = 'tok-fake';
    }

    // ── (1) A live save: chat endpoint missing / present, room / full quota ──
    {
        const s = await slot('live', 39);
        const sid = Number((await raw.prepare(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (39, ?, 'live', 'rtmp', 1, ov_now()) RETURNING id`).run(s)).lastInsertRowid);
        await db.upsertRobotStreamerIntegration(39, { token: 'tok-L', robot_id: '9', enabled: 1, mirror_chat: 1, chat_url: '', last_validated_at: new Date().toISOString() }, s);
        const saveLive = async () => {
            starts.length = 0;
            const r = await call(39, SAVE, { managed_stream_id: s, robot_input: '9', enabled: true, mirror_chat: true }, 'PUT');
            await Promise.all(starts);
            svc.stopForStream(sid);
            return r;
        };

        let beforeLoads = pageLoads;
        const room = await saveLive();
        check('missing chat endpoint, room: the live start refreshes once, metered',
            room.status === 200 && pageLoads === beforeLoads + 1 && used(39) === 1 && !!(await row(39, s)).chat_url);

        beforeLoads = pageLoads;
        const present = await saveLive();
        check('chat endpoint present: no refresh, nothing counted', present.status === 200 && pageLoads === beforeLoads && used(39) === 1);
        fill(39, 9);
        const presentFull = await saveLive();
        check('chat endpoint present at full quota: the save works, nothing dispatched', presentFull.status === 200 && pageLoads === beforeLoads);

        await raw.prepare(`UPDATE robotstreamer_integrations SET chat_url = '' WHERE user_id = 39`).run();
        const missingFull = await saveLive();
        check('missing chat endpoint at full quota: the save works, the refresh is refused before dispatch',
            missingFull.status === 200 && pageLoads === beforeLoads && !(await row(39, s)).chat_url);
    }

    // ── (3) robots_refreshed: a fresh list vs a save that refreshed nothing ──
    {
        const s = await slot('lists', 40);
        const v = await call(40, VALIDATE, { managed_stream_id: s, token: 'tok-R', robot_input: '3' });
        check('validate answers a refreshed list', v.json?.integration?.robots_refreshed === true && v.json.integration.available_robots.length === 1);
        const changed = await call(40, SAVE, { managed_stream_id: s, token: 'tok-R', robot_input: '3' }, 'PUT');
        check('a validating save answers a refreshed list', changed.json?.integration?.robots_refreshed === true && changed.json.integration.available_robots.length === 1);
        const local = await call(40, SAVE, { managed_stream_id: s, robot_input: '3', mirror_chat: false }, 'PUT');
        check('a local save (Mirror chat off) answers "not refreshed", still an array, uncharged',
            local.json?.integration?.robots_refreshed === false && Array.isArray(local.json.integration.available_robots) && used(40) === 2);
        const get = await call(40, `${SAVE}?managed_stream_id=${s}`, null, 'GET');
        check('GET with a stored robot answers a refreshed list', get.json?.integration?.robots_refreshed === true);
        const realLoad = svc.robotPageLoad;
        svc.robotPageLoad = async () => { throw new Error('down'); };
        const getDown = await call(40, `${SAVE}?managed_stream_id=${s}`, null, 'GET');
        svc.robotPageLoad = realLoad;
        check('GET whose refresh failed answers "not refreshed", not an empty account',
            getDown.json?.integration?.robots_refreshed === false && Array.isArray(getDown.json.integration.available_robots));

        // robots_binding: which binding (slot, token, robot) a list belongs to.
        const b = (r) => r.json?.integration?.robots_binding;
        const same = [v, changed, local, get, getDown].map(b);
        check('the same binding answers one robots_binding, refreshed or not',
            typeof same[0] === 'string' && same[0].length >= 16 && same.every((x) => x === same[0]));
        check('robots_binding says nothing of the token', !same.some((x) => String(x).includes('tok-R')) && !JSON.stringify(local.json).includes('tok-R'));
        const rotated = await call(40, SAVE, { managed_stream_id: s, token: 'tok-S', robot_input: '3' }, 'PUT');
        const rotatedLocal = await call(40, SAVE, { managed_stream_id: s, robot_input: '3', mirror_chat: true }, 'PUT');
        check('a replaced token is another binding; its local saves keep the new one',
            rotated.status === 200 && b(rotated) && b(rotated) !== same[0] && b(rotatedLocal) === b(rotated) && rotatedLocal.json.integration.robots_refreshed === false);
        const otherRobot = await call(40, SAVE, { managed_stream_id: s, robot_input: '4' }, 'PUT');
        check('another robot is another binding', otherRobot.status === 200 && b(otherRobot) && b(otherRobot) !== b(rotated));
        const s2 = await slot('lists2', 40);
        const otherSlot = await call(40, VALIDATE, { managed_stream_id: s2, token: 'tok-R', robot_input: '3' });
        check('another slot is another binding', otherSlot.status === 200 && b(otherSlot) && b(otherSlot) !== same[0]);
        const s3 = await slot('lists3', 40);
        const none = await call(40, `${SAVE}?managed_stream_id=${s3}`, null, 'GET');
        check('no binding answers an empty robots_binding', none.status === 200 && none.json?.integration?.robots_binding === '');
    }

    server.close();
    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
