/**
 * RobotStreamer reads are cached and sign-ins bounded (plan-restream-accounts A2), on the roster
 * read main has (getAccountRobots: the account's robots from get_user_settings, their status from
 * robot_page_load, `robot_list_available` false when the list could not be read).
 *
 *  - A full GET within 5 minutes makes no outbound call; simultaneous cold reads share one; the key is
 *    person + token + account + robot; a list that could not be read is answered robot_list_available:
 *    false, never kept, and the next read asks again. At most 500 lists are kept.
 *  - What Validate, a validating Save or Login read is the newest word: a slower GET that started
 *    earlier answers it instead of its own older (or failed) read; a sign-in that could not read the
 *    list drops the cached one.
 *  - Sign-ins (login, validate, saves that really ask RobotStreamer) share 10 a minute per person:
 *    the 11th is 429 and calls nothing. Preference saves (the forms resend the unchanged robot),
 *    attempts refused before any outbound call, and other people do not count; a refused sign-in
 *    does not replace one still running for the slot.
 *  - A refusal payload from robot_page_load ({ error }) is a failed validation and caches nothing.
 *
 * Fails on main (every GET asks RobotStreamer, sign-ins are unbounded).
 *   node test/restream-rs-cache.test.js  (via ov test)
 */
'use strict';
const assert = require('assert');
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    req.user = u;
    return next();
};
const svc = require('../server/integrations/robotstreamer-service');

// RobotStreamer doubles. Every outbound call is counted; one-shot plans hold or change the next answer.
const calls = { page: 0, roster: 0, login: 0 };
const upstream = () => calls.page + calls.roster + calls.login;
let owned = ['42'];        // the account's robots (get_user_settings)
let listTag = 'Botty';     // their robot_name: tells an older list from a newer one
let rosterDown = false;    // get_user_settings fails
let loginToken = 'tok-login';
const pagePlan = [];       // (token, robotId) => answer, for the next robot_page_load
const rosterPlan = [];     // () => answer, for the next get_user_settings
const loginPlan = [];      // () => answer, for the next /v1/login
const page = (robotId) => ({
    status: 'ok',
    title_data: { owner_id: '9', owner_name: 'alex', robot_name: `Robot ${robotId}` },
    robots: [{ robots: owned.map((id) => ({ robot_id: Number(id), status: 'online', viewers: 1 })) }],
});
svc.robotPageLoad = async (token, robotId) => {
    calls.page += 1;
    const next = pagePlan.shift();
    return next ? next(token, robotId) : page(robotId);
};
const roster = () => {
    if (rosterDown) throw new Error('settings unavailable');
    return { status: 'ok', robots: owned.map((id) => ({ robot_id: Number(id), robot_name: listTag })) };
};
svc._rsApiPost = async (path) => {
    if (path === '/v1/login') {
        calls.login += 1;
        const next = loginPlan.shift();
        return next ? next() : { status: 'ok', token: loginToken, user_name: 'alex', user_id: 9 };
    }
    if (path === '/v1/get_user_settings') {
        calls.roster += 1;
        const next = rosterPlan.shift();
        return next ? next() : roster();
    }
    throw new Error('unexpected RobotStreamer route ' + path);
};
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
/** Hold the next roster read until released; `started` resolves when it begins. */
const holdRoster = (answer = roster) => {
    const started = deferred();
    const gate = deferred();
    rosterPlan.push(() => { started.resolve(); return gate.promise.then(answer); });
    return { started: started.promise, release: gate.resolve };
};

let failures = 0;
const check = (name, fn) => { try { fn(); console.error('ok - ' + name); } catch (e) { failures += 1; console.error('FAIL - ' + name + ': ' + e.message); } };

(async () => {
    await db.initDb();
    const raw = db.getDb();
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/robotstreamer', require('../server/integrations/routes'));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/robotstreamer`;

    let nextUser = 1;
    const person = async () => {
        const id = nextUser++;
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, 'u${id}', 'u${id}', 'u${id}@x', 'x', 'streamer')`).run();
        await db.ensureChannel(id);
        const ch = await db.getChannelByUserId(id);
        const slot = async (slug, row) => {
            const sid = Number((await db.createManagedStream({ user_id: id, channel_id: ch.id, slug, title: 't', stream_key: `k${id}-${slug}` })).lastInsertRowid);
            if (row) await db.upsertRobotStreamerIntegration(id, { owner_id: '9', owner_name: 'alex', ...row }, sid);
            return sid;
        };
        const as = async (method, path, body) => {
            const r = await fetch(base + path, { method, headers: { 'x-test-user': String(id), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
            return { status: r.status, body: await r.json().catch(() => ({})) };
        };
        const get = (sid) => as('GET', `/integration?managed_stream_id=${sid}`);
        const login = (sid, extra = {}) => as('POST', '/integration/login', { managed_stream_id: sid, user_name: 'alex', password: 'p', ...extra });
        // Logins store their token on the slot they name: fill the bucket on a slot of its own.
        const fillBucket = async (n = 10) => { const sid = await slot(`fill${n}-${Date.now()}`); for (let i = 0; i < n; i += 1) await login(sid); };
        return { id, slot, as, get, login, fillBucket };
    };
    const ids = (r) => (r.body.integration?.available_robots || []).map((x) => x.robot_id).join(',');
    const names = (r) => [...new Set((r.body.integration?.available_robots || []).map((x) => x.robot_name))].join(',');

    // ── The cache ──
    {
        const p = await person();
        owned = ['42'];
        const s1 = await p.slot('a', { token: 'tok-a', robot_id: '42' });
        const before = upstream();
        const g1 = await p.get(s1);
        const afterFirst = upstream();
        const g2 = await p.get(s1);
        check('a second full GET inside 5 minutes makes no outbound call and answers the same list', () => {
            assert.equal(g1.status, 200);
            assert.equal(g1.body.integration.robot_list_available, true);
            assert.equal(ids(g1), '42');
            assert.ok(afterFirst > before, 'the first GET read the list');
            assert.equal(upstream(), afterFirst);
            assert.deepEqual(g2.body.integration.available_robots, g1.body.integration.available_robots);
            assert.equal(g2.body.integration.robot_list_available, true);
        });
        const settingsOnly = await p.as('GET', `/integration?managed_stream_id=${s1}&settings_only=1`);
        check('settings_only stays a settings read (no list, no call)', () => {
            assert.equal(settingsOnly.body.integration.robot_list_available, null);
            assert.equal(upstream(), afterFirst);
        });

        const s2 = await p.slot('b', { token: 'tok-a', robot_id: '43' });
        const s3 = await p.slot('c', { token: 'tok-b', robot_id: '42' });
        const r0 = calls.roster;
        await p.get(s2);
        await p.get(s3);
        check('another robot or another token has a list of its own', () => assert.equal(calls.roster, r0 + 2));

        const s4 = await p.slot('d', { token: 'tok-c', robot_id: '42' });
        const held = holdRoster();
        const r1 = calls.roster;
        const reads = [0, 1, 2].map(() => p.get(s4));
        await held.started;
        held.release();
        const answers = await Promise.all(reads);
        check('three simultaneous cold reads share one roster read', () => {
            assert.equal(calls.roster, r1 + 1);
            for (const a of answers) assert.equal(ids(a), '42');
        });

        const s5 = await p.slot('e', { token: 'tok-d', robot_id: '42' });
        rosterDown = true;
        const failed = await p.get(s5);
        rosterDown = false;
        const r2 = calls.roster;
        const recovered = await p.get(s5);
        const r3 = calls.roster;
        const warm = await p.get(s5);
        check('a list that could not be read is unavailable (not an empty list), is not kept, and the next read asks again', () => {
            assert.equal(failed.status, 200);
            assert.equal(failed.body.integration.robot_list_available, false);
            assert.deepEqual(failed.body.integration.available_robots, []);
            assert.equal(r3, r2 + 1);
            assert.equal(recovered.body.integration.robot_list_available, true);
            assert.equal(ids(recovered), '42');
            assert.equal(calls.roster, r3, 'the good answer is cached');
            assert.equal(ids(warm), '42');
        });

        const s6 = await p.slot('f', { token: 'tok-e', robot_id: '42' });
        owned = [];
        const empty = await p.get(s6);
        const r4 = calls.roster;
        const emptyAgain = await p.get(s6);
        owned = ['42'];
        check('a confirmed empty list is a good answer and is cached', () => {
            assert.equal(empty.body.integration.robot_list_available, true);
            assert.deepEqual(empty.body.integration.available_robots, []);
            assert.equal(emptyAgain.body.integration.robot_list_available, true);
            assert.equal(calls.roster, r4);
        });
    }

    // ── The bucket: 10 sign-ins a minute per person ──
    {
        const p = await person();
        owned = ['42', '43'];
        const s1 = await p.slot('a', { token: 'tok-f', robot_id: '42', enabled: 1, last_validated_at: new Date().toISOString() });
        await p.get(s1);
        let last = null;
        for (let i = 0; i < 10; i += 1) last = await p.login(s1);
        const loginsBefore = calls.login;
        const before = upstream();
        const eleventh = await p.login(s1);
        const validate = await p.as('POST', '/integration/validate', { managed_stream_id: s1, robot_input: '42' });
        const otherRobot = await p.as('PUT', '/integration', { managed_stream_id: s1, robot_input: '43' });
        const newToken = await p.as('PUT', '/integration', { managed_stream_id: s1, token: 'tok-new', robot_input: '42' });
        check('the first 10 sign-ins pass; the 11th, a Validate and saves that would ask RobotStreamer are 429 and call nothing', () => {
            assert.equal(last.status, 200, JSON.stringify(last.body));
            assert.equal(eleventh.status, 429);
            assert.match(eleventh.body.error, /Too many RobotStreamer sign-in attempts/);
            assert.equal(validate.status, 429);
            assert.equal(otherRobot.status, 429);
            assert.equal(newToken.status, 429);
            assert.equal(calls.login, loginsBefore);
            assert.equal(upstream(), before);
        });
        const formSave = await p.as('PUT', '/integration', { managed_stream_id: s1, token: '', robot_input: '42', enabled: true, mirror_chat: false });
        const off = await p.as('PUT', '/integration', { managed_stream_id: s1, enabled: 'false' });
        const noPassword = await p.login(s1, { password: '' });
        const noRobot = await p.as('POST', '/integration/validate', { managed_stream_id: await p.slot('empty'), token: 'x' });
        check('preference saves (the unchanged robot resent) and attempts that never reach RobotStreamer are not sign-ins', () => {
            assert.equal(formSave.status, 200, JSON.stringify(formSave.body));
            assert.equal(formSave.body.integration.mirror_chat, false);
            assert.equal(formSave.body.integration.robot_list_available, null, 'a preference save does not wait for the list');
            assert.equal(off.status, 200, JSON.stringify(off.body));
            assert.equal(off.body.integration.enabled, false);
            assert.equal(noPassword.status, 400);
            assert.equal(noRobot.status, 400);
            assert.equal(upstream(), before);
        });

        const q = await person();
        const foreign = await q.as('POST', '/integration/login', { managed_stream_id: s1, user_name: 'alex', password: 'p' });
        const qs = await q.slot('a', { token: 'tok-g', robot_id: '42' });
        for (let i = 0; i < 9; i += 1) await q.login(qs);
        const tenth = await q.login(qs);
        check('another person has a bucket of their own, and a refused foreign slot does not count', () => {
            assert.equal(foreign.status, 403);
            assert.equal(tenth.status, 200, JSON.stringify(tenth.body));
        });

        const r = await person();
        const rs = await r.slot('a', { token: 'tok-h', robot_id: '42' });
        await r.fillBucket(9);
        const started = deferred();
        const gate = deferred();
        loginPlan.push(() => { started.resolve(); return gate.promise.then(() => ({ status: 'ok', token: 'tok-held', user_name: 'alex', user_id: 9 })); });
        const heldLogin = r.login(rs);
        await started.promise;
        const refused = await r.login(rs);
        gate.resolve();
        const heldAnswer = await heldLogin;
        check('a sign-in refused 429 does not replace the one still running for the slot', () => {
            assert.equal(refused.status, 429);
            assert.equal(heldAnswer.status, 200, JSON.stringify(heldAnswer.body));
        });
    }

    // ── Validate, Save and Login are the newest word ──
    {
        const p = await person();
        owned = ['60'];
        const s1 = await p.slot('a', { token: 'tok-i', robot_id: '60' });
        listTag = 'old';
        const first = await p.get(s1);
        listTag = 'fresh';
        const v = await p.as('POST', '/integration/validate', { managed_stream_id: s1 });
        const before = upstream();
        const after = await p.get(s1);
        check('Validate replaces the cached list (the next GET answers it with no call)', () => {
            assert.equal(names(first), 'old');
            assert.equal(v.status, 200, JSON.stringify(v.body));
            assert.equal(names(after), 'fresh');
            assert.equal(upstream(), before);
        });

        const s2 = await p.slot('b', { token: 'tok-j', robot_id: '60' });
        const slowRead = holdRoster(() => ({ status: 'ok', robots: [{ robot_id: 60, robot_name: 'old' }] }));
        const slow = p.get(s2);
        await slowRead.started;
        listTag = 'fresh';
        const v2 = await p.as('POST', '/integration/validate', { managed_stream_id: s2 });
        const during = await p.get(s2);
        slowRead.release();
        const slowAnswer = await slow;
        const before2 = upstream();
        const later = await p.get(s2);
        check('a slow GET finishing after Validate answers the newer list and never puts its older one back', () => {
            assert.equal(v2.status, 200, JSON.stringify(v2.body));
            assert.equal(names(during), 'fresh');
            assert.equal(names(slowAnswer), 'fresh');
            assert.equal(names(later), 'fresh');
            assert.equal(upstream(), before2);
        });

        const s3 = await p.slot('c', { token: 'tok-k', robot_id: '60' });
        const failingRead = holdRoster(() => { throw new Error('settings unavailable'); });
        const slowFail = p.get(s3);
        await failingRead.started;
        const v3 = await p.as('POST', '/integration/validate', { managed_stream_id: s3 });
        failingRead.release();
        const failAnswer = await slowFail;
        check('a slow GET whose read fails after Validate answers the confirmed list, not "unavailable"', () => {
            assert.equal(v3.status, 200, JSON.stringify(v3.body));
            assert.equal(failAnswer.body.integration.robot_list_available, true);
            assert.equal(names(failAnswer), 'fresh');
        });

        const s4 = await p.slot('d', { token: 'tok-l', robot_id: '60' });
        listTag = 'old';
        await p.get(s4);
        listTag = 'fresh';
        owned = ['61', '60'];
        const save = await p.as('PUT', '/integration', { managed_stream_id: s4, robot_input: '61' });
        const before4 = upstream();
        const afterSave = await p.get(s4);
        check('a Save that asks RobotStreamer (another robot) caches the list it read', () => {
            assert.equal(save.status, 200, JSON.stringify(save.body));
            assert.equal(save.body.integration.robot_id, '61');
            assert.equal(save.body.integration.robot_list_available, true);
            assert.equal(names(afterSave), 'fresh');
            assert.equal(ids(afterSave), '61,60');
            assert.equal(upstream(), before4);
        });

        const q = await person();
        owned = ['70'];
        loginToken = 'tok-m';
        const qs = await q.slot('a', { token: 'tok-m', robot_id: '70' });
        listTag = 'old';
        await q.get(qs);
        listTag = 'fresh';
        const signIn = await q.login(qs);
        const before5 = upstream();
        const afterLogin = await q.get(qs);
        check('a sign-in replaces the cached list with the one it read', () => {
            assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
            assert.equal(signIn.body.robot_list_available, true);
            assert.equal(names(afterLogin), 'fresh');
            assert.equal(upstream(), before5);
        });
        rosterDown = true;
        const blindLogin = await q.login(qs);
        const before6 = calls.roster;
        const afterBlind = await q.get(qs);
        rosterDown = false;
        check('a sign-in that could not read the list drops the cached one: the next GET asks and says unavailable', () => {
            assert.equal(blindLogin.status, 200, JSON.stringify(blindLogin.body));
            assert.equal(blindLogin.body.robot_list_available, false);
            assert.equal(calls.roster, before6 + 1);
            assert.equal(afterBlind.body.integration.robot_list_available, false);
        });
        loginToken = 'tok-login';
        listTag = 'Botty';
    }

    // ── A refusal is a failure, never a cached success ──
    {
        const p = await person();
        owned = ['80'];
        const s1 = await p.slot('a', { token: 'tok-n', robot_id: '80' });
        pagePlan.push(() => ({ error: 'invalid token' }));
        const r0 = calls.roster;
        const refused = await p.as('POST', '/integration/validate', { managed_stream_id: s1 });
        const asked = calls.roster;
        const next = await p.get(s1);
        check('Validate: a { error } page is 400, reads no list and caches nothing (the next GET asks)', () => {
            assert.equal(refused.status, 400, JSON.stringify(refused.body));
            assert.match(refused.body.error, /refused this token and robot/);
            assert.equal(asked, r0);
            assert.equal(calls.roster, asked + 1);
            assert.equal(ids(next), '80');
        });
        pagePlan.push(() => ({ error: 'invalid token' }));
        const refusedSave = await p.as('PUT', '/integration', { managed_stream_id: s1, token: 'tok-o', robot_input: '80' });
        const row = await db.getRobotStreamerIntegrationBySlot(p.id, s1);
        check('a credential Save refused that way is 400 and saves nothing', () => {
            assert.equal(refusedSave.status, 400, JSON.stringify(refusedSave.body));
            assert.equal(row.token, 'tok-n');
        });
    }

    // ── Many distinct robots: bounded, the least recently written entry goes first ──
    {
        const p = await person();
        owned = ['1000'];
        const s1 = await p.slot('a', { token: 'tok-p', robot_id: '1000' });
        const readRobot = async (robotId) => {
            await db.upsertRobotStreamerIntegration(p.id, { robot_id: String(robotId) }, s1);
            return p.get(s1);
        };
        for (let i = 0; i < 500; i += 1) await readRobot(1000 + i);
        await db.upsertRobotStreamerIntegration(p.id, { robot_id: '1000' }, s1);
        const v = await p.as('POST', '/integration/validate', { managed_stream_id: s1 });
        await readRobot(1500);
        const before = calls.roster;
        await readRobot(1000);
        const keptFresh = calls.roster - before;
        await readRobot(1001);
        const evictedOld = calls.roster - before - keptFresh;
        check('501 distinct robots: bounded, the just-validated entry kept, the oldest evicted', () => {
            assert.equal(v.status, 200, JSON.stringify(v.body));
            assert.equal(keptFresh, 0, 'robot 1000 was refreshed by Validate and must still be cached');
            assert.equal(evictedOld, 1, 'robot 1001 is the oldest entry and was evicted');
        });
    }

    server.close();
    if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
    console.error('restream-rs-cache: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
