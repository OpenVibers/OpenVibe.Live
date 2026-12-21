/**
 * RobotStreamer accounts are remembered across slots (plan-restream A2):
 * GET lists the accounts this person already used on any slot (label + robot
 * count, never a token), and POST /integration/reuse copies a saved token to
 * another of the person's own slots server-side. Another person's slot is
 * refused; a slot with no saved account is 404. Self-selection and fractional
 * ids are refused; the cutover is failure-safe (stream lookup before write);
 * late refresh/save/read stay bound to the current slot across reuse.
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
const pageLoadTokens = [];
robotStreamerService.robotPageLoad = async (token) => { pageLoadTokens.push(token); return { robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 1 }, { robot_id: 'r2', robot_name: 'Two', status: 'offline', viewers: 0 }] }] }; };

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
    const slotG = await slot('reuse-enabled', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-old', robot_id: 'old-r', owner_id: '3', owner_name: 'old', enabled: 1, chat_url: 'wss://old.example/chat', control_url: 'wss://old.example/echo', stream_name: 'Old name' }, slotG);
    const slotH = await slot('reuse-h', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-h', robot_id: 'rX', owner_id: '8', owner_name: 'hortense' }, slotH);
    // A legacy account-level row (null slot) carrying the shared token must not hide the slotted source.
    await raw.prepare(`INSERT INTO robotstreamer_integrations (user_id, token, robot_id, owner_name) VALUES (51, 'tok-shared', 'r1', 'legacy-name') ON CONFLICT DO NOTHING`).run();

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

    // GET on the source slot lists reusable accounts only: the slotted row wins
    // over the legacy null-slot row for the same token, the legacy-only token is
    // absent, counts come from cache without fetching other accounts, no token.
    const g1 = await call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotA}`);
    const accounts = g1.body?.accounts || [];
    const byName = Object.fromEntries(accounts.map((a) => [a.owner_name, a]));
    check('GET lists reusable accounts only (slotted wins over legacy)', !!byName.owner?.managed_stream_id && !!byName.hortense?.managed_stream_id && !byName['legacy-name'] && accounts.every((a) => a.managed_stream_id));
    check('selected slot count comes from its own fetch', byName.owner?.robot_count === 2);
    check('unrelated account count stays off the critical path', byName.hortense?.robot_count === null && !pageLoadTokens.includes('tok-h'));
    check('GET never serves the token', !g1.text.includes('tok-shared') && !g1.text.includes('tok-h'));

    // Reuse copies the token to the target slot server-side.
    const reuse = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: slotA });
    check('reuse answers 200 sanitized', reuse.status === 200 && reuse.body?.integration?.has_token === true);
    check('reuse response carries no token', !reuse.text.includes('tok-shared'));
    const rowB = await db.getRobotStreamerIntegrationBySlot(51, slotB);
    check('target slot now holds the shared token', rowB?.token === 'tok-shared');

    // Two slots on one token still list one account.
    const g2 = await call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotB}`);
    check('accounts dedupe by token', (g2.body?.accounts || []).filter((a) => a.owner_name === 'owner').length === 1);

    // Reuse onto an ENABLED slot deactivates the old binding until it revalidates.
    const reuseEnabled = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotG, from_managed_stream_id: slotA });
    const rowG = await db.getRobotStreamerIntegrationBySlot(51, slotG);
    check('reuse onto enabled slot deactivates and clears stale binding', reuseEnabled.status === 200 && rowG?.token === 'tok-shared' && rowG.enabled === 0 && rowG.robot_id === '' && rowG.chat_url === '' && rowG.stream_name === '');

    // Database failures surface as a generic error, never diagnostics.
    const realUpsert = db.upsertRobotStreamerIntegration;
    db.upsertRobotStreamerIntegration = async () => { throw new Error('relation "robotstreamer_integrations" does not exist'); };
    const boom = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: slotA });
    db.upsertRobotStreamerIntegration = realUpsert;
    check('reuse failure is generic (no DB diagnostics)', boom.status === 500 && !boom.text.includes('does not exist') && boom.body?.error === 'Failed to reuse RobotStreamer account');

    // Refusals: another person's slot, and a slot with nothing saved.
    const theirs = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: slotOther });
    check('reuse from another person\'s slot is refused', theirs.status === 403);
    const empty = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: slotEmpty });
    check('reuse from a slot with no account is 404', empty.status === 404);
    const rowB2 = await db.getRobotStreamerIntegrationBySlot(51, slotB);
    check('refusals left the target row untouched', rowB2?.token === 'tok-shared');

    // Self-selection and fractional ids are refused, never truncated.
    const selfReuse = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: slotB });
    check('reuse from the target slot itself is refused', selfReuse.status === 400);
    const fracFrom = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotB, from_managed_stream_id: `${slotA}.9` });
    check('fractional source slot id is refused', fracFrom.status === 400);
    const fracGet = await call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotA}.9`);
    check('fractional slot id on GET is refused', fracGet.status === 400);

    // A source without owner metadata clears the target's old owner (no retention).
    const slotNoOwner = await slot('reuse-noowner', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-noowner', robot_id: 'r1' }, slotNoOwner);
    const reuseNoOwner = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotH, from_managed_stream_id: slotNoOwner });
    const rowH = await db.getRobotStreamerIntegrationBySlot(51, slotH);
    check('absent source owner clears target owner metadata', reuseNoOwner.status === 200 && rowH?.token === 'tok-noowner' && !rowH.owner_id && !rowH.owner_name);

    // Failure-safe cutover: a stream-lookup failure aborts BEFORE any write.
    const slotCut = await slot('reuse-cutover', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-cut', robot_id: 'r1', owner_id: '5', owner_name: 'cut', enabled: 1 }, slotCut);
    const realLiveStreams = db.getLiveStreamsByUserId;
    db.getLiveStreamsByUserId = async () => { throw new Error('streams table unavailable'); };
    const cutBoom = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotCut, from_managed_stream_id: slotA });
    db.getLiveStreamsByUserId = realLiveStreams;
    const rowCut = await db.getRobotStreamerIntegrationBySlot(51, slotCut);
    check('stream lookup failure leaves the account untouched', cutBoom.status === 500 && rowCut?.token === 'tok-cut' && rowCut.enabled === 1);

    // A provider failure returned as HTTP 200 neither validates nor enables.
    const realPageLoad = robotStreamerService.robotPageLoad;
    robotStreamerService.robotPageLoad = async () => ({ ok: false, error: 'login required', robots: [] });
    let validateThrew = false;
    try { await robotStreamerService.validateConfiguration({ token: 'tok-x', robotInput: 'r1' }); } catch { validateThrew = true; }
    check('failure-as-200 does not validate', validateThrew);

    // A late refresh must not resurrect/re-enable the old robot over a mid-flight reuse.
    const slotR = await slot('reuse-refresh', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-r', robot_id: 'r1', owner_id: '7', owner_name: 'owner', enabled: 1 }, slotR);
    let releaseRefresh = null;
    robotStreamerService.robotPageLoad = () => new Promise((resolve) => {
        releaseRefresh = () => resolve({ robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 0 }] }], title_data: { owner_id: '7', robot_name: 'One', owner_name: 'owner' }, chat_service: { host: 'chat.example', port: 443 } });
    });
    const refreshing = robotStreamerService.refreshIntegration(51, slotR);
    for (let i = 0; i < 200 && !releaseRefresh; i++) await new Promise((r) => setTimeout(r, 5));
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-new', robot_id: '', enabled: 0 }, slotR); // reuse lands mid-refresh
    releaseRefresh();
    await refreshing;
    const rowR = await db.getRobotStreamerIntegrationBySlot(51, slotR);
    check('late refresh wrote nothing over the new binding', rowR?.token === 'tok-new' && rowR.enabled === 0 && rowR.robot_id === '');

    // A late save likewise refuses instead of overwriting the new binding.
    let releaseSave = null;
    robotStreamerService.robotPageLoad = () => new Promise((resolve) => {
        releaseSave = () => resolve({ robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 0 }] }], title_data: { owner_id: '7', robot_name: 'One', owner_name: 'owner' }, chat_service: { host: 'chat.example', port: 443 } });
    });
    const saving = robotStreamerService.upsertIntegration(51, { token: 'tok-late', robot_input: 'r1', enabled: true }, slotR);
    for (let i = 0; i < 200 && !releaseSave; i++) await new Promise((r) => setTimeout(r, 5));
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-newer', robot_id: '', enabled: 0 }, slotR);
    releaseSave();
    let saveCode = null;
    try { await saving; } catch (err) { saveCode = err.code; }
    const rowR2 = await db.getRobotStreamerIntegrationBySlot(51, slotR);
    check('late save refused, new binding intact', saveCode === 'RS_SLOT_CHANGED' && rowR2?.token === 'tok-newer' && rowR2.enabled === 0);

    // A delayed GET answers for the CURRENT row, not the superseded token.
    const slotGet = await slot('reuse-getbind', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-getbind', robot_id: 'rg', owner_id: '7', owner_name: 'owner' }, slotGet);
    let releaseGet = null;
    robotStreamerService.robotPageLoad = async (token) => {
        if (token === 'tok-getbind') return new Promise((resolve) => { releaseGet = () => resolve({ robots: [{ robots: [{ robot_id: 'oldbot', robot_name: 'Old', status: 'online', viewers: 0 }] }] }); });
        return { robots: [{ robots: [{ robot_id: 'newbot', robot_name: 'New', status: 'online', viewers: 0 }] }] };
    };
    const getInflight = call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotGet}`);
    for (let i = 0; i < 200 && !releaseGet; i++) await new Promise((r) => setTimeout(r, 5));
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-getnew', robot_id: 'r9', owner_id: '7', owner_name: 'owner' }, slotGet);
    releaseGet();
    const getBound = await getInflight;
    check('delayed GET answers for the current binding', (getBound.body?.integration?.available_robots || [])[0]?.robot_id === 'newbot');
    robotStreamerService.robotPageLoad = realPageLoad;

    server.close();
    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
