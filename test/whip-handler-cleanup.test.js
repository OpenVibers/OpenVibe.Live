const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// After tearing the session down, cleanupSession asks whether the stream is still live —
// the one thing here that touches the database. It used to reach whatever data/live.db
// sat in the working tree, which passed on a developed checkout and threw "no such table:
// streams" on a fresh one: a property of the machine, not of the code under test.
//
// Stub that single lookup instead of building a schema. Answering "no such stream" ends
// endActiveWhipStream on its first line, which is the path this test wants anyway — what
// it asserts is that the producer, transport and session are released.
let streamLookups = 0;
const db = require('../server/db/database');
// Streams the keepalive cases below hold live; every other id is "no such stream", as above.
const liveStreams = new Set();
const endedStreams = [];
// A case may hold the next lookup (holdLookup = a promise): `lookupReached` resolves when one is waiting on it.
let holdLookup = null;
let lookupReached = null;
db.getStreamById = async (id) => {
    streamLookups++;
    if (holdLookup) { const held = holdLookup; holdLookup = null; lookupReached(); await held; }
    return liveStreams.has(id) ? { id, is_live: true } : null;
};
// A case may hold the next end of a stream the same way (holdEnd), the final teardown's slow write.
let holdEnd = null;
let endReached = null;
db.endStream = async (id) => {
    if (holdEnd) { const held = holdEnd; holdEnd = null; endReached(); await held; }
    endedStreams.push(id); liveStreams.delete(id);
};
db.run = async () => ({ changes: 1 });
db.computeAndCacheStreamAnalytics = async () => null;
// Ending a stream reaches the recorder and Calls: neither is what this test is about.
require('../server/streaming/recorder').isFinalizingStream = () => true;
require('../server/streaming/calls-authority').removeStreamChannel = async () => null;

const webrtcSFU = require('../server/streaming/webrtc-sfu');
const whipHandler = require('../server/streaming/whip-handler');

const transportClosed = { value: false };
const producerClosed = { value: false };

const mockProducer = {
    close() { producerClosed.value = true; },
};

const mockTransport = {
    close() { transportClosed.value = true; },
};

const room = {
    producers: new Map([['producer-1', { producer: mockProducer, peerId: 'whip-test', transportId: 'transport-1' }]]),
    transports: new Map([['whip-test-transport-1', mockTransport]]),
};

webrtcSFU.rooms.set('stream-1', room);
whipHandler.sessions.set('resource-1', {
    streamId: 1,
    roomId: 'stream-1',
    peerId: 'whip-test',
    transportId: 'transport-1',
    producerIds: ['producer-1'],
    userId: 42,
});

whipHandler.cleanupSession('resource-1');

assert.strictEqual(whipHandler.sessions.has('resource-1'), false, 'session should be removed');
assert.strictEqual(room.producers.has('producer-1'), false, 'producer entry should be removed');
assert.strictEqual(room.transports.has('whip-test-transport-1'), false, 'transport entry should be removed');
assert.strictEqual(producerClosed.value, true, 'producer should be closed');
assert.strictEqual(transportClosed.value, true, 'transport should be closed');

// Live ending a stream itself (dead air, a lost heartbeat) closes that stream's sessions, and only those, without
// ending the stream again from here: the caller ends it with its own reason.
(async () => {
    const mk = (sid, id) => {
        const r = webrtcSFU.rooms.get(`stream-${sid}`) || { producers: new Map(), transports: new Map() };
        webrtcSFU.rooms.set(`stream-${sid}`, r);
        r.producers.set(`p-${id}`, { producer: { close() {} }, peerId: `whip-${id}`, transportId: `t-${id}` });
        r.transports.set(`whip-${id}-t-${id}`, { close() {} });
        whipHandler.sessions.set(id, { streamId: sid, roomId: `stream-${sid}`, peerId: `whip-${id}`, transportId: `t-${id}`, producerIds: [`p-${id}`], heartbeatTimer: setInterval(() => {}, 60000) });
    };
    mk(7, 'r7a'); mk(7, 'r7b'); mk(8, 'r8');
    await new Promise((r) => setImmediate(r));
    const before = streamLookups;
    assert.strictEqual(await whipHandler.endSessionsForStream(7, 'dead_air'), 2);
    assert.ok(!whipHandler.sessions.has('r7a') && !whipHandler.sessions.has('r7b'), 'stream 7\'s sessions are closed');
    assert.ok(whipHandler.sessions.has('r8'), 'another stream\'s session stays');
    assert.strictEqual(webrtcSFU.rooms.get('stream-7').transports.size, 0, 'their transports are closed');
    assert.strictEqual(streamLookups, before, 'the stream is the caller\'s to end');
    assert.strictEqual(await whipHandler.endSessionsForStream(9, 'dead_air'), 0, 'a stream with no WHIP session: nothing to do');
    await whipHandler.cleanupSession('r8');

    // An encoder that is gone sends nothing at all: two minutes of that ends the session (12-27: a killed sender stayed
    // live until the 30 minutes of dead air). One that still sends anything, or whose count cannot be read, stays.
    let bytes = 100, broken = false;
    const minute = 60000;
    webrtcSFU.rooms.set('stream-11', { producers: new Map(), transports: new Map([['whip-g-t-g', { close() {}, getStats: async () => { if (broken) throw new Error('closed'); return [{ bytesReceived: bytes }]; } }]]) });
    const gone = { streamId: 11, roomId: 'stream-11', peerId: 'whip-g', transportId: 't-g', producerIds: [], resourceId: 'g' };
    assert.strictEqual(await whipHandler._senderGone(gone, 0), false, 'the first look only remembers');
    assert.strictEqual(await whipHandler._senderGone(gone, minute), false, 'one quiet minute is a network that hiccups');
    bytes += 40;
    assert.strictEqual(await whipHandler._senderGone(gone, 2 * minute), false, 'any packet starts the count again');
    assert.strictEqual(await whipHandler._senderGone(gone, 3 * minute), false);
    assert.strictEqual(await whipHandler._senderGone(gone, 4 * minute), true, 'two minutes without one packet: gone');
    broken = true;
    assert.strictEqual(await whipHandler._senderGone(gone, 9 * minute), false, 'a count that cannot be read never ends a stream');

    // quiet-session-keeps-healthy-sibling: the keepalive that finds a quiet session closes that one, and ends the
    // stream only when it was the stream's last session. A second session of the same stream (a reconnect that raced
    // the first) still sending, connected or with its ICE still settling, keeps the stream and its room.
    const closedRooms = [];
    const realCloseRoom = webrtcSFU.closeRoom;
    webrtcSFU.closeRoom = (roomId) => { closedRooms.push(roomId); };
    const counters = {};
    const keep = (sid, id, { iceReady = true, quiet = false } = {}) => {
        const r = webrtcSFU.rooms.get(`stream-${sid}`) || { producers: new Map(), transports: new Map() };
        webrtcSFU.rooms.set(`stream-${sid}`, r);
        counters[id] = 100;
        r.transports.set(`whip-${id}-t-${id}`, { close() {}, getStats: async () => [{ bytesReceived: quiet ? 100 : (counters[id] += 50) }] });
        const s = { streamId: sid, roomId: `stream-${sid}`, peerId: `whip-${id}`, transportId: `t-${id}`, producerIds: [], resourceId: id, iceReady, heartbeatTimer: null };
        whipHandler.sessions.set(id, s);
        return s;
    };
    const tickAll = async (list, at) => { for (const s of list) await whipHandler._whipKeepaliveTick(s, at); };
    for (const siblingReady of [true, false]) {
        liveStreams.add(21); liveStreams.add(22);
        endedStreams.length = 0; closedRooms.length = 0;
        const a = keep(21, `qa-${siblingReady}`, { quiet: true });
        const b = keep(21, `qb-${siblingReady}`, { iceReady: siblingReady });
        const other = keep(22, `qo-${siblingReady}`);
        assert.strictEqual(whipHandler.hasActiveSessionsForStream(21), true, 'a connected session makes the stream active');
        for (let at = 0; at <= 4 * minute; at += 30000) await tickAll([a, b, other], at);
        assert.strictEqual(whipHandler.hasActiveSessionsForStream(21), siblingReady, 'the sibling\'s own ICE state decides');
        assert.ok(!whipHandler.sessions.has(a.resourceId), `the quiet session is closed (sibling ready: ${siblingReady})`);
        assert.ok(whipHandler.sessions.has(b.resourceId), `its sending sibling stays (sibling ready: ${siblingReady})`);
        assert.ok(webrtcSFU.rooms.get('stream-21').transports.has(`whip-${b.resourceId}-t-${b.resourceId}`), 'the sibling\'s transport stays');
        assert.ok(liveStreams.has(21), `the stream stays live (sibling ready: ${siblingReady})`);
        assert.deepStrictEqual(endedStreams, [], 'no stream is ended');
        assert.deepStrictEqual(closedRooms, [], 'no room is closed');
        assert.ok(whipHandler.sessions.has(other.resourceId) && liveStreams.has(22), 'another stream is untouched');
        await whipHandler.cleanupSession(b.resourceId, { endStreamIfNoActiveSessions: false });
        await whipHandler.cleanupSession(other.resourceId, { endStreamIfNoActiveSessions: false });
        liveStreams.clear();
    }

    // A single session that goes quiet is the stream's last: the stream ends, once, and another stream stays.
    liveStreams.add(23); liveStreams.add(24);
    endedStreams.length = 0; closedRooms.length = 0;
    const alone = keep(23, 'qs', { quiet: true });
    const control = keep(24, 'qc');
    for (let at = 0; at <= 6 * minute; at += 30000) await tickAll([alone, control], at);
    assert.ok(!whipHandler.sessions.has('qs'), 'the quiet session is closed');
    assert.deepStrictEqual(endedStreams, [23], 'its stream ends exactly once');
    assert.deepStrictEqual(closedRooms, ['stream-23'], 'and only its room is closed');
    assert.ok(whipHandler.sessions.has('qc') && liveStreams.has(24), 'the sending stream stays live');
    await whipHandler.cleanupSession('qc', { endStreamIfNoActiveSessions: false });

    // A browser studio on air in the same stream beside the encoder that went quiet: the encoder's session is closed, the
    // stream and its room stay for the studio.
    liveStreams.add(25); endedStreams.length = 0; closedRooms.length = 0;
    const encoder = keep(25, 'qb', { quiet: true });
    webrtcSFU.rooms.get('stream-25').producers.set('studio-cam', { producer: { close() {} }, peerId: 'studio', transportId: 't-studio' });
    for (let at = 0; at <= 4 * minute; at += 30000) await tickAll([encoder], at);
    assert.ok(!whipHandler.sessions.has('qb'), 'the quiet encoder is closed');
    assert.deepStrictEqual([endedStreams, closedRooms, liveStreams.has(25)], [[], [], true], 'the studio stays on air');
    liveStreams.clear();

    // replacement-during-final-lookup: the quiet session is closed and the last look at the stream's row is still
    // waiting when the encoder reconnects (its POST still finds the stream live) and registers a healthy session. That
    // one owns the stream now: the stream, its room and its transport stay. The same holds for a DELETE whose lookup
    // a reconnect (its ICE not settled yet) overtakes.
    const holdNextLookup = () => {
        let release;
        holdLookup = new Promise((r) => { release = r; });
        const reached = new Promise((r) => { lookupReached = r; });
        return { release, reached };
    };
    const tracked = (s) => {
        const key = `${s.peerId}-${s.transportId}`;
        const t = webrtcSFU.rooms.get(s.roomId).transports.get(key);
        t.closed = false;
        t.close = () => { t.closed = true; };
        return { key, t };
    };
    for (const path of ['keepalive', 'delete']) {
        liveStreams.add(21);
        endedStreams.length = 0; closedRooms.length = 0;
        const idle = keep(21, `ra-${path}`, { quiet: true });
        const gate = holdNextLookup();
        let ending;
        if (path === 'keepalive') {
            for (let at = 0; at < 2 * minute; at += 30000) await whipHandler._whipKeepaliveTick(idle, at);
            assert.ok(whipHandler.sessions.has(idle.resourceId), 'not gone yet');
            ending = whipHandler._whipKeepaliveTick(idle, 2 * minute);
        } else {
            ending = whipHandler.cleanupSession(idle.resourceId, { endStreamIfNoActiveSessions: true, reason: 'delete' });
        }
        await gate.reached;
        assert.ok(!whipHandler.sessions.has(idle.resourceId), `the idle session is removed before the lookup (${path})`);
        const repl = keep(21, `rb-${path}`, { iceReady: path === 'keepalive' });
        const { key, t } = tracked(repl);
        gate.release();
        await ending;
        assert.ok(liveStreams.has(21), `the stream stays live under its replacement (${path})`);
        assert.deepStrictEqual(endedStreams, [], `no stream is ended (${path})`);
        assert.deepStrictEqual(closedRooms, [], `the replacement's room stays (${path})`);
        assert.ok(whipHandler.sessions.has(repl.resourceId), `the replacement stays tracked (${path})`);
        assert.ok(webrtcSFU.rooms.get('stream-21').transports.get(key) === t && !t.closed, `its transport stays open (${path})`);
        await whipHandler.cleanupSession(repl.resourceId, { endStreamIfNoActiveSessions: false });
        liveStreams.clear();
    }
    assert.strictEqual(holdLookup, null, 'every held lookup was reached');

    // replacement-during-final-termination: the last session's end has its turn and is in its teardown (the stream's
    // row being marked over) when the encoder reconnects; its POST found the stream live a moment before. Until 12-27
    // the reconnect registered right then and the teardown went on under it: its stream ended, its room closed, the
    // session still tracked. Now the reconnect waits for that end, is not published into the stream that ended, and
    // its second look (handleWhipPost) publishes into the slot's next session, which nothing closes.
    const admit = whipHandler._admitWhipSession || ((sid, register) => register());
    const holdNextEnd = () => {
        let release;
        holdEnd = new Promise((r) => { release = r; });
        const reached = new Promise((r) => { endReached = r; });
        return { release, reached };
    };
    const tracking = (sid) => [...whipHandler.sessions.values()].filter((s) => s.streamId === sid).map((s) => s.resourceId);
    let nextStream = 30;
    for (const path of ['keepalive', 'delete']) {
        liveStreams.add(21); liveStreams.add(22);
        endedStreams.length = 0; closedRooms.length = 0;
        const idle = keep(21, `fa-${path}`, { quiet: true });
        const control = keep(22, `fc-${path}`);
        const gate = holdNextEnd();
        let ending;
        if (path === 'keepalive') {
            for (let at = 0; at < 2 * minute; at += 30000) await tickAll([idle, control], at);
            ending = whipHandler._whipKeepaliveTick(idle, 2 * minute);
        } else {
            ending = whipHandler.cleanupSession(idle.resourceId, { endStreamIfNoActiveSessions: true, reason: 'delete' });
        }
        await gate.reached;
        let repl = null;
        const admitting = admit(21, async () => (repl = keep(21, `fb-${path}`)));
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(repl, null, `the reconnect waits for the end in its teardown (${path})`);
        gate.release();
        await ending;
        const outcome = await admitting;
        assert.strictEqual(outcome, whipHandler._STREAM_ENDED, `the stream that ended is not published into (${path})`);
        assert.deepStrictEqual(tracking(21), [], `no session is left on the stream that ended (${path})`);
        // The second look: the slot's next session, opened for this offer.
        const next = ++nextStream;
        liveStreams.add(next);
        const current = await admit(next, async () => (repl = keep(next, `fn-${path}`)));
        assert.strictEqual(current, repl, `the reconnect is admitted into the next session (${path})`);
        const { key, t } = tracked(repl);
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(endedStreams, [21], `the idle stream ends exactly once (${path})`);
        assert.deepStrictEqual(closedRooms, ['stream-21'], `only the ended stream's room is closed (${path})`);
        assert.ok(liveStreams.has(repl.streamId), `the replacement's stream is live (${path})`);
        assert.ok(whipHandler.sessions.has(repl.resourceId), `the replacement stays tracked (${path})`);
        assert.ok(webrtcSFU.rooms.get(repl.roomId).transports.get(key) === t && !t.closed, `its transport stays open (${path})`);
        assert.ok(whipHandler.sessions.has(control.resourceId) && liveStreams.has(22), `another stream is untouched (${path})`);
        await whipHandler.cleanupSession(repl.resourceId, { endStreamIfNoActiveSessions: false });
        await whipHandler.cleanupSession(control.resourceId, { endStreamIfNoActiveSessions: false });
        liveStreams.clear();
    }
    assert.strictEqual(holdEnd, null, 'every held end was reached');

    // replacement-admitted-first: a reconnect still being admitted when the last session closes owns the stream: the
    // end waits for the admission, sees the new session and ends nothing.
    if (whipHandler._admitWhipSession) {
        liveStreams.add(21);
        endedStreams.length = 0; closedRooms.length = 0;
        const idle = keep(21, 'pa', { quiet: true, iceReady: true });
        let letIn;
        const inFlight = new Promise((r) => { letIn = r; });
        let repl = null;
        const admitting = admit(21, async () => { await inFlight; return (repl = keep(21, 'pb', { iceReady: false })); });
        await new Promise((r) => setImmediate(r));
        const ending = whipHandler.cleanupSession(idle.resourceId, { endStreamIfNoActiveSessions: true, reason: 'delete' });
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(endedStreams, [], 'the end waits for the admission in flight');
        letIn();
        assert.strictEqual(await admitting, repl, 'the reconnect is admitted');
        const { key, t } = tracked(repl);
        await ending;
        assert.ok(liveStreams.has(21), 'the stream stays live under the reconnect');
        assert.deepStrictEqual(endedStreams, [], 'no stream is ended');
        assert.deepStrictEqual(closedRooms, [], 'no room is closed');
        assert.ok(whipHandler.sessions.has('pb') && webrtcSFU.rooms.get('stream-21').transports.get(key) === t && !t.closed, 'the reconnect stays tracked and open');
        await whipHandler.cleanupSession('pb', { endStreamIfNoActiveSessions: false });
        liveStreams.clear();
    }
    webrtcSFU.closeRoom = realCloseRoom;
    console.log('✅ WHIP cleanup session regression test passed');
})().catch((err) => { console.error(err); process.exit(1); });
