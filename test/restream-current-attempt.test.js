'use strict';
// Plan 49 (MEDIA-05): a restream row reports its current attempt. Every run gets a newer attempt number, a callback
// from an earlier run never certifies the newer one, an older poll answer never overwrites a newer one, and in the
// two-slot case only the bound slot's stream lends a destination its status. Fake FFmpeg, synthetic records, no I/O.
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

const saved = (p, exports) => { const id = require.resolve(p); require.cache[id] = { id, filename: id, loaded: true, exports }; };
saved('../server/db/database', {
    getLiveStreamsByUserId: async (id) => id === 23 ? [{ id: 901, managed_stream_id: 1 }, { id: 902, managed_stream_id: 2 }] : [],
    clearRestreamDestinationCooldown: async () => {},
});
saved('../server/auth/auth', { requireAuth(req, _res, next) { req.user = { id: 23 }; next(); } });
saved('../server/integrations/rs-passthrough-relay', { status: () => null });
saved('../server/integrations/chat-relay-service', {});
const manager = require('../server/streaming/restream-manager');
const router = require('../server/streaming/restream-routes');

const progress = (proc) => proc.stdout.emit('data', Buffer.from('frame=5\nout_time_us=200000\nprogress=continue\n'));

(async () => {
    // ── Manager: each run is a newer attempt, and only the current run's callbacks count ──
    const events = [];
    manager.on('status-change', (e) => { if (e.streamId === 901) events.push(e); });
    const s = {
        key: '901:5', streamId: 901, destId: 5, destination: { platform: 'twitch' }, streamInfo: { protocol: 'webrtc' },
        status: 'starting', restartAttempts: 0, restartDelay: 10_000, restartTimer: null, stableTimer: null, process: null, dataTapCleanup: null,
    };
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

    // ── Route: each stream's slot and the server's clock come with the statuses ──
    manager.sessions.set('901:5', { key: '901:5', streamId: 901, destId: 5, destination: { platform: 'twitch' }, status: 'live', attempt: 7, restartAttempts: 0 });
    const app = express(); app.use('/api/restream', router);
    const http = app.listen(0, '127.0.0.1');
    await new Promise((r) => http.once('listening', r));
    const before = Date.now();
    const json = await (await fetch(`http://127.0.0.1:${http.address().port}/api/restream/status`)).json();
    http.close(); manager.sessions.clear();
    assert.deepEqual(json.slots, { 901: 1, 902: 2 });
    assert.ok(json.serverTime >= before && json.serverTime <= Date.now(), 'server clock');
    assert.equal(json.statuses[901][0].attempt, 7);

    // ── Page: the bound slot's newest attempt, and no older answer on top of a newer one ──
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
    const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i + 1); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
    const ctx = vm.createContext({ Date, Number, Object, Map, console });
    vm.runInContext(cut('function restreamStatusMap', '/** Start polling') + cut('let _lastRestreamStatuses', '/** Is the RobotStreamer'), ctx);
    const map = vm.runInContext('restreamStatusMap', ctx);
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

    const pending = [];
    ctx.api = () => new Promise((resolve) => pending.push(resolve));
    let drawn = 0;
    ctx.updateRestreamControlPanel = () => { drawn++; };
    ctx.updateRsRestreamSlotUI = () => {};
    const poll = vm.runInContext('pollRestreamStatus', ctx);
    const older = poll(), newer = poll();
    pending[1]({ statuses: { 901: [{ destId: 5, status: 'live', attempt: 9 }] }, slots: { 901: 1 }, serverTime: Date.now() + 60_000 });
    await newer;
    pending[0]({ statuses: { 901: [{ destId: 5, status: 'error', attempt: 3 }] }, slots: { 901: 1 }, serverTime: Date.now() });
    await older;
    assert.equal(drawn, 1, 'the older answer is not drawn');
    assert.equal(vm.runInContext('_lastRestreamStatuses', ctx)[901][0].attempt, 9, 'the newer attempt stays on screen');
    const skew = vm.runInContext('_restreamClockSkewMs', ctx);
    assert.ok(skew > 59_000 && skew <= 60_000, `countdowns follow the server clock (${skew})`);

    say('restream-current-attempt: each run is a newer attempt; stale callbacks, stale polls and other slots certify nothing');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
