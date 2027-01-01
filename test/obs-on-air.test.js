'use strict';
// An encoder that starts a stream by itself (OBS over RTMP) starts the chats of the person's other platforms and their AI
// bots, as its end ends them (server/streaming/on-air.js). Before, nothing started them for OBS: an OBS streamer's Twitch
// or Kick chat was not on OpenVibe until a setting was saved.
const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const db = require('../server/db/database');
const onAir = require('../server/streaming/on-air');

(async () => {
    await db.initDb();
    const rows = { 7: { id: 7, user_id: 1, is_live: 1, managed_stream_id: 3 }, 8: { id: 8, user_id: 1, is_live: 0 } };
    db.getStreamById = async (id) => rows[id] || null;
    const seen = [];
    const one = (name, fail) => ({ startForStream: async (s) => { seen.push([name, 'start', s.id]); if (fail) throw new Error('away'); }, stopForStream: (id) => { seen.push([name, 'stop', id]); } });
    onAir.services.chat = () => one('chat', true);
    onAir.services.bots = () => one('bots');
    const warn = console.warn; console.warn = () => {};
    assert.strictEqual(await onAir.start(7), true);
    assert.deepStrictEqual(seen.splice(0).sort(), [['bots', 'start', 7], ['chat', 'start', 7]], 'both start, and one that fails does not hold the other');
    assert.strictEqual(await onAir.start(8), false, 'a stream that ended meanwhile starts nothing');
    assert.strictEqual(await onAir.start(99), false);
    onAir.stop(7);
    console.warn = warn;
    assert.deepStrictEqual(seen.splice(0).sort(), [['bots', 'stop', 7], ['chat', 'stop', 7]]);

    // The server's own wiring: the block of server/index.js for the RTMP server's two events, run with fakes around it.
    const src = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
    const from = src.indexOf("    rtmpServer.on('publish'"), to = src.indexOf('    // 6c.', from);
    assert.ok(from > 0 && to > from, 'the block is there');
    const rtmpServer = new EventEmitter(), calls = [];
    const fakes = { rtmpServer, restreamManager: { autoStartForStream: async (id) => { calls.push(['restream', id]); }, stopAllForStream: (id) => { calls.push(['restream stop', id]); } },
        require: (m) => { assert.strictEqual(m, './streaming/on-air'); return { start: async (id) => { calls.push(['on air', id]); }, stop: (id) => { calls.push(['off air', id]); } }; } };
    new Function(...Object.keys(fakes), src.slice(from, to))(...Object.values(fakes));
    rtmpServer.emit('publish', { streamId: 7, userId: 1, streamKey: 'k' });
    rtmpServer.emit('unpublish', { streamId: 7 });
    assert.deepStrictEqual(calls, [['restream', 7], ['on air', 7], ['restream stop', 7], ['off air', 7]]);
    console.log('obs-on-air: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
