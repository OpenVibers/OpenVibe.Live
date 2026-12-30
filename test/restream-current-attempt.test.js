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

let spawned = 0;
childProcess.spawn = () => {
    spawned++;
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
// A read the test holds open: `hold.<name>` is set to a gate, the stub reports it was reached and waits for `open()`.
const hold = {};
const gate = () => { const g = {}; g.reached = new Promise((r) => { g.reach = r; }); g.opened = new Promise((r) => { g.open = r; }); return g; };
const held = async (name) => { const g = hold[name]; if (!g) return; delete hold[name]; g.reach(); await g.opened; };
saved('../server/db/database', {
    getLiveStreamsByUserId: async (id) => id === 23 ? [{ id: 901, managed_stream_id: 1, protocol: 'jsmpeg' }, { id: 902, managed_stream_id: 2 }] : [],
    clearRestreamDestinationCooldown: async () => {},
    getRestreamDestinationById: async (id) => DESTS[id] || null,
    getRestreamDestinationsForSlot: async (_u, slot) => Object.values(DESTS).filter((d) => d.managed_stream_id === slot),
    getStreamById: async (id) => { await held('stream'); return id === 901 ? { id: 901, user_id: 23, managed_stream_id: 1, title: 'Fixture' } : null; },
    getPlatformConnection: async (_u, platform) => { await held('connection'); return platform === 'twitch' ? { id: 77, platform } : null; },
    getUserById: async (id) => { await held('user'); return { id, stream_key: 'user-key' }; },
    updateRestreamDestination: async () => {},
    getSetting: async () => null,
});
saved('../server/auth/auth', { requireAuth(req, _res, next) { req.user = { id: 23 }; next(); } });
saved('../server/openre/authority', { slotIsOpenre: async () => false });
saved('../server/integrations/rs-passthrough-relay', { status: () => null });
saved('../server/integrations/chat-relay-service', {});
saved('../server/streaming/jsmpeg-relay', { registerDataTap: () => false, unregisterDataTap() {} });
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

    // The same when the answer lands well after the confirmation: the read is dated when the platform was asked,
    // not when its answer arrived (the viewer-count evidence path stores it through setViewerCount).
    const p5late = session(901, 5);
    manager.sessions.set(p5late.key, p5late);
    manager._spawnFFmpeg(p5late, ['-i', 'in.sdp', 'rtmp://ingest.example/app/key']);
    const realNow = Date.now;
    manager._fetchTwitchViewerCount = async () => {
        const asked = realNow();
        progress(p5late.process);
        p5late.liveAt = asked + 1;                    // confirmed while the request was out
        Date.now = () => asked + 5000;                // the answer lands five seconds later
        return { count: 0, platformLive: false };
    };
    try {
        await manager._pollViewerCounts();
        assert.equal(manager.getStreamStatus(901)[0].status, 'live', 'a slow "offline" answer asked before the confirmation does not downgrade it');
    } finally { Date.now = realNow; }
    p5late.status = 'stopped'; clearTimeout(p5late.stableTimer); manager.sessions.clear(); manager._viewerCountCache.clear();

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

    // Review of 4f18bf01, point 3: Stop while the Start request itself is still being prepared (the route reads the
    // destination, the cooldown, the stream and the user before startRestream): the Start starts nothing.
    manager._ingestRefreshedAt = new Map(); ingest = null;
    const spawnedBefore = spawned;
    const stopGate = gate(); hold.user = stopGate;
    const startReq = fetch(`${base}/destinations/6/start`, { method: 'POST' }).then((r) => r.json());
    await stopGate.reached;
    await (await fetch(`${base}/destinations/6/stop`, { method: 'POST' })).json();
    stopGate.open();
    const startAnswer = await startReq;
    assert.equal(startAnswer.attempt, null, 'the Start made no attempt');
    assert.deepEqual([manager.sessions.size, spawned - spawnedBefore], [0, 0], 'Stop during the Start\'s preparation: no session, no FFmpeg');
    // The same with End of the stream.
    const userGate = gate(); hold.user = userGate;
    const startReq2 = fetch(`${base}/destinations/6/start`, { method: 'POST' }).then((r) => r.json());
    await userGate.reached;
    manager.stopAllForStream(901);
    userGate.open();
    assert.equal((await startReq2).attempt, null);
    assert.deepEqual([manager.sessions.size, spawned - spawnedBefore], [0, 0], 'End during the Start\'s preparation: no session, no FFmpeg');
    // With nothing in between, the same Start does start (the cancellation is the Stop's, not the route's).
    const plain = await (await fetch(`${base}/destinations/6/start`, { method: 'POST' })).json();
    assert.ok(plain.attempt > 0 && manager.sessions.size === 1 && spawned - spawnedBefore === 1, 'an undisturbed Start starts');
    manager.stopAllForStream(901);
    assert.deepEqual([manager._openTickets, manager._destStops.size, manager._streamEnds.size], [0, 0, 0], 'no ticket or mark left behind');

    // Stop while the linked account is being read for the ingest refresh: the platform is never asked (no YouTube
    // broadcast made for a start nobody wants), and nothing is marked refreshed, so the next Start refreshes itself.
    for (const step of ['connection', 'stream']) {
        manager._ingestRefreshedAt = new Map(); ingest = null;
        const g = gate(); hold[step] = g;
        const prep = manager.startRestream(901, DESTS[5], { protocol: 'rtmp', streamKey: 'sk' });
        await g.reached;
        manager.stopRestream(901, 5);
        g.open();
        assert.equal(await prep, null);
        assert.equal(ingest, null, `Stop while reading the ${step}: the platform is not asked for an ingest`);
        assert.equal(manager._ingestRefreshedAt.has('901:5'), false, `Stop while reading the ${step}: the next Start refreshes the ingest`);
        assert.equal(manager.sessions.size, 0);
    }

    // Start, Stop and Start again while the platform is still answering the first Start's ingest refresh: the refresh
    // is this go-live's (it is marked done for 30 minutes), so the new Start pushes the key it brings back, never the
    // stored one it replaces. Before, the new Start skipped the refresh and pushed the stale stored key.
    for (const outcome of ['answers', 'fails']) {
        manager._ingestRefreshedAt = new Map(); ingest = null;
        let fail = null;
        require('../server/integrations/platform-oauth').resolveIngestForConnection = () => new Promise((resolve, reject) => { ingest = resolve; fail = reject; });
        const firstStart = fetch(`${base}/destinations/5/start`, { method: 'POST' }).then((r) => r.json());
        for (let i = 0; i < 5 && !ingest; i++) await settle();
        const firstIngest = ingest, firstFail = fail; ingest = null;
        assert.ok(firstIngest, 'the first Start is asking the platform for the ingest');
        await (await fetch(`${base}/destinations/5/stop`, { method: 'POST' })).json();
        const againStart = fetch(`${base}/destinations/5/start`, { method: 'POST' }).then((r) => r.json());
        await settle(); await settle();
        assert.equal(ingest, null, 'the platform is asked once per go-live');
        if (outcome === 'answers') firstIngest({ server_url: 'rtmp://ingest.example/app', stream_key: 'fresh' });
        else firstFail(new Error('HTTP 503'));
        const [one, two] = await Promise.all([firstStart, againStart]);
        assert.equal(one.attempt, null, 'the stopped Start made no attempt');
        assert.ok(two.attempt > 0, 'the Start after the Stop starts');
        assert.equal(manager.sessions.size, 1);
        assert.equal(manager.sessions.get('901:5').destination.stream_key, outcome === 'answers' ? 'fresh' : 'k5',
            outcome === 'answers' ? 'the new Start pushes the key the refresh brought back' : 'a failed refresh falls back to the stored key');
        assert.equal(manager._ingestRefreshing.size, 0, 'nothing left in flight');
        manager.stopAllForStream(901);
    }
    // Review of 2d522524: the same, with the refresh finishing between the new Start reading the destination (the stored
    // key) and reaching the refresh: it is over, so nothing is in flight to wait for, and the new Start pushed the stale
    // key it had read. It now takes the key the refresh stored. The database stub keeps what the refresh writes.
    {
        const dbStub = require('../server/db/database');
        const keep = { ...DESTS[5] }, write = dbStub.updateRestreamDestination;
        dbStub.updateRestreamDestination = async (id, u) => { DESTS[id] = { ...DESTS[id], ...u }; };
        manager._ingestRefreshedAt = new Map(); ingest = null;
        require('../server/integrations/platform-oauth').resolveIngestForConnection = () => new Promise((resolve) => { ingest = resolve; });
        const firstStart = fetch(`${base}/destinations/5/start`, { method: 'POST' }).then((r) => r.json());
        for (let i = 0; i < 5 && !ingest; i++) await settle();
        const firstIngest = ingest; ingest = null;
        assert.ok(firstIngest, 'the first Start is asking the platform for the ingest');
        await (await fetch(`${base}/destinations/5/stop`, { method: 'POST' })).json();
        const userGate = gate(); hold.user = userGate;
        const againStart = fetch(`${base}/destinations/5/start`, { method: 'POST' }).then((r) => r.json());
        await userGate.reached;                      // the new Start has read the destination with the stored key k5
        firstIngest({ server_url: 'rtmp://ingest.example/app', stream_key: 'fresh-late' });
        assert.equal((await firstStart).attempt, null, 'the stopped Start made no attempt');
        assert.equal(manager._ingestRefreshing.size, 0, 'the refresh is over before the new Start reaches it');
        userGate.open();
        const two = await againStart;
        assert.ok(two.attempt > 0, 'the Start after the Stop starts');
        assert.equal(ingest, null, 'the platform is asked once per go-live');
        assert.equal(manager.sessions.get('901:5').destination.stream_key, 'fresh-late', 'the new Start pushes the key the finished refresh stored, not the one it read before');
        manager.stopAllForStream(901);
        dbStub.updateRestreamDestination = write; DESTS[5] = keep;
    }

    // Review of 2d522524: a Start stopped after it marked the go-live refreshed but before it asked the platform (reading
    // the stream's title), with a new Start reaching the refresh meanwhile. The new Start saw the mark with nothing in
    // flight and pushed the stored key; the stopped one then took the mark back, so this go-live was never refreshed. Now
    // the new Start waits for the stopped one and, as it asked nothing, refreshes the ingest itself.
    {
        manager._ingestRefreshedAt = new Map(); ingest = null;
        const g = gate(); hold.stream = g;
        const stopped = manager.startRestream(901, DESTS[5], { protocol: 'jsmpeg', streamKey: 'sk' });
        await g.reached;
        manager.stopRestream(901, 5);
        const next = manager.startRestream(901, DESTS[5], { protocol: 'jsmpeg', streamKey: 'sk' });
        await settle();
        g.open();
        assert.equal(await stopped, null, 'the stopped Start starts nothing');
        for (let i = 0; i < 5 && !ingest; i++) await settle();
        assert.ok(ingest, 'the new Start asks the platform itself');
        ingest({ server_url: 'rtmp://ingest.example/app', stream_key: 'fresh-own' });
        const own = await next;
        assert.equal(own && own.destination.stream_key, 'fresh-own', 'the new Start pushes the refreshed key, not the stored one');
        assert.ok(manager._ingestRefreshedAt.has('901:5'), 'this go-live is marked refreshed');
        manager.stopAllForStream(901);
    }
    http.close();

    // ── Page ──
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
    const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i + 1); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
    let panelSlot = 1, rsSlotStream = null, drawn = 0;
    const pending = [], rsCalls = [];
    const ctx = vm.createContext({
        Date, Number, Object, Map, Math, JSON, Promise, console,
        document: { getElementById: () => null },
        getActiveStreamState: () => ({ streamData: { managed_stream_id: panelSlot } }),
        broadcastState: { activeStreamId: 901, robotStreamer: { passthrough: true } },
        toast() {}, setRobotStreamerStatus() {}, updateRsRestreamSlotUI() {},
        setRsRestreamSlot: (id) => { rsCalls.push(['slot', id]); },
        stopRobotStreamerRestream: async (id) => { rsCalls.push(['stop', id]); },
        getStreamState: () => null,
        esc: (t) => String(t), statusIcon: (icon) => `<i class="${icon}"></i>`,
        getRsRestreamSlotStreamId: () => rsSlotStream,
        updateRestreamControlPanel: () => { drawn++; },
        api: (url, opts) => new Promise((resolve, reject) => pending.push({ url, method: opts?.method || 'GET', body: opts?.body, resolve, reject })),
    });
    ctx.window = ctx;
    vm.runInContext(cut('/** Client-side cache of loaded destinations', '/** Start polling')
        + cut('/**\n * Stop RS restream and clear the slot.', '/** Ask the server to (re)start'), ctx);
    const run = (code) => vm.runInContext(code, ctx);
    // The newest request to `url` (the read an action sends after itself), or with `{ oldest: true }` the first one.
    const take = (url, { oldest = false } = {}) => {
        const hits = pending.map((p, i) => [p, i]).filter(([p]) => p.url === url);
        assert.ok(hits.length, `a request to ${url}`);
        return pending.splice((oldest ? hits[0] : hits[hits.length - 1])[1], 1)[0];
    };
    // What each row draws. Before the review of 4f18bf01 the panel drew restreamStatusMap straight from the last read;
    // the fallback lets this file show the old head's real failure instead of a missing function.
    const rows = () => JSON.parse(run(`JSON.stringify(typeof _restreamRowStatuses === 'function' ? _restreamRowStatuses(_restreamDestinations)
        : restreamStatusMap(_restreamDestinations, _lastRestreamStatuses, _lastRestreamSlots, _restreamAttemptFloor))`));
    const row = (id) => { const r = rows()[id]; return r ? [r.status, r.attempt] : null; };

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
    assert.equal(row(5), null, 'the confirmed Stop shows the row idle at once');
    take('/restream/status', { oldest: true }).resolve(answer(25, [{ destId: 5, status: 'live', attempt: 20, uptimeMs: 1 }]));
    await stale;
    assert.equal(row(5), null, 'a read from before the Stop never puts its run back');

    // Point 2, Start intent with no order from the server (the POST failed): every request sent before it is old.
    const shownSent = run('_restreamShown.sent');
    const staleToo = run('pollRestreamStatus()');
    const starting = run('startRestreamDest(5)');
    take('/restream/destinations/5/start').reject(new Error('offline'));
    await settle();
    take('/restream/status').reject(new Error('offline'));
    await starting;
    take('/restream/status', { oldest: true }).resolve({ statuses: { 901: [{ destId: 5, status: 'live', attempt: 20 }] }, slots: { 901: 1 } });
    await staleToo;
    assert.equal(run('_restreamShown.sent'), shownSent, 'a request sent before the Start is not drawn after it');
    assert.equal(row(5), null);

    // Start's answer names its attempt: a later read still showing an earlier attempt leaves the row pending.
    const startingAgain = run('startRestreamDest(5)');
    take('/restream/destinations/5/start').resolve({ ok: true, status: 'starting', attempt: 41, boot: B, sample: 50 });
    await settle();
    take('/restream/status').resolve(answer(51, [{ destId: 5, status: 'live', attempt: 20 }]));
    await startingAgain;
    assert.equal(run(`restreamStatusMap(_restreamDestinations, _lastRestreamStatuses, _lastRestreamSlots, _restreamAttemptFloor)`)[5], undefined,
        'attempt 20 does not stand for the attempt Start made');

    // Review of 4f18bf01, point 1: the row keeps the streamer's current intent in both orders.
    // (a) A row shows Failed; Start is accepted (attempt 42) and the read it sends fails: the row is the new attempt,
    // starting, at once, not the earlier attempt's Failed.
    const failedRead = run('pollRestreamStatus()');
    take('/restream/status').resolve(answer(60, [{ destId: 5, status: 'failed', attempt: 41 }]));
    await failedRead;
    assert.deepEqual(row(5), ['failed', 41]);
    const drawnBeforeRetry = drawn;
    const retry = run('startRestreamDest(5)');
    take('/restream/destinations/5/start').resolve({ ok: true, status: 'starting', attempt: 42, boot: B, sample: 61 });
    await settle();
    assert.ok(drawn > drawnBeforeRetry, 'the accepted Start redraws the row before its read comes back');
    take('/restream/status').reject(new Error('offline'));
    await retry;
    assert.deepEqual(row(5), ['starting', 42], 'Start accepted, read failed: the new attempt is starting, the old Failed is gone');

    // (b) Stop is pressed and its answer is slow; Start is pressed after it, and a read shows the new attempt live.
    // The Stop's answer (it took effect before the Start) lands last: the newer Live stays.
    const stopSlow = run('stopRestreamDest(5)');
    const stopReq = take('/restream/destinations/5/stop');
    const again = run('startRestreamDest(5)');
    take('/restream/destinations/5/start').resolve({ ok: true, status: 'starting', attempt: 43, boot: B, sample: 71 });
    await settle();
    assert.deepEqual(row(5), ['starting', 43]);
    take('/restream/status').resolve(answer(72, [{ destId: 5, status: 'live', attempt: 43, uptimeMs: 1000 }]));
    await again;
    assert.deepEqual(row(5), ['live', 43]);
    stopReq.resolve({ ok: true, boot: B, sample: 70 });
    await settle();
    take('/restream/status').reject(new Error('offline'));
    await stopSlow;
    assert.deepEqual(row(5), ['live', 43], 'a Stop answered late but applied before the Start never erases the newer Live');
    // Same, before any read: the late Stop does not undo the Start's Starting either.
    const stopSlow2 = run('stopRestreamDest(5)');
    const stopReq2 = take('/restream/destinations/5/stop');
    const again2 = run('startRestreamDest(5)');
    take('/restream/destinations/5/start').resolve({ ok: true, status: 'starting', attempt: 44, boot: B, sample: 81 });
    await settle();
    take('/restream/status').reject(new Error('offline'));
    await again2;
    stopReq2.resolve({ ok: true, boot: B, sample: 80 });
    await settle();
    take('/restream/status').reject(new Error('offline'));
    await stopSlow2;
    assert.deepEqual(row(5), ['starting', 44], 'the Start that came after the Stop stays the row\'s word');
    // (c) The reverse: a Start answered late but applied before a Stop does not bring the row back.
    const startSlow = run('startRestreamDest(5)');
    const lateStart = take('/restream/destinations/5/start');
    const stopNow = run('stopRestreamDest(5)');
    take('/restream/destinations/5/stop').resolve({ ok: true, boot: B, sample: 91 });
    await settle();
    take('/restream/status').reject(new Error('offline'));
    await stopNow;
    assert.equal(row(5), null, 'Stop shows the row idle');
    lateStart.resolve({ ok: true, status: 'starting', attempt: 45, boot: B, sample: 90 });
    await settle();
    take('/restream/status').reject(new Error('offline'));
    await startSlow;
    assert.equal(row(5), null, 'a Start applied before the Stop does not undo it');
    // A read taken after both is the truth again.
    const truth = run('pollRestreamStatus()');
    take('/restream/status').resolve(answer(92, []));
    await truth;
    assert.equal(row(5), null);
    assert.deepEqual(Object.keys(run('_restreamIntents')), [], 'a newer read retires the intents');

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

    // Review of 4f18bf01, point 2: RobotStreamer is assigned to slot 2's stream. Slot 1's row shows none of slot 2's
    // Live, Stop or Start.
    rsSlotStream = 902; panelSlot = 1; rsCalls.length = 0;
    run('_lastRsServerStatuses = { 901: null, 902: { state: "live", uptime_ms: 5000, has_audio: true } }');
    assert.equal(run('rsServerStatusFor(null, { panel: true })'), null, 'slot 1\'s panel does not take the RS slot\'s relay from slot 2');
    const row1 = run('restreamRsRowHtml()');
    assert.ok(!/Live|stopRsRestream|startOrRetryRsRestream/.test(row1), `slot 1 shows no slot 2 control: ${row1}`);
    assert.match(row1, /Other slot/);
    // A relay of slot 1's own stream is slot 1's: shown, and its Stop stops only it (the RS slot stays slot 2's).
    run('_lastRsServerStatuses[901] = { state: "live", uptime_ms: 1000, has_audio: true }');
    const row1own = run('restreamRsRowHtml()');
    assert.match(row1own, /stopRsRestream\(901\)/);
    assert.ok(!/startOrRetryRsRestream/.test(row1own), 'no Start or Retry that would act on slot 2\'s RS slot');
    run('stopRsRestream(901)');
    assert.equal(take('/robotstreamer/restream/stop').body.stream_id, 901, 'the Stop stops the relay the row showed');
    assert.deepEqual(rsCalls, [], 'slot 2\'s publisher and RS slot are left alone');
    // On slot 2's panel the same RS slot is its own.
    panelSlot = 2;
    const row2 = run('restreamRsRowHtml()');
    assert.match(row2, /Live/); assert.match(row2, /stopRsRestream\(902\)/);
    run('stopRsRestream(902)');
    assert.equal(take('/robotstreamer/restream/stop').body.stream_id, 902);
    assert.deepEqual(rsCalls, [['stop', 902], ['slot', null]], 'slot 2\'s Stop stops its publisher and frees the RS slot');
    // A status read sent before that relay Stop settled must not put the stopped relay back on screen.
    run('_lastRsServerStatuses = { 901: null, 902: { state: "live" } }');
    const beforeStop = run('pollRestreamStatus()');
    run('stopRsRestream(902)');
    take('/robotstreamer/restream/stop').resolve({ ok: true });
    await settle();
    assert.equal(run('_lastRsServerStatuses[902]'), null, 'Stop clears the relay it stopped');
    take('/restream/status').resolve({ ...answer(93, []), slots: { 901: 1, 902: 2 }, robotstreamer: { 902: { state: 'live' } } });
    await beforeStop;
    assert.equal(run('_lastRsServerStatuses[902]'), null, 'a read sent before the Stop settled does not bring its relay back');

    assert.equal(pending.length, 0, 'every request was answered');
    finished = true;
    say('restream-current-attempt: each run is a newer attempt; stale callbacks, stale or reversed polls, Start/Stop, other slots and old platform reads certify nothing; Stop and End cancel a preparing start');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
