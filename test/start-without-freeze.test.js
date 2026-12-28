'use strict';
// Going live does not freeze the first viewers (2026-12-17, stream 3407: in the first second four viewers were told
// "source unavailable" because the studio's new send transport had not finished connecting; they backed off and
// retried, and the owner saw frozen frames at the start). What this proves:
//   - a viewer that finds only producers on a studio transport a few seconds old (ICE not up yet) is queued
//     ("watch-queued"), not told the source is gone;
//   - producers that are old and dead still get "source unavailable" (and the studio is asked to produce again);
//   - the SFU announces when a studio's send transport's ICE is up, and the server then releases queued viewers;
//   - getProducers reports each producer's transport age.
//   node test/start-without-freeze.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const sfu = require('../server/streaming/webrtc-sfu');
const whip = require('../server/streaming/whip-handler');
const server = require('../server/streaming/broadcast-server');

(async () => {
    const ws = () => { const sent = []; return { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)), sent }; };
    const log = console.log;
    console.log = () => {};
    try {
        const streamId = 3407;
        let producers = [];
        whip.hasSfuProducers = () => true;
        sfu.getRouterCapabilities = async () => ({ codecs: [] });
        sfu.getProducers = () => producers;
        const viewer = ws();
        const client = { role: 'viewer', streamId, peerId: 'peer-2' };
        server.rooms.set(streamId, { broadcaster: null, viewers: new Map([['peer-2', viewer]]) });
        server.clients.set(viewer, client);

        // Going live: the studio's transport is 2 s old and its ICE is still "new".
        producers = [{ id: 'v', peerId: 'sfu-peer-1', kind: 'video', paused: false, dtlsState: 'new', iceState: 'new', ageMs: 2000 }];
        assert.strictEqual(await server._tryCreateSfuViewer(viewer, client), true);
        assert.deepStrictEqual(viewer.sent.map((m) => m.type), ['watch-queued'], 'a viewer waits for a studio that is still connecting');
        assert.ok(server.rooms.get(streamId)._pendingWatchers.has('peer-2'), 'and is released when it connects');

        // Old and dead: told so.
        viewer.sent.length = 0;
        producers = [{ id: 'v', peerId: 'sfu-peer-1', kind: 'video', paused: false, dtlsState: 'connected', iceState: 'disconnected', ageMs: 90000 }];
        await server._tryCreateSfuViewer(viewer, client);
        assert.deepStrictEqual(viewer.sent.map((m) => m.type), ['sfu-source-unavailable'], 'dead producers are not waited for');

        // Young but already lost: told so too.
        viewer.sent.length = 0;
        producers = [{ id: 'v', peerId: 'sfu-peer-1', kind: 'video', paused: false, dtlsState: 'connected', iceState: 'disconnected', ageMs: 3000 }];
        await server._tryCreateSfuViewer(viewer, client);
        assert.deepStrictEqual(viewer.sent.map((m) => m.type), ['sfu-source-unavailable']);

        // The studio's ICE comes up: queued viewers are told to watch (the listener is set up by init).
        server.init(null);
        if (server.heartbeatInterval) clearInterval(server.heartbeatInterval);
        let notified = null;
        const real = server._notifyPendingWatchers;
        server._notifyPendingWatchers = (id) => { notified = id; };
        sfu.emit('sfu-ice-connected', { roomId: `stream-${streamId}` });
        server._notifyPendingWatchers = real;
        assert.strictEqual(notified, streamId, 'a studio transport up releases its queued viewers');
        server.rooms.delete(streamId);
        server.clients.delete(viewer);
    } finally {
        console.log = log;
    }

    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const s = read('server/streaming/webrtc-sfu.js');
    assert.ok(/transport\.appData\.createdAt = Date\.now\(\)/.test(s), 'each transport knows its age');
    assert.ok(/if \(!String\(peerId\)\.startsWith\('sfu-'\)\) return;/.test(s)
        && /this\.emit\('sfu-ice-connected', \{ roomId, peerId, transportId: transport\.id \}\);/.test(s)
        && /this\.emit\('sfu-ice-down', \{ roomId, peerId, transportId: transport\.id, iceState \}\);/.test(s),
        "a studio transport's ICE up, and down, is announced (sfu-send-transport-down.test.js proves it with a transport)");
    assert.ok(/return \{ id, peerId, kind: producer\.kind, paused: producer\.paused, dtlsState, iceState, ageMs, transportId,\s*codecs: \(producer\.rtpParameters\?\.codecs \|\| \[\]\)\.map\(\(c\) => c\.mimeType\)\.filter\(Boolean\) \};/.test(s), 'producers carry their age, their transport and their RTP codec mimeTypes');

    console.log('start-without-freeze: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
