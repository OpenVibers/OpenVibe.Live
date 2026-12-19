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
const turn = () => new Promise(resolve => setImmediate(resolve));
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

    // A normal Live player gives up on create after 10 s and re-watches on the SAME socket.
    // An unusually slow worker reply should not block that player's new receive transport.
    const retrying = join('retrying'), slow = beginCreate(room, retrying);
    await slow.entered;
    server.handleMessage(retrying.ws, { type: 'watch' });
    await turn();
    assert.equal(type(retrying.ws, 'sfu-viewer-ready').length, 0, 'duplicate watch does not replace a fresh setup');
    // Move the pending operation past the standard player deadline without sleeping for ten seconds.
    const now = performance.now() + 12000;
    const clock = Object.getOwnPropertyDescriptor(performance, 'now');
    Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
    try {
        server.handleMessage(retrying.ws, { type: 'watch' });
        await turn();
    } finally {
        if (clock) Object.defineProperty(performance, 'now', clock);
        else delete performance.now;
    }
    assert.equal(type(retrying.ws, 'sfu-viewer-ready').length, 1, 'ordinary watch can replace an expired create');
    const fresh = fakeTransport('fresh-after-watch'), late = fakeTransport('old-before-watch');
    room.router.createWebRtcTransport = async () => fresh;
    await server._handleSfuViewerCreateTransport(retrying.ws, retrying.client);
    slow.worker.resolve(late);
    await slow.result;
    assert.equal(late.closed, true);
    assert.equal(fresh.closed, false);
    assert.deepEqual(type(retrying.ws, 'sfu-viewer-transport-created').map(m => m.id), [fresh.id]);
    leave(retrying);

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
    // An allocation can also close after SFU registered it but before Broadcast replies.
    const endedBeforeCreateAck = join('closed-at-create-ack');
    const endedTransport = fakeTransport('closed-before-created');
    const transportOn = endedTransport.on;
    endedTransport.on = function (event, fn) {
        const out = transportOn.call(this, event, fn);
        if (event === 'icestatechange') queueMicrotask(() => endedTransport.emit('dtlsstatechange', 'failed'));
        return out;
    };
    replacement.router.createWebRtcTransport = async () => endedTransport;
    server.handleMessage(endedBeforeCreateAck.ws, { type: 'sfu-viewer-create-transport' });
    await turn();
    assert.equal(endedTransport.closed, true);
    assert.equal(replacement.transports.has('closed-at-create-ack-closed-before-created'), false);
    assert.equal(type(endedBeforeCreateAck.ws, 'sfu-viewer-transport-created').length, 0);
    assert.match(type(endedBeforeCreateAck.ws, 'sfu-viewer-error').at(-1).error, /closed during viewer setup/);
    leave(endedBeforeCreateAck);

    // Connect success and failure from an old transport must not settle the new transport's
    // type-only waiters. Likewise an ordinary late consume for an old ID must never send
    // a generic error while a new viewer request is listening.
    const handshake = join('handshake');
    let stable;
    for (const fails of [false, true]) {
        const obsolete = fakeTransport('previous-' + fails), after = fakeTransport('next-' + fails);
        const answer = deferred(), connecting = deferred();
        obsolete.connect = () => { connecting.resolve(); return answer.promise; };
        const consuming = deferred(), trackAnswer = deferred();
        if (fails) obsolete.consume = () => { consuming.resolve(); return trackAnswer.promise; };
        // The previous tests rebuilt this stream's room: use the same live replacement for both handshakes.
        replacement.router.createWebRtcTransport = async () => obsolete;
        await server._handleSfuViewerCreateTransport(handshake.ws, handshake.client);
        server.handleMessage(handshake.ws, { type: 'sfu-viewer-connect-transport', transportId: obsolete.id, dtlsParameters: {} });
        await connecting.promise;
        if (fails) {
            server.handleMessage(handshake.ws, { type: 'sfu-viewer-consume', transportId: obsolete.id, producerId: 'video', rtpCapabilities: {} });
            await consuming.promise;
        }
        after.connect = async () => {};
        replacement.router.createWebRtcTransport = async () => after;
        await server._handleSfuViewerCreateTransport(handshake.ws, handshake.client);
        if (fails) {
            answer.reject(new Error('obsolete normal connect ended'));
            trackAnswer.reject(new Error('obsolete normal consume ended'));
        } else answer.resolve();
        server.handleMessage(handshake.ws, { type: 'sfu-viewer-consume', transportId: obsolete.id, producerId: 'video', rtpCapabilities: {} });
        await turn();
        assert.equal(type(handshake.ws, 'sfu-viewer-error').length, 0, 'stale connect or consume errors cannot poison a new setup');
        assert.deepEqual(type(handshake.ws, 'sfu-viewer-transport-connected'), [], 'stale connect cannot acknowledge a replacement');
        stable = after;
    }
    stable.connect = async () => { throw new Error('current connect failed'); };
    server.handleMessage(handshake.ws, { type: 'sfu-viewer-connect-transport', transportId: stable.id, dtlsParameters: {} });
    await turn();
    assert.deepEqual(type(handshake.ws, 'sfu-viewer-error').map(m => m.error), ['current connect failed']);
    stable.connect = async () => {};
    server.handleMessage(handshake.ws, { type: 'sfu-viewer-connect-transport', transportId: stable.id, dtlsParameters: {} });
    await turn();
    assert.deepEqual(type(handshake.ws, 'sfu-viewer-transport-connected').map(m => m.transportId), [stable.id]);

    // The producer can end after SFU stored the consumer but before Broadcast signals it,
    // without changing the viewer's own generation or transport.
    const ended = fakeConsumer('producer-ended-at-boundary');
    const originalOn = ended.on;
    const producer = replacement.producers.get('video').producer;
    ended.on = function (event, fn) {
        const out = originalOn.call(this, event, fn);
        if (event === 'producerclose') queueMicrotask(() => {
            producer.closed = true;
            ended.emit('producerclose');
        });
        return out;
    };
    stable.consume = async () => ended;
    server.handleMessage(handshake.ws, { type: 'sfu-viewer-consume', transportId: stable.id, producerId: 'video', rtpCapabilities: {} });
    await turn();
    assert.equal(ended.closed, true);
    assert.equal(replacement.consumers.has(ended.id), false);
    assert.deepEqual(type(handshake.ws, 'sfu-viewer-consumed'), [], 'a dead consumer is not sent as a success');
    assert.equal(handshake.client._sfuViewerEverConsumed, undefined);
    assert.match(type(handshake.ws, 'sfu-viewer-error').at(-1).error, /closed during viewer setup/);
    leave(handshake);
    for (const viewer of [same, roomSwitch]) leave(viewer);
    server.rooms.delete(streamId);   // the media room can outlive the signaling room
    leave(other);
    assert.equal(otherTransport.closed, true, 'disconnect still closes the original allocation without a lobby');
    assert.equal(room.transports.has('other-stable'), false);
    assert.equal(untouched.closed, false, 'closing a viewer from the old room leaves the new room alone');
    sfu.rooms.delete(roomId);
    assert.equal(server.rooms.has(streamId), false);
    console.log('viewer SFU cleanup: close, explicit restart, ordinary retry, replaced room, and late create/connect/consume passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
