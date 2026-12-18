'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const server = require('../server/streaming/broadcast-server');
const db = require('../server/db/database');
const nextTurn = () => new Promise((done) => setImmediate(done));

function socket() {
    const ws = new EventEmitter();
    return Object.assign(ws, { readyState: 1, bufferedAmount: 0, sent: [], send(s) { this.sent.push(JSON.parse(s)); } });
}
const counts = (ws) => ws.sent.filter((m) => m.type === 'viewer-count').map((m) => m.count);

(async () => {
    const streamId = 9826;
    const room = { broadcaster: socket(), viewers: new Map() };
    server.rooms.set(streamId, room);
    const originalCount = server._watchingViewers;
    const originalStream = db.getStreamById;
    let recounts = 0;
    server._watchingViewers = function (r) { if (r === room) recounts++; return originalCount.call(this, r); };
    try {
        const timers = [];
        // Capture actual setup-grace callbacks and expire them together without a wall-clock race.
        const realTimer = global.setTimeout;
        try {
            global.setTimeout = (fn, ms) => { assert.equal(ms, 3000); timers.push(fn); return { unref() {} }; };
            for (let i = 0; i < 100; i++) {
                const ws = socket();
                const client = { peerId: 'stalled-' + i, role: 'viewer', streamId };
                room.viewers.set(client.peerId, ws);
                server.clients.set(ws, client);
                server._scheduleViewerCountAfterSetup(ws, client);
            }
        } finally { global.setTimeout = realTimer; }
        server.broadcastViewerCount(streamId); // sockets counted until SFU setup begins
        assert.deepEqual(counts(room.broadcaster), [100]);
        for (const ws of room.viewers.values()) server.clients.get(ws)._sfuViewerReadyAt = 1;
        recounts = 0;
        for (const expire of timers) expire();
        await nextTurn();
        assert.equal(recounts, 1, '100 setup expirations trigger one recount');
        assert.deepEqual(counts(room.broadcaster), [100, 0]);
        for (const ws of room.viewers.values()) assert.deepEqual(counts(ws), [100, 0]);
        for (const ws of room.viewers.values()) server._viewerCountChanged(ws, server.clients.get(ws));
        await nextTurn();
        assert.equal(recounts, 1, 'unchanged SFU notifications do not rescan the room');
        assert.deepEqual(counts(room.broadcaster), [100, 0]);

        // A viewer joins just as the last provisional viewer stops watching; the total
        // stays one. The new socket still receives its fresh welcome and viewer-count pair.
        const prev = room.viewers.values().next().value;
        server.clients.get(prev)._sfuViewerReadyAt = null;
        server.broadcastViewerCount(streamId);
        server.clients.get(prev)._sfuViewerReadyAt = 1;
        const before = counts(room.broadcaster);
        const newcomer = socket();
        db.getStreamById = async (id) => ({ id, is_live: 1, user_id: 1, managed_stream_id: null });
        await server.handleConnection(newcomer, { url: '/ws/broadcast?streamId=' + streamId, headers: {}, socket: {} });
        assert.deepEqual(newcomer.sent.filter(m => m.type === 'welcome').map(m => m.viewerCount), [1]);
        assert.deepEqual(counts(newcomer), [1]);
        assert.deepEqual(counts(room.broadcaster), before, 'unchanged count is not repeated to existing sockets');

        // A room total is not delivery evidence: a slow studio and a slow viewer
        // miss an update that healthy peers receive. Only the two that missed retry.
        const studio = room.broadcaster;
        const slow = prev;
        const healthy = Array.from(room.viewers.values())[1];
        const beforeHealthy = counts(healthy).length;
        studio.bufferedAmount = slow.bufferedAmount = 1024 * 1024;
        server.clients.get(healthy)._sfuViewerReadyAt = null; // 1 -> 2
        server.broadcastViewerCount(streamId);
        assert.equal(counts(healthy).length, beforeHealthy + 1);
        assert.equal(counts(healthy).at(-1), 2);
        assert.equal(counts(studio).at(-1), 1);
        assert.equal(counts(slow).at(-1), 1);
        studio.bufferedAmount = slow.bufferedAmount = 0;
        server.broadcastViewerCount(streamId);
        assert.equal(counts(studio).at(-1), 2, 'drained studio catches up at unchanged count');
        assert.equal(counts(slow).at(-1), 2, 'drained viewer catches up too');
        assert.equal(counts(healthy).length, beforeHealthy + 1, 'a healthy peer receives no duplicate');
        const afterRetry = counts(studio).length;
        server.broadcastViewerCount(streamId);
        assert.equal(counts(studio).length, afterRetry, 'successful retry clears the pending recipient');

        // A replacement studio receives its initial count even when the prior studio
        // was backpressured; later recounts never send to the replaced socket.
        studio.bufferedAmount = 1024 * 1024;
        server.clients.get(healthy)._sfuViewerReadyAt = 1;
        server.broadcastViewerCount(streamId);
        room.broadcaster = socket();
        studio.bufferedAmount = 0;
        server.broadcastViewerCount(streamId, room.broadcaster);
        assert.deepEqual(counts(room.broadcaster), [1]);
        assert.equal(counts(studio).length, afterRetry, 'the replaced studio is no longer a room recipient');
        // On a quiet room a real viewer's next WS heartbeat recovers the latest missed
        // total without an extra room recount or fanout.
        newcomer.bufferedAmount = 1024 * 1024;
        server.clients.get(healthy)._sfuViewerReadyAt = null;
        server.broadcastViewerCount(streamId);
        assert.equal(counts(newcomer).at(-1), 1);
        newcomer.bufferedAmount = 0;
        const scans = recounts;
        newcomer.emit('pong');
        assert.equal(counts(newcomer).at(-1), 2, 'a drained socket gets the current total on its heartbeat');
        assert.equal(recounts, scans, 'a heartbeat retry only touches its recipient');
    } finally {
        server._watchingViewers = originalCount;
        db.getStreamById = originalStream;
        server.rooms.delete(streamId);
        for (const ws of room.viewers.values()) server.clients.delete(ws);
    }
    console.log('viewer count burst: one recount and fanout, unchanged state silent, fresh socket gets both counts');
})().catch(err => { console.error(err); process.exitCode = 1; });
