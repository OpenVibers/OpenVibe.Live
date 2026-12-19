'use strict';
// Deterministically hold the SFU worker's answers across an ordinary viewer close or media restart.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const server = require('../server/streaming/broadcast-server');
const sfu = require('../server/streaming/webrtc-sfu');

const streamId = 9125, roomId = `stream-${streamId}`;
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};
const fakeTransport = (id) => Object.assign(new EventEmitter(), {
    id, appData: {}, iceParameters: {}, iceCandidates: [], dtlsParameters: {},
    iceState: 'new', dtlsState: 'new', closed: false, observer: new EventEmitter(),
    close() { if (this.closed) return; this.closed = true; this.observer.emit('close'); },
});
const fakeConsumer = (id) => Object.assign(new EventEmitter(), {
    id, producerId: 'video', kind: 'video', rtpParameters: {}, closed: false, keyframes: 0, observer: new EventEmitter(),
    close() { if (this.closed) return; this.closed = true; this.observer.emit('close'); },
    async requestKeyFrame() { this.keyframes++; },
});
const lobby = { broadcaster: null, viewers: new Map() };
const join = (peerId) => {
    const sent = [];
    const ws = { sent, readyState: 1, bufferedAmount: 0, send: m => sent.push(JSON.parse(m)) };
    const client = { role: 'viewer', streamId, peerId, ws };
    server.clients.set(ws, client);
    lobby.viewers.set(peerId, ws);
    server.rooms.set(streamId, lobby);
    return { ws, client };
};
const leave = ({ ws }) => {
    ws.readyState = 3;
    server.handleDisconnect(ws);
};
const type = (ws, name) => ws.sent.filter(m => m.type === name);
const makeRoom = () => {
    const source = fakeTransport('studio');
    source.iceState = 'connected';
    source.dtlsState = 'connected';
    return {
        router: { canConsume: () => true, rtpCapabilities: {} },
        producers: new Map([['video', { producer: { id: 'video', kind: 'video', closed: false }, peerId: 'sfu-studio', transportId: source.id }]]),
        consumers: new Map(), transports: new Map([['sfu-studio-studio', source]]),
    };
};
const beginCreate = (room, { ws, client }) => {
    const entered = deferred(), worker = deferred();
    room.router.createWebRtcTransport = () => { entered.resolve(); return worker.promise; };
    return { entered: entered.promise, worker, result: server._handleSfuViewerCreateTransport(ws, client) };
};

(async () => {
    const room = makeRoom();
    sfu.rooms.set(roomId, room);
    // The browser's setup timeout/watchdog and user close all reach this websocket disconnect path.
    // A viewer leaves before the worker returns a transport. A different viewer can join normally meanwhile.
    const gone = join('leaving'), lateCreate = beginCreate(room, gone);
    await lateCreate.entered;
    leave(gone);
    const other = join('other');
    const otherTransport = fakeTransport('stable');
    room.router.createWebRtcTransport = async () => otherTransport;
    await server._handleSfuViewerCreateTransport(other.ws, other.client);
    const abandoned = fakeTransport('abandoned');
    lateCreate.worker.resolve(abandoned);
    await lateCreate.result;
    assert.equal(abandoned.closed, true, 'late allocation is closed, even though disconnect had no transport ID');
    assert.equal(room.transports.has('leaving-abandoned'), false);
    assert.equal(type(gone.ws, 'sfu-viewer-transport-created').length, 0);
    assert.equal(room.transports.get('other-stable'), otherTransport);
    assert.equal(otherTransport.closed, false);

    // Same connection, ordinary duplicate watch vs explicit restart. A late create must not
    // replace the latest generation, even if fixture IDs collide.
    const same = join('same'), oldCreate = beginCreate(room, same);
    await oldCreate.entered;
    server.handleMessage(same.ws, { type: 'watch' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(type(same.ws, 'sfu-viewer-ready').length, 0, 'watch lets the in-flight create finish');
    server.handleMessage(same.ws, { type: 'sfu-viewer-restart' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(type(same.ws, 'sfu-viewer-ready').length, 1, 'restart sends a fresh ready');
    const current = fakeTransport('reused');
    room.router.createWebRtcTransport = async () => current;
    await server._handleSfuViewerCreateTransport(same.ws, same.client);
    const retired = fakeTransport('reused');
    oldCreate.worker.resolve(retired);
    await oldCreate.result;
    assert.equal(retired.closed, true);
    assert.equal(current.closed, false);
    assert.equal(room.transports.get('same-reused'), current);
    assert.equal(type(same.ws, 'sfu-viewer-transport-created').length, 1, 'no obsolete success acknowledgement');

    // The viewer requests a track, then rebuilds on the same socket before consume answers.
    const consumeStarted = deferred(), consumeWorker = deferred(), oldConsumer = fakeConsumer('late-track');
    current.consume = () => { consumeStarted.resolve(); return consumeWorker.promise; };
    const consumeMsg = { transportId: current.id, producerId: 'video', rtpCapabilities: {} };
    const pendingConsume = server._handleSfuViewerConsume(same.ws, same.client, consumeMsg);
    await consumeStarted.promise;
    server.handleMessage(same.ws, { type: 'sfu-viewer-restart' });
    const newer = fakeTransport('newer'), healthy = fakeConsumer('current-track');
    newer.consume = async () => healthy;
    room.router.createWebRtcTransport = async () => newer;
    await server._handleSfuViewerCreateTransport(same.ws, same.client);
    await server._handleSfuViewerConsume(same.ws, same.client, { ...consumeMsg, transportId: newer.id });
    consumeWorker.resolve(oldConsumer);
    await pendingConsume;
    assert.equal(oldConsumer.closed, true);
    assert.equal(room.consumers.has(oldConsumer.id), false);
    assert.equal(room.consumers.get(healthy.id).consumer, healthy);
    assert.deepEqual(same.client._sfuViewerConsumerIds, [healthy.id]);
    assert.deepEqual(type(same.ws, 'sfu-viewer-consumed').map(m => m.id), [healthy.id]);
    assert.equal(oldConsumer.listenerCount('producerclose'), 0, 'no stale registration or event follow');
    await wait(1250);
    assert.equal(oldConsumer.keyframes, 0, 'no keyframe work for the obsolete consumer');
    assert.ok(healthy.keyframes > 0, 'fresh video still receives keyframe requests');

    // The media room is rebuilt independently while the request is awaiting the old router.
    const roomSwitch = join('switch'), oldRoomCreate = beginCreate(room, roomSwitch);
    await oldRoomCreate.entered;
    const replacement = makeRoom();
    sfu.rooms.set(roomId, replacement);
    const untouched = fakeTransport('same-worker-id');
    replacement.transports.set('switch-same-worker-id', untouched);
    const staleRoomTransport = fakeTransport('same-worker-id');
    oldRoomCreate.worker.resolve(staleRoomTransport);
    await oldRoomCreate.result;
    assert.equal(staleRoomTransport.closed, true);
    assert.equal(room.transports.has('switch-same-worker-id'), false);
    assert.equal(replacement.transports.get('switch-same-worker-id'), untouched);
    assert.equal(untouched.closed, false);
    assert.equal(type(roomSwitch.ws, 'sfu-viewer-transport-created').length, 0);
    assert.equal(sfu.rooms.get(roomId), replacement);

    // There is also an await between the SFU recording the allocation and Broadcast accepting it.
    // Losing the viewer there closes the recorded object, not a later allocation.
    const last = join('last'), between = fakeTransport('between');
    replacement.router.createWebRtcTransport = async () => between;
    const originalCreate = sfu.createTransport, registered = deferred(), returnReply = deferred();
    sfu.createTransport = async function (...args) {
        const result = await originalCreate.apply(this, args);
        registered.resolve();
        await returnReply.promise;
        return result;
    };
    try {
        const pending = server._handleSfuViewerCreateTransport(last.ws, last.client);
        await registered.promise;
        assert.equal(replacement.transports.get('last-between'), between);
        leave(last);
        returnReply.resolve();
        await pending;
        assert.equal(between.closed, true);
        assert.equal(replacement.transports.has('last-between'), false);
    } finally { sfu.createTransport = originalCreate; }
    for (const viewer of [same, roomSwitch]) leave(viewer);
    server.rooms.delete(streamId);   // the media room can outlive the signaling room
    leave(other);
    assert.equal(otherTransport.closed, true, 'disconnect still closes the original allocation without a lobby');
    assert.equal(room.transports.has('other-stable'), false);
    assert.equal(untouched.closed, false, 'closing a viewer from the old room leaves the new room alone');
    sfu.rooms.delete(roomId);
    assert.equal(server.rooms.has(streamId), false);
    console.log('viewer SFU cleanup: close, restart, room replacement, and late create/consume stay scoped to their original allocation');
})().catch(err => { console.error(err); process.exitCode = 1; });
