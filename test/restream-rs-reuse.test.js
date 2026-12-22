/**
 * RobotStreamer accounts are remembered across slots (plan-restream A2):
 * GET lists the accounts this person already used on any slot (label + robot
 * count, never a token), and POST /integration/reuse copies a saved token to
 * another of the person's own slots server-side. Another person's slot is
 * refused; a slot with no saved account is 404. Self-selection and fractional
 * ids are refused; the cutover is failure-safe (stream lookup before write);
 * late refresh/save/read stay bound to the current slot across reuse.
 * Every operation is bound to the slot revision it read (Network#1572 round 2):
 * reuse never copies a replaced source, a delayed first save never overwrites a
 * reuse, refresh never reverses a disable or mirror-off, a relink to another
 * account clears and disables the old robot; GET and Validate answer for the
 * current row only; Save refuses before writing when the cutover cannot run;
 * Start runs video and chat from one binding and a re-save replaces only the
 * affected slot's relay; a body with no roster never validates. Upstream calls
 * are held with explicit gates (no sleeps).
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

// An upstream answer held until the test releases it: `reached` resolves when
// the call arrives, so the test acts exactly mid-flight (no sleeps, no polling).
function held() {
    const h = {};
    h.reached = new Promise((r) => { h.arrive = r; });
    h.call = (value) => new Promise((resolve) => { h.release = () => resolve(value); h.arrive(); });
    h.release = () => {};
    return h;
}
// Wait for the held call — or for the operation to settle without making it
// (then the check below fails instead of the test hanging).
const arrival = (h, op) => Promise.race([h.reached, Promise.resolve(op).then(() => {}, () => {})]);
const roster = (ids, extra = {}) => ({ robots: [{ robots: ids.map((id) => ({ robot_id: id, robot_name: id, status: 'online', viewers: 42 })) }], ...extra });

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
    const hRefresh = held();
    robotStreamerService.robotPageLoad = () => hRefresh.call({ robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 0 }] }], title_data: { owner_id: '7', robot_name: 'One', owner_name: 'owner' }, chat_service: { host: 'chat.example', port: 443 } });
    const refreshing = robotStreamerService.refreshIntegration(51, slotR);
    await arrival(hRefresh, refreshing);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-new', robot_id: '', enabled: 0 }, slotR); // reuse lands mid-refresh
    hRefresh.release();
    await refreshing;
    const rowR = await db.getRobotStreamerIntegrationBySlot(51, slotR);
    check('late refresh wrote nothing over the new binding', rowR?.token === 'tok-new' && rowR.enabled === 0 && rowR.robot_id === '');

    // A late save likewise refuses instead of overwriting the new binding.
    const hSave = held();
    robotStreamerService.robotPageLoad = () => hSave.call({ robots: [{ robots: [{ robot_id: 'r1', robot_name: 'One', status: 'online', viewers: 0 }] }], title_data: { owner_id: '7', robot_name: 'One', owner_name: 'owner' }, chat_service: { host: 'chat.example', port: 443 } });
    const saving = robotStreamerService.upsertIntegration(51, { token: 'tok-late', robot_input: 'r1', enabled: true }, slotR);
    await arrival(hSave, saving);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-newer', robot_id: '', enabled: 0 }, slotR);
    hSave.release();
    let saveCode = null;
    try { await saving; } catch (err) { saveCode = err.code; }
    const rowR2 = await db.getRobotStreamerIntegrationBySlot(51, slotR);
    check('late save refused, new binding intact', saveCode === 'RS_SLOT_CHANGED' && rowR2?.token === 'tok-newer' && rowR2.enabled === 0);

    // A delayed GET answers for the CURRENT row, not the superseded token.
    const slotGet = await slot('reuse-getbind', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-getbind', robot_id: 'rg', owner_id: '7', owner_name: 'owner' }, slotGet);
    const hGet = held();
    robotStreamerService.robotPageLoad = async (token) => {
        if (token === 'tok-getbind') return hGet.call({ robots: [{ robots: [{ robot_id: 'oldbot', robot_name: 'Old', status: 'online', viewers: 0 }] }] });
        return { robots: [{ robots: [{ robot_id: 'newbot', robot_name: 'New', status: 'online', viewers: 0 }] }] };
    };
    const getInflight = call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotGet}`);
    await arrival(hGet, getInflight);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-getnew', robot_id: 'r9', owner_id: '7', owner_name: 'owner' }, slotGet);
    hGet.release();
    const getBound = await getInflight;
    check('delayed GET answers for the current binding', (getBound.body?.integration?.available_robots || [])[0]?.robot_id === 'newbot');

    // ── Round 2: every operation bound to the slot revision it read ──────────
    const realLive = db.getLiveStreamsByUserId;
    const stops = [];
    const realStop = robotStreamerService.stopForStream.bind(robotStreamerService);
    robotStreamerService.stopForStream = (id) => { stops.push(id); return realStop(id); };

    // (1) Reuse never copies a source replaced after it was chosen.
    const slotSrc = await slot('r2-src', 51, chan51.id);
    const slotDst = await slot('r2-dst', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-chosen', robot_id: 'r1', owner_id: '1', owner_name: 'chosen' }, slotSrc);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-dst', robot_id: 'r1', owner_id: '2', owner_name: 'dst', enabled: 1 }, slotDst);
    db.getLiveStreamsByUserId = async (...a) => { // runs between the route's read and its write
        await db.upsertRobotStreamerIntegration(51, { token: 'tok-replacement', owner_id: '6', owner_name: 'replacement' }, slotSrc);
        return realLive(...a);
    };
    const reuseReplaced = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotDst, from_managed_stream_id: slotSrc });
    db.getLiveStreamsByUserId = realLive;
    const rowDst = await db.getRobotStreamerIntegrationBySlot(51, slotDst);
    check('(1) reuse refuses a source replaced mid-request (409, target untouched)', reuseReplaced.status === 409 && rowDst?.token === 'tok-dst' && rowDst.enabled === 1);
    // ...and a stale from_revision (the account the person picked is gone) is refused too.
    const listed = (await call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotDst}`)).body?.accounts?.find((a) => a.managed_stream_id === slotSrc);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-second', owner_name: 'again' }, slotSrc);
    const reuseStale = await call(51, 'POST', '/api/robotstreamer/integration/reuse', { managed_stream_id: slotDst, from_managed_stream_id: slotSrc, from_revision: listed?.revision });
    check('(1) reuse refuses a stale from_revision', !!listed?.revision && reuseStale.status === 409 && (await db.getRobotStreamerIntegrationBySlot(51, slotDst))?.token === 'tok-dst');

    // (1) A delayed FIRST save never overwrites a reuse that landed meanwhile.
    const slotFirst = await slot('r2-first', 51, chan51.id);
    const hFirst = held();
    robotStreamerService.robotPageLoad = () => hFirst.call(roster(['r1']));
    const firstSave = robotStreamerService.upsertIntegration(51, { token: 'tok-first', robot_input: 'r1', enabled: true }, slotFirst);
    await arrival(hFirst, firstSave);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-reused', enabled: 0 }, slotFirst); // reuse creates the row
    hFirst.release();
    let firstCode = null;
    try { await firstSave; } catch (err) { firstCode = err.code; }
    const rowFirst = await db.getRobotStreamerIntegrationBySlot(51, slotFirst);
    check('(1) delayed first save refused, reuse intact', firstCode === 'RS_SLOT_CHANGED' && rowFirst?.token === 'tok-reused' && rowFirst.enabled === 0);

    // (1) A refresh never reverses a disable or a mirror-off made while it ran.
    for (const [label, change, ok] of [
        ['disable', { enabled: 0 }, (r) => r.enabled === 0],
        ['mirror-off', { mirror_chat: 0 }, (r) => r.mirror_chat === 0 && r.enabled === 1],
    ]) {
        const s = await slot(`r2-refresh-${label}`, 51, chan51.id);
        await db.upsertRobotStreamerIntegration(51, { token: `tok-rf-${label}`, robot_id: 'r1', enabled: 1, mirror_chat: 1 }, s);
        const h = held();
        robotStreamerService.robotPageLoad = () => h.call(roster(['r1'], { chat_service: { host: 'chat.example', port: 443 } }));
        const refreshing2 = robotStreamerService.refreshIntegration(51, s);
        await arrival(h, refreshing2);
        await db.upsertRobotStreamerIntegration(51, change, s);
        h.release();
        await refreshing2;
        check(`(1) refresh does not reverse a ${label}`, ok(await db.getRobotStreamerIntegrationBySlot(51, s)));
    }

    // (1)+(2) Relinking to ANOTHER account clears and disables the old robot
    // (stopping the slot's stream), so GET never shows the old account's robots
    // under the new owner; the same account signing in again keeps its robot.
    const slotLink = await slot('r2-relink', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-alpha', robot_id: 'alpha-r', owner_id: '3', owner_name: 'alpha', enabled: 1, chat_url: 'wss://alpha.example/', stream_name: 'Alpha' }, slotLink);
    const realLogin = robotStreamerService.loginWithCredentials;
    robotStreamerService.loginWithCredentials = async () => ({ token: 'tok-bravo', user_name: 'bravo', user_id: '4', stream_key: '', robots: [{ robot_id: 'b1' }, { robot_id: 'b2' }] });
    robotStreamerService.robotPageLoad = async (token, robotId) => roster(robotId === 'alpha-r' ? ['alpha-bot'] : ['b1', 'b2']);
    db.getLiveStreamsByUserId = async () => [{ id: 9301, managed_stream_id: slotLink }, { id: 9302, managed_stream_id: slotDst }];
    stops.length = 0;
    const relink = await call(51, 'POST', '/api/robotstreamer/integration/login', { managed_stream_id: slotLink, user_name: 'bravo', password: 'x' });
    db.getLiveStreamsByUserId = realLive;
    const rowLink = await db.getRobotStreamerIntegrationBySlot(51, slotLink);
    check('(1) relink to another account disables and clears the old robot', relink.status === 200 && rowLink?.token === 'tok-bravo' && rowLink.enabled === 0 && rowLink.robot_id === '' && rowLink.chat_url === '' && rowLink.stream_name === '' && rowLink.owner_name === 'bravo');
    check('(3) relink stops only the relinked slot\'s stream', stops.includes(9301) && !stops.includes(9302));
    const afterLink = await call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotLink}`);
    check('(2) GET after relink never mixes the old robots with the new owner', afterLink.body?.integration?.owner_name === 'bravo' && !(afterLink.body?.integration?.available_robots || []).some((r) => r.robot_id === 'alpha-bot'));
    await db.upsertRobotStreamerIntegration(51, { robot_id: 'b1', enabled: 1 }, slotLink);
    robotStreamerService.loginWithCredentials = async () => ({ token: 'tok-bravo-2', user_name: 'bravo', user_id: '4', stream_key: '', robots: [{ robot_id: 'b1' }, { robot_id: 'b2' }] });
    const relogin = await call(51, 'POST', '/api/robotstreamer/integration/login', { managed_stream_id: slotLink, user_name: 'bravo', password: 'x' });
    const rowRelogin = await db.getRobotStreamerIntegrationBySlot(51, slotLink);
    check('(1) the same account signing in again keeps its robot', relogin.status === 200 && rowRelogin?.token === 'tok-bravo-2' && rowRelogin.robot_id === 'b1' && rowRelogin.enabled === 1);
    robotStreamerService.loginWithCredentials = realLogin;

    // (2) GET reports nothing for a binding removed while its robots loaded.
    const slotGone = await slot('r2-gone', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-gone', robot_id: 'rg', owner_name: 'gone', enabled: 1 }, slotGone);
    const hGone = held();
    robotStreamerService.robotPageLoad = () => hGone.call(roster(['gone-bot']));
    const getGone = call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotGone}`);
    await arrival(hGone, getGone);
    await db.deleteRobotStreamerIntegrationForSlot(51, slotGone);
    hGone.release();
    const gone = await getGone;
    check('(2) GET after a mid-flight removal reports no binding', gone.status === 200 && gone.body?.exists === false && (gone.body?.integration?.available_robots || []).length === 0 && !gone.body?.integration?.has_token);

    // (2) GET answers the current switches, not the ones it started with.
    const slotSw = await slot('r2-switch', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-switch', robot_id: 'rs', owner_name: 'sw', enabled: 1 }, slotSw);
    const hSw = held();
    robotStreamerService.robotPageLoad = () => hSw.call(roster(['rs']));
    const getSw = call(51, 'GET', `/api/robotstreamer/integration?managed_stream_id=${slotSw}`);
    await arrival(hSw, getSw);
    await db.upsertRobotStreamerIntegration(51, { enabled: 0 }, slotSw);
    hSw.release();
    const sw = await getSw;
    check('(2) GET answers the current row\'s switches', sw.body?.integration?.enabled === false && sw.body?.integration?.available_robots?.[0]?.robot_id === 'rs');

    // (2) Validate refuses (and caches no count) when the slot changed meanwhile.
    const slotVal = await slot('r2-validate', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-val', robot_id: '701', owner_name: 'val', enabled: 1 }, slotVal);
    const hVal = held();
    robotStreamerService.robotPageLoad = () => hVal.call(roster(['701']));
    const validating = call(51, 'POST', '/api/robotstreamer/integration/validate', { managed_stream_id: slotVal });
    await arrival(hVal, validating);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-val-new', robot_id: '', enabled: 0 }, slotVal); // relinked meanwhile
    hVal.release();
    const val = await validating;
    check('(2) validate after a mid-flight relink is 409 with no stale settings or count', val.status === 409 && !val.body?.integration && robotStreamerService.getRsViewerCount(51, slotVal) === 0);

    // (3) Save resolves the cutover BEFORE writing: a failing stream lookup changes nothing.
    const slotSave = await slot('r2-save', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-save', robot_id: 'r1', enabled: 1, mirror_chat: 1 }, slotSave);
    db.getLiveStreamsByUserId = async () => { throw new Error('streams table unavailable'); };
    const saveBoom = await call(51, 'PUT', '/api/robotstreamer/integration', { managed_stream_id: slotSave, mirror_chat: false });
    db.getLiveStreamsByUserId = realLive;
    const rowSave = await db.getRobotStreamerIntegrationBySlot(51, slotSave);
    check('(3) a save that cannot cut over leaves the binding untouched', saveBoom.status >= 400 && rowSave?.mirror_chat === 1);

    // (3) Start runs video and chat from ONE binding, even when the slot is
    // rebound while the start refreshes its endpoints.
    const relay = require('../server/integrations/rs-passthrough-relay');
    const relayReal = { start: relay.start, stop: relay.stop, sessions: relay.sessions };
    const relayStarts = [];
    relay.sessions = new Map();
    relay.start = async (stream, integ) => { // like the real relay: a running session is kept
        relayStarts.push({ id: stream.id, token: integ.token, robot: String(integ.robot_id) });
        if (!relay.sessions.has(stream.id)) relay.sessions.set(stream.id, { token: integ.token, robotId: integ.robot_id });
        return true;
    };
    relay.stop = (id) => { relay.sessions.delete(id); };
    const realPassthrough = robotStreamerService._passthroughEnabledFor;
    robotStreamerService._passthroughEnabledFor = () => true;
    require('../server/chat/chat-delivery').event = async () => {};

    const slotStart = await slot('r2-start', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-start-a', robot_id: '901', enabled: 1, mirror_chat: 1, chat_url: '' }, slotStart);
    const hStart = held();
    robotStreamerService.robotPageLoad = () => hStart.call(roster(['901'], { chat_service: { host: '127.0.0.1', port: 9 } }));
    const stream = { id: 9401, user_id: 51, managed_stream_id: slotStart, protocol: 'webrtc' };
    const starting = robotStreamerService.startForStream(stream);
    await arrival(hStart, starting);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-start-b', robot_id: '902', enabled: 1, mirror_chat: 1, chat_url: 'ws://127.0.0.1:9/' }, slotStart);
    hStart.release();
    const bridge = await starting;
    const videoOn = relay.sessions.get(9401);
    check('(3) start runs video and chat on the same (current) binding', !!bridge && !!videoOn && videoOn.token === bridge.token && String(videoOn.robotId) === bridge.robotId && bridge.token === 'tok-start-b');
    robotStreamerService.stopChatBridge(9401);

    // (3) Re-saving the slot onto another robot replaces that slot's running
    // relay; another slot's stream is left alone.
    const slotCut2 = await slot('r2-cutover', 51, chan51.id);
    await db.upsertRobotStreamerIntegration(51, { token: 'tok-cut2', robot_id: '801', enabled: 1, mirror_chat: 0 }, slotCut2);
    relay.sessions.set(9501, { token: 'tok-cut2', robotId: '801' });
    relay.sessions.set(9502, { token: 'tok-other-slot', robotId: 'o1' });
    robotStreamerService.robotPageLoad = async () => roster(['801', '802']);
    db.getLiveStreamsByUserId = async () => [
        { id: 9501, user_id: 51, managed_stream_id: slotCut2, protocol: 'webrtc', is_live: 1 },
        { id: 9502, user_id: 51, managed_stream_id: slotDst, protocol: 'webrtc', is_live: 1 },
    ];
    const resave = await call(51, 'PUT', '/api/robotstreamer/integration', { managed_stream_id: slotCut2, robot_input: '802' });
    db.getLiveStreamsByUserId = realLive;
    const pendingStart = robotStreamerService._startingStreams.get(9501);
    if (pendingStart) await pendingStart;
    check('(3) re-save moves the slot\'s relay to the new robot', resave.status === 200 && String(relay.sessions.get(9501)?.robotId) === '802');
    check('(3) another slot\'s relay is untouched', relay.sessions.get(9502)?.robotId === 'o1');
    Object.assign(relay, relayReal);
    robotStreamerService._passthroughEnabledFor = realPassthrough;

    // (4) A successful-looking answer without a roster never validates; a
    // genuine empty roster still does.
    robotStreamerService.robotPageLoad = async () => ({ status: 'ok', title_data: { owner_id: '7', robot_name: 'x' } });
    let noRosterThrew = false;
    try { await robotStreamerService.validateConfiguration({ token: 'tok-noroster', robotInput: 'r1' }); } catch { noRosterThrew = true; }
    check('(4) a body with no roster does not validate', noRosterThrew);
    robotStreamerService.robotPageLoad = async () => ({ robots: [] });
    const emptyOk = await robotStreamerService.validateConfiguration({ token: 'tok-emptyroster', robotInput: 'r1' });
    check('(4) a genuine empty roster still validates', Array.isArray(emptyOk.availableRobots) && emptyOk.availableRobots.length === 0);
    robotStreamerService.robotPageLoad = async () => ({ status: 'ok' });
    let cacheNoRosterThrew = false;
    try { await robotStreamerService.cachedRobots('tok-noroster-cache', 'r1'); } catch { cacheNoRosterThrew = true; }
    check('(4) a body with no roster is never cached', cacheNoRosterThrew && !robotStreamerService.cachedRobotsIfFresh('tok-noroster-cache', 'r1'));
    robotStreamerService.robotPageLoad = realPageLoad;

    server.close();
    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
