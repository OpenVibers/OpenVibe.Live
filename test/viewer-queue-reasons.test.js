'use strict';
/**
 * Why a viewer is queued, and what the viewer is told (server/streaming/broadcast-server.js, public/js/stream-player.js).
 *
 * Production, the week to 2026-12-17: 59 camera sessions were queued at the join (31 warm-up, 28 no source) and 19
 * were never ready. The message a queued viewer saw said only that the viewer path was "warming up", whichever of the
 * three reasons it was, and a stream with no broadcaster and no source is not really live however the page labels it.
 *
 * What this proves:
 *   - no broadcaster and no source: watch-queued with reason awaiting_broadcaster, and the words say nobody is sending;
 *   - a broadcaster that has not published yet: warming_up (unchanged), and the studio is asked to produce;
 *   - a studio's producers seconds old, still connecting: connecting (it used to say nothing at all);
 *   - a WHIP session seconds old: connecting, with the words for a live source that is not a studio;
 *   - producers that are really stale: source-unavailable, never a queue (unchanged);
 *   - every watch-queued the server sends carries a reason, and the player heads the no-source one "Not live right now".
 *
 *   node test/viewer-queue-reasons.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const sfu = require('../server/streaming/webrtc-sfu');
const server = require('../server/streaming/broadcast-server');
const whip = require('../server/streaming/whip-handler');

const OPEN = 1;   // ws.OPEN
const streamId = 9200;
const roomId = 'stream-' + streamId;
const NL = String.fromCharCode(10);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeSocket = () => {
    const sent = [];
    return { readyState: OPEN, bufferedAmount: 0, sent, send: (m) => sent.push(JSON.parse(m)), ping() {}, close() { this.readyState = 3; } };
};
const producer = (id, kind) => ({ id, kind: kind || 'video', closed: false, paused: false, close() { this.closed = true; } });
const transport = (id, iceState, dtlsState, ageMs) => Object.assign(new EventEmitter(), {
    id, appData: { createdAt: Date.now() - ageMs }, iceParameters: {}, iceCandidates: [], dtlsParameters: { role: 'auto' },
    iceState, dtlsState, closed: false, close() { this.closed = true; },
});
// An SFU room whose producers sit on transports in a given state: [id, kind, iceState, dtlsState, ageMs].
const sfuRoom = (entries) => {
    const producers = new Map();
    const transports = new Map();
    for (const [id, kind, iceState, dtlsState, ageMs] of entries) {
        const t = transport('t-' + id, iceState, dtlsState, ageMs);
        producers.set(id, { producer: producer(id, kind), peerId: 'sfu-peer-1', transportId: t.id });
        transports.set('sfu-peer-1-' + t.id, t);
    }
    return { router: { rtpCapabilities: { codecs: [] }, canConsume: () => true }, producers, consumers: new Map(), transports };
};

(async () => {
    const logs = [];
    const quiet = { log: console.log, warn: console.warn };
    const keep = (line) => { if (line.startsWith('✅')) quiet.log(line); else logs.push(line); };
    console.log = (...a) => { keep(a.map(String).join(' ')); };
    console.warn = (...a) => { keep(a.map(String).join(' ')); };
    const room = { broadcaster: null, viewers: new Map() };
    try {
        server.rooms.set(streamId, room);
        const join = (peerId) => {
            const ws = fakeSocket();
            server.clients.set(ws, { role: 'viewer', streamId, peerId, ws });
            room.viewers.set(peerId, ws);
            return ws;
        };
        const ask = async (ws) => { server.handleMessage(ws, { type: 'watch' }); await wait(30); };
        const queued = (ws) => ws.sent.filter((m) => m.type === 'watch-queued');
        const unavailable = (ws) => ws.sent.filter((m) => m.type === 'sfu-source-unavailable').map((m) => m.reason);
        const metric = (reason) => logs.some((l) => l.includes('[BroadcastMetric] viewer.queued') && l.includes('reason=' + reason));

        // ── 1. No broadcaster and no source: nobody is sending; the stream is not really live ──
        sfu.rooms.set(roomId, sfuRoom([]));
        const a = join('peer-a');
        await ask(a);
        assert.deepStrictEqual(queued(a).map((m) => m.reason), ['awaiting_broadcaster']);
        assert.match(queued(a)[0].detail, /nobody is sending to it right now/, 'the words say nobody is sending');
        assert.ok(room._pendingWatchers.has('peer-a'), 'the viewer waits for the source');
        assert.deepStrictEqual(unavailable(a), []);
        assert.ok(metric('awaiting_broadcaster'), 'and the metric says why');
        console.log('✅ no broadcaster and no source: awaiting_broadcaster, and the words say nobody is sending');

        // ── 2. A broadcaster that has not published yet: warming_up, as before, and the studio is asked to produce ──
        const studio = fakeSocket();
        room.broadcaster = studio;
        server.clients.set(studio, { role: 'broadcaster', streamId, peerId: 'peer-studio' });
        const b = join('peer-b');
        await ask(b);
        assert.deepStrictEqual(queued(b).map((m) => m.reason), ['warming_up']);
        assert.ok(studio.sent.some((m) => m.type === 'sfu-produce-request'), 'the studio is asked to produce');
        assert.ok(room._pendingWatchers.has('peer-b'));
        room.broadcaster = null;
        server.clients.delete(studio);
        console.log('✅ a broadcaster that has not published yet: warming_up, and the studio is asked to produce');

        // ── 3. A studio's producers seconds old, still connecting: connecting (it used to say nothing) ──
        sfu.rooms.set(roomId, sfuRoom([['v1', 'video', 'connecting', 'connecting', 2000]]));
        const c = join('peer-c');
        await ask(c);
        assert.deepStrictEqual(queued(c).map((m) => m.reason), ['connecting']);
        assert.match(queued(c)[0].detail, /The studio is still connecting to the server/, 'the words say what is connecting');
        assert.ok(room._pendingWatchers.has('peer-c'), 'the viewer waits for it');
        assert.deepStrictEqual(unavailable(c), [], 'and is not told the source is unavailable');
        assert.ok(metric('connecting'), 'the metric says why');
        console.log('✅ a studio still connecting: connecting, with the words for it');

        // ── 4. A WHIP session seconds old: connecting, in the words for a live source that is not a studio ──
        sfu.rooms.set(roomId, sfuRoom([['v1', 'video', 'checking', 'new', 60000]]));
        whip.sessions.set('res-1', { streamId, roomId, peerId: 'whip-1', createdAt: Date.now(), producerIds: [] });
        const d = join('peer-d');
        await ask(d);
        assert.deepStrictEqual(queued(d).map((m) => m.reason), ['connecting']);
        assert.match(queued(d)[0].detail, /The live source is still connecting to the server/);
        assert.deepStrictEqual(unavailable(d), []);
        whip.sessions.delete('res-1');
        console.log('✅ a WHIP session still connecting: connecting, in the words for a live source');

        // ── 5. Producers that are really stale: source-unavailable, never a queue (unchanged) ──
        const e = join('peer-e');
        await ask(e);
        assert.deepStrictEqual(unavailable(e), ['ingest_stale']);
        assert.deepStrictEqual(queued(e), []);
        console.log('✅ producers that are really stale: source-unavailable, never a queue');

        // ── 6. Every watch-queued the server sends carries a reason ──
        const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'broadcast-server.js'), 'utf8');
        assert.strictEqual((source.match(/type: 'watch-queued'/g) || []).length, 1, 'the server sends watch-queued from one place, which carries the reason');
        const reasons = [...source.matchAll(new RegExp("this[.]_queueViewerForSfu[(][^;]*?'([a-z_]+)'", 'g'))].map((x) => x[1]);
        assert.deepStrictEqual(reasons.sort(), ['awaiting_broadcaster', 'connecting', 'sfu_error', 'warming_up'], 'the four reasons a viewer can be queued');
        console.log('✅ every watch-queued carries one of four reasons');

        // ── 7. What the player shows for each (the real expressions from the page, evaluated) ──
        const player = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
        const start = player.indexOf("case 'watch-queued':");
        assert.ok(start > 0, 'the player handles watch-queued');
        const text = player.slice(start, player.indexOf("case 'sfu-source-moved':", start))
            .split(NL).filter((line) => !line.trim().startsWith('//')).join(NL);
        const between = (from, to) => {
            const i = text.indexOf(from);
            const j = text.indexOf(to, i);
            assert.ok(i >= 0 && j > i, 'found ' + from);
            return text.slice(i + from.length, j).trim().replace(/,$/, '');
        };
        const notLiveFor = new Function('msg', 'return (' + between('const notLive = ', ';') + ');');
        const titleFor = new Function('msg', 'notLive', 'return (' + between('_updateStatus(', ', {') + ');');
        const detailFor = new Function('msg', 'return (' + between('detail:', 'hint:') + ');');
        const hintFor = new Function('msg', 'notLive', 'return (' + between('hint:', 'showDiagnostics:') + ');');
        for (const reason of ['warming_up', 'connecting', 'sfu_error', undefined]) {
            assert.strictEqual(notLiveFor({ reason }), false, String(reason) + ': not a claim that the stream is not live');
        }
        assert.strictEqual(notLiveFor({ reason: 'awaiting_broadcaster' }), true);
        assert.strictEqual(titleFor({}, notLiveFor({ reason: 'awaiting_broadcaster' })), 'Not live right now');
        assert.strictEqual(titleFor({}, notLiveFor({ reason: 'connecting' })), 'Waiting for the stream');
        assert.strictEqual(detailFor({ detail: 'the words the server sent' }), 'the words the server sent', 'the server says why, in its own words');
        assert.strictEqual(detailFor({}), 'The stream is live, but the viewer path is still warming up and waiting for usable media.');
        assert.match(hintFor({}, true), /as soon as the streamer starts sending/);
        assert.strictEqual(hintFor({}, false), 'If this takes a while, the broadcaster may still be establishing the SFU publish transport or the ingest may be unhealthy.');
        console.log('✅ the player heads the no-source queue "Not live right now" and shows the server words otherwise');

        for (const ws of [a, b, c, d, e]) server.handleDisconnect(ws);
    } finally {
        console.log = quiet.log;
        console.warn = quiet.warn;
        server.rooms.delete(streamId);
        sfu.rooms.delete(roomId);
        whip.sessions.delete('res-1');
    }
    console.log(NL + 'viewer queue reasons: every queued viewer is told why, and a stream with nobody sending is not really live');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
