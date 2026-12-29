'use strict';
// Real integration router and disposable Live DB; the provider, relay, chat and wall clock are inert.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const express = require('express');
process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';   // Poll batches are invoked deterministically below, not by a real timer.

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = (req, res, next) => {
    if (req.headers['x-fixture-user'] !== '1') return res.status(401).json({ error: 'Fixture sign-in required' });
    req.user = { id: 1 };
    next();
};
function stub(name, exports) {
    const id = require.resolve(name);
    require.cache[id] = { id, filename: id, loaded: true, exports };
}
const actualRelay = require('../server/integrations/rs-passthrough-relay');
let relayStarts = 0, relayPhase = 'starting';
const relayHistory = [], relays = new Map();
const fakeRelay = {
    available: () => true,
    start(stream, row) {
        relayStarts++;
        relayHistory.push([stream.id, String(row.robot_id)]);
        relays.set(stream.id, { active: relayPhase !== 'failed', state: relayPhase, robot_id: String(row.robot_id) });
        return true;
    },
    stop(id) { relays.delete(id); },
    status(id) { return relays.get(id) || null; },
};
stub('../server/integrations/rs-passthrough-relay', fakeRelay);
stub('../server/streaming/restream-manager', { getExternalViewerCountsForUser: async () => ({ total: 4, breakdown: [], complete: true }) });
stub('../server/openre/destination-viewers', { destinationsForSlot: async () => [] });
stub('../server/streaming/broadcast-server', { getViewerCount: () => 2 });
stub('../server/ai/viewers/engine', { activeViewerCount: () => 0 });
class FixtureSocket extends EventEmitter { close() {} }
FixtureSocket.Server = EventEmitter;
stub('ws', FixtureSocket);
const reads = [], logins = [];
const FIXTURE_ROBOTS = ['42', '43', '44', '51', '52', '53', '54', '77', '81', '100', '131', '333'];
let nextLogin = { token: 'new-fixture-token', robots: ['77'] };
let mode = 'normal';
let rejectPage = null, holdProvider = null;
const holdNext = (path, token) => {
    let enter, release;
    const entered = new Promise(r => { enter = r; });
    const waiting = new Promise(r => { release = r; });
    holdProvider = { path, token, enter, waiting };
    let deadline;
    return {
        entered: Promise.race([entered, new Promise((_, reject) => {
            deadline = setTimeout(() => reject(new Error('expected a delayed local provider attempt')), 2500);
        })]).finally(() => clearTimeout(deadline)),
        release,
    };
};
const holdNextPage = token => holdNext('/v1/robot_page_load', token);
const pageOf = (robotId, count) => ({
    robots: [{ robots: [{ robot_id: robotId, robot_name: `Fixture robot ${robotId}`, status: 'online', viewers: count }] }],
    chat_service: { host: 'chat.example.invalid', port: 443 },
    rtc_sfu: { host: 'video.example.invalid', port: 443 },
    title_data: { owner_id: '7', owner_name: 'fixture-user', robot_name: `Fixture robot ${robotId}` },
});
https.request = (options, respond) => {
    assert.equal(options.hostname, 'api.robotstreamer.com', 'the fixture can only stand in for RobotStreamer');
    const req = new EventEmitter();
    let body;
    req.write = (data) => { body = JSON.parse(data); };
    req.destroy = (err) => req.emit('error', err);
    req.end = () => queueMicrotask(async () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        let answer;
        switch (options.path) {
        case '/v1/robot_page_load': {
            reads.push([body.token, String(body.robot_id)]);
            if (String(body.robot_id) === rejectPage) { res.statusCode = 502; answer = {}; break; }
            if (mode === 'empty') { answer = { robots: [] }; break; }
            if (mode === 'provider-error') { answer = { status: false, robots: [] }; break; }
            const viewer = String(body.robot_id) === '131' ? 9 : String(body.robot_id) === '100' ? 0 : String(body.robot_id) === '333' ? undefined : 2;
            answer = pageOf(body.robot_id, viewer);
            if (mode === 'missing') delete answer.robots;
            if (mode === 'malformed') answer.robots = [{ robots: [{ viewers: 2 }] }];
            if (mode === 'positive') answer.robots[0].robots[0].viewers = 6;
            break;
        }
        case '/v1/login':
            logins.push(options.path);
            answer = { status: 'ok', token: nextLogin.token, user_name: 'fixture-user', user_id: nextLogin.userId ?? 7 };
            break;
        case '/v1/get_user_settings': {
            // The account roster comes from the signed-in settings (main's #1668); other tokens own every fixture robot.
            logins.push(options.path);
            const robots = body.token === nextLogin.token ? nextLogin.robots : FIXTURE_ROBOTS;
            answer = robots === null ? { status: false, robots: [] } : { robots: robots.map(robot_id => ({ robot_id })) };
            break;
        }
        default: throw new Error('unexpected fixture endpoint ' + options.path);
        }
        if (holdProvider?.path === options.path && (holdProvider.token === undefined || holdProvider.token === body.token)) {
            const hold = holdProvider;
            holdProvider = null;
            hold.enter();
            await hold.waiting;
        }
        respond(res);
        res.emit('data', JSON.stringify(answer));
        res.emit('end');
    });
    return req;
};

const rs = require('../server/integrations/robotstreamer-service');
const totals = require('../server/streaming/viewer-totals');
const { viewerPlaces } = require('../server/streaming/viewer-places');
const originalNow = Date.now;
let now = 1_750_000_000_000;
const fakeStreams = new Map();
let server;
function newWindow() { now += 60001; reads.length = 0; }
async function fill() {
    for (let i = rs._rsOutbound.hits.length; i < rs._rsOutbound.MAX; i++) await rs.robotPageLoad('quota-fixture', String(2000 + i));
}
async function call(method, path, body) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/robotstreamer' + path, {
        method, headers: { 'content-type': 'application/json', 'x-fixture-user': '1' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, retry: res.headers.get('retry-after'), body: await res.json() };
}
const unavailable = (r, after) => {
    assert.equal(r.status, 429, JSON.stringify(r.body));
    assert.equal(r.body.code, 'robotstreamer.capacity');
    assert.equal(r.retry, String(after));
    assert.equal(r.body.retry_after_seconds, after);
};

(async () => {
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare("INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1,'fixture','Fixture','fixture@example.invalid','x','streamer')").run();
    const slot = async (slug) => Number((await raw.prepare('INSERT INTO managed_streams (user_id, slug, title, stream_key) VALUES (1, ?, ?, ?) RETURNING id').run(slug, slug, 'fixture-' + slug)).lastInsertRowid);
    const primary = await slot('primary'), cold = await slot('cold'), off = await slot('off'), start = await slot('live');
    const put = (id, fields) => db.upsertRobotStreamerIntegration(1, fields, id);
    const snapshot = (id) => db.getRobotStreamerIntegrationBySlot(1, id);
    await put(primary, { token: 'old-fixture-token', robot_id: '42', enabled: 1, mirror_chat: 1, owner_name: 'Old fixture', chat_url: 'wss://chat.example.invalid/', rtc_sfu_url: 'wss://video.example.invalid/' });
    await put(cold, { token: 'cold-token', robot_id: '43', enabled: 1, mirror_chat: 1 });
    await put(off, { token: 'off-token', enabled: 0, mirror_chat: 0 });
    await put(start, { token: 'start-token', robot_id: '44', enabled: 1, mirror_chat: 1 });
    for (const [id, managed_stream_id] of [[90, off], [91, start], [92, primary]]) {
        fakeStreams.set(id, { id, managed_stream_id, user_id: 1, protocol: 'webrtc', is_live: true });
    }
    db.getStreamById = async (id) => fakeStreams.get(id);
    db.getLiveStreamsByUserId = async (id) => [...fakeStreams.values()].filter((stream) => stream.user_id === id);
    const app = express();
    app.use(express.json());
    const routes = require('../server/integrations/routes');
    app.use('/api/robotstreamer', routes);
    // Main's #1848 keeps robot lists 5 minutes and sign-ins at 10 a minute per person. A case that
    // needs a real provider read (or more sign-ins than one bucket) starts cold with this.
    const coldCache = () => routes._resetRobotStreamerLimits();
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });

    Date.now = () => now;
    rs._rsOutbound.hits.length = 0;
    const saved = await snapshot(primary);
    const int = (slotId) => `/integration?managed_stream_id=${slotId}`;
    const at = (slotId, fields = {}) => ({ managed_stream_id: slotId, ...fields });
    const warm = await call('GET', int(primary));
    assert.equal(warm.status, 200);
    assert(warm.body.integration.available_robots.some(robot => robot.robot_id === '42'));
    assert.equal(warm.body.integration.robot_list_available, true);
    assert.equal(reads.length, 1);
    await fill();
    assert.equal(reads.length, 30);
    // A reload inside 5 minutes answers the cached list and spends no outbound attempt (main's #1848).
    const cachedGet = await call('GET', int(primary));
    assert.equal(cachedGet.status, 200);
    assert.deepStrictEqual(cachedGet.body.integration.available_robots, warm.body.integration.available_robots);
    assert.equal(reads.length, 30);
    // At capacity the account's robots still come from its settings; only their status waits for capacity.
    coldCache();
    const busyGet = await call('GET', int(primary));
    assert.equal(busyGet.status, 200);
    assert.equal(busyGet.body.integration.robot_list_available, true);
    assert(busyGet.body.integration.available_robots.some(robot => robot.robot_id === '42'), 'the account roster stays usable at capacity');
    assert(busyGet.body.integration.available_robots.every(robot => robot.status === 'unknown'), 'a refused status read is unknown, not offline');
    unavailable(await call('POST', '/integration/validate', at(primary, { robot_input: '42' })), 60);
    // Main's rule: the settings read never waits on or fails for the roster; busy says the list is not available.
    const coldGet = await call('GET', int(cold));
    assert.equal(coldGet.status, 200);
    assert.equal(coldGet.body.integration.robot_id, '43');
    assert.equal(coldGet.body.integration.robot_list_available, false, 'busy is not a confirmed empty roster');
    assert.deepStrictEqual(coldGet.body.integration.available_robots, []);
    assert(!Object.hasOwn(coldGet.body.integration, 'token'));

    unavailable(await call('PUT', '/integration', at(primary, { robot_input: '77', token: 'new-fixture-token' })), 60);
    assert.deepStrictEqual(await snapshot(primary), saved);
    const loginsBefore = logins.length;
    unavailable(await call('POST', '/integration/login', at(primary, { user_name: 'fixture', password: 'fixture-only' })), 60);
    assert.deepStrictEqual(await snapshot(primary), saved, 'a refused one-robot relink cannot replace the token, robot, endpoints or settings');
    assert.deepStrictEqual(logins.slice(loginsBefore), ['/v1/login', '/v1/get_user_settings']);

    // A submitted token is always checked again (main's #1668), so at capacity it is refused and nothing changes.
    unavailable(await call('PUT', '/integration', at(primary, { robot_input: '42', token: 'old-fixture-token', enabled: 1, mirror_chat: 1 })), 60);
    assert.deepStrictEqual(await snapshot(primary), saved);
    const noop = await call('PUT', '/integration', at(primary, { robot_input: '42', enabled: 1, mirror_chat: 1 }));
    assert.equal(noop.status, 200);
    assert.deepStrictEqual(await snapshot(primary), saved, 'an unchanged save does not rewrite the row');
    assert.equal((await call('PUT', '/integration', at(cold, { robot_input: '43', mirror_chat: false }))).status, 200);
    assert.equal((await snapshot(cold)).mirror_chat, 0);
    assert.equal((await call('PUT', '/integration', at(off, { enabled: false }))).status, 200);
    assert.equal((await call('POST', '/restream/start', { stream_id: 90 })).status, 400, 'disabled Start is rejected locally');
    unavailable(await call('POST', '/restream/start', { stream_id: 91 }), 60);
    assert.equal(rs.chatBridges.has(91), false);
    fakeStreams.set(93, { id: 93, managed_stream_id: cold, user_id: 1, protocol: 'webrtc', is_live: true });
    unavailable(await call('POST', '/restream/start', { stream_id: 93 }), 60);
    assert.equal(relayStarts, 0, 'neither chat+video nor video-only Start launches without its required address');
    const relaySession = { streamId: 800, token: 'relay-fixture', robotId: '87', rtcSfuUrl: 'wss://cached.example.invalid/' };
    {
        // The restored relay instance uses the real service's budget, not the test's UI-facing relay double.
        assert.equal(await actualRelay._rtcSfuUrl(relaySession), 'wss://cached.example.invalid/');
        relaySession.rtcSfuUrl = null;
        await assert.rejects(actualRelay._rtcSfuUrl(relaySession), (err) => err.code === 'robotstreamer.capacity' && err.retryAfter === 60);
        actualRelay._sourceLiveOverride = async () => true;
        Object.assign(relaySession, { stopped: false, restarts: 0 });
        // Main's #2128 review: only the stream's own session restarts, so the fixture session is the stream's.
        actualRelay.sessions.set(relaySession.streamId, relaySession);
        await actualRelay._scheduleRestart(relaySession, 'fixture capacity', { wait: 60000 });
        try {
            assert.equal(relaySession.nextRestartAt, now + 60000);
            assert.equal(relaySession.restarts, 0, 'only a real restart attempt counts, not a capacity wait');
        } finally { clearTimeout(relaySession.restartTimer); relaySession.restartTimer = null; actualRelay.sessions.delete(relaySession.streamId); }
    }
    assert.equal((await call('POST', '/restream/start', { stream_id: 92 })).status, 200, 'a saved chat endpoint can start at capacity');
    assert.equal((await call('POST', '/restream/start', { stream_id: 92 })).status, 200, 'a repeated Start uses the existing bridge');
    assert.equal(reads.length, 30, 'refusals, disabled Start and unchanged settings spent no outbound attempts');
    now += 44000;
    unavailable(await call('POST', '/integration/validate', at(start)), 16);

    newWindow();
    assert.equal((await call('POST', '/restream/start', { stream_id: 91 })).status, 200, 'fresh capacity starts chat');
    assert.equal(rs.chatBridges.has(91), true);
    assert.equal((await call('POST', '/restream/start', { stream_id: 93 })).status, 200, 'video-only retries its address after capacity recovers');
    assert.equal(rs.chatBridges.has(93), false, 'disabled chat stays disabled when video starts');
    assert.equal(await actualRelay._rtcSfuUrl(relaySession), 'wss://video.example.invalid:443/');
    const countBeforeCachedRelay = reads.length;
    assert.equal(await actualRelay._rtcSfuUrl(relaySession), 'wss://video.example.invalid:443/');
    assert.equal(reads.length, countBeforeCachedRelay, 'the relay’s own verified address is reusable without calling the provider');
    const relink = await call('POST', '/integration/login', at(primary, { user_name: 'fixture', password: 'fixture-only' }));
    assert.equal(relink.status, 200, JSON.stringify(relink.body));
    const linked = await snapshot(primary);
    assert.equal(linked.token, 'new-fixture-token');
    assert.equal(linked.robot_id, '77');
    assert(!Object.hasOwn(relink.body.integration, 'token'));
    assert.equal(relink.body.available_robots[0].viewers, 2, 'Login does not replace verified viewers with fabricated zero');
    assert.deepEqual(relink.body.available_robots, relink.body.integration.available_robots);
    if (rs._startingStreams.has(92)) await rs._startingStreams.get(92);
    assert.equal(rs.chatBridges.get(92)?.robotId, '77', 'successful relink switches the active bridge to the new binding');
    // Main's rule: an unreadable roster is said (robot_list_available false), and the same account keeps its robot.
    nextLogin = { token: 'pending-fixture', robots: null };
    const failedRoster = await call('POST', '/integration/login', at(primary, { user_name: 'fixture', password: 'fixture-only' }));
    assert.equal(failedRoster.status, 200, JSON.stringify(failedRoster.body));
    assert.equal(failedRoster.body.robot_list_available, false, 'a refused roster is not an empty account');
    assert.deepStrictEqual(failedRoster.body.available_robots, []);
    assert.equal(failedRoster.body.binding_changed, false);
    assert.equal((await snapshot(primary)).robot_id, '77', 'the same account keeps its robot while the roster is unreadable');
    nextLogin = { token: 'pending-fixture', robots: ['70', '71'] };
    const pending = await call('POST', '/integration/login', at(primary, { user_name: 'fixture', password: 'fixture-only' }));
    assert.equal(pending.status, 200);
    assert.equal(pending.body.robot_count, 2);
    assert.equal(pending.body.changed, false, 'a sign-in that changes nothing does not rewrite the row');
    assert.deepEqual(pending.body.available_robots.map(r => r.viewers), [2, null], 'only the robot page proves a viewer count; a listed identity alone does not');
    console.log('RobotStreamer routes: 429/retry, binding preservation and recovery, cached and no-op paths passed');

    newWindow();
    const renewal = await slot('renewal'), saveRace = await slot('save-race'), deleteRace = await slot('delete-race'), videoOnly = await slot('video-only');
    await put(renewal, { token: 'expiring-fixture', robot_id: '100', owner_id: '7', enabled: 1, mirror_chat: 0 });
    nextLogin = { token: 'renewed-fixture', robots: ['100', '333'] };
    const renewed = await call('POST', '/integration/login', at(renewal, { user_name: 'fixture', password: 'fixture-only' }));
    assert.equal(renewed.status, 200);
    assert.equal(renewed.body.integration.robot_id, '100', 'verified same owner keeps its still-listed selection');
    assert.equal(renewed.body.integration.enabled, true);
    assert.equal(renewed.body.integration.mirror_chat, false);
    assert.deepEqual(renewed.body.available_robots.map(r => r.viewers), [0, null], 'checked zero and unknown stay distinct');
    assert.equal(renewed.body.changed, true);
    assert.equal(renewed.body.binding_changed, false, 'a renewed token for the same robot is not a new binding');
    const fresh = await snapshot(renewal);
    nextLogin = { token: 'renewed-fixture', robots: ['100', '333'] };
    const same = await call('POST', '/integration/login', at(renewal, { user_name: 'fixture', password: 'fixture-only' }));
    assert.equal(same.body.changed, false);
    assert.deepEqual(await snapshot(renewal), fresh);
    nextLogin = { token: 'renewed-fixture', robots: ['333', '88'] };
    const absent = await call('POST', '/integration/login', at(renewal, { user_name: 'fixture', password: 'fixture-only' }));
    assert.equal(absent.body.integration.robot_id, '100', 'the same account keeps its saved robot (main: preserve the saved target)');
    assert.equal(absent.body.integration.enabled, true);
    nextLogin = { token: 'unknown-count-fixture', robots: ['333'] };
    const unknown = await call('POST', '/integration/login', at(renewal, { user_name: 'fixture', password: 'fixture-only' }));
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.available_robots[0].viewers, null, 'even a successful binding may not know a viewer count');
    nextLogin = { token: 'different-owner-fixture', userId: 8, robots: ['333', '82'] };
    const other = await call('POST', '/integration/login', at(renewal, { user_name: 'fixture', password: 'fixture-only' }));
    assert.equal(other.status, 200);
    assert.equal(other.body.integration.robot_id, '', 'an overlapping robot id alone does not establish same-account renewal');

    for (const [streamId, slotId, token, robot] of [[94, saveRace, 'late-save', '51'], [95, deleteRace, 'late-delete', '52'], [96, videoOnly, 'video-only', '53']]) {
        await put(slotId, { token, robot_id: robot, owner_id: '7', enabled: 1, mirror_chat: 0 });
        fakeStreams.set(streamId, { id: streamId, managed_stream_id: slotId, user_id: 1, protocol: 'webrtc', is_live: true });
    }
    {
        const hold = holdNextPage('late-save');
        const inflight = call('POST', '/restream/start', { stream_id: 94 });
        await hold.entered;
        let reply;
        try { reply = await call('PUT', '/integration', at(saveRace, { token: 'replacement', robot_input: '54', enabled: true, mirror_chat: false })); }
        finally { hold.release(); }
        assert.equal(reply.status, 200);
        assert.equal((await inflight).status, 503, 'the superseded Start may not claim success from the new robot');
        if (rs._startingStreams.has(94)) await rs._startingStreams.get(94);
        assert.equal((await snapshot(saveRace)).token, 'replacement');
        assert.equal((await snapshot(saveRace)).robot_id, '54');
        assert.deepEqual(relayHistory.filter(([stream]) => stream === 94), [[94, '54']], 'only the saved replacement starts');
    }
    {
        const hold = holdNextPage('late-delete');
        const inflight = call('POST', '/restream/start', { stream_id: 95 });
        await hold.entered;
        let reply;
        try { reply = await call('DELETE', int(deleteRace)); }
        finally { hold.release(); }
        assert.equal(reply.status, 200);
        assert.equal((await inflight).status, 503);
        assert.ok(!(await snapshot(deleteRace)), 'a late discovery response never recreates a deleted binding');
        assert.equal(relayHistory.some(([stream]) => stream === 95), false);
    }
    rejectPage = '53';
    assert.equal((await call('POST', '/restream/start', { stream_id: 96 })).status, 503, 'video-only discovery failure is not success');
    assert.equal(fakeRelay.status(96), null);
    rejectPage = null;
    assert.equal((await call('POST', '/restream/start', { stream_id: 96 })).status, 200);
    assert.equal(fakeRelay.status(96)?.robot_id, '53');
    console.log('RobotStreamer login, start/save/delete ordering, video-only refusal and recovery passed');

    // Every delayed response is built before being held at the inert provider boundary.
    // Separate slots never supersede each other. Server state, not reply order, wins.
    const intentSlot = await slot('settings-intent'), adjacent = await slot('settings-adjacent');
    await put(intentSlot, { token: 'read-initial', robot_id: '131', enabled: 1, mirror_chat: 0 });
    await put(adjacent, { token: 'adjacent-slot', robot_id: '81', enabled: 1, mirror_chat: 0 });
    // Main's #1669: Validate records a count only as a measurement of the slot's live broadcast. An RTMP
    // source with chat mirroring off starts no relay or bridge, so the slot's provider calls stay the ones below.
    fakeStreams.set(97, { id: 97, managed_stream_id: intentSlot, user_id: 1, protocol: 'rtmp', is_live: true, started_at: new Date(now - 1000).toISOString() });
    const loginBody = { user_name: 'fixture', password: 'fixture-only' };
    const confirmCurrentCount = async (changed) => {
        const reply = await changed;
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
        assert.equal((await call('POST', '/integration/validate', at(intentSlot))).status, 200);
        return reply;
    };
    const superseded = async (path, token, begin, newer) => {
        const hold = holdNext(path, token);
        const pending = begin();
        await hold.entered;
        try { assert.equal((await newer()).status, 200); }
        finally { hold.release(); }
        const stale = await pending;
        assert.equal(stale.status, 409, JSON.stringify(stale.body));
        assert.equal(stale.body.code, 'robotstreamer.settings_changed');
        assert.equal(stale.body.integration, undefined);
    };
    newWindow();
    nextLogin = { token: 'old-login', robots: ['77'] };
    await superseded('/v1/login', undefined,
        () => call('POST', '/integration/login', at(intentSlot, loginBody)),
        () => confirmCurrentCount(call('PUT', '/integration', at(intentSlot, { token: 'new-save', robot_input: '100' }))));
    assert.equal((await snapshot(intentSlot)).token, 'new-save', 'late Login does not replace Save');
    assert.equal(rs.getRsViewerCount(1, intentSlot), 0, 'verified zero remains after a stale Login');
    nextLogin = { token: 'new-login', robots: ['131', '100'] };
    await superseded('/v1/robot_page_load', 'old-save',
        () => call('PUT', '/integration', at(intentSlot, { token: 'old-save', robot_input: '51' })),
        () => confirmCurrentCount(call('POST', '/integration/login', at(intentSlot, loginBody))));
    assert.equal((await snapshot(intentSlot)).token, 'new-login', 'late Save does not replace Login');
    assert.equal((await snapshot(intentSlot)).robot_id, '100', 'the same account keeps its robot');
    assert.equal(rs.getRsViewerCount(1, intentSlot), 0);
    {
        // Main's rule for a late settings read: it answers the current row, without the older binding's roster.
        coldCache();
        const hold = holdNextPage('new-login');
        const pending = call('GET', int(intentSlot));
        await hold.entered;
        try { assert.equal((await call('PUT', '/integration', at(intentSlot, { token: 'replace-get', robot_input: '100' }))).status, 200); }
        finally { hold.release(); }
        const late = await pending;
        assert.equal(late.status, 200, JSON.stringify(late.body));
        assert.equal(late.body.integration.robot_id, '100');
        assert.equal(late.body.integration.robot_list_available, null, 'a late roster is not attached to the newer binding');
        assert.deepStrictEqual(late.body.integration.available_robots, []);
    }
    await superseded('/v1/robot_page_load', 'replace-get',
        () => call('POST', '/integration/validate', at(intentSlot)),
        () => confirmCurrentCount(call('PUT', '/integration', at(intentSlot, { token: 'replace-validate', robot_input: '131' }))));
    assert.equal(rs.getRsViewerCount(1, intentSlot), 9, 'late zero cannot overwrite the new binding');
    const held = holdNextPage('replace-validate');
    const earlier = call('POST', '/integration/validate', at(intentSlot));
    await held.entered;
    try {
        mode = 'positive';
        assert.equal((await call('POST', '/integration/validate', at(intentSlot))).status, 200);
    } finally { held.release(); mode = 'normal'; }
    assert.equal((await earlier).status, 409, 'an older Validate for the same binding cannot overwrite a fresher sample');
    assert.equal(rs.getRsViewerCount(1, intentSlot), 6);
    for (const roster of ['missing', 'malformed', 'provider-error', 'empty']) {
        mode = roster;
        const result = await call('POST', '/integration/validate', at(intentSlot));
        if (roster === 'provider-error') assert.equal(result.status, 400);
        else {
            // The list comes from the account's settings; an unreadable robot page leaves its status unknown.
            assert.equal(result.status, 200);
            assert.equal(result.body.integration.robot_list_available, true);
            assert.equal(result.body.integration.available_robots.find(robot => robot.robot_id === '131')?.status, 'unknown');
        }
        assert.equal(rs.getRsViewerCount(1, intentSlot), 6, roster + ' did not provide a fresh count');
    }
    mode = 'normal';
    coldCache();
    const independent = holdNextPage('replace-validate');
    const read = call('GET', int(intentSlot));
    await independent.entered;
    try { assert.equal((await call('DELETE', int(adjacent))).status, 200); }
    finally { independent.release(); }
    assert.equal((await read).status, 200, 'another slot does not cancel an in-flight read');
    nextLogin = { token: 'after-delete', robots: ['77'] };
    await superseded('/v1/login', undefined,
        () => call('POST', '/integration/login', at(intentSlot, loginBody)),
        () => call('DELETE', int(intentSlot)));
    assert.ok(!(await snapshot(intentSlot)));
    assert.equal(rs.getRsViewerCount(1, intentSlot), null);
    nextLogin = { token: 'after-delete', robots: ['77'] };
    assert.equal((await call('POST', '/integration/login', at(intentSlot, loginBody))).status, 200);
    assert.equal((await snapshot(intentSlot)).token, 'after-delete', 'genuine new Login after Delete is allowed');

    newWindow();
    const originalStart = rs.startForStream;
    try {
        rs.startForStream = async stream => {
            const row = await rs.getIntegrationForStream(stream);
            fakeRelay.start(stream, row);
            return row.mirror_chat ? {} : null;
        };
        for (const [streamId, slotId] of [[91, start], [96, videoOnly]]) {
            assert.equal((await snapshot(slotId)).mirror_chat, streamId === 91 ? 1 : 0);
            for (relayPhase of ['starting', 'restarting', 'live', 'failed']) {
                const reply = await call('POST', '/restream/start', { stream_id: streamId });
                assert.equal(reply.status, relayPhase === 'failed' ? 503 : 200, JSON.stringify(reply.body));
                assert.equal(reply.body.status?.state, relayPhase === 'failed' ? undefined : relayPhase);
            }
        }
    } finally { relayPhase = 'starting'; rs.startForStream = originalStart; }
    console.log('RobotStreamer real router: stale Login/Save/Delete/GET/Validate, binding count, roster distinction, and both relay phase matrices passed');


    newWindow();
    coldCache();
    mode = 'provider-error';
    const invalidRoster = await call('GET', int(start));
    assert.equal(invalidRoster.status, 200);
    assert(invalidRoster.body.integration.available_robots.every(robot => robot.status === 'unknown'));
    coldCache();
    mode = 'empty';
    const empty = await call('GET', int(start));
    assert.equal(empty.status, 200);
    assert.equal(empty.body.integration.robot_list_available, true);
    assert.equal((await call('GET', int(start))).body.integration.robot_list_available, true);
    assert.equal(reads.length, 2, 'a cold roster read asks RobotStreamer inside the shared budget; a reload inside 5 minutes does not (main #1848)');
    mode = 'normal';

    newWindow();
    rs.chatBridges.clear();
    for (let i = 100; i <= 131; ++i) rs.chatBridges.set(i, {
        userId: i, robotId: String(i), token: 'poll-fixture-' + i, managedStreamId: i, stopped: false,
    });
    // Main's #1669 polls a bridge only while its slot still saves that token and robot; each fixture bridge's slot does.
    const savedForStream = rs.getIntegrationForStream;
    rs.getIntegrationForStream = async (stream) => {
        const bridge = rs.chatBridges.get(stream.id);
        return bridge && { enabled: 1, mirror_chat: 1, token: bridge.token, robot_id: bridge.robotId, managed_stream_id: bridge.managedStreamId };
    };
    rejectPage = '101';
    await rs._pollRsViewers();
    assert.equal(reads.length, 30, 'one real batch cannot exceed the global outbound ceiling');
    assert.equal(rs.getRsViewerCount(100, 100), 0);
    assert.equal(rs.getRsViewerCount(101, 101), null);
    const stream31 = { id: 131, user_id: 131, managed_stream_id: 131, viewer_count: 1, started_at: new Date(now - 1000).toISOString() };
    assert.equal(rs.getRsViewerCount(131, 131), null);
    const partial = await totals.forStream(stream31);
    assert.deepStrictEqual(partial, { native: 2, external: 4, ai: 0, total: 6, complete: false });
    assert.equal(viewerPlaces({ rs: { viewer_count: null } }).places[1].count, null);
    assert.equal(viewerPlaces({ rs: { viewer_count: 0 } }).places[1].count, 0);
    now += 45000;
    await rs._pollRsViewers();
    assert.equal(reads.length, 30, 'a full follow-up tick is not a request and does not skip the next bridge');
    rs.chatBridges.delete(130);
    newWindow();
    await rs._pollRsViewers();
    assert.equal(reads.length, 30);
    assert.deepStrictEqual(reads[0], ['poll-fixture-131', '131'], 'removing the next bridge must not starve its successor');
    assert.equal(rs.getRsViewerCount(131, 131), 9);
    assert.deepStrictEqual(await totals.forStream(stream31), { native: 2, external: 13, ai: 0, total: 15, complete: true });
    now += 120001;
    assert.equal(rs.getRsViewerCount(131, 131), null);
    assert.equal((await totals.forStream(stream31)).complete, false);
    assert.equal(rs._extractRobotViewers(pageOf('different', 9), '131'), null);
    assert.equal(rs._extractRobotViewers(pageOf('131', undefined), '131'), null);
    assert.equal(rs._extractRobotViewers(pageOf('131', 0), '131'), 0);
    newWindow();
    rejectPage = null;
    rs.chatBridges.clear();
    rs.chatBridges.set(100, { userId: 100, robotId: '100', token: 'poll-fixture-100', managedStreamId: 100, stopped: false });
    rs.setRsViewerCount(100, 6, 100);
    mode = 'provider-error';
    await rs._pollRsViewers();
    assert.equal(rs.getRsViewerCount(100, 100), 6, 'a logical refusal preserves the fresh sample like an HTTP refusal');
    mode = 'normal';
    rejectPage = '100';
    await rs._pollRsViewers();
    assert.equal(rs.getRsViewerCount(100, 100), 6, 'HTTP refusal also keeps a fresh sample');
    rejectPage = null;
    mode = 'empty';
    await rs._pollRsViewers();
    assert.equal(rs.getRsViewerCount(100, 100), null, 'successful absence is unknown, not refusal or zero');
    mode = 'normal';
    await rs._pollRsViewers();
    assert.equal(rs.getRsViewerCount(100, 100), 0, 'a fresh verified zero can replace the unknown reading');
    // merge-1669-poll: a bridge whose slot now saves another robot is not read, so it spends none of the shared budget.
    newWindow();
    rs.clearRsViewerCount(100, 100);
    rs.getIntegrationForStream = async () => ({ enabled: 1, mirror_chat: 1, token: rs.chatBridges.get(100).token, robot_id: '999' });
    const hitsBefore = rs._rsOutbound.hits.length;
    await rs._pollRsViewers();
    assert.equal(reads.length, 0, 'merge-1669-poll: a replaced binding makes no RobotStreamer call');
    assert.equal(rs._rsOutbound.hits.length, hitsBefore, 'merge-1669-poll: and uses no outbound capacity');
    assert.equal(rs.getRsViewerCount(100, 100), null, 'merge-1669-poll: and records no count for the old robot');
    rs.getIntegrationForStream = savedForStream;
    console.log('RobotStreamer polling: fair rotation, failed/removed bridges, real zero, stale/unknown counts and known subtotal passed');
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(async () => {
    Date.now = originalNow;
    if (server) await new Promise(resolve => server.close(resolve));
    await globalThis.__ovLiveTestDbClose?.();
});
