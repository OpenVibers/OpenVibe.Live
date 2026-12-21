/**
 * RobotStreamer target lists are cached per token+robot for 5 minutes
 * (plan-restream A2), hardened per review:
 * - only valid successes cache (a provider error returned as HTTP 200 with no
 *   robots array is not cached; a genuine empty list is);
 * - login/validate/save/remove invalidate, concurrent cold reads coalesce to
 *   one call, and a completion finishing after invalidation is discarded;
 * - keys are token hashes (never raw tokens), entries store only the
 *   extracted robot list, and the map is bounded.
 * The served GET uses the cache.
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
let pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 3 }, { robot_id: 'r2', robot_name: 'Two', status: 'offline', viewers: 0 }] }] });
robotStreamerService.robotPageLoad = async (...args) => { pageLoadCalls++; return pageLoadImpl(...args); };

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); quiet(`${cond ? '✓' : '✗'} ${name}`); };

const TTL = 5 * 60_000;

(async () => {
    // Unit: the cache seam itself.
    const t0 = Date.now();
    const a = await robotStreamerService.cachedRobots('tok-unit', 'r1', t0);
    const b = await robotStreamerService.cachedRobots('tok-unit', 'r1', t0 + TTL - 1);
    check('second read inside 5 min is cached', pageLoadCalls === 1 && b === a && a.length === 2);
    await robotStreamerService.cachedRobots('tok-unit', 'r1', t0 + TTL);
    check('read after 5 min refetches', pageLoadCalls === 2);
    await robotStreamerService.cachedRobots('tok-other', 'r1', t0 + TTL);
    check('a different token does not share the entry', pageLoadCalls === 3);
    check('cache keys carry no raw token', [...robotStreamerService._robotsCache.keys()].every((k) => !k.includes('tok-unit') && !k.includes('tok-other')));

    // Provider error as HTTP 200 (no robots array): not cached, recovery visible.
    pageLoadImpl = async () => ({ error: 'upstream hiccup' });
    let threw = false;
    try { await robotStreamerService.cachedRobots('tok-err', 'r1'); } catch { threw = true; }
    check('invalid provider response throws', threw);
    pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: 'r9', robot_name: 'Nine', status: 'online', viewers: 1 }] }] });
    const recovered = await robotStreamerService.cachedRobots('tok-err', 'r1');
    check('recovery is visible immediately (error was not cached)', recovered.length === 1 && recovered[0].robot_id === 'r9');

    // A genuine empty list caches normally.
    pageLoadImpl = async () => ({ robots: [] });
    const empty1 = await robotStreamerService.cachedRobots('tok-empty', 'r1');
    const callsAfterEmpty = pageLoadCalls;
    const empty2 = await robotStreamerService.cachedRobots('tok-empty', 'r1');
    check('genuine empty list is cached', empty1.length === 0 && empty2 === empty1 && pageLoadCalls === callsAfterEmpty);

    // Concurrent cold reads coalesce to one outbound call.
    let release;
    pageLoadImpl = () => new Promise((resolve) => { release = () => resolve({ robots: [{ robots: [{ robot_id: 'r5', robot_name: 'Five', status: 'online', viewers: 0 }] }] }); });
    const callsBeforeCoalesce = pageLoadCalls;
    const p1 = robotStreamerService.cachedRobots('tok-conc', 'r1');
    const p2 = robotStreamerService.cachedRobots('tok-conc', 'r1');
    release();
    const [c1, c2] = await Promise.all([p1, p2]);
    check('concurrent cold reads coalesce', pageLoadCalls === callsBeforeCoalesce + 1 && c1 === c2 && c1[0].robot_id === 'r5');

    // A completion finishing after invalidation is discarded, not stored.
    let release2;
    pageLoadImpl = () => new Promise((resolve) => { release2 = () => resolve({ robots: [{ robots: [{ robot_id: 'old', robot_name: 'Stale', status: 'offline', viewers: 0 }] }] }); });
    const staleRead = robotStreamerService.cachedRobots('tok-stale', 'r1');
    robotStreamerService.invalidateRobotsCache('tok-stale');
    release2();
    await staleRead;
    pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: 'new', robot_name: 'Fresh', status: 'online', viewers: 2 }] }] });
    const fresh = await robotStreamerService.cachedRobots('tok-stale', 'r1');
    check('stale completion discarded after invalidation', fresh[0].robot_id === 'new');

    // Explicit invalidation forces a refetch.
    const callsBeforeInvalidate = pageLoadCalls;
    robotStreamerService.invalidateRobotsCache('tok-unit');
    await robotStreamerService.cachedRobots('tok-unit', 'r1');
    check('invalidation forces refetch', pageLoadCalls === callsBeforeInvalidate + 1);

    // The cache is bounded.
    pageLoadImpl = async () => ({ robots: [] });
    for (let i = 0; i < 510; i++) await robotStreamerService.cachedRobots(`tok-bound-${i}`, 'r1');
    check('cache is bounded', robotStreamerService._robotsCache.size <= 500);

    // Served: two GETs for one slot make one outbound page load.
    pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 3 }, { robot_id: 'r2', robot_name: 'Two', status: 'offline', viewers: 0 }] }] });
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
