'use strict';
// Plan 49 (MEDIA-05): a restream row reports its current attempt. Every run gets a newer attempt number, a callback
// from an earlier run never certifies the newer one, an answer read before the one on screen or before the streamer's
// Start/Stop is never drawn (even when the poll after the action fails), the Go Live panel keeps its destination list
// and relay state on its own slot, Stop or End cancels a start still preparing its ingest, and a platform report read
// before an attempt was confirmed never downgrades it. Fake FFmpeg, synthetic records, no I/O beyond loopback.
//
//   node test/restream-current-attempt.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const express = require('express');

childProcess.spawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stdout.destroy = () => {};
    proc.stderr = new EventEmitter(); proc.stderr.destroy = () => {};
    proc.stdin = { end() {}, destroy() {} };
    proc.killed = false;
    proc.kill = () => { proc.killed = true; return true; };
    return proc;
};
process.env.NODE_ENV = 'test';
console.log = () => {}; console.warn = () => {}; console.error = () => {};
const say = (t) => process.stdout.write(`${t}\n`);
// A request nobody answers would let the event loop drain and exit 0 halfway: that is a failure.
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { process.stderr.write('restream-current-attempt: stopped before the end\n'); process.exitCode = 1; } });

const DESTS = {
    5: { id: 5, user_id: 23, managed_stream_id: 1, platform: 'twitch', enabled: 1, auto_start: 1, server_url: 'rtmp://ingest.example/app', stream_key: 'k5', channel_url: 'https://www.twitch.tv/fixture' },
    6: { id: 6, user_id: 23, managed_stream_id: 1, platform: 'custom', enabled: 1, auto_start: 1, server_url: 'rtmp://ingest2.example/app', stream_key: 'k6' },
};
const saved = (p, exports) => { const id = require.resolve(p); require.cache[id] = { id, filename: id, loaded: true, exports }; };
saved('../server/db/database', {
    getLiveStreamsByUserId: async (id) => id === 23 ? [{ id: 901, managed_stream_id: 1 }, { id: 902, managed_stream_id: 2 }] : [],
    clearRestreamDestinationCooldown: async () => {},
    getRestreamDestinationById: async (id) => DESTS[id] || null,
    getRestreamDestinationsForSlot: async (_u, slot) => Object.values(DESTS).filter((d) => d.managed_stream_id === slot),
    getStreamById: async (id) => id === 901 ? { id: 901, user_id: 23, managed_stream_id: 1, title: 'Fixture' } : null,
    getPlatformConnection: async (_u, platform) => platform === 'twitch' ? { id: 77, platform } : null,
    updateRestreamDestination: async () => {},
    getSetting: async () => null,
});
saved('../server/auth/auth', { requireAuth(req, _res, next) { req.user = { id: 23 }; next(); } });
saved('../server/openre/authority', { slotIsOpenre: async () => false });
saved('../server/integrations/rs-passthrough-relay', { status: () => null });
saved('../server/integrations/chat-relay-service', {});
const manager = require('../server/streaming/restream-manager');
const router = require('../server/streaming/restream-routes');
// The linked account's ingest refresh (YouTube creates a broadcast here): it answers when the test says so.
let ingest = null;
require('../server/integrations/platform-oauth').resolveIngestForConnection = () => new Promise((resolve) => { ingest = resolve; });

const progress = (proc) => proc.stdout.emit('data', Buffer.from('frame=5\nout_time_us=200000\nprogress=continue\n'));
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const session = (streamId, destId) => ({
    key: `${streamId}:${destId}`, streamId, destId, destination: DESTS[destId] || { platform: 'twitch' }, streamInfo: { protocol: 'webrtc' },
    status: 'starting', restartAttempts: 0, restartDelay: 10_000, restartTimer: null, stableTimer: null, process: null, dataTapCleanup: null,
});

(async () => {
    // ── Manager: each run is a newer attempt, and only the current run's callbacks count ──
    const events = [];
    manager.on('status-change', (e) => { if (e.streamId === 901) events.push(e); });
    const s = session(901, 5);
    manager.sessions.set(s.key, s);
    manager._spawnFFmpeg(s, ['-i', 'in.sdp', 'rtmp://ingest.example/app/key']);
    const first = s.process, firstAttempt = s.attempt;
    assert.ok(Number.isInteger(firstAttempt) && firstAttempt > 0, 'a run has an attempt');
    assert.equal(manager.getStreamStatus(901)[0].status, 'starting', 'pending until this run sends: not failure, not live');
    assert.equal(manager.getStreamStatus(901)[0].attempt, firstAttempt);
    progress(first);
    assert.deepEqual(events.map((e) => [e.status, e.attempt]), [['live', firstAttempt]], 'live names the run that proved it');

    // A reconnect: a new run, a newer attempt, pending again; the old run's late progress and exit certify nothing.
    s.status = 'starting';
    manager._spawnFFmpeg(s, ['-i', 'in.sdp', 'rtmp://ingest.example/app/key']);
    assert.ok(s.attempt > firstAttempt, 'a reconnect is a newer attempt');
    progress(first);
    first.emit('close', 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(events.length, 1, 'an earlier run\'s callback says nothing about the current attempt');
    const [now] = manager.getStreamStatus(901);
    assert.deepEqual([now.status, now.attempt], ['starting', s.attempt], 'still pending on the current attempt');
    progress(s.process);
    assert.deepEqual([events[1].status, events[1].attempt], ['live', s.attempt]);
    s.status = 'stopped'; clearTimeout(s.stableTimer); manager.sessions.clear();

    // ── Point 5: a platform report read before this attempt was confirmed never downgrades it ──
    const p5 = session(901, 5);
    manager.sessions.set(p5.key, p5);
    manager._spawnFFmpeg(p5, ['-i', 'in.sdp', 'rtmp://ingest.example/app/key']);
    // Twitch is asked while the new run is still pending; the run is confirmed before the "offline" answer lands.
    manager._fetchTwitchViewerCount = async () => { progress(p5.process); return { count: 0, platformLive: false }; };
    await manager._pollViewerCounts();
    assert.equal(p5.status, 'live', 'the run confirmed itself during the platform read');
    assert.equal(manager.getStreamStatus(901)[0].status, 'live', 'an "offline" read before the confirmation does not downgrade the new attempt');
    // The YouTube throttle keeps an old answer's fetchedAt fresh: it still is the old answer.
    manager._viewerCountCache.get(5).fetchedAt = Date.now();
    assert.equal(manager.getStreamStatus(901)[0].status, 'live', 'a refreshed fetchedAt does not make an old read new');
    // An "offline" read after the confirmation is about this attempt, and still counts.
    p5.liveAt -= 1000;
    manager._fetchTwitchViewerCount = async () => ({ count: 0, platformLive: false });
    await manager._pollViewerCounts();
    assert.equal(manager.getStreamStatus(901)[0].status, 'error', 'a platform read after the confirmation still flags an offline platform');
    p5.status = 'stopped'; clearTimeout(p5.stableTimer); manager.sessions.clear(); manager._viewerCountCache.clear();

    // ── Route: each stream's slot, the server's clock and the read's place in the server's order ──
    manager.sessions.set('901:5', { key: '901:5', streamId: 901, destId: 5, destination: { platform: 'twitch' }, status: 'live', attempt: 7, restartAttempts: 0 });
    const app = express(); app.use(express.json()); app.use('/api/restream', router);
    const http = app.listen(0, '127.0.0.1');
    await new Promise((r) => http.once('listening', r));
    const base = `http://127.0.0.1:${http.address().port}/api/restream`;
    const before = Date.now();
    const json = await (await fetch(`${base}/status`)).json();
    manager.sessions.clear();
    assert.deepEqual(json.slots, { 901: 1, 902: 2 });
    assert.ok(json.serverTime >= before && json.serverTime <= Date.now(), 'server clock');
    assert.equal(json.statuses[901][0].attempt, 7);
    assert.ok(json.boot === manager.boot && json.sample > 0, 'the answer says when the server read it');

    // ── Point 4: Stop or End cancels a start still preparing its ingest ──
    const preparing = manager.startRestream(901, DESTS[5], { protocol: 'rtmp', streamKey: 'sk' });
    await settle();
    assert.ok(ingest, 'the start is refreshing the ingest from the linked account');
    const stopAnswer = await (await fetch(`${base}/destinations/5/stop`, { method: 'POST' })).json();
    ingest({ server_url: 'rtmp://ingest.example/app', stream_key: 'fresh' });
    await settle();
    assert.equal(manager.sessions.size, 0, 'Stop during the ingest refresh: no session afterwards');
    assert.equal(await preparing, null, 'the cancelled start starts nothing');
    assert.ok(stopAnswer.boot === manager.boot && stopAnswer.sample > json.sample, 'Stop says when it took effect');
    assert.equal(manager._startTokens.size, 0);

    // End of the stream while an auto-start walks its destinations: neither the preparing one nor the next starts.
    manager._ingestRefreshedAt = new Map(); ingest = null;
    const walking = manager.autoStartForStream(901, 23, { protocol: 'rtmp', streamKey: 'sk' });
    await settle();
    assert.ok(ingest, 'the first destination is preparing');
    manager.stopAllForStream(901);
    ingest({ server_url: 'rtmp://ingest.example/app', stream_key: 'fresh' });
    await walking; await settle();
    assert.equal(manager.sessions.size, 0, 'End during the ingest refresh: nothing starts for the ended stream');
    assert.deepEqual([manager._startTokens.size, manager._streamRuns.size, manager._starting.size], [0, 0, 0], 'nothing left behind');
    http.close();

    // ── Page ──
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
    const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i + 1); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
    let panelSlot = 1, rsSlotStream = null, drawn = 0;
    const pending = [];
    const ctx = vm.createContext({
        Date, Number, Object, Map, Math, JSON, Promise, console,
        document: { getElementById: () => null },
        getActiveStreamState: () => ({ streamData: { managed_stream_id: panelSlot } }),
        broadcastState: { activeStreamId: 901, robotStreamer: { passthrough: true } },
        toast() {}, setRobotStreamerStatus() {}, setRsRestreamSlot() {}, updateRsRestreamSlotUI() {},
        stopRobotStreamerRestream: async () => {},
        getRsRestreamSlotStreamId: () => rsSlotStream,
        updateRestreamControlPanel: () => { drawn++; },
        api: (url, opts) => new Promise((resolve, reject) => pending.push({ url, method: opts?.method || 'GET', body: opts?.body, resolve, reject })),
    });
    ctx.window = ctx;
    vm.runInContext(cut('/** Client-side cache of loaded destinations', '/** Start polling')
        + cut('/** Stop RS restream and clear the slot */', '/** Ask the server to (re)start'), ctx);
    const run = (code) => vm.runInContext(code, ctx);
    // The newest request to `url` (the read an action sends after itself), or with `{ oldest: true }` the first one.
    const take = (url, { oldest = false } = {}) => {
        const hits = pending.map((p, i) => [p, i]).filter(([p]) => p.url === url);
        assert.ok(hits.length, `a request to ${url}`);
        return pending.splice((oldest ? hits[0] : hits[hits.length - 1])[1], 1)[0];
    };
    const shown = () => run('JSON.stringify(_lastRestreamStatuses)');

    // The bound slot's newest attempt only; no stream without a slot lends a row anything.
    const map = run('restreamStatusMap');
    const dests = [{ id: 5, managed_stream_id: 1 }, { id: 6, managed_stream_id: null }];
    const statuses = {
        901: [{ destId: 5, status: 'error', attempt: 3 }, { destId: 5, status: 'live', attempt: 9 }],
        902: [{ destId: 5, status: 'live', attempt: 12 }, { destId: 6, status: 'live', attempt: 13 }],
        903: [{ destId: 6, status: 'starting', attempt: 4 }],
    };
    const got = map(dests, statuses, { 901: 1, 902: 2, 903: null });
    assert.deepEqual([got[5].status, got[5].attempt], ['live', 9], 'slot 1\'s newest attempt; slot 2 lends nothing');
    assert.deepEqual([got[6].status, got[6].attempt], ['starting', 4], 'an unbound row only from a stream with no slot');
    assert.equal(map([{ id: 5, managed_stream_id: 2 }], { 901: statuses[901] }, { 901: 1 })[5], undefined, 'no borrowed badge: no status at all');
    // Point 3: an answer that names no slots, or a stream it gives no slot for, lends a row nothing.
    assert.deepEqual(Object.keys(map(dests, statuses, null)), [], 'no slots in the answer: no row borrows a sibling\'s Live or Stop');
    assert.deepEqual(Object.keys(map(dests, { 904: [{ destId: 6, status: 'live', attempt: 20 }] }, { 901: 1 })), [], 'a stream without a slot entry lends nothing');
    // Point 2: an attempt older than the newest one seen for the destination is an earlier run's.
    assert.equal(map(dests, { 901: [{ destId: 5, status: 'live', attempt: 20 }] }, { 901: 1 }, { 5: 40 })[5], undefined,
        'after Start made attempt 40, attempt 20 on the same slot is not this row\'s');

    // An older answer never lands on a newer one (by request, when the server gives no order).
    const older = run('pollRestreamStatus()'), newer = run('pollRestreamStatus()');
    pending[1].resolve({ statuses: { 901: [{ destId: 5, status: 'live', attempt: 9 }] }, slots: { 901: 1 }, serverTime: Date.now() + 60_000 });
    pending.splice(1, 1);
    await newer;
    take('/restream/status', { oldest: true }).resolve({ statuses: { 901: [{ destId: 5, status: 'error', attempt: 3 }] }, slots: { 901: 1 }, serverTime: Date.now() });
    await older;
    assert.equal(drawn, 1, 'the older answer is not drawn');
    assert.equal(run('_lastRestreamStatuses')[901][0].attempt, 9, 'the newer attempt stays on screen');
    const skew = run('_restreamClockSkewMs');
    assert.ok(skew > 59_000 && skew <= 60_000, `countdowns follow the server clock (${skew})`);

    // Point 2, reversed sampling: the poll sent first was read later by the server. Its answer is the newer one.
    run(`_restreamDestinations = ${JSON.stringify([{ id: 5, managed_stream_id: 1, enabled: 1 }])}`);
    const B = 1_700_000_000_000;
    const answer = (sample, list) => ({ boot: B, sample, statuses: { 901: list }, slots: { 901: 1 }, robotstreamer: {}, serverTime: Date.now() });
    const sentFirst = run('pollRestreamStatus()'), sentSecond = run('pollRestreamStatus()');
    const [first1, second1] = pending.splice(0, 2);
    first1.resolve(answer(12, [{ destId: 5, status: 'live', attempt: 20 }]));
    await sentFirst;
    second1.resolve(answer(11, [{ destId: 5, status: 'starting', attempt: 20 }]));
    await sentSecond;
    assert.equal(run('_lastRestreamStatuses')[901][0].status, 'live', 'an answer read earlier never replaces one read later, whatever order they were sent in');

    // Point 2, Stop intent with a failed corrective read: a poll read before the Stop lands after it.
    const stale = run('pollRestreamStatus()');
    const stopping = run('stopRestreamDest(5)');
    take('/restream/destinations/5/stop').resolve({ ok: true, boot: B, sample: 30 });
    await settle();
    take('/restream/status').reject(new Error('offline'));        // the corrective read fails
    await stopping;
    assert.ok(!JSON.parse(shown())[901].some((x) => x.destId === 5), 'the confirmed Stop clears the row at once');
    take('/restream/status', { oldest: true }).resolve(answer(25, [{ destId: 5, status: 'live', attempt: 20, uptimeMs: 1 }]));
    await stale;
    assert.ok(!JSON.parse(shown())[901].some((x) => x.destId === 5), 'a read from before the Stop never puts its run back');

    // Point 2, Start intent with no order from the server (the POST failed): every request sent before it is old.
    const staleToo = run('pollRestreamStatus()');
    const starting = run('startRestreamDest(5)');
    take('/restream/destinations/5/start').reject(new Error('offline'));
    await settle();
    take('/restream/status').reject(new Error('offline'));
    await starting;
    take('/restream/status', { oldest: true }).resolve({ statuses: { 901: [{ destId: 5, status: 'live', attempt: 20 }] }, slots: { 901: 1 } });
    await staleToo;
    assert.ok(!JSON.parse(shown())[901].some((x) => x.destId === 5), 'a request sent before the Start is not drawn after it');

    // Start's answer names its attempt: a later read still showing an earlier attempt leaves the row pending.
    const startingAgain = run('startRestreamDest(5)');
    take('/restream/destinations/5/start').resolve({ ok: true, status: 'starting', attempt: 41, boot: B, sample: 50 });
    await settle();
    take('/restream/status').resolve(answer(51, [{ destId: 5, status: 'live', attempt: 20 }]));
    await startingAgain;
    assert.equal(run(`restreamStatusMap(_restreamDestinations, _lastRestreamStatuses, _lastRestreamSlots, _restreamAttemptFloor)`)[5], undefined,
        'attempt 20 does not stand for the attempt Start made');

    // Point 3: the destination list stays the selected slot's. A slow load for a slot the panel left lands last.
    const loadOne = run('loadRestreamDestinations()');
    panelSlot = 2;
    const loadTwo = run('loadRestreamDestinations()');
    take('/restream/destinations?managed_stream_id=2').resolve({ destinations: [{ id: 7, managed_stream_id: 2, enabled: 1 }] });
    await loadTwo;
    take('/restream/destinations?managed_stream_id=1').resolve({ destinations: [{ id: 5, managed_stream_id: 1, enabled: 1 }] });
    await loadOne;
    assert.deepEqual(run('_restreamDestinations').map((d) => d.id), [7], 'slot 2\'s list, not slot 1\'s that landed later');
    run(`_restreamDestinations = ${JSON.stringify([{ id: 5, managed_stream_id: 1, enabled: 1 }])}`);
    assert.equal(run('_restreamPanelDestinations()').length, 0, 'slot 1\'s rows never stand in for slot 2\'s');

    // Point 3: relay state. Slot 2's RobotStreamer passthrough is live; slot 1's panel neither shows nor stops it.
    run('_lastRsServerStatuses = { 901: null, 902: { state: "live" } }; _lastRestreamSlots = { 901: 1, 902: 2 }');
    panelSlot = 1;
    assert.equal(run('rsServerStatusFor(null)'), null, 'slot 1 does not borrow slot 2\'s relay Live');
    run('stopRsRestream()');
    assert.ok(!pending.some((p) => p.url === '/robotstreamer/restream/stop'), 'slot 1\'s Stop does not stop slot 2\'s relay');
    panelSlot = 2;
    assert.equal(run('rsServerStatusFor(null)').state, 'live', 'slot 2 shows its own relay');
    run('stopRsRestream()');
    assert.equal(take('/robotstreamer/restream/stop').body.stream_id, 902, 'slot 2\'s Stop stops the relay it shows');
    rsSlotStream = 901;
    assert.equal(run('rsServerStatusFor(null)'), null, 'the RS slot\'s stream with no relay session lends nothing from another');

    assert.equal(pending.length, 0, 'every request was answered');
    finished = true;
    say('restream-current-attempt: each run is a newer attempt; stale callbacks, stale or reversed polls, Start/Stop, other slots and old platform reads certify nothing; Stop and End cancel a preparing start');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
