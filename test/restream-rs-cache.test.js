/**
 * RobotStreamer reads are cached and sign-ins bounded (plan-restream-accounts A2): a second
 * GET within 5 minutes makes no outbound robotstreamer.com call, and the 11th login/validate
 * in a minute is refused 429. Fails on main (every GET fetched, sign-ins unbounded).
 * Review round 2: metadata saves (the forms resend the unchanged robot) never count and keep the
 * list; Validate/Save/Login lists win over a slower GET; a provider refusal is never cached.
 * Review round 3: a list that could not be read is "unavailable", never a confirmed empty list, and
 * never replaces a confirmed one in either order (server answers, the Go Live sheet, the broadcast panel).
 * Review round 4: a token Login stored for another account is checked with the slot's unchanged robot
 * on the next enabling save (the forms resend that robot); a refusal enables nothing.
 *   node test/restream-rs-cache.test.js  (via ov test)
 */
'use strict';
const assert = require('assert');
const http = require('http');
process.env.NODE_ENV = 'test';
console.log = (() => { const q = console.log; return () => {}; })();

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
let pageLoads = 0;
let logins = 0;
let failNextLoad = false;
let listTag = 'Botty'; // robot_name in the next default answer: tells an old list from a fresh one
const loadPlan = []; // one-shot overrides for the next upstream loads: (token, robotId) => answer
const page = (robotId, name = listTag) => ({ robots: [{ robots: [{ robot_id: String(robotId), robot_name: name }] }] });
svc.robotPageLoad = async (token, robotId) => {
    pageLoads += 1;
    if (failNextLoad) { failNextLoad = false; return { error: 'temporarily refused' }; }
    const next = loadPlan.shift();
    if (next) return next(token, robotId);
    return page(robotId || '42');
};
let loginRobots = [{ robot_id: '42' }, { robot_id: '43' }];
svc.loginWithCredentials = async (userName, password) => {
    if (!userName || !password) throw new Error('RobotStreamer username and password are required');
    logins += 1;
    return { token: 'tok', user_id: '9', user_name: 'alex', robots: loginRobots };
};
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

let failures = 0;
const check = (name, fn) => { try { fn(); console.error('ok - ' + name); } catch (e) { failures += 1; console.error('FAIL - ' + name + ': ' + e.message); } };

(async () => {
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'alex', 'alex', 'a@x', 'x', 'streamer')`).run();
    await db.ensureChannel(1);
    const chan = await db.getChannelByUserId(1);
    const slotId = Number((await db.createManagedStream({ user_id: 1, channel_id: chan.id, slug: 'main', title: 't', stream_key: 'k1' })).lastInsertRowid);
    await db.upsertRobotStreamerIntegration(1, { token: 'tok-secret', robot_id: '42' }, slotId);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/robotstreamer', require('../server/integrations/routes'));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/robotstreamer`;
    const call = async (method, path, body) => {
        const r = await fetch(base + path, { method, headers: { 'x-test-user': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
    };

    const g1 = await call('GET', `/integration?managed_stream_id=${slotId}`);
    check('first GET lists the robot', () => { assert.equal(g1.status, 200); assert.equal(g1.body.integration.available_robots.length, 1); });
    const g2 = await call('GET', `/integration?managed_stream_id=${slotId}`);
    check('second GET inside 5 min makes no outbound call', () => { assert.equal(g2.status, 200); assert.equal(pageLoads, 1, `expected 1 page load, got ${pageLoads}`); });

    let lastLogin = null;
    for (let i = 0; i < 10; i += 1) lastLogin = await call('POST', '/integration/login', { managed_stream_id: slotId, user_name: 'a', password: 'p' });
    check('first 10 sign-ins pass the bucket', () => assert.equal(lastLogin.status, 200));
    const eleventh = await call('POST', '/integration/login', { managed_stream_id: slotId, user_name: 'a', password: 'p' });
    check('11th sign-in in a minute is 429', () => assert.equal(eleventh.status, 429));
    const validate = await call('POST', '/integration/validate', { managed_stream_id: slotId, token: 'tok-secret', robot_input: '42' });
    check('validate shares the same bucket (also 429)', () => assert.equal(validate.status, 429));
    check('refused attempts made no outbound login', () => assert.equal(logins, 10));

    // Fix round: per-robot keys, coalescing, success-only caching, refresh, bucket order (user 2).
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (2, 'sam', 'sam', 's@x', 'x', 'streamer')`).run();
    await db.ensureChannel(2);
    const chan2 = await db.getChannelByUserId(2);
    const mkSlot = async (slug, robot) => {
        const id = Number((await db.createManagedStream({ user_id: 2, channel_id: chan2.id, slug, title: 't', stream_key: 'k-' + slug })).lastInsertRowid);
        await db.upsertRobotStreamerIntegration(2, { token: 'tok-secret', robot_id: robot }, id);
        return id;
    };
    const call2 = async (method, path, body) => {
        const r = await fetch(base + path, { method, headers: { 'x-test-user': '2', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const slotB = await mkSlot('b', '43');
    const beforeB = pageLoads;
    const gb = await call2('GET', `/integration?managed_stream_id=${slotB}`);
    check('same token, another robot gets its own list', () => {
        assert.equal(gb.body.integration.available_robots[0].robot_id, '43');
        assert.equal(pageLoads, beforeB + 1);
    });
    const slotC = await mkSlot('c', '44');
    const beforeC = pageLoads;
    await Promise.all([0, 1, 2].map(() => call2('GET', `/integration?managed_stream_id=${slotC}`)));
    check('three simultaneous cold reads dispatch one call', () => assert.equal(pageLoads, beforeC + 1, `loads ${pageLoads - beforeC}`));
    const slotD = await mkSlot('d', '45');
    failNextLoad = true;
    await call2('GET', `/integration?managed_stream_id=${slotD}`);
    const beforeD = pageLoads;
    const gd = await call2('GET', `/integration?managed_stream_id=${slotD}`);
    check('a refused read is not cached; the next read retries and succeeds', () => {
        assert.equal(pageLoads, beforeD + 1);
        assert.equal(gd.body.integration.available_robots[0].robot_id, '45');
    });
    const beforeV = pageLoads;
    const v = await call2('POST', '/integration/validate', { managed_stream_id: slotB, token: 'tok-secret', robot_input: '43' });
    const gv = await call2('GET', `/integration?managed_stream_id=${slotB}`);
    check('validation refreshes the cache (next GET adds no load)', () => {
        assert.equal(v.status, 200);
        assert.equal(pageLoads, beforeV + 1, `loads ${pageLoads - beforeV}`);
        assert.equal(gv.body.integration.available_robots[0].robot_id, '43');
    });
    for (let i = 0; i < 10; i += 1) await call2('POST', '/integration/login', { managed_stream_id: slotId, user_name: 'a', password: 'p' });
    const goodLogin = await call2('POST', '/integration/login', { managed_stream_id: slotB, user_name: 'a', password: 'p' });
    check('unauthorized-slot attempts do not consume the bucket', () => assert.equal(goodLogin.status, 200));
    for (let i = 0; i < 8; i += 1) await call2('POST', '/integration/login', { managed_stream_id: slotB, user_name: 'a', password: 'p' });
    const metaSave = await call2('PUT', '/integration', { managed_stream_id: slotB, mirror_chat: false });
    check('metadata-only save runs with a full bucket (not counted)', () => assert.equal(metaSave.status, 200));
    const beforeCred = pageLoads;
    const credSave = await call2('PUT', '/integration', { managed_stream_id: slotB, token: 'tok-secret', robot_input: '47' });
    check('a save that changes the robot, with a full bucket, is 429 and calls nothing', () => {
        assert.equal(credSave.status, 429);
        assert.equal(pageLoads, beforeCred);
    });

    // ── Review round 2 (one person per block, so every block starts with an empty bucket) ──
    let nextUser = 3;
    const person = async () => {
        const id = nextUser++;
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, 'u${id}', 'u${id}', 'u${id}@x', 'x', 'streamer')`).run();
        await db.ensureChannel(id);
        const ch = await db.getChannelByUserId(id);
        const slot = async (slug, row) => {
            const sid = Number((await db.createManagedStream({ user_id: id, channel_id: ch.id, slug, title: 't', stream_key: `k${id}-${slug}` })).lastInsertRowid);
            if (row) await db.upsertRobotStreamerIntegration(id, row, sid);
            return sid;
        };
        const as = async (method, path, body) => {
            const r = await fetch(base + path, { method, headers: { 'x-test-user': String(id), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
            return { status: r.status, body: await r.json().catch(() => ({})) };
        };
        // Logins store their token on the slot they name: fill the bucket on a throwaway slot.
        const fillBucket = async () => { const sid = await slot(`fill${Date.now()}`); for (let i = 0; i < 10; i += 1) await as('POST', '/integration/login', { managed_stream_id: sid, user_name: 'a', password: 'p' }); };
        return { id, slot, as, fillBucket };
    };
    const names = (r) => (r.body.integration?.available_robots || []).map((x) => x.robot_name).join(',');

    // (1) Both forms resend the unchanged robot ID; disabled "false"/"0" payloads; only real checks count.
    {
        const p = await person();
        const s1 = await p.slot('a', { token: 'tok3', robot_id: '50', enabled: 1, last_validated_at: new Date().toISOString() });
        await p.as('GET', `/integration?managed_stream_id=${s1}`);
        await p.fillBucket();
        const before = pageLoads;
        const formSave = await p.as('PUT', '/integration', { managed_stream_id: s1, token: '', robot_input: '50', enabled: true, mirror_chat: false });
        check('(1) a form save resending the unchanged robot is not a sign-in: 200 with a full bucket, no upstream call', () => {
            assert.equal(formSave.status, 200, JSON.stringify(formSave.body));
            assert.equal(formSave.body.integration.mirror_chat, false);
            assert.equal(pageLoads, before);
        });
        const sameToken = await p.as('PUT', '/integration', { managed_stream_id: s1, token: 'tok3', robot_input: 'https://robotstreamer.com/robot/50', enabled: false });
        check('(1) retyping the same token and robot URL is still a metadata save', () => {
            assert.equal(sameToken.status, 200, JSON.stringify(sameToken.body));
            assert.equal(sameToken.body.integration.enabled, false);
        });
        const s2 = await p.slot('b');
        const off1 = await p.as('PUT', '/integration', { managed_stream_id: s2, enabled: 'false' });
        const off2 = await p.as('PUT', '/integration', { managed_stream_id: s2, enabled: '0', mirror_chat: '0' });
        check('(1) disabled "false" / "0" payloads are saved, not refused 429', () => {
            assert.equal(off1.status, 200, JSON.stringify(off1.body));
            assert.equal(off2.status, 200, JSON.stringify(off2.body));
            assert.equal(off2.body.integration.enabled, false);
            assert.equal(off2.body.integration.mirror_chat, false);
        });
        const noPassword = await p.as('POST', '/integration/login', { managed_stream_id: s1, user_name: 'a', password: '' });
        const noRobot = await p.as('POST', '/integration/validate', { managed_stream_id: s2, token: 'x' });
        check('(1) attempts that never reach RobotStreamer are 400, not 429', () => {
            assert.equal(noPassword.status, 400);
            assert.equal(noRobot.status, 400);
        });
        const realCheck = await p.as('PUT', '/integration', { managed_stream_id: s1, robot_input: '51' });
        check('(1) a real re-check (other robot) still meets the full bucket', () => assert.equal(realCheck.status, 429));
    }

    // (2) A metadata save keeps the robot list (warm and cold).
    {
        const p = await person();
        const s1 = await p.slot('a', { token: 'tok4', robot_id: '52' });
        const g = await p.as('GET', `/integration?managed_stream_id=${s1}`);
        const before = pageLoads;
        const meta = await p.as('PUT', '/integration', { managed_stream_id: s1, mirror_chat: false });
        const after = await p.as('GET', `/integration?managed_stream_id=${s1}`);
        check('(2) warm: a metadata save answers the cached list and leaves it cached', () => {
            assert.equal(g.body.integration.available_robots.length, 1);
            assert.equal(meta.status, 200);
            assert.deepEqual(meta.body.integration.available_robots, g.body.integration.available_robots);
            assert.deepEqual(after.body.integration.available_robots, g.body.integration.available_robots);
            assert.equal(pageLoads, before);
        });
        const s2 = await p.slot('b', { token: 'tok4', robot_id: '53' });
        const coldBefore = pageLoads;
        const coldMeta = await p.as('PUT', '/integration', { managed_stream_id: s2, enabled: true });
        const coldAfter = await p.as('GET', `/integration?managed_stream_id=${s2}`);
        check('(2) cold: a metadata save reads the list once (like a reload) and the next reload is warm', () => {
            assert.equal(coldMeta.status, 200);
            assert.equal(coldMeta.body.integration.available_robots[0].robot_id, '53');
            assert.equal(coldAfter.body.integration.available_robots[0].robot_id, '53');
            assert.equal(pageLoads, coldBefore + 1);
        });
    }

    // (3) Completion order between a slow GET and Validate; single-robot Login refreshes the list.
    {
        const p = await person();
        const s1 = await p.slot('a', { token: 'tok5', robot_id: '60' });
        const gate = deferred();
        const started = deferred();
        loadPlan.push((t, r) => { started.resolve(); return gate.promise.then(() => page(r, 'old')); });
        const slow = p.as('GET', `/integration?managed_stream_id=${s1}`);
        await started.promise;
        listTag = 'fresh';
        const v = await p.as('POST', '/integration/validate', { managed_stream_id: s1 });
        const during = await p.as('GET', `/integration?managed_stream_id=${s1}`);
        gate.resolve();
        const slowAnswer = await slow;
        const before = pageLoads;
        const later = await p.as('GET', `/integration?managed_stream_id=${s1}`);
        listTag = 'Botty';
        check('(3) Validate finishing before a slow GET: the GET does not overwrite the fresher list', () => {
            assert.equal(v.status, 200);
            assert.equal(names(during), 'fresh', 'a GET during the slow one sees the validated list');
            assert.equal(names(slowAnswer), 'fresh', 'the slow GET answers the newer list');
            assert.equal(names(later), 'fresh');
            assert.equal(pageLoads, before);
        });

        const s2 = await p.slot('b', { token: 'tok5', robot_id: '61' });
        listTag = 'old';
        const first = await p.as('GET', `/integration?managed_stream_id=${s2}`);
        listTag = 'fresh';
        const v2 = await p.as('POST', '/integration/validate', { managed_stream_id: s2 });
        const before2 = pageLoads;
        const after2 = await p.as('GET', `/integration?managed_stream_id=${s2}`);
        listTag = 'Botty';
        check('(3) GET finishing before Validate: the validated list wins', () => {
            assert.equal(names(first), 'old');
            assert.equal(v2.status, 200);
            assert.equal(names(after2), 'fresh');
            assert.equal(pageLoads, before2);
        });

        const s3 = await p.slot('c', { token: 'tok5', robot_id: '62' });
        const gate3 = deferred();
        const started3 = deferred();
        loadPlan.push((t, r) => { started3.resolve(); return gate3.promise.then(() => page(r)); });
        const reads = [0, 1, 2].map(() => p.as('GET', `/integration?managed_stream_id=${s3}`));
        await started3.promise;
        const before3 = pageLoads;
        gate3.resolve();
        const answers = await Promise.all(reads);
        check('(3) coalescing: simultaneous cold reads share the one call in flight', () => {
            assert.equal(pageLoads, before3);
            for (const a of answers) assert.equal(a.body.integration.available_robots[0].robot_id, '62');
        });

        const q = await person();
        const s4 = await q.slot('a', { token: 'tok', robot_id: '42' });
        listTag = 'old';
        const primed = await q.as('GET', `/integration?managed_stream_id=${s4}`);
        listTag = 'fresh';
        loginRobots = [{ robot_id: '42' }];
        const login = await q.as('POST', '/integration/login', { managed_stream_id: s4, user_name: 'a', password: 'p' });
        loginRobots = [{ robot_id: '42' }, { robot_id: '43' }];
        const before4 = pageLoads;
        const after4 = await q.as('GET', `/integration?managed_stream_id=${s4}`);
        listTag = 'Botty';
        check('(3) a single-robot Login replaces the cached list', () => {
            assert.equal(names(primed), 'old');
            assert.equal(login.status, 200);
            assert.equal(names({ body: login.body }), 'fresh');
            assert.equal(names(after4), 'fresh');
            assert.equal(pageLoads, before4);
        });
    }

    // (4) A provider refusal is a failure, never a cached empty success; a genuine empty list is.
    {
        const p = await person();
        const s1 = await p.slot('a', { token: 'tok7', robot_id: '70' });
        loadPlan.push(() => ({ error: 'invalid token' }));
        const refused = await p.as('POST', '/integration/validate', { managed_stream_id: s1 });
        const before = pageLoads;
        const recovered = await p.as('GET', `/integration?managed_stream_id=${s1}`);
        check('(4) Validate: a refusal is 400 and is not cached; the next read asks again', () => {
            assert.equal(refused.status, 400, JSON.stringify(refused.body));
            assert.equal(pageLoads, before + 1);
            assert.equal(recovered.body.integration.available_robots[0].robot_id, '70');
        });

        loadPlan.push(() => ({ error: 'invalid token' }));
        const refusedSave = await p.as('PUT', '/integration', { managed_stream_id: s1, token: 'tok7b', robot_input: '71' });
        const row = await db.getRobotStreamerIntegrationBySlot(p.id, s1);
        const goodSave = await p.as('PUT', '/integration', { managed_stream_id: s1, token: 'tok7b', robot_input: '71' });
        const before2 = pageLoads;
        const afterSave = await p.as('GET', `/integration?managed_stream_id=${s1}`);
        check('(4) credential Save: a refusal is 400 and saves nothing; the retry succeeds and caches', () => {
            assert.equal(refusedSave.status, 400, JSON.stringify(refusedSave.body));
            assert.equal(row.robot_id, '70');
            assert.equal(goodSave.status, 200, JSON.stringify(goodSave.body));
            assert.equal(goodSave.body.integration.available_robots[0].robot_id, '71');
            assert.equal(afterSave.body.integration.available_robots[0].robot_id, '71');
            assert.equal(pageLoads, before2);
        });

        const s2 = await p.slot('b', { token: 'tok7', robot_id: '72' });
        loadPlan.push(() => ({ robots: [] }));
        const empty = await p.as('POST', '/integration/validate', { managed_stream_id: s2 });
        const before3 = pageLoads;
        const emptyAfter = await p.as('GET', `/integration?managed_stream_id=${s2}`);
        check('(4) a genuine empty list is a success and is cached', () => {
            assert.equal(empty.status, 200);
            assert.deepEqual(empty.body.integration.available_robots, []);
            assert.deepEqual(emptyAfter.body.integration.available_robots, []);
            assert.equal(pageLoads, before3);
        });
    }

    // Many distinct robots: the cache stays bounded and evicts the least recently written entry.
    {
        const p = await person();
        const s1 = await p.slot('a', { token: 'tok8', robot_id: '1000' });
        const readRobot = async (robotId) => {
            await db.upsertRobotStreamerIntegration(p.id, { robot_id: String(robotId) }, s1);
            return p.as('GET', `/integration?managed_stream_id=${s1}`);
        };
        for (let i = 0; i < 500; i += 1) await readRobot(1000 + i);
        await db.upsertRobotStreamerIntegration(p.id, { robot_id: '1000' }, s1);
        const v = await p.as('POST', '/integration/validate', { managed_stream_id: s1 });
        await readRobot(1500);
        const before = pageLoads;
        await readRobot(1000);
        const keptFresh = pageLoads - before;
        await readRobot(1001);
        const evictedOld = pageLoads - before - keptFresh;
        check('(cache) 501 distinct robots: bounded, the just-validated entry kept, the oldest evicted', () => {
            assert.equal(v.status, 200);
            assert.equal(keptFresh, 0, 'robot 1000 was refreshed by Validate and must still be cached');
            assert.equal(evictedOld, 1, 'robot 1001 is the oldest entry and was evicted');
        });
    }

    // ── older-unavailable-after-confirmed-list-both-orders (review round 3) ──
    // A list RobotStreamer could not read is unknown, not empty: it never replaces a confirmed list,
    // whichever arrives first, on the server or in either page's dropdown.
    {
        const T = 'older-unavailable-after-confirmed-list-both-orders';
        const p = await person();
        // Server, order 1: a slow GET's upstream read fails after Validate confirmed the list.
        const s1 = await p.slot('a', { token: 'tok9', robot_id: '80' });
        const gate = deferred();
        const started = deferred();
        loadPlan.push(() => { started.resolve(); return gate.promise.then(() => ({ error: 'temporarily refused' })); });
        const slow = p.as('GET', `/integration?managed_stream_id=${s1}`);
        await started.promise;
        listTag = 'fresh';
        const v1 = await p.as('POST', '/integration/validate', { managed_stream_id: s1 });
        gate.resolve();
        const slowAnswer = await slow;
        listTag = 'Botty';
        check(`${T}: server, the failed read finishing after Validate answers the confirmed list`, () => {
            assert.equal(v1.status, 200);
            assert.equal(names(slowAnswer), 'fresh', JSON.stringify(slowAnswer.body.integration));
            assert.ok(!slowAnswer.body.integration.robots_unavailable);
        });
        // Server, order 2: the failed read finishes first; it says "unknown", and Validate's list wins.
        const s2 = await p.slot('b', { token: 'tok9', robot_id: '81' });
        loadPlan.push(() => ({ error: 'temporarily refused' }));
        const failed = await p.as('GET', `/integration?managed_stream_id=${s2}`);
        listTag = 'fresh';
        const v2 = await p.as('POST', '/integration/validate', { managed_stream_id: s2 });
        const before = pageLoads;
        const after = await p.as('GET', `/integration?managed_stream_id=${s2}`);
        listTag = 'Botty';
        check(`${T}: server, a failed read is marked unavailable (not a confirmed empty list); the later confirmed list stays`, () => {
            assert.equal(failed.status, 200);
            assert.equal(failed.body.integration.robots_unavailable, true);
            assert.deepEqual(failed.body.integration.available_robots, []);
            assert.equal(v2.status, 200);
            assert.ok(!v2.body.integration.robots_unavailable);
            assert.equal(names(after), 'fresh');
            assert.ok(!after.body.integration.robots_unavailable);
            assert.equal(pageLoads, before);
        });
        const s3 = await p.slot('c', { token: 'tok9', robot_id: '82' });
        loadPlan.push(() => ({ error: 'temporarily refused' }));
        const meta = await p.as('PUT', '/integration', { managed_stream_id: s3, mirror_chat: false });
        check(`${T}: server, a metadata save whose list read fails says unavailable`, () => {
            assert.equal(meta.status, 200, JSON.stringify(meta.body));
            assert.equal(meta.body.integration.robots_unavailable, true);
        });

        // The pages: run their own functions against a minimal DOM.
        const fs = require('fs');
        const path = require('path');
        const srcOf = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        const extract = (src, name) => {
            const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
            if (!m) return '';
            let i = src.indexOf('{', src.indexOf(')', m.index));
            let depth = 0;
            for (; i < src.length; i++) {
                if (src[i] === '{') depth++;
                else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
            }
            throw new Error(`unbalanced ${name}`);
        };
        const load = (file, names, fixtures) => {
            const scope = new Proxy({}, {
                has: (t, k) => typeof k === 'string',
                get: (t, k) => {
                    if (k === Symbol.unscopables) return undefined;
                    if (Object.prototype.hasOwnProperty.call(fixtures, k)) return fixtures[k];
                    if (k in globalThis) return globalThis[k];
                    return () => null;
                },
                set: (t, k, v) => { fixtures[k] = v; return true; },
            });
            const src = srcOf(file);
            const found = names.filter((n) => extract(src, n));
            // eslint-disable-next-line no-new-func
            return new Function('scope', `with (scope) { ${found.map((n) => extract(src, n)).join('\n')}\n return { ${found.join(', ')} }; }`)(scope);
        };
        const fakeSelect = () => ({
            options: [], placeholder: '', _value: '',
            set innerHTML(h) { this.options = []; const m = /<option value="">([^<]*)<\/option>/.exec(h); this.placeholder = m ? m[1] : ''; },
            appendChild(o) { this.options.push(o); },
            set value(v) { this._value = this.options.some((o) => String(o.value) === String(v)) ? String(v) : ''; },
            get value() { return this._value; },
        });
        const confirmed = [{ robot_id: '42', robot_name: 'Confirmed' }];
        const unavailable = { exists: true, integration: { robot_id: '42', enabled: true, has_token: true, available_robots: [], robots_unavailable: true } };
        const older = { exists: true, integration: { robot_id: '42', enabled: true, has_token: true, available_robots: [{ robot_id: '42', robot_name: 'Older' }] } };

        // Go Live workspace (broadcast-workspace.js): the slot load, Validate, and reopening the sheet.
        const workspace = () => {
            const select = fakeSelect();
            const els = {
                'bc-ws-restream-list': { innerHTML: '', parentElement: null },
                'ws-rs-rs-robot-select': select,
                'ws-rs-platform': { value: 'robotstreamer' },
                'ws-rs-rs-status': { style: {} },
            };
            const getAnswer = deferred();
            const fixtures = {
                document: { getElementById: (id) => els[id] || null, createElement: () => ({}) },
                _wsState: { selectedId: 7 },
                _wsSlotRsIntegration: null,
                _wsSlotRsRobots: null,
                _wsRsReqSeq: 0,
                _wsRestreamPlatforms: { robotstreamer: { isRobotStreamer: true } },
                api: async (url) => {
                    if (url.startsWith('/robotstreamer/integration?')) return getAnswer.promise;
                    if (url === '/robotstreamer/integration/validate') return { integration: { robot_id: '42', available_robots: confirmed } };
                    if (url.startsWith('/restream/destinations')) return { destinations: [] };
                    return null;
                },
            };
            const fns = load('public/js/broadcast-workspace.js', ['_wsRsRobotsFor', '_wsRsNoteRobots', '_wsLoadRestreamDests', '_wsValidateSlotRs',
                '_wsRestreamPlatformChanged', '_wsPopulateSlotRsRobotSelect', '_wsGetSlotRsFormData', '_wsSetSlotRsStatus'], fixtures);
            const shown = () => select.options.map((o) => o.textContent.split(' (')[0]).join(',');
            return { fns, select, getAnswer, shown };
        };
        for (const answer of [unavailable, older]) {
            const w = workspace();
            const loading = w.fns._wsLoadRestreamDests(7); // started before Validate
            await w.fns._wsValidateSlotRs();
            const afterValidate = w.shown();
            w.getAnswer.resolve(answer);
            await loading;
            w.fns._wsRestreamPlatformChanged(); // the sheet reopened
            check(`${T}: workspace, confirmed list first, then an older ${answer === older ? 'list' : 'unavailable answer'}: the confirmed list stays`, () => {
                assert.equal(afterValidate, 'Confirmed');
                assert.equal(w.shown(), 'Confirmed');
                assert.equal(w.select.value, '42');
            });
        }
        {
            const w = workspace();
            w.getAnswer.resolve(unavailable);
            await w.fns._wsLoadRestreamDests(7);
            w.fns._wsRestreamPlatformChanged();
            const unknownShown = w.shown();
            const unknownLabel = w.select.placeholder;
            await w.fns._wsValidateSlotRs();
            w.fns._wsRestreamPlatformChanged();
            check(`${T}: workspace, unavailable answer first: shown as unknown, never as an empty list; then the confirmed list stays`, () => {
                assert.equal(unknownShown, '');
                assert.match(unknownLabel, /unavailable/i);
                assert.equal(w.shown(), 'Confirmed');
            });
        }

        // The broadcast page's RobotStreamer panel (broadcast.js): load, Validate and Save.
        const panel = (putAnswer) => {
            const fixtures = {
                broadcastState: { robotStreamer: { loaded: true, managedStreamId: 7, availableRobots: [] }, streams: new Map() },
                _rsSlotIntegrationCache: new Map(),
                _restreamPanelSlotId: () => 7,
                _rsNeedsSlot: () => false,
                getRobotStreamerFormData: () => ({ managed_stream_id: 7, robot_input: '42', token: '' }),
                api: async (url, opts) => {
                    if (url === '/robotstreamer/integration/validate') return { integration: { robot_id: '42', available_robots: confirmed } };
                    if (opts?.method === 'PUT') return putAnswer;
                    return unavailable;
                },
            };
            const fns = load('public/js/broadcast.js', ['_rsKnownRobots', 'loadRobotStreamerIntegration', 'validateRobotStreamerIntegration', 'saveRobotStreamerIntegration'], fixtures);
            const shown = () => fixtures.broadcastState.robotStreamer.availableRobots.map((r) => r.robot_name).join(',');
            return { fns, shown };
        };
        {
            const b = panel(unavailable);
            await b.fns.validateRobotStreamerIntegration();
            await b.fns.loadRobotStreamerIntegration();
            const afterLoad = b.shown();
            await b.fns.saveRobotStreamerIntegration();
            check(`${T}: broadcast panel, confirmed list first, then unavailable load and save answers: the confirmed list stays`, () => {
                assert.equal(afterLoad, 'Confirmed');
                assert.equal(b.shown(), 'Confirmed');
            });
        }
        {
            const b = panel(unavailable);
            await b.fns.loadRobotStreamerIntegration();
            const first = b.shown();
            await b.fns.validateRobotStreamerIntegration();
            check(`${T}: broadcast panel, unavailable load first, then Validate: the confirmed list`, () => {
                assert.equal(first, '');
                assert.equal(b.shown(), 'Confirmed');
            });
        }
    }

    // ── login-token-then-unchanged-robot-save (review round 4) ──
    // Login stores the new account's token without checking it against the slot's robot. The forms
    // then resend that unchanged robot: the save must still ask RobotStreamer about the new pair
    // (counted against the bucket), and a refusal must neither enable nor mark the slot validated.
    {
        const T = 'login-token-then-unchanged-robot-save';
        const p = await person();
        const s1 = await p.slot('a', { token: 'tok-account-a', robot_id: '42', last_validated_at: new Date().toISOString(), stream_name: 'A robot' });
        const login = await p.as('POST', '/integration/login', { managed_stream_id: s1, user_name: 'b', password: 'p' });
        const afterLogin = await db.getRobotStreamerIntegrationBySlot(p.id, s1);
        const seen = [];
        loadPlan.push((t, r) => { seen.push(`${t}:${r}`); return { error: 'this token cannot load robot 42' }; });
        const refused = await p.as('PUT', '/integration', { managed_stream_id: s1, token: '', robot_input: '42', enabled: true });
        const rowRefused = await db.getRobotStreamerIntegrationBySlot(p.id, s1);
        check(`${T}: login keeps the token but marks the pair unchecked`, () => {
            assert.equal(login.status, 200, JSON.stringify(login.body));
            assert.equal(afterLogin.token, 'tok');
            assert.equal(afterLogin.robot_id, '42');
            assert.equal(afterLogin.last_validated_at, null, 'the old account\'s validation does not cover the new token');
        });
        check(`${T}: the save checks the new token with the unchanged robot; a refusal enables nothing`, () => {
            assert.deepEqual(seen, ['tok:42']);
            assert.equal(refused.status, 400, JSON.stringify(refused.body));
            assert.ok(!rowRefused.enabled);
            assert.equal(rowRefused.last_validated_at, null);
        });
        const ok = await p.as('PUT', '/integration', { managed_stream_id: s1, token: '', robot_input: '42', enabled: true });
        const rowOk = await db.getRobotStreamerIntegrationBySlot(p.id, s1);
        const before = pageLoads;
        const meta = await p.as('PUT', '/integration', { managed_stream_id: s1, token: '', robot_input: '42', mirror_chat: false });
        check(`${T}: once checked, the pair saves enabled and later form saves are metadata again`, () => {
            assert.equal(ok.status, 200, JSON.stringify(ok.body));
            assert.ok(rowOk.enabled);
            assert.ok(rowOk.last_validated_at);
            assert.equal(meta.status, 200);
            assert.equal(pageLoads, before);
        });
        const relogin = await p.as('POST', '/integration/login', { managed_stream_id: s1, user_name: 'b', password: 'p' });
        const rowRelogin = await db.getRobotStreamerIntegrationBySlot(p.id, s1);
        check(`${T}: logging in again to the same account (same token) keeps the validation`, () => {
            assert.equal(relogin.status, 200);
            assert.equal(rowRelogin.last_validated_at, rowOk.last_validated_at);
        });
        const p2 = await person();
        const s2 = await p2.slot('a', { token: 'tok-account-a', robot_id: '42', last_validated_at: new Date().toISOString(), enabled: 1 });
        await p2.as('POST', '/integration/login', { managed_stream_id: s2, user_name: 'b', password: 'p' });
        await p2.fillBucket();
        const off = await p2.as('PUT', '/integration', { managed_stream_id: s2, token: '', robot_input: '42', enabled: false });
        check(`${T}: switching an unchecked slot off needs no check (200 with a full bucket)`, () => {
            assert.equal(off.status, 200, JSON.stringify(off.body));
            assert.equal(off.body.integration.enabled, false);
        });
    }

    server.close();
    if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
    console.error('restream-rs-cache: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
