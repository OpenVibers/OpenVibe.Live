/**
 * RobotStreamer reads are cached and sign-ins bounded (plan-restream-accounts A2): a second
 * GET within 5 minutes makes no outbound robotstreamer.com call, and the 11th login/validate
 * in a minute is refused 429. Fails on main (every GET fetched, sign-ins unbounded).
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
svc.robotPageLoad = async () => {
    pageLoads += 1;
    return { robots: [{ robots: [{ robot_id: '42', name: 'Botty' }] }] };
};
svc.loginWithCredentials = async () => {
    logins += 1;
    return { token: 'tok', user_id: '9', user_name: 'alex', robots: [{ robot_id: '42' }, { robot_id: '43' }] };
};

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

    server.close();
    if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
    console.error('restream-rs-cache: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
