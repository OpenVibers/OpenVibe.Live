/**
 * RobotStreamer accounts are remembered across slots (plan-restream A2):
 * GET lists the accounts this person already used on any slot (label + robot
 * count, never a token), and POST /integration/reuse copies a saved token to
 * another of the person's own slots server-side. Another person's slot is
 * refused; a slot with no saved account is 404.
 *
 *   node test/restream-rs-reuse.test.js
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
robotStreamerService.robotPageLoad = async () => ({ robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 1 }, { robot_id: 'r2', robot_name: 'Two', status: 'offline', viewers: 0 }] }] });

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); quiet(`${cond ? '✓' : '✗'} ${name}`); };

(async () => {
    await db.initDb();
    const raw = db.getDb();
    const runId = Date.now();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (51, 'reuseuser', 'reuse', 'reuse@x', 'x', 'streamer'), (52, 'reuseother', 'other', 'ro@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
    await db.ensureChannel(51);
    await db.ensureChannel(52);
    const chan51 = await db.getChannelByUserId(51);
    const chan52 = await db.getChannelByUserId(52);
    const slot = async (slug, userId, channelId) => Number((await db.createManagedStream({ user_id: userId, channel_id: channelId, slug: `${slug}-${runId}`, title: slug, stream_key: `key-${slug}-${runId}` })).lastInsertRowid);
    const slotA = await slot('reuse-a', 51, chan51.id);
    const slotB = await slot('reuse-b', 51, chan51.id);
    const slotEmpty = await slot('reuse-empty', 51, chan51.id);
    const slotOther = await slot('reuse-other', 52, chan52.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-shared', robot_id: 'r1', owner_id: '7', owner_name: 'owner' }, slotA);
    await db.upsertRobotStreamerIntegration(52, { token: 'tok-theirs', robot_id: 'r9', owner_id: '9', owner_name: 'theirs' }, slotOther);

    const app = express();
    app.use(express.json());
    app.use('/api/robotstreamer', require('../server/integrations/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const call = (userId, method, path, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : '';
        const req = http.request({
            hostname: '127.0.0.1', port: server.address().port, path, method, agent: false,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'x-test-user': String(userId) },
        }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let body = null; try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ } resolve({ status: res.statusCode, text, body }); });
        });
        req.on('error', reject);
        req.end(data);
    });

    // GET lists the saved account once, labelled, with its robot count and no token.
    const g1 = await call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotB}`);
    const accounts = g1.body?.accounts || [];
    check('GET lists the used account', accounts.length === 1 && accounts[0].owner_name === 'owner' && accounts[0].robot_count === 2);
    check('GET never serves the token', !g1.text.includes('tok-shared'));

    // Reuse copies the token to the target slot server-side.
    const reuse = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: slotA });
    check('reuse answers 200 sanitized', reuse.status === 200 && reuse.body?.integration?.has_token === true);
    check('reuse response carries no token', !reuse.text.includes('tok-shared'));
    const rowB = await db.getRobotStreamerIntegrationBySlot(51, slotB);
    check('target slot now holds the shared token', rowB?.token === 'tok-shared');

    // Two slots on one token still list one account.
    const g2 = await call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotB}`);
    check('accounts dedupe by token', (g2.body?.accounts || []).length === 1);

    // Refusals: another person's slot, and a slot with nothing saved.
    const theirs = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: slotOther });
    check('reuse from another person\'s slot is refused', theirs.status === 403);
    const empty = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: slotEmpty });
    check('reuse from a slot with no account is 404', empty.status === 404);
    const rowB2 = await db.getRobotStreamerIntegrationBySlot(51, slotB);
    check('refusals left the target row untouched', rowB2?.token === 'tok-shared');

    server.close();
    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
