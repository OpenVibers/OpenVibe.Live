/**
 * RobotStreamer target lists are cached per token+robot for 5 minutes
 * (plan-restream A2): a second read inside the window makes no outbound call
 * to robotstreamer.com, the entry refetches after the window, and different
 * tokens never share an entry. The served GET uses the cache.
 *
 *   node test/restream-rs-cache.test.js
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
auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

const robotStreamerService = require('../server/integrations/robotstreamer-service');
let pageLoadCalls = 0;
const fakePage = { robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 3 }, { robot_id: 'r2', robot_name: 'Two', status: 'offline', viewers: 0 }] }] };
robotStreamerService.robotPageLoad = async () => { pageLoadCalls++; return fakePage; };

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); quiet(`${cond ? '✓' : '✗'} ${name}`); };

const TTL = 5 * 60_000;

(async () => {
    // Unit: the cache seam itself.
    const t0 = Date.now();
    const a = await robotStreamerService.cachedRobotPageLoad('tok-unit', 'r1', t0);
    const b = await robotStreamerService.cachedRobotPageLoad('tok-unit', 'r1', t0 + TTL - 1);
    check('second read inside 5 min is cached', pageLoadCalls === 1 && b === a);
    await robotStreamerService.cachedRobotPageLoad('tok-unit', 'r1', t0 + TTL);
    check('read after 5 min refetches', pageLoadCalls === 2);
    await robotStreamerService.cachedRobotPageLoad('tok-other', 'r1', t0 + TTL);
    check('a different token does not share the entry', pageLoadCalls === 3);

    // Served: two GETs for one slot make one outbound page load.
    await db.initDb();
    const raw = db.getDb();
    const runId = Date.now();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (41, 'cacheuser', 'cache', 'cache@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
    await db.ensureChannel(41);
    const chan = await db.getChannelByUserId(41);
    const slotId = Number((await db.createManagedStream({ user_id: 41, channel_id: chan.id, slug: `cache-${runId}`, title: 'cache', stream_key: `key-cache-${runId}` })).lastInsertRowid);
    await db.upsertRobotStreamerIntegration(41, { token: 'tok-served', robot_id: 'r1', owner_id: '7', owner_name: 'owner' }, slotId);

    const app = express();
    app.use(express.json());
    app.use('/api/robotstreamer', require('../server/integrations/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const get = () => new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: `/api/robotstreamer/integration?managed_stream_id=${slotId}`, method: 'GET', agent: false, headers: { 'x-test-user': '41' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end();
    });
    const before = pageLoadCalls;
    const g1 = await get();
    const g2 = await get();
    check('two served GETs make one outbound page load', pageLoadCalls === before + 1);
    check('both GETs serve the robots', g1.body.integration.available_robots?.length === 2 && g2.body.integration.available_robots?.length === 2);
    server.close();

    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
